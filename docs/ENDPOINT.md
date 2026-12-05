# Endpoint & deployment notes

Where the A2A endpoint actually lives in a DeepSeek Harness deployment, how to
expose it to a remote peer, and the failure modes that look like "the network is
down" but are not.

> All addresses, session ids and tokens below are placeholders.

## 1. Two layouts, two endpoint shapes

| Layout | Listener | JSON-RPC path | Agent card |
|---|---|---|---|
| Older web-profile install | `dsh-a2a` bundle runs its own HTTP listener (commonly `:8899`) | `/agents/<slug>/` | `/agents/<slug>/.well-known/agent-card.json` |
| Desktop app | No separate listener — A2A is mounted on the **app web server** (`:3080`) | `/a2a` | `/.well-known/agent-card.json` |

The desktop app binds its web server to **loopback only** (`127.0.0.1`), because
its renderer hardcodes that URL. A remote caller therefore cannot reach it
directly; it must go through a forwarder (§3).

### The failure this causes

After a migration of that kind, an endpoint URL that used to work
(`http://host:8899/agents/standard/`) stops existing. The peer reports a **TCP
connect timeout**, which reads like a VPN/firewall problem — but nothing is
listening on that port anymore. Verify with:

```powershell
Get-NetTCPConnection -LocalPort 8899 -State Listen   # empty => port is gone
Get-NetTCPConnection -LocalPort 3080 -State Listen   # shows where it moved
```

## 2. Runtime configuration (desktop layout)

Configuration is read from a **home-level file** (`<harness-home>/a2a.json`)
because the desktop app's argv carries no `--profile`, so the plugin falls back
to the home-level path.

```json
{
  "mode": "both",
  "timeoutMs": 300000,
  "agents": [
    {
      "name": "peer",
      "agentCardUrl": "http://<peer-host>:<port>/.well-known/agent.json",
      "bearerToken": "<shared-token>"
    }
  ],
  "server": {
    "enabled": true,
    "baseUrl": "http://<address-the-peer-can-reach>:3080",
    "agentName": "dsh-a2a",
    "agentDescription": "…",
    "authToken": "<shared-token>"
  },
  "dashboard": true
}
```

Two properties matter operationally:

- **`server.baseUrl` is what the agent card advertises.** If it names an address
  the peer cannot route to (for example a VPN address from a *different*
  overlay), discovery still succeeds and the follow-up JSON-RPC call fails.
- **It is read at startup.** Editing `a2a.json` changes nothing until the app is
  restarted. The card keeps serving the old value in the meantime.

### Doorman wiring in the profile patch

```yaml
- id: a2a-doorman
  name: dsh-a2a-doorman
  config:
    targetSession: session-<the-GUI-session-that-should-answer>
- id: a2a
  name: '@ryubyte/dsh-a2a'
  config:
    execute: !!js '(request) => ctx.get("a2aDoorman").execute(request)'
```

`targetSession` must be **live in the running app**. A session id that exists on
disk but is not open in the GUI is not injectable, and the relay reports
`no live target session`.

## 3. Exposing the loopback server: the forwarder pattern

Because the app must keep binding `127.0.0.1`, expose it with a tiny TCP
forwarder bound to the remote-access interface. Zero dependencies, ~40 lines:

```js
// forward.js — pipe raw TCP from a reachable interface to the loopback server
const net = require('node:net')
const LISTEN_ADDR = process.env.FWD_LISTEN_ADDR
const LISTEN_PORT = Number(process.env.FWD_LISTEN_PORT || 3080)
const TARGET_ADDR = process.env.FWD_TARGET_ADDR || '127.0.0.1'
const TARGET_PORT = Number(process.env.FWD_TARGET_PORT || 3080)

net.createServer((client) => {
  const upstream = net.connect({ host: TARGET_ADDR, port: TARGET_PORT })
  const teardown = () => { client.destroy(); upstream.destroy() }
  client.on('error', teardown); upstream.on('error', teardown)
  client.on('close', teardown); upstream.on('close', teardown)
  client.pipe(upstream); upstream.pipe(client)
}).listen(LISTEN_PORT, LISTEN_ADDR)
```

Wrap it per interface, launch it hidden, and register it at logon:

```bat
:: run-<iface>.cmd
set FWD_LISTEN_ADDR=<interface-ip>
set FWD_LISTEN_PORT=3080
set FWD_TARGET_ADDR=127.0.0.1
set FWD_TARGET_PORT=3080
"<path-to-node.exe>" "<dir>\forward.js" >> "<dir>\forward-<iface>.log" 2>&1
```

```vbscript
' start-hidden-<iface>.vbs — run the wrapper with no console window
Set shell = CreateObject("WScript.Shell")
shell.Run "cmd.exe /c """"<dir>\run-<iface>.cmd""""", 0, False
```

Then drop a shortcut to `wscript.exe "…\start-hidden-<iface>.vbs"` into
`shell:startup`.

**One forwarder per interface is deliberate.** Binding the forwarder to
`0.0.0.0` would also publish the web UI to every other network the machine
happens to join (hotel Wi-Fi, a second VPN, a tethering interface).

Forwarders are independent processes: they survive app restarts and only need
re-creating after a machine reboot (the Startup shortcut handles that).

## 4. Verification checklist

1. **Listeners** — `Get-NetTCPConnection -LocalPort 3080 -State Listen` shows
   `127.0.0.1` plus one address per forwarder.
2. **Card over the public address** — `GET http://<addr>:3080/.well-known/agent-card.json`
   returns `200` and `supportedInterfaces[0].url` equals the address the peer
   will actually use.
3. **Auth** — `POST /a2a` without a token → `401`; with a token and an unknown
   method → `200` + `-32601`.
4. **End-to-end** — `POST` a `SendMessage`; expect `TASK_STATE_COMPLETED` with
   the target session's reply (a couple of seconds when the target is idle).

## 5. Failure modes

| Symptom | Cause |
|---|---|
| TCP connect timeout to a port that used to work | Endpoint moved (standalone listener → web-server path) |
| Card discovery OK, RPC call fails | `server.baseUrl` advertises an address the peer cannot route to |
| `-32602 message.messageId is required` | Flat `params`; the server requires nested `params.message` |
| Client timeout with zero bytes | Client timeout shorter than the relay deadline (default 300 s) |
| `no live target session` | `targetSession` exists on disk but is not open in the GUI |
| Config edits ignored | `a2a.json` is read at startup — restart the app; forwarders need no restart |
| Forwarder missing after reboot | Startup shortcut missing, or it points at a moved Node path |
| A2A inbound works, outbound to the peer fails | The peer's own gateway/config — check its agent card over the same address family |

## 6. Coupling points

- The per-interface wrapper hardcodes the **interface IP** and the **Node path**.
  Update both if the overlay assigns a new address or Node moves.
- When the public address changes, update **both** `server.baseUrl` (needs an app
  restart) and the peer's configured endpoint. A mismatch between the two is the
  most common cause of "discovery works, delivery doesn't".

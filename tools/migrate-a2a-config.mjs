// migrate-a2a-config.mjs — migrate an old `dsh-a2a` listener configuration to
// the newer `@ryubyte/dsh-a2a` runtime config (`a2a.json`).
//
// Old config: a `- id: a2a` row in a profile's cordis.patch.yml
//             (server.host/port/publicUrl/apiKey/preset/agents …)
// New config: a2a.json — read by the plugin at startup; also editable from the
//             app's A2A settings panel.
//
// Nothing here is hard-coded to one machine: values are derived from the old row
// when it exists, and can be overridden by flags or environment variables.
//
// Usage:
//   node tools/migrate-a2a-config.mjs [options]
//
//   --source <path|dir>   cordis.patch.yml (or a directory containing it)
//                         default: <harness-home>/profiles/web/cordis.patch.yml
//   --out <path>          a2a.json to write
//                         default: <harness-home>/a2a.json when a desktop
//                         profile exists, else <harness-home>/profiles/web/a2a.json
//   --base-url <url>      public origin the agent card should advertise
//   --token <token>       shared bearer token (inbound auth)
//   --peer-name <name>    peer agent name
//   --peer-card <url>     peer agent-card URL
//   --peer-token <token>  peer bearer token (defaults to --token)
//   --timeout-ms <n>      outbound default timeout (default 300000)
//   --keep-row            do not remove the old `- id: a2a` row
//   --dry-run             print the result without touching any file
//
// Environment fallbacks: DSH_HOME, A2A_TOKEN, A2A_BASE_URL, A2A_PEER_CARD_URL,
// A2A_PEER_TOKEN, A2A_TIMEOUT_MS.
import { existsSync, readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
}
const has = (name) => argv.includes(name)

const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const dryRun = has('--dry-run')

// ── resolve paths ─────────────────────────────────────────────────────────────
const desktopProfile = join(home, 'profiles', 'desktop')
const outPath =
  arg('--out') ??
  (existsSync(desktopProfile) ? join(home, 'a2a.json') : join(home, 'profiles', 'web', 'a2a.json'))

let sourcePath = arg('--source') ?? join(home, 'profiles', 'web', 'cordis.patch.yml')
if (existsSync(sourcePath) && statSync(sourcePath).isDirectory()) {
  sourcePath = join(sourcePath, 'cordis.patch.yml')
}

// ── read the old `- id: a2a` row (if any) ─────────────────────────────────────
/** Extract the `- id: a2a` block's text plus a few scalar fields via regex. */
function readOldRow(file) {
  if (!existsSync(file)) return undefined
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const start = lines.findIndex((l) => /^- id:\s*a2a\s*$/.test(l))
  if (start < 0) return undefined
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^- id:/.test(lines[i])) { end = i; break }
  }
  const block = lines.slice(start, end).join('\n')
  const scalar = (key) => block.match(new RegExp(`^\\s+${key}:\\s*['"]?([^'"\\n]+?)['"]?\\s*$`, 'm'))?.[1]
  const agents = []
  const agentRe = /-\s+name:\s*['"]?([^'"\n]+)['"]?\s*\n(?:[\s\S]*?)url:\s*['"]?([^'"\n]+)['"]?/g
  for (const m of block.matchAll(agentRe)) agents.push({ name: m[1].trim(), url: m[2].trim() })
  const peerBearer = block.match(/Authorization:\s*Bearer\s+([A-Za-z0-9._\-]+)/i)?.[1]
  return {
    start,
    end,
    block,
    name: scalar('name'),
    apiKey: scalar('apiKey'),
    publicUrl: scalar('publicUrl'),
    port: scalar('port'),
    agents,
    peerBearer,
  }
}

const old = readOldRow(sourcePath)
if (!old) {
  console.log(`migrate: no \`- id: a2a\` row found in ${sourcePath} (already migrated?) — using flags/env only`)
}

// Refuse to touch a row that already belongs to the new plugin.
if (old && old.name && old.name !== 'dsh-a2a') {
  console.error(`migrate: the \`- id: a2a\` row belongs to "${old.name}", not the legacy "dsh-a2a" — refusing to touch it.`)
  process.exit(3)
}

// ── derive values ─────────────────────────────────────────────────────────────
const token = arg('--token') ?? process.env.A2A_TOKEN ?? old?.apiKey
const baseUrl = arg('--base-url') ?? process.env.A2A_BASE_URL ?? deriveBaseUrl(old?.publicUrl)
const timeoutMs = Number(arg('--timeout-ms') ?? process.env.A2A_TIMEOUT_MS ?? 300000)

/** Turn an old publicUrl (may include :8899) into a bare origin on the web port. */
function deriveBaseUrl(publicUrl) {
  if (!publicUrl) return undefined
  try {
    const u = new URL(publicUrl)
    return `${u.protocol}//${u.hostname}:3080`
  } catch {
    return undefined
  }
}

const peerName = arg('--peer-name') ?? old?.agents?.[0]?.name
const peerCard = arg('--peer-card') ?? process.env.A2A_PEER_CARD_URL ?? old?.agents?.[0]?.url
const peerToken = arg('--peer-token') ?? process.env.A2A_PEER_TOKEN ?? old?.peerBearer ?? token

const missing = []
if (!token) missing.push('--token or A2A_TOKEN (or an apiKey in the old row)')
if (!baseUrl) missing.push('--base-url or A2A_BASE_URL (or a publicUrl in the old row)')
if (missing.length > 0) {
  console.error(`migrate: cannot determine ${missing.join('; ')}`)
  console.error('Pass flags or set the environment variables. See the header of this file.')
  process.exit(4)
}

const migrated = {
  mode: 'both',
  timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 300000,
  mapSkills: false,
  agents: peerCard
    ? [{ name: peerName ?? 'peer', agentCardUrl: peerCard, bearerToken: peerToken }]
    : [],
  server: {
    enabled: true,
    baseUrl,
    agentName: 'dsh-a2a',
    agentDescription: 'DeepSeek Harness agent exposed over the A2A protocol.',
    agentVersion: '0.1.0',
    authToken: token,
  },
  dashboard: true,
}

const summary = []
const record = (line) => { summary.push(line); console.log(line) }

// ── write a2a.json ────────────────────────────────────────────────────────────
if (dryRun) {
  record(`[dry-run] would write ${outPath}`)
} else {
  if (existsSync(outPath)) {
    const backup = `${outPath}.bak-${STAMP}`
    copyFileSync(outPath, backup)
    record(`a2a.json exists → backup ${backup}`)
  }
  writeFileSync(outPath, JSON.stringify(migrated, null, 2) + '\n', 'utf8')
  record(`wrote ${outPath}`)
}

// ── remove the legacy row from the patch, leaving a migration note ────────────
if (old && !has('--keep-row')) {
  const raw = readFileSync(sourcePath, 'utf8')
  const lines = raw.split(/\r?\n/)
  const removed = lines.slice(old.start, old.end)
  const note = [
    '# ── A2A server moved to the @ryubyte/dsh-a2a plugin ─────────────────────────',
    '# The legacy dsh-a2a row (server.host/port/preset, server.agents, remote',
    '# agents) now lives in a2a.json — the new plugin\'s runtime config, editable',
    '# from the app\'s A2A settings panel. Endpoint shape also changed:',
    '#   /agents/<slug>/ @ :8899   →   <webServer>/a2a @ the web port.',
    '# AUTH IS UNCHANGED: the inbound shared bearer (apiKey → authToken).',
    `# migrated at: ${new Date().toISOString()}`,
  ]
  if (dryRun) {
    record(`[dry-run] would remove ${removed.length} legacy line(s) from ${sourcePath}`)
  } else {
    const next = [...lines.slice(0, old.start), ...note, ...lines.slice(old.end)]
    const backup = `${sourcePath}.bak-${STAMP}`
    copyFileSync(sourcePath, backup)
    writeFileSync(sourcePath, next.join('\n'), 'utf8')
    record(`patch: removed ${removed.length} legacy line(s) → backup ${backup}`)
  }
}

// ── warn about leftovers that have no equivalent in the new plugin ────────────
for (const [legacy, note] of [
  ['preset', 'the inbound session no longer uses a dedicated relay preset'],
  ['allowOverrides', 'no equivalent in the new plugin'],
  ['turnTimeoutMs', 'no inbound turn timeout in the new plugin'],
]) {
  if (old?.block?.includes(legacy)) record(`note: \`${legacy}\` dropped — ${note}`)
}

console.log('--- migrate summary ---')
for (const line of summary) console.log(line)
console.log(`source=${sourcePath}`)
console.log(`out=${outPath}${dryRun ? ' (dry-run, nothing written)' : ''}`)

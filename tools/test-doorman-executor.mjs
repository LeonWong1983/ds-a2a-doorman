// test-doorman-executor.mjs — 离线验证 dsh-a2a-doorman 的 a2aDoorman.execute 契约。
//
// 不接触真实 harness:用假的 agents 服务模拟目标 GUI 会话,检查
//   1) 正常中继:注入的文本进入目标会话,返回该会话产出的 assistant 文本;
//   2) 路由:contextIdPrefix 命中时改投另一个会话;
//   3) 无存活目标 → 以 artifact 文本报告,而不是抛出;
//   4) 超时 → 以 artifact 文本报告;
//   5) parts 提取(text / data / url)。
import plugin from '../bundle/dsh-a2a-doorman/index.js'

let failures = 0
const check = (label, actual, expected) => {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n      expected: ${expected}\n      actual:   ${actual}`}`)
}

/** Fake agent whose followup() answers immediately with `reply`. */
function makeAgent(reply, { hang = false } = {}) {
  const events = []
  return {
    session: { events },
    seen: [],
    followup(message) {
      this.seen.push(message.content[0].text)
      events.push({ type: 'user/message', data: { message } })
      events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: reply }] } },
      })
    },
    whenIdle: () => (hang ? new Promise(() => {}) : Promise.resolve()),
  }
}

function boot(config, agents) {
  const services = {}
  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    get: (name) => (name === 'agents' ? agents : undefined),
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { fn() },
    tools: { register: () => () => {} },
  }
  plugin.apply(ctx, config)
  return services.a2aDoorman
}

const text = (result) => result?.parts?.[0]?.text

// ── 1. 正常中继 ───────────────────────────────────────────────────────────────
{
  const target = makeAgent('pong from watched session')
  const svc = boot({ targetSession: 'session-a', timeoutMs: 5000 }, { get: (id) => (id === 'session-a' ? target : undefined) })
  const result = await svc.execute({ message: { parts: [{ text: 'ping' }] }, contextId: 'ctx-1' })
  check('1. relay text returned', text(result), 'pong from watched session')
  check('1. inbound text injected verbatim', target.seen[0], 'ping')
  check('1. role is ROLE_AGENT', result.role, 'ROLE_AGENT')
  check('1. messageId present', typeof result.messageId === 'string' && result.messageId.length > 0, true)
}

// ── 2. 路由:contextIdPrefix 命中另一个会话 ────────────────────────────────────
{
  const fallback = makeAgent('fallback reply')
  const routed = makeAgent('routed reply')
  const agents = { get: (id) => ({ 'session-a': fallback, 'session-b': routed })[id] }
  const svc = boot(
    { targetSession: 'session-a', timeoutMs: 5000, routes: [{ contextIdPrefix: 'team-b', targetSession: 'session-b' }] },
    agents,
  )
  const hit = await svc.execute({ message: { parts: [{ text: 'hi' }] }, contextId: 'team-b-42' })
  check('2. routed context hits routed session', text(hit), 'routed reply')
  check('2. fallback session untouched', fallback.seen.length, 0)
  const miss = await svc.execute({ message: { parts: [{ text: 'hi' }] }, contextId: 'other' })
  check('2. unmatched context falls back', text(miss), 'fallback reply')
}

// ── 3. 无存活目标 ─────────────────────────────────────────────────────────────
{
  const svc = boot({ targetSession: 'session-a', timeoutMs: 5000 }, { get: () => undefined })
  const result = await svc.execute({ message: { parts: [{ text: 'ping' }] }, contextId: 'ctx-3' })
  check('3. missing target reported as artifact', text(result).startsWith('dsh-a2a-doorman: no live target session'), true)
}

// ── 4. 超时 ───────────────────────────────────────────────────────────────────
{
  const hung = makeAgent('never')
  hung.whenIdle = () => new Promise(() => {})
  const svc = boot({ targetSession: 'session-a', timeoutMs: 60 }, { get: () => hung })
  const result = await svc.execute({ message: { parts: [{ text: 'ping' }] }, contextId: 'ctx-4' })
  check('4. deadline reported as artifact', text(result).includes('did not go idle within 60ms'), true)
}

// ── 5. parts 提取 ─────────────────────────────────────────────────────────────
{
  const target = makeAgent('ok')
  const svc = boot({ targetSession: 'session-a', timeoutMs: 5000 }, { get: () => target })
  await svc.execute({
    message: { parts: [{ text: 'line-1' }, { data: { k: 'v' } }, { url: 'https://example.com/x' }] },
    contextId: 'ctx-5',
  })
  check('5. text+data+url flattened', target.seen[0], 'line-1\n{"k":"v"}\nhttps://example.com/x')
  const empty = await svc.execute({ message: { parts: [] }, contextId: 'ctx-5' })
  check('5. empty parts → No prompt provided.', text(empty), 'No prompt provided.')
}

// ── 6. 同一 contextId 串行 ────────────────────────────────────────────────────
{
  const order = []
  const target = makeAgent('x')
  target.followup = function (message) {
    this.seen.push(message.content[0].text)
    order.push(`start:${message.content[0].text}`)
    this.session.events.push({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: `reply:${message.content[0].text}` }] } },
    })
    order.push(`end:${message.content[0].text}`)
  }
  const svc = boot({ targetSession: 'session-a', timeoutMs: 5000 }, { get: () => target })
  const [a, b] = await Promise.all([
    svc.execute({ message: { parts: [{ text: 'first' }] }, contextId: 'same' }),
    svc.execute({ message: { parts: [{ text: 'second' }] }, contextId: 'same' }),
  ])
  check('6. replies map to their own turns', `${text(a)}|${text(b)}`, 'reply:first|reply:second')
  check('6. turns did not interleave', order.join(','), 'start:first,end:first,start:second,end:second')
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)

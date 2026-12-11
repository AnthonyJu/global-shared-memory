/**
 * 离线验证 dsh-plugin：用假的 ctx 捕获 pre-step 处理器，模拟会话首轮，检查注入内容、插入位置与 cwd 兜底。
 * 不需要模型、不需要启动 DSH，也不依赖当前工作目录——自己造一个临时记忆库。
 *
 * cwd 兜底靠「注入文本里带项目记忆目录名」来反证：mem 用 cwd 算项目 key，
 * 看注入里出现哪个项目目录，就知道插件实际用了哪个 cwd。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, inject, MEM } from './index.js'

/** 被测源码的根目录（本文件在 <root>/dsh-plugin 下）。
 *
 * 优先测「本文件所在的这一份源码」——否则在副本里跑自检会测到配置里的真源，
 * 副本的改动根本测不出来。装进 profile 后没有同级 mem，退回收插件解析出的
 * MEM 所在目录，这样已装副本也能跑。
 */
const SOURCE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const ROOT = existsSync(join(SOURCE_ROOT, 'mem')) ? SOURCE_ROOT : dirname(MEM)
const MEM_BIN = join(ROOT, 'mem')

// 临时记忆库：两个项目，各有一条记忆，用来区分 cwd 走了哪条兜底
const sandbox = mkdtempSync(join(tmpdir(), 'shared-memory-verify-'))
const projectA = join(sandbox, 'project-a')
const projectB = join(sandbox, 'project-b')
for (const [dir, slug] of [[projectA, 'alpha'], [projectB, 'beta']]) {
  mkdirSync(dir, { recursive: true })
  execFileSync(MEM_BIN, ['add', slug, '--type', 'project', '--desc', `在 ${slug}`, '--text', '正文'], {
    cwd: dir,
    env: { ...process.env, AGENT_MEMORY_ROOT: join(sandbox, 'memory') },
  })
}
// 插件通过 execFile 调 mem，会继承本进程环境，所以设在这里就够
process.env.AGENT_MEMORY_ROOT = join(sandbox, 'memory')

const isMemory = (message) => message?.source?.kind === 'shared-memory'
const textOf = (message) => message?.content?.[0]?.text ?? ''
const hasProject = (text, slug) => text.includes(`${slug}-`)

/** 造一条 AGENTS.md 消息，source 与 DSH 官方 dsh-agent-instructions 一致。 */
const instructionsMessage = () => ({
  id: 'agents-md',
  role: 'user',
  content: [{ type: 'text', text: '<system-reminder>AGENTS.md 内容</system-reminder>' }],
  source: { kind: 'agent-instructions', form: 'instructions', baseline: true },
})

/** 用一个全新的 ctx 跑一轮，返回首轮注入结果。
 *
 * session 可注入额外字段（如 visible），用来模拟「重启后恢复的会话」或「压缩后的会话」；
 * visible 是会话已提交的可见消息，插件用它判断要不要再注入（对应真实的 deriveMessages）。
 * inner 是内层 waterfall 的返回值，用来模拟不同的执行时序。
 */
/** 按 cordis 的 inject 语义造 ctx：未在 inject 里声明的服务，属性访问直接抛错。
 *
 * 必须这样造，普通对象假 ctx 会让 `ctx.workingDirectory` 返回 undefined 而不抛，
 * 于是 `ctx.workingDirectory ?? ctx.get(...)` 这类写法在测试里「能用」、线上第一级
 * 兜底却整体失效——这正是之前漏掉的一个真实缺陷。
 */
function cordisCtx(services, injected, sink) {
  const builtins = {
    on: (event, handler) => sink.push({ event, handler }),
    get: (name) => services[name],
    logger: { warn: () => {} },
  }
  return new Proxy(builtins, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop !== 'string') return undefined
      if (injected.includes(prop)) return services[prop]
      if (prop in services) {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return undefined
    },
  })
}

async function injectOnce(ctx, { session = {}, inner } = {}) {
  const handlers = []
  await apply(cordisCtx(ctx, inject, handlers))
  const preStep = handlers.find((entry) => entry.event === 'agent/pre-step')
  if (preStep === undefined) throw new Error('没有注册 agent/pre-step')
  const visible = session.visible ?? []
  const fakeSession = {
    id: 'test-session',
    header: { cwd: ctx.headerCwd },
    deriveMessages: () => [...visible],
    ...session,
  }
  const claimed = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  const payload = { agent: { session: fakeSession }, messages: claimed, turn: 1, step: 1 }
  const next = async () => inner ?? { kind: 'enter', messages: [...claimed] }
  const first = await preStep.handler(payload, next)
  // 宿主会把 decision.messages 提交成事件，下一轮 deriveMessages 就能看到它们。
  // 不模拟这一步，「次轮不重复注入」测的就不是真实路径。
  visible.push(...first.messages.filter((m) => !claimed.includes(m)))
  const second = await preStep.handler(payload, next)
  return { first, second, memory: first.messages.find(isMemory) }
}

/** 造一条本插件已注入的可见消息，模拟重启后恢复的会话上下文。 */
const memoryMessage = () => ({
  id: 'mem-1',
  role: 'user',
  content: [{ type: 'text', text: '<system-reminder>\n<agent-memory>\n旧索引\n</agent-memory>\n</system-reminder>' }],
  source: { kind: 'shared-memory', form: 'snapshot', sections: [] },
})

const failures = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

// 1. 正常路径：workingDirectory 服务给出 project-a
const live = await injectOnce({ workingDirectory: { get: () => projectA }, headerCwd: '/nonexistent' })
const liveText = textOf(live.memory)
check('首轮注入一条', live.first.messages.length === 2, String(live.first.messages.length))
check('次轮不重复注入', live.second.messages.length === 1, String(live.second.messages.length))
check('含 agent-memory 块', liveText.includes('<agent-memory>'))
check('用的是服务给的 cwd', hasProject(liveText, 'project-a') && !hasProject(liveText, 'project-b'))
check('注入命令是绝对路径', /`\/[^`]*mem show <slug>`/.test(liveText))
check('兜底消息带 id', typeof live.memory.id === 'string' && live.memory.id !== '', String(live.memory.id))

// 2. 内层已有 AGENTS.md（本插件后执行）→ 记忆块必须排在它之后
const afterInstructions = await injectOnce(
  { workingDirectory: { get: () => projectA }, headerCwd: projectB },
  {
    inner: {
      kind: 'enter',
      messages: [instructionsMessage(), { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    },
  },
)
const ordered = afterInstructions.first.messages
check(
  '记忆排在 AGENTS.md 之后',
  ordered.findIndex(isMemory) > ordered.findIndex((m) => m?.source?.kind === 'agent-instructions'),
  ordered.map((m) => m?.source?.kind ?? '?').join(' → '),
)

// 3. 内层还没有 AGENTS.md（本插件先执行）→ 记忆插在最后一条 claimed 之后，
//    官方插件随后会把 AGENTS.md 插到同一位置，结果仍是 AGENTS.md 在前
const beforeInstructions = await injectOnce({ workingDirectory: { get: () => projectA }, headerCwd: projectB })
const kinds = beforeInstructions.first.messages.map((m) => m?.source?.kind ?? 'claimed')
check('先执行时插在 claimed 之后', kinds.join(',') === 'claimed,shared-memory', kinds.join(','))

// 4. 服务抛错 → 退回会话 header.cwd（project-b）
const header = await injectOnce(
  {
    workingDirectory: {
      get() {
        throw new Error('service down')
      },
    },
    headerCwd: projectB,
  },
)
check('服务抛错时退回 header.cwd', hasProject(textOf(header.memory), 'project-b'))

// 5. 服务和 header 都没有 → 退回进程 cwd，不抛错（进程 cwd 是临时库之外的目录）
const fallback = await injectOnce({ headerCwd: undefined })
check('服务与 header 都缺失时不抛错', fallback.first.messages.length === 2, String(fallback.first.messages.length))

// 6. 重启后恢复会话：进程内状态是空的，但可见消息里已有注入 → 不再重复注入
const resumed = await injectOnce(
  { workingDirectory: { get: () => projectA }, headerCwd: projectB },
  { session: { visible: [memoryMessage()] } },
)
check('重启恢复的会话不重复注入', resumed.first.messages.length === 1, String(resumed.first.messages.length))

// 7. 旧注入已被压缩掉（可见消息里只剩摘要）→ 必须重新注入
const compacted = await injectOnce(
  { workingDirectory: { get: () => projectA }, headerCwd: projectB },
  { session: { visible: [{ id: 'c1', role: 'user', content: [{ type: 'text', text: '摘要' }], source: { kind: 'compaction' } }] } },
)
check('旧注入被压缩后重新注入', compacted.first.messages.length === 2, String(compacted.first.messages.length))

// 7b. 同一进程内先注入、再压缩、再 pre-step：也要重新注入（WeakSet 方案会漏掉）
const reInjectHandlers = []
const reCtx = cordisCtx(
  { agents: {}, workingDirectory: { get: () => projectA }, logger: { warn: () => {} } },
  inject,
)
await apply({ ...reCtx, on: (event, handler) => reInjectHandlers.push({ event, handler }) })
const rePre = reInjectHandlers.find((entry) => entry.event === 'agent/pre-step')
const visible = []
const liveSession = { id: 'live', header: { cwd: projectA }, deriveMessages: () => [...visible] }
const claimedMsg = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }]
const runLive = async () => rePre.handler(
  { agent: { session: liveSession }, messages: claimedMsg, turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages: [...claimedMsg] }),
)
const firstRun = await runLive()
visible.push(memoryMessage())
const secondRun = await runLive()
visible.length = 0
visible.push({ id: 'c1', role: 'user', content: [{ type: 'text', text: '摘要' }], source: { kind: 'compaction' } })
const thirdRun = await runLive()
check(
  '同一进程内压缩后仍会重新注入',
  firstRun.messages.length === 2 && secondRun.messages.length === 1 && thirdRun.messages.length === 2,
  `注入 ${firstRun.messages.length} → 有块时 ${secondRun.messages.length} → 压缩后 ${thirdRun.messages.length}`,
)

// 8. turn-stopping 注册：每轮结束都要挂上提取，且真的会写入记忆
//
// 这一段必须用「按 cordis 语义会抛错的 ctx」，不能再用普通对象假 ctx：
// cordis 对未 inject 的服务是抛异常（cannot get property "llm" without inject），
// 不是返回 undefined。插件正是靠 ctx.get('llm') 绕开这条限制——普通对象假 ctx
// 把 llm 直接挂在属性上，就测不出「误写成 ctx.llm 会炸」这个真实故障。
const turnHandlers = []
const extractCwd = join(sandbox, 'project-extract')
mkdirSync(extractCwd, { recursive: true })

// 假模型记录收到的 prompt，用来检查注入块有没有漏进提取对话
const prompts = []
const fakeLlm = {
  stream: (options) => {
    prompts.push(options.messages?.[0]?.content?.[0]?.text ?? '')
    return (async function* () {
      yield { type: 'text-delta', text: '[{"slug":"verify-commit-chinese","type":"feedback","desc":"提交信息用中文",' }
      yield { type: 'text-delta', text: '"text":"正文","scope":"project"}]' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  },
}
await apply(
  cordisCtx(
    { agents: {}, llm: fakeLlm, workingDirectory: { get: () => extractCwd }, logger: { warn: () => {} } },
    inject,
    turnHandlers,
  ),
)
const turnStopping = turnHandlers.find((entry) => entry.event === 'agent/turn-stopping')
check('注册了 agent/turn-stopping', turnStopping !== undefined)
check('llm 不写进 inject（避免硬依赖）', !inject.includes('llm'), inject.join(','))

const sessionId = `verify-extract-${Date.now()}`
const fakeSession = {
  id: sessionId,
  header: { cwd: extractCwd },
  requestHeader: () => ({ config: { provider: 'fake-provider', model: 'fake-model' } }),
  deriveMessages: () => [
    { role: 'user', content: [{ type: 'text', text: '以后提交信息用中文，别再写英文了' }] },
    { role: 'assistant', content: [{ type: 'text', text: '明白，后续都用中文' }] },
    // 多行注入块：只有首行带 user: 前缀，压不平的话正文会漏进 prompt
    {
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>\n# AGENTS 里的规则\n## 只改真源\n正文不许进提取器\n</system-reminder>' }],
    },
    { role: 'user', content: [{ type: 'text', text: '还有临时文件放 _tmp' }] },
    { role: 'assistant', content: [{ type: 'text', text: '好，我会放 _tmp' }] },
  ],
}
// 默认阈值是 20 条 / 4000 字（按「聊够了」判断），这里用临时配置压到 2 条，
// 才能验证「turn-stopping → prepare → 调模型 → commit」这条链本身。
const extractConfig = join(sandbox, 'extract-config.json')
writeFileSync(extractConfig, JSON.stringify({ extract: { minInterval: 0, minMessages: 2, minChars: 0, thinChars: 0 } }))
process.env.SHARED_MEMORY_CONFIG = extractConfig
turnStopping.handler({ agent: { session: fakeSession } })
// 提取是 fire-and-forget，等它把文件写完
for (let i = 0; i < 100; i += 1) {
  if (execFileSync(MEM_BIN, ['list'], { cwd: extractCwd, encoding: 'utf8' }).includes('verify-commit-chinese')) break
  await new Promise((resolve) => setTimeout(resolve, 100))
}
const listed = execFileSync(MEM_BIN, ['list'], { cwd: extractCwd, encoding: 'utf8' })
check('turn-stopping 自动写入记忆', listed.includes('verify-commit-chinese'), listed.trim().split('\n')[0])
delete process.env.SHARED_MEMORY_CONFIG

// 9. --session 透传：节流状态必须按会话分文件，否则所有 DSH 会话共用一份
const stateDir = join(sandbox, 'memory', '.extract')
const stateFiles = existsSync(stateDir) ? readdirSync(stateDir) : []
check('节流状态按会话分文件', stateFiles.includes(`${sessionId}.json`), stateFiles.join(',') || '(空)')
check('没有落到 dsh-default', !stateFiles.includes('dsh-default.json'), stateFiles.join(',') || '(空)')

// 9b. 节流要认压缩：只比条数会被卡死
//
// 会话聊到 200 条提取过一次，压缩后 surface 只剩 30 条，30-200 为负，
// 之后要等重新长到 204 条才恢复提取，期间新对话全丢。
const EXTRACT_BIN = join(ROOT, 'extract')
const throttleCwd = join(sandbox, 'project-throttle')
mkdirSync(throttleCwd, { recursive: true })
const throttleSession = `verify-throttle-${Date.now()}`
const transcript = (n, offset = 0) =>
  Array.from({ length: n }, (_, i) => `${i % 2 === 0 ? 'user' : 'assistant'}: 第${i + offset}条`).join('\n')
const prepare = (n, offset = 0) => {
  try {
    execFileSync(EXTRACT_BIN, ['--agent', 'dsh', '--prepare', '--session', throttleSession,
      // 时间与体量两条触发都关掉，只测「新增条数」这一条，断言才稳定
      '--min-interval', '3600', '--min-messages', '4', '--min-chars', '999999', '--thin-chars', '0'], {
      input: transcript(n, offset), env: process.env, cwd: throttleCwd, stdio: ['pipe', 'ignore', 'ignore'],
    })
    return true
  } catch {
    return false
  }
}
const commitThrottle = () =>
  execFileSync(EXTRACT_BIN, ['--agent', 'dsh', '--commit', '--session', throttleSession, '--cwd', throttleCwd], {
    input: '[]', env: process.env, cwd: throttleCwd, stdio: ['pipe', 'ignore', 'ignore'],
  })

check('首次 40 条会提取', prepare(40))
commitThrottle()
check('新增 3 条时按节流跳过', prepare(43) === false)
check('新增 4 条时提取', prepare(44))
commitThrottle()
// 压缩：可见条数骤降，锚也消失 → 必须放行
check('压缩后条数骤降仍会提取', prepare(10))
commitThrottle()
check('压缩后再新增 2 条仍按节流跳过', prepare(12) === false)

// 9c. 提取时要把现有索引给模型，并支持「复用 slug 覆盖」与「action=delete 删除」
//
// 不给索引，模型就不知道已有条目，每次重新起名，旧的「1」会一直留在库里；
// 给了索引还要能覆盖（同 slug）和删除（action=delete），否则旧的永远清不掉。
const mergeCwd = join(sandbox, 'project-merge')
mkdirSync(mergeCwd, { recursive: true })
const mergeSession = `verify-merge-${Date.now()}`
const mergeEnv = { ...process.env }
execFileSync(MEM_BIN, ['add', 'old-rule', '--type', 'project', '--desc', '旧的说法：用 1', '--text', '正文1'], {
  cwd: mergeCwd, env: mergeEnv, stdio: ['ignore', 'ignore', 'ignore'],
})
const mergePrepare = execFileSync(
  EXTRACT_BIN,
  ['--agent', 'dsh', '--prepare', '--session', mergeSession, '--cwd', mergeCwd,
    '--min-interval', '3600', '--min-messages', '4', '--min-chars', '999999', '--thin-chars', '0'],
  { input: transcript(6), env: mergeEnv, cwd: mergeCwd, encoding: 'utf8' },
)
check('prepare 把现有索引给了模型', mergePrepare.includes('old-rule'), mergePrepare.length + ' 字符')
check('prepare 说明了覆盖与删除规则',
  mergePrepare.includes('复用该条目的 slug') && mergePrepare.includes('"action": "delete"'))

// 同 slug = 覆盖更新（旧正文进 trash）
execFileSync(EXTRACT_BIN, ['--agent', 'dsh', '--commit', '--session', mergeSession, '--cwd', mergeCwd], {
  input: JSON.stringify([{ slug: 'old-rule', type: 'project', desc: '新的说法：用 2', text: '正文2', scope: 'project' }]),
  env: mergeEnv, cwd: mergeCwd, stdio: ['pipe', 'ignore', 'ignore'],
})
const afterOverwrite = execFileSync(MEM_BIN, ['index', '--plain', '--budget', '2000'], { cwd: mergeCwd, env: mergeEnv, encoding: 'utf8' })
check('同 slug 覆盖成新内容', afterOverwrite.includes('新的说法：用 2') && !afterOverwrite.includes('旧的说法：用 1'))

// action=delete = 删掉旧条目
execFileSync(EXTRACT_BIN, ['--agent', 'dsh', '--commit', '--session', mergeSession, '--cwd', mergeCwd], {
  input: JSON.stringify([{ slug: 'old-rule', action: 'delete', scope: 'project' }]),
  env: mergeEnv, cwd: mergeCwd, stdio: ['pipe', 'ignore', 'ignore'],
})
const afterDelete = execFileSync(MEM_BIN, ['index', '--plain', '--budget', '2000'], { cwd: mergeCwd, env: mergeEnv, encoding: 'utf8' })
check('action=delete 删掉旧条目', !afterDelete.includes('old-rule'))

// 10. 多行注入块不许漏进提取 prompt
const leaked = prompts.filter((prompt) => prompt.includes('正文不许进提取器') || prompt.includes('## 只改真源'))
check('多行注入块没漏进 prompt', leaked.length === 0, `${prompts.length} 次请求，${leaked.length} 次泄漏`)

// 10b. 大 stdin + 节流立刻退出：不能因 EPIPE 崩掉宿主
//
// prepare 命中节流时立刻 exit，插件还在往管道写（对话超过 64KB 管道缓冲时必然发生）。
// 没有 stdin error 监听时 EPIPE 是未捕获异常，会直接带走整个 DSH 进程。
const bigCwd = join(sandbox, 'project-big')
mkdirSync(bigCwd, { recursive: true })
const bigSession = `verify-big-${Date.now()}`
const bigLines = Array.from({ length: 60 }, (_, i) => `user: ${'x'.repeat(1990)}${i}`).join('\n')
// 先写一份「刚刚提取过」的状态，让 prepare 立刻返回非零
const stateDirForBig = join(sandbox, 'memory', '.extract')
mkdirSync(stateDirForBig, { recursive: true })
writeFileSync(join(stateDirForBig, `${bigSession}.json`), JSON.stringify({ at: Date.now() / 1000, count: 1000 }))
// 走插件自己的 runExtract（不是测试里另写一份 execFile），否则测不到真实代码路径
let crashed = null
const onCrash = (error) => { crashed = error }
process.on('uncaughtException', onCrash)
const bigTurnStopping = turnHandlers.filter((entry) => entry.event === 'agent/turn-stopping').at(-1)
bigTurnStopping.handler({
  agent: {
    session: {
      id: bigSession,
      header: { cwd: bigCwd },
      requestHeader: () => ({ config: { provider: 'fake-provider', model: 'fake-model' } }),
      // 60 条 × 约 2000 字符 ≈ 120KB，超过 64KB 管道缓冲
      deriveMessages: () => Array.from({ length: 60 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `${'x'.repeat(1990)}${i}` }],
      })),
    },
  },
})
await new Promise((resolve) => setTimeout(resolve, 1500))
process.off('uncaughtException', onCrash)
check('节流提前退出时不崩（EPIPE）', crashed === null, crashed ? String(crashed.code ?? crashed.message) : '无异常')

// 11. subagent 会话不提取：子会话的琐碎过程不该进记忆库
const subagentHandlers = []
await apply(
  cordisCtx(
    { agents: {}, llm: fakeLlm, workingDirectory: { get: () => extractCwd }, logger: { warn: () => {} } },
    inject,
    turnHandlers,
  ),
)
// 上面复用了同一个 turnHandlers，取最后注册的那个
const subagentTurnStopping = turnHandlers.filter((entry) => entry.event === 'agent/turn-stopping').at(-1)
const beforeSubagent = prompts.length
subagentTurnStopping.handler({
  agent: {
    session: {
      id: `verify-subagent-${Date.now()}`,
      header: { cwd: extractCwd, origin: 'subagent', delegationDepth: 1 },
      requestHeader: () => ({ config: { provider: 'fake-provider', model: 'fake-model' } }),
      deriveMessages: () => [
        { role: 'user', content: [{ type: 'text', text: 'a' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'b' }] },
        { role: 'user', content: [{ type: 'text', text: 'c' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'd' }] },
      ],
    },
  },
})
await new Promise((resolve) => setTimeout(resolve, 800))
check('subagent 会话不触发提取', prompts.length === beforeSubagent, `${prompts.length - beforeSubagent} 次请求`)

console.log('---注入预览---')
console.log(liveText.split('\n').slice(0, 3).join('\n'))

rmSync(sandbox, { recursive: true, force: true })

if (failures.length) throw new Error(`${failures.length} 项失败：${failures.join(', ')}`)
console.log('全部通过')

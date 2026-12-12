/**
 * DSH 原生插件：每个会话第一次 pre-step 时把共享记忆索引注入上下文。
 *
 * 为什么不复用 @deepseek-ai/dsh-hooks-claude-code：那个桥接是实验性包，SessionStart 以脱离方式运行，
 * 官方 README 承认上下文可能赶不上第一个请求；agent/pre-step 是同步等待的扩展点，不会错过。
 *
 * 依赖只用 Node 内置模块，消息构造优先用宿主的 createUserMessage（动态导入，拿不到就退回等价结构）。
 *
 * 注入位置：排在 AGENTS.md 之后，见 insertAfterInstructions。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 读工具配置：$SHARED_MEMORY_CONFIG → ~/.config/global-shared-memory/config.json。
 *
 * 代码里不写死任何绝对路径。插件是以硬链接装进 profile 的，import.meta 指不到工具
 * 目录，所以要靠工具目录写在配置（toolDir）里，或者用 SHARED_MEMORY_HOME 指定。
 */
function loadConfig() {
  const candidates = [
    process.env.SHARED_MEMORY_CONFIG,
    join(homedir(), '.config', 'global-shared-memory', 'config.json'),
  ].filter(Boolean)
  for (const path of candidates) {
    try {
      if (existsSync(path)) {
        const data = JSON.parse(readFileSync(path, 'utf8'))
        return data !== null && typeof data === 'object' ? data : {}
      }
    } catch {
      // 配置坏了或读不到就当没有，走默认推断
    }
  }
  return {}
}

/** 工具目录：env > 配置 > 本文件上一级。
 * 源码布局下插件在 <工具>/dsh-plugin，而 mem / extract 在 <工具>/src，所以兜底要拼上 src；
 * 装进 profile 后上一级是 node_modules，必须在配置里写 toolDir 或设 SHARED_MEMORY_HOME。
 */
const CONFIG = loadConfig()
const TOOL_DIR =
  process.env.SHARED_MEMORY_HOME ||
  (typeof CONFIG.toolDir === 'string' && CONFIG.toolDir !== '' ? CONFIG.toolDir : '') ||
  join(dirname(dirname(fileURLToPath(import.meta.url))), 'src')

/** mem 的绝对路径，由工具目录拼出。verify.mjs 也读这个值。 */
export const MEM = join(TOOL_DIR, 'mem')

/** extract 的绝对路径，自动提取记忆用。 */
const EXTRACT = join(TOOL_DIR, 'extract')

/** 注入上限，和 Claude Code 的 additionalContext 预算对齐。 */
const BUDGET = '9000'

/** Cordis 插件名，出现在启动诊断里。 */
export const name = 'shared-memory'

/** 依赖 agents 提供 pre-step 扩展点。
 *
 * llm 不写进 inject，用 ctx.get('llm') 读：cordis 的 context 代理对未 inject 的服务
 * 是**抛异常**（cannot get property "llm" without inject）而不是返回 undefined，
 * 所以既不能直接 ctx.llm，也不该为了读它把整个插件变成硬依赖——llm 缺失时
 * 记忆注入仍然要能工作，只是跳过自动提取。ctx.get 无 inject 要求，且服务未就绪
 * 时返回 undefined，正好符合这里的语义。
 * workingDirectory 同理不进 inject：有 header.cwd 和 process.cwd 兜底。
 */
export const inject = ['agents']

/** 会话当前可见上下文里是否已经有本插件注入的记忆块。
 *
 * 只看模型当前可见的消息（deriveMessages），不看整份事件日志，也不用进程内
 * 的「注入过」标记：
 * 1. 重启 DSH 后进程状态是空的，但恢复的会话上下文里还留着上次的注入，
 *    不查一遍就会再注入，同一会话出现两块 <agent-memory>；
 * 2. 反过来，旧块被压缩（compact）掉之后可见消息里已经没有它了，这时重新注入
 *    才是对的。用 WeakSet 记「这个会话注入过」会让压缩后永远不再注入——长会话
 *    越聊越久，记忆反而再也不刷新。
 *
 * 不用 session.eventAt(seq)：它在 dsh-session 里已标 @deprecated，
 * 注释写明 new calls are prohibited。deriveMessages() 是公开的非废弃入口。
 * 结构不符（如离线测试的假会话）时返回 false，宁可重复也不静默丢掉记忆。
 */
function hasMemoryBlock(messages) {
  if (!Array.isArray(messages)) return false
  return messages.some((message) => message?.source?.kind === name)
}

/** 会话已提交的可见消息里是否已有记忆块。 */
function alreadyInjected(session) {
  try {
    return hasMemoryBlock(session?.deriveMessages?.())
  } catch {
    return false
  }
}

/** 宿主的消息工厂；首次调用时解析，解析不到返回 undefined。 */
let createUserMessage

async function resolveMessageFactory() {
  if (createUserMessage !== undefined) return createUserMessage
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    createUserMessage = mod.createUserMessage
  } catch {
    createUserMessage = null
  }
  return createUserMessage
}

/** 取当前项目的记忆索引；任何失败都返回空串，绝不让会话起不来。 */
async function readIndex(cwd) {
  try {
    const { stdout } = await execFileAsync(MEM, ['index', '--budget', BUDGET], {
      cwd,
      timeout: 5000,
    })
    return stdout.trim()
  } catch {
    return ''
  }
}

/** 注入的上下文标记：这些消息不是用户说的话，不能拿去当检索关键词。 */
const INJECTED_MARKERS = ['<system-reminder>', '<agent-memory>', 'Time sampled while preparing turn']

/** 取最后一条真正的用户发言，作为分层注入的检索词。 */
function lastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = (message.content ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text === '') continue
    if (INJECTED_MARKERS.some((marker) => text.includes(marker))) continue
    return text.slice(0, 500)
  }
  return ''
}

/** 分层注入：常驻 + 项目最近 + 按这句话检索；失败或空输出时退回全量索引。 */
async function readContext(cwd, query) {
  try {
    const args = ['context', '--budget', '4500']
    // 必须用等号形式：query 取自用户消息，列表项常以 "-" 开头，
    // 分开传会被 argparse 当成选项，报 expected one argument 后整层检索失效
    if (query) args.push(`--query=${query}`)
    const { stdout } = await execFileAsync(MEM, args, { cwd, timeout: 5000 })
    const text = stdout.trim()
    if (text !== '') return text
  } catch {
    // 退回下面的全量索引：新命令不可用时不能连记忆都不注入
  }
  return readIndex(cwd)
}

/** 组装一条带来源归因的 user 消息，来源标记为 shared-memory。
 *
 * 兜底分支必须自己生成 id：DSH 的会话不变量（dsh-better-sidebar 的校验、
 * dsh-context 的 id 补齐）都要求消息带非空 string id，缺了会被判为非法 inbox。
 */
function buildMessage(text, factory) {
  const content = [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }]
  if (typeof factory === 'function') {
    return factory({ content, source: { kind: name, form: 'snapshot', sections: [{ name, text }] } })
  }
  return {
    id: `shared-memory-${randomUUID()}`,
    role: 'user',
    content,
    source: { kind: name, form: 'snapshot', sections: [{ name, text }] },
  }
}

/** 取会话的工作目录。
 *
 * 三级兜底：
 * 1. workingDirectory 服务的实时值（会话可能被移动过目录）；
 * 2. 会话 header 里记录的创建时 cwd；
 * 3. 进程 cwd——最后的兜底，服务缺失时至少不抛错。
 * 只兜到 process.cwd() 是不够的：那是 DSH 进程自己的目录，会算错项目记忆 key。
 *
 * 第一级必须用 ctx.get：workingDirectory 没进 inject，直接 ctx.workingDirectory
 * 会抛「cannot get property ... without inject」，而 `a ?? b` 里左操作数抛异常会
 * 让整个表达式中断，右操作数永远求不到值——写成 `ctx.workingDirectory ?? ctx.get(...)`
 * 等于第一级兜底彻底失效，静默退到 header.cwd（会话被移动过目录时会算错项目 key）。
 */
function sessionCwd(ctx, agent) {
  const session = agent?.session
  try {
    const service = ctx.get?.('workingDirectory')
    const live = service?.get?.(session)
    if (typeof live === 'string' && live !== '') return live
  } catch {
    // 服务未挂载或签名不符，继续往下兜
  }
  const header = session?.header?.cwd
  if (typeof header === 'string' && header !== '') return header
  return process.cwd()
}

/** 把记忆块插到 AGENTS.md 之后。
 *
 * DSH 官方 dsh-agent-instructions 把 AGENTS.md 插在「最后一条 claimed 消息之后」，
 * 运行时上下文（环境、时间、技能表）再由默认分支追加在末尾。记忆块要排在
 * AGENTS.md 之后、运行时上下文之前，才符合「先读规则，再读记忆」的次序。
 *
 * 两种时序都要成立：
 * - 本插件先执行（外层）：decision 里还没有 AGENTS.md，插到最后一条 claimed 之后，
 *   官方插件随后会把 AGENTS.md 插到同一位置，于是 AGENTS.md 在前、记忆在后；
 * - 本插件后执行（内层）：decision 里已有 AGENTS.md，直接插在它后面。
 */
function insertAfterInstructions(messages, claimed, message) {
  const isInstructions = (item) => item?.source?.kind === 'agent-instructions'
  const instructionIndex = messages.findLastIndex(isInstructions)
  if (instructionIndex !== -1) {
    return messages.toSpliced(instructionIndex + 1, 0, message)
  }
  const lastClaimed = messages.findLastIndex((item) => claimed.includes(item))
  if (lastClaimed !== -1) {
    return messages.toSpliced(lastClaimed + 1, 0, message)
  }
  return [...messages, message]
}

/** 注册 pre-step 监听：可见上下文里还没有记忆块时注入一次。
 *
 * 判重同时看两处：已提交的可见消息（alreadyInjected）和本次即将进入的 decision
 * 里有没有别的插件已经塞进去的记忆块。后者防的是同一轮里本插件被调用多次
 * （例如重试）而消息还没提交的情况。
 */
export async function apply(ctx) {
  const factory = await resolveMessageFactory()

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    const session = payload.agent?.session
    if (session === undefined) return decision
    if (alreadyInjected(session) || hasMemoryBlock(decision.messages)) return decision

    const cwd = sessionCwd(ctx, payload.agent)
    const text = await readContext(cwd, lastUserText(decision.messages))
    if (text === '') return decision

    const message = buildMessage(text, factory)
    return { ...decision, messages: insertAfterInstructions(decision.messages, payload.messages ?? [], message) }
  })

  ctx.on('agent/turn-stopping', (payload) => {
    extractMemories(ctx, payload.agent, payload.signal).catch((error) => {
      ctx.logger?.warn?.(`shared-memory: 记忆提取失败 ${String(error)}`)
    })
  })

  // 只读浏览面板的宿主半区。取不到 typert 就安静跳过，不影响注入与自动提取。
  registerMemoryGateway(ctx).catch((error) => {
    ctx.logger?.warn?.(`shared-memory: 浏览面板未启用 ${String(error)}`)
  })
}

/** 每轮结束后自动提取记忆。
 *
 * DSH 没有 headless CLI，模型只能走宿主的 llm 服务（ctx.get('llm').stream）；prompt 拼装和结果解析
 * 复用 extract 的两条子命令，避免在 JS 里再维护一份提示词。
 * 整段是 fire-and-forget：turn-stopping 是同步等待的扩展点，等模型会拖住每轮回复。
 *
 * 子会话（subagent）不提取：它跑的是主会话派发的琐碎过程，进记忆库只会是噪声，
 * 还会和主会话抢同一份节流配额。
 */
async function extractMemories(ctx, agent, signal) {
  const session = agent?.session
  const sessionId = session?.id
  if (typeof sessionId !== 'string') return
  if (isSubagent(session)) return
  // 走 ctx.get：llm 没进 inject，直接 ctx.llm 会抛异常；get 在服务未就绪时返回 undefined
  const llm = ctx.get?.('llm')
  if (typeof llm?.stream !== 'function') return

  const header = session.requestHeader?.()
  const provider = header?.config?.provider
  const model = header?.config?.model
  if (!provider || !model) return

  const lines = conversationLines(session)
  const cwd = sessionCwd(ctx, agent)
  // --cwd 必须一起传：prepare 要按项目取现有索引交给模型判重，拿错目录会取到别的项目记忆
  const prompt = await runExtract(['--prepare', '--session', sessionId, '--cwd', cwd], lines.join('\n'))
  if (prompt === '') return  // 节流命中或对话太短，prepare 返回非零

  const output = await streamText(llm, { provider, model, prompt, sessionId, signal })
  if (output === '') return
  await runExtract(['--commit', '--session', sessionId, '--cwd', cwd], output)
}

/** 判断是不是 subagent 派生的会话。
 *
 * header.origin 是 DSH 给子会话打的标记，delegationDepth 是嵌套层数；
 * 两个都看，任一命中就跳过——只认一个的话，不同版本或不同创建路径会漏。
 */
function isSubagent(session) {
  const header = session?.header
  if (header?.origin === 'subagent') return true
  const depth = header?.delegationDepth
  return typeof depth === 'number' && depth > 0
}

/** 把会话里用户和助手的文字摊成「角色: 内容」行，与 Python 侧格式一致。
 *
 * 必须把换行压平：Python 侧按行切分，只对以 "user:" 开头的行做注入过滤。
 * 注入块（AGENTS.md、记忆索引、运行时上下文）都是多行的，不压平的话只有首行被
 * 过滤掉，正文会当成用户发言进 prompt——模型就会把「规则」记成「用户偏好」。
 */
function conversationLines(session) {
  let messages = []
  try {
    messages = session.deriveMessages?.() ?? []
  } catch {
    return []
  }
  const lines = []
  for (const message of messages) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue
    const text = (message.content ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text !== '') lines.push(`${message.role}: ${text.slice(0, 2000)}`)
  }
  return lines
}

/** 用宿主当前路由发一次一次性请求，返回纯文本。
 *
 * llm 由调用方用 ctx.get 取好再传进来——它不在 inject 里，直接 ctx.llm 会抛。
 */
async function streamText(llm, { provider, model, prompt, sessionId, signal }) {
  const chunks = []
  const stream = llm.stream({
    provider,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    temperature: 0,
    sessionId,
    purpose: 'shared-memory-extract',
    // 本轮被中止时把提取请求一起取消，不然它会在后台白烧 token
    ...(signal ? { signal } : {}),
  })
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta') chunks.push(chunk.text)
    if (chunk?.type === 'finish' && chunk.reason?.kind !== 'stop') return ''
  }
  return chunks.join('')
}

/** 跑 extract 的 prepare/commit 子命令；stdin 传文本，失败返回空串。
 *
 * stdin 必须挂 error 监听：prepare 命中节流或对话太短时会立刻退出，
 * 此时还往管道里写（对话超过 64KB 管道缓冲时必然发生）会抛未捕获的 EPIPE，
 * 直接崩掉整个 DSH 宿主进程。EPIPE 在这里是正常路径，吞掉即可。
 */
function runExtract(args, input) {
  return new Promise((resolve) => {
    const child = execFile(
      EXTRACT,
      ['--agent', 'dsh', ...args],
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => resolve(error ? '' : stdout.trim()),
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

/** typert 包身份：必须等于 npm 包名，客户端 $mount 的描述符 id 要与之对得上。 */
const MEMORY_PKG = 'dsh-plugin-shared-memory'

/** 身份 codec：结构由宿主 manifest 声明，客户端只需 parse 直通。 */
function identityCodec(typeSymbol) {
  return { mode: 'strict', typeSymbol, create: () => ({ parse: (value) => value }) }
}

const MEMORY_MANIFEST = {
  package: MEMORY_PKG,
  face: 'host',
  schemas: [],
  invocations: [
    {
      id: `${MEMORY_PKG}#sharedMemory/scopes`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'scopes',
      invocation: { kind: 'direct' }, parameters: [],
      result: identityCodec(`${MEMORY_PKG}#ScopesResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/entries`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'entries',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) }],
      result: identityCodec(`${MEMORY_PKG}#EntriesResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/purgePreview`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'purgePreview',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) }],
      result: identityCodec(`${MEMORY_PKG}#PurgeResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/purge`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'purge',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) }],
      result: identityCodec(`${MEMORY_PKG}#PurgeResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/lint`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'lint',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) }],
      result: identityCodec(`${MEMORY_PKG}#LintResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/mark`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'mark',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) },
        { name: 'slug', wire: 'slug', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Slug`) },
        { name: 'kind', wire: 'kind', source: 'json', codec: identityCodec(`${MEMORY_PKG}#MarkKind`) },
        { name: 'on', wire: 'on', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Bool`) },
      ],
      result: identityCodec(`${MEMORY_PKG}#WriteResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/read`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'read',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) },
        { name: 'slug', wire: 'slug', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Slug`) },
      ],
      result: identityCodec(`${MEMORY_PKG}#ReadResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/save`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'save',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) },
        { name: 'slug', wire: 'slug', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Slug`) },
        { name: 'desc', wire: 'desc', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Desc`) },
        { name: 'type', wire: 'type', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Type`) },
        { name: 'body', wire: 'body', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Body`) },
      ],
      result: identityCodec(`${MEMORY_PKG}#WriteResult`),
    },
    {
      id: `${MEMORY_PKG}#sharedMemory/remove`,
      service: 'sharedMemory', namespace: 'sharedMemory', method: 'forget',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'scope', wire: 'scope', source: 'json', codec: identityCodec(`${MEMORY_PKG}#ScopeId`) },
        { name: 'slug', wire: 'slug', source: 'json', codec: identityCodec(`${MEMORY_PKG}#Slug`) },
      ],
      result: identityCodec(`${MEMORY_PKG}#WriteResult`),
    },
  ],
}

/** 跑一条 mem 子命令并解析 JSON 输出；失败抛错，由远程层转成 { ok:false }。 */
function runMemJson(args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(MEM, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        reject(error)
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (parseError) {
        reject(parseError)
      }
    })
  })
}

/** 跑一条 mem 子命令，返回 stdout；失败时把 stderr 一起抛出去，界面能显示原因。 */
function runMemText(args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(MEM, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message || error).trim()))
        return
      }
      resolve(String(stdout).trim())
    })
  })
}

/** 注册浏览面板的宿主远程服务 sharedMemory。
 *
 * 客户端面板要读记忆，浏览器不能直接读盘，所以把 mem 的 scopes / entries / read
 * 包成 Remote 方法。mem 仍是唯一真源，插件不复制解析逻辑。typert 取不到就返回，
 * 不抛错——面板是可选能力，不能因为它缺席就连记忆注入都停。
 */
async function registerMemoryGateway(ctx) {
  let mod
  try {
    mod = await import('@deepseek-ai/dsh-typert-protocol')
  } catch {
    return
  }
  const Base = mod?.TypertRemoteService
  const typert = ctx.get?.('typert')
  if (typeof Base !== 'function' || typert === undefined) return

  class MemoryGateway extends Base {
    constructor(context) {
      super(context, 'sharedMemory')
    }
    scopes() {
      return runMemJson(['scopes'])
    }
    entries(scope) {
      return runMemJson(['entries', '--scope', String(scope)])
    }
    read(scope, slug) {
      return runMemJson(['read', '--scope', String(scope), '--slug', String(slug)])
    }
    purgePreview(scope) {
      return runMemJson(['purge', '--scope', String(scope), '--dry-run'])
    }
    purge(scope) {
      return runMemJson(['purge', '--scope', String(scope)])
    }
    /** 保存：走 mem add，同 slug 覆盖，旧正文自动进 trash。 */
    async save(scope, slug, desc, type, body) {
      const path = await runMemText([
        'add', String(slug), '--scope', String(scope), '--type', String(type),
        '--desc', String(desc), '--text', String(body ?? ''),
      ])
      return { ok: true, path }
    }
    /** 体检：面板用来标出断链与孤儿条目。 */
    async lint(scope) {
      return runMemJson(['lint', '--scope', String(scope), '--json'])
    }

    /** 打/去标记：kind 为 archived 走 mem archive，否则走 mem pin。 */
    async mark(scope, slug, kind, on) {
      const command = kind === 'archived' ? 'archive' : 'pin'
      return runMemText([command, String(slug), '--scope', String(scope), ...(on ? [] : ['--off'])])
    }

    /** 删除：走 mem forget，正文移进 trash，可手动恢复。
     * 方法名不能叫 remove——它和 typert 命名空间服务自身的成员冲突，注册时直接报
     * `method "sharedMemory/remove" conflicts with its namespace service`。 */
    async forget(scope, slug) {
      const trashPath = await runMemText(['forget', String(slug), '--scope', String(scope)])
      return { ok: true, path: trashPath }
    }
  }
  new MemoryGateway(ctx)
  ctx.effect(() => typert.register(MEMORY_MANIFEST), 'shared-memory: typert manifest')
}

import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { ToolCall, ToolResult } from '@kailoongos/contracts/agentTypes'
import { canComputeDiff, computeHunks, type DiffLine } from '@kailoongos/presentation/diffCompute'
import { getLocale } from '../i18n'
import { MUTATING_FILE_TOOLS } from '../host/toolNames'
import { formatByteSize } from './format'

const VERBS: Record<string, string> = {
  tool_search: '查找工具', call_tool: '调用工具', agent: '子代理', tasks: '任务', terminal: '终端', web: '网络', memory: '记忆',
  read_file: '读取', read_tool_result: '读取输出', write_file: '写入', edit_file: '编辑',
  apply_patch: '应用补丁', code_navigation: '代码导航', run_command: '执行', use_skill: '使用技能', ask_user: '询问',
}

const VERBS_EN: Record<string, string> = {
  tool_search: 'Find tool', call_tool: 'Call tool', agent: 'Agent', tasks: 'Tasks', terminal: 'Terminal',
  web: 'Web', memory: 'Memory', use_skill: 'Skill', ask_user: 'Ask',
  read_file: 'Read', read_tool_result: 'Read output', write_file: 'Write', edit_file: 'Update',
  apply_patch: 'Patch', code_navigation: 'Navigate', run_command: 'Bash',
}

// Host protocol events belong to their dedicated interactive surfaces.
const HIDDEN_TOOLS = new Set(['ask_user', 'set_response_mode', 'notify_user', 'present_workflow'])
const INLINE_METADATA_TOOLS = new Set([
  'read_file', 'read_tool_result', 'code_navigation', 'tool_search', 'web', 'use_skill', 'tasks', 'memory', 'agent',
])

export type ExplorationCategory = 'read' | 'search' | 'list' | 'inspect'

function stripShellOuterWrapper(rawCommand: string): string {
  const trimmed = rawCommand.trim()
  const match = /^(?:\/(?:usr\/local\/|opt\/homebrew\/|usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(trimmed)
  return match ? match[2]!.trim() : trimmed
}

export function classifyExplorationCall(call: ToolCall): ExplorationCategory | null {
  if (call.name === 'tool_search' || (call.name === 'web' && call.arguments.action === 'search')) return 'search'
  if (['terminal', 'tasks', 'memory', 'agent'].includes(call.name) && call.arguments.action === 'list') return 'list'
  if (call.name === 'memory' && call.arguments.action === 'search_history') return 'search'
  if (call.name === 'memory' && call.arguments.action === 'read_history') return 'inspect'
  if (call.name === 'read_file') return 'read'
  if (call.name === 'read_tool_result' || (call.name === 'web' && call.arguments.action === 'fetch')) return 'inspect'
  if (call.name === 'code_navigation') return 'search'
  return null
}

export function isHiddenTool(name: string): boolean {
  return HIDDEN_TOOLS.has(name)
}

function english(): boolean {
  return getLocale() === 'en'
}

function oneLine(value: string, max = 96): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function stringArg(call: ToolCall, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = call.arguments[name]
    if (typeof value === 'string' && value.trim()) return value
    if (Array.isArray(value) && typeof value[0] === 'string') return value.join(', ')
  }
  return undefined
}

/** Middle-truncates deep paths (`/Applications/…/dist/permissions.js`) while preserving root & basename+ext. */
function compactPathMiddle(displayPath: string, maxChars = 54): string {
  if (displayPath.length <= maxChars) return displayPath
  const parts = displayPath.split('/').filter(Boolean)
  const leadingSlash = displayPath.startsWith('/') ? '/' : ''
  if (parts.length <= 3) return oneLine(displayPath, maxChars)
  const head = `${leadingSlash}${parts[0]!}`
  const tail2 = `${parts[parts.length - 2]!}/${parts[parts.length - 1]!}`
  const candidate2 = `${head}/…/${tail2}`
  if (candidate2.length <= maxChars) return candidate2
  const base = parts[parts.length - 1]!
  const candidate1 = `${head}/…/${base}`
  return candidate1.length <= maxChars ? candidate1 : oneLine(base, maxChars)
}

/** Shortens workspace-internal paths to relative paths and `$HOME` paths to `~/…` like Claude Code `getDisplayPath`. */
export function formatDisplayPath(rawPath: string, workspacePath?: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || !isAbsolute(trimmed)) return trimmed
  if (workspacePath) {
    const ws = resolve(workspacePath)
    const target = resolve(trimmed)
    if (target === ws) return '.'
    if (target.startsWith(ws + sep)) {
      const rel = relative(ws, target)
      if (rel && !rel.startsWith('..')) return rel
    }
  }
  const home = homedir()
  if (home && (trimmed === home || trimmed.startsWith(home + sep))) {
    return trimmed === home ? '~' : `~${trimmed.slice(home.length)}`
  }
  return trimmed
}

/** Extracts a concise, human-scannable target for exploration items. */
export function compactExplorationTarget(call: ToolCall, workspacePath?: string): string {
  if (call.name === 'run_command') {
    return oneLine(compactShellHeaderTarget(stringArg(call, 'command') ?? '').head, 56)
  }
  const raw = toolTarget(call, workspacePath)
  return compactPathMiddle(raw, 54)
}

/** Keeps collapsed shell execution headers to line 1 only (never flattening multiline heredocs onto row 1). */
export function compactShellHeaderTarget(rawCommand: string): { head: string; extraLines: number } {
  const trimmed = stripShellOuterWrapper(rawCommand)
  if (!trimmed) return { head: '', extraLines: 0 }
  const lines = trimmed.split('\n')
  const firstLine = lines[0]!.replace(/\s+/g, ' ').trim()
  return { head: firstLine, extraLines: Math.max(0, lines.length - 1) }
}

const PATH_TARGET_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'code_navigation',
  ...MUTATING_FILE_TOOLS,
])

function multiActionVerb(call: ToolCall): string | undefined {
  const action = stringArg(call, 'action')
  if (!action) return undefined
  const en = english()
  if (call.name === 'agent') {
    if (action === 'spawn') return en ? 'Spawn subagent' : '启动子代理'
    if (action === 'wait') return en ? 'Await subagents' : '等待子代理'
    if (action === 'message') return en ? 'Message subagent' : '追问子代理'
    if (action === 'read') return en ? 'Read subagent' : '读取子代理'
    if (action === 'close') return en ? 'Close subagent' : '关闭子代理'
    if (action === 'list') return en ? 'List subagents' : '列出子代理'
  } else if (call.name === 'tasks') {
    if (action === 'create') return en ? 'Create tasks' : '创建任务'
    if (action === 'update') return en ? 'Update task' : '更新任务'
    if (action === 'add_dependency' || action === 'remove_dependency') return en ? 'Task dependency' : '更新任务依赖'
    if (action === 'list') return en ? 'List tasks' : '列出任务'
  } else if (call.name === 'terminal') {
    if (action === 'read') return en ? 'Read terminal' : '读取终端'
    if (action === 'write') return en ? 'Write terminal' : '写入终端'
    if (action === 'kill') return en ? 'Kill terminal' : '终止终端'
    if (action === 'list') return en ? 'List terminals' : '列出终端'
  } else if (call.name === 'web') {
    if (action === 'search') return en ? 'Search web' : '搜索网页'
    if (action === 'fetch') return en ? 'Fetch page' : '抓取网页'
  } else if (call.name === 'memory') {
    if (action === 'remember') return en ? 'Save memory' : '记录记忆'
    if (action === 'forget') return en ? 'Forget memory' : '删除记忆'
    if (action === 'search_history') return en ? 'Search history' : '搜索历史会话'
    if (action === 'read_history') return en ? 'Read history' : '读取历史会话'
    if (action === 'list') return en ? 'List memories' : '列出记忆'
  }
  return undefined
}

export function toolTarget(call: ToolCall, workspacePath?: string): string {
  if (call.name === 'run_command') {
    return stringArg(call, 'command', 'display_title') ?? ''
  }
  if (call.name === 'read_tool_result') return stringArg(call, 'source_id') ?? ''
  if (call.name === 'agent') {
    const action = stringArg(call, 'action')
    if (action === 'list') return (english() ? VERBS_EN : VERBS).agent!
    if (action === 'spawn') {
      const name = stringArg(call, 'name')
      const role = stringArg(call, 'agent_type')
      const normalizedRole = role?.trim().toLowerCase()
      const showRole = Boolean(
        role
        && normalizedRole !== 'default'
        && normalizedRole !== 'general'
        && normalizedRole !== 'general-purpose'
        && normalizedRole !== 'general_assistant'
        && (!name || name.trim().toLowerCase() !== normalizedRole),
      )
      const identity = name && showRole ? `${name} (${role})` : (name ?? (showRole ? role : undefined))
      const objective = stringArg(call, 'objective')
      return [identity, objective].filter(Boolean).join(' · ')
    }
    if (action === 'wait') {
      const ids = stringArg(call, 'agent_ids', 'agent_id')
      if (ids) return ids
      return english() ? 'all active subagents' : '全部运行中子代理'
    }
    if (action === 'message') {
      return [stringArg(call, 'agent_id', 'name'), stringArg(call, 'message')].filter(Boolean).join(' · ')
    }
    if (action === 'read' || action === 'close') {
      return stringArg(call, 'agent_id', 'name') ?? ''
    }
    return [action, stringArg(call, 'name', 'agent_id', 'agent_ids', 'objective')].filter(Boolean).join(' · ')
  }
  if (['tasks', 'terminal', 'web', 'memory'].includes(call.name)) {
    const action = stringArg(call, 'action')
    if (action === 'list') return (english() ? VERBS_EN : VERBS)[call.name]!
    const target = stringArg(call, 'query', 'urls', 'text', 'terminal_id', 'task_id', 'id', 'conversation_id', 'message_id')
    const count = Array.isArray(call.arguments.tasks)
      ? (english() ? `${call.arguments.tasks.length} ${call.arguments.tasks.length === 1 ? 'item' : 'items'}` : `${call.arguments.tasks.length} 项`)
      : undefined
    if (multiActionVerb(call)) return target ?? count ?? ''
    return [action, target ?? count].filter(Boolean).join(' · ')
  }
  if (call.name === 'use_skill') return stringArg(call, 'skill') ?? ''
  const pathVal = stringArg(call, 'path')
  if (pathVal && PATH_TARGET_TOOLS.has(call.name)) {
    return compactPathMiddle(formatDisplayPath(pathVal, workspacePath), 64)
  }
  return stringArg(call, 'command', 'display_title', 'url', 'host', 'target', 'operation', 'format', 'path', 'pattern', 'query', 'urls', 'objective', 'name') ?? ''
}

export function toolTitle(call: ToolCall, workspacePath?: string): { verb: string; target: string } {
  const verb = multiActionVerb(call)
    ?? (english() ? VERBS_EN[call.name] : VERBS[call.name])
    ?? call.name.replace(/^mcp__/, '').replace(/__/g, ' · ')
  const target = toolTarget(call, workspacePath)
  return { verb, target: oneLine(target) }
}

function countLines(text: string): number {
  return text ? text.replace(/\n$/, '').split('\n').length : 0
}

export function toolResultFailed(result: ToolResult): boolean {
  if (result.isError) return true
  const data = result.data
  return data?.kind === 'command' && data.process?.state === 'exited' && typeof data.process.exitCode === 'number'
    && !(data.expectedExitCodes ?? [0]).includes(data.process.exitCode)
}

export function toolResultSummary(call: ToolCall, result: ToolResult): { text: string; tone: 'ok' | 'error' | 'muted' } {
  const data = result.data
  if (data?.kind === 'patch' && data.rolledBack) {
    return { text: english() ? 'Rolled back' : '已回滚', tone: 'error' }
  }
  if (result.isError) {
    const first = sanitizeTerminalText(result.output).split('\n').find(line => line.trim()) ?? (english() ? 'failed' : '失败')
    return { text: oneLine(first.replace(/^Error(?: \([^)]*\))?:\s*/, ''), 100), tone: 'error' }
  }
  const change = result.changeSummary
  if (change) {
    if (change.operation === 'delete') return { text: english() ? 'Deleted' : '已删除', tone: 'muted' }
    const plural = (count: number) => count === 1 ? 'line' : 'lines'
    const counts = english()
      ? [change.addedLines ? `Added ${change.addedLines} ${plural(change.addedLines)}` : '', change.removedLines ? `removed ${change.removedLines} ${plural(change.removedLines)}` : '']
      : [change.addedLines ? `新增 ${change.addedLines} 行` : '', change.removedLines ? `删除 ${change.removedLines} 行` : '']
    const baseText = counts.filter(Boolean).join(english() ? ', ' : '，') || (english() ? 'Updated' : '已修改')
    const afterBytes = typeof change.after === 'string' && change.after.length > 0 ? Buffer.byteLength(change.after, 'utf8') : 0
    return {
      text: afterBytes >= 1024 ? `${baseText} · ${formatByteSize(afterBytes)}` : baseText,
      tone: 'muted',
    }
  }
  if (data?.kind === 'command') {
    const process = data.process
    const exit = process?.state === 'exited' ? process.exitCode : undefined
    const lines = countLines(data.stdout) + countLines(data.stderr ?? '')
    const outBytes = Buffer.byteLength(data.stdout ?? '', 'utf8') + Buffer.byteLength(data.stderr ?? '', 'utf8')
    const exitText = process?.state === 'running' ? (english() ? 'process running' : '进程运行中')
      : process?.state === 'aborted' ? (english() ? 'process interrupted' : '进程已中断')
      : exit === undefined || exit === null ? '' : (english() ? `exit ${exit}` : `退出码 ${exit}`)
    const expected = data.expectedExitCodes ?? [0]
    return {
      text: [
        exitText,
        lines ? (english() ? `${lines} lines` : `${lines} 行输出`) : '',
        outBytes >= 1024 ? formatByteSize(outBytes) : '',
      ].filter(Boolean).join(' · '),
      tone: typeof exit === 'number' && !expected.includes(exit) ? 'error' : 'muted',
    }
  }
  const retrieval = result.retrieval
  if (call.name === 'read_file') {
    if (retrieval?.byteRange) {
      const bytes = retrieval.byteRange.endOffset - retrieval.byteRange.offset
      return { text: english() ? `Read ${formatByteSize(bytes)}` : `读取了 ${formatByteSize(bytes)}`, tone: 'muted' }
    }
    const ranges = retrieval?.resources.filter(resource => resource.line !== undefined && resource.endLine !== undefined)
    const lines = ranges?.length ? ranges.reduce((sum, resource) => sum + Math.max(0, resource.endLine! - resource.line! + 1), 0) : countLines(result.output)
    const qualifier = retrieval?.truncated ? (english() ? ' (partial)' : '（部分内容）') : ''
    const outBytes = result.output ? Buffer.byteLength(result.output, 'utf8') : 0
    const rangeTag = ranges?.length === 1 ? ` (L${ranges[0]!.line}–${ranges[0]!.endLine})` : ''
    const base = (english() ? `Read ${lines} lines` : `读取了 ${lines} 行`) + rangeTag + qualifier
    return { text: outBytes >= 1024 ? `${base} · ${formatByteSize(outBytes)}` : base, tone: 'muted' }
  }
  if (call.name === 'code_navigation') {
    const n = retrieval?.total ?? retrieval?.resources.length
    const plus = retrieval && !retrieval.totalIsExact ? '+' : ''
    if (n !== undefined) return { text: english() ? `${n}${plus} locations` : `${n}${plus} 处位置`, tone: 'muted' }
  }
  if (result.data?.kind === 'items') {
    const count = result.data.items.length
    return { text: english() ? `${count} ${count === 1 ? 'item' : 'items'}` : `${count} 项`, tone: 'muted' }
  }
  if (result.data?.kind === 'web_search') return { text: english() ? `Found ${result.data.response.results.length} sources` : `找到了 ${result.data.response.results.length} 个来源`, tone: 'muted' }
  if (call.name === 'agent') {
    const action = stringArg(call, 'action')
    if (action === 'spawn') {
      const worktree = /\[isolated Git worktree\]/i.test(result.output)
      return {
        text: worktree
          ? (english() ? 'running in worktree' : '隔离工作树运行中')
          : (english() ? 'running in background' : '后台运行中'),
        tone: 'muted',
      }
    }
    if (action === 'wait') {
      const timedOut = /\btimedOut=true\b/.test(result.output)
      const total = (result.output.match(/^- agentId:/gm) ?? []).length
      const completed = (result.output.match(/^\s+status:\s+completed\b/gm) ?? []).length
      const failed = (result.output.match(/^\s+status:\s+(?:failed|interrupted|stopped|orphaned)\b/gm) ?? []).length
      if (total === 0) {
        return { text: english() ? 'no matching subagents' : '无匹配子代理', tone: 'muted' }
      }
      if (timedOut) {
        return {
          text: english() ? `timeout (${completed}/${total} done)` : `等待超时（已完成 ${completed}/${total}）`,
          tone: 'muted',
        }
      }
      if (failed > 0) {
        return {
          text: english() ? `${completed}/${total} done, ${failed} failed` : `已完成 ${completed}/${total}（${failed} 个异常）`,
          tone: 'error',
        }
      }
      return {
        text: english() ? `${total} ${total === 1 ? 'subagent' : 'subagents'} completed` : `${total} 个子代理已完成`,
        tone: 'muted',
      }
    }
    if (action === 'list') {
      try {
        const parsed = JSON.parse(result.output)
        if (Array.isArray(parsed)) {
          return {
            text: english()
              ? `${parsed.length} ${parsed.length === 1 ? 'subagent' : 'subagents'}`
              : `${parsed.length} 个子代理`,
            tone: 'muted',
          }
        }
      } catch { /* fall through */ }
    }
    if (action === 'close') return { text: english() ? 'closed' : '已关闭', tone: 'muted' }
    if (action === 'message') return { text: english() ? 'sent' : '已发送', tone: 'muted' }
    if (action === 'read') return { text: english() ? 'loaded' : '已读取', tone: 'muted' }
  }
  return { text: oneLine(result.output.split('\n')[0] ?? '', 80), tone: 'muted' }
}

interface DiffWordSpan {
  readonly text: string
  readonly highlight: boolean
}

export interface DiffPreviewLine {
  readonly kind: DiffLine['kind'] | 'gap'
  readonly text: string
  readonly line?: number
  readonly spans?: readonly DiffWordSpan[]
}

/** Computes inline changed spans between a paired removal and addition when <= 55% changed. */
function pairWordDiff(oldText: string, newText: string): [readonly DiffWordSpan[], readonly DiffWordSpan[]] | null {
  if (!oldText || !newText || oldText === newText) return null
  let prefix = 0
  const minLen = Math.min(oldText.length, newText.length)
  while (prefix < minLen && oldText[prefix] === newText[prefix]) prefix++
  let suffix = 0
  while (
    suffix < oldText.length - prefix
    && suffix < newText.length - prefix
    && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) suffix++

  const total = Math.max(oldText.length, newText.length)
  const isAlphaNum = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9]/.test(ch)
  let snappedPrefix = prefix
  while (
    snappedPrefix > 0
    && isAlphaNum(oldText[snappedPrefix - 1])
    && (isAlphaNum(oldText[snappedPrefix]) || isAlphaNum(newText[snappedPrefix]))
  ) snappedPrefix--

  let snappedSuffix = suffix
  while (
    snappedSuffix > 0
    && isAlphaNum(oldText[oldText.length - snappedSuffix])
    && (isAlphaNum(oldText[oldText.length - snappedSuffix - 1]) || isAlphaNum(newText[newText.length - snappedSuffix - 1]))
  ) snappedSuffix--

  if (snappedPrefix + snappedSuffix > 0 && (total - (snappedPrefix + snappedSuffix)) / total <= 0.55) {
    prefix = snappedPrefix
    suffix = snappedSuffix
  }

  const unchanged = prefix + suffix
  if (unchanged === 0 || (total - unchanged) / total > 0.55) return null

  const build = (source: string): DiffWordSpan[] => {
    const midEnd = source.length - suffix
    const spans: DiffWordSpan[] = []
    if (prefix > 0) spans.push({ text: source.slice(0, prefix), highlight: false })
    if (midEnd > prefix) spans.push({ text: source.slice(prefix, midEnd), highlight: true })
    if (suffix > 0) spans.push({ text: source.slice(midEnd), highlight: false })
    return spans
  }
  return [build(oldText), build(newText)]
}

function annotateInlineSpans(lines: DiffPreviewLine[]): DiffPreviewLine[] {
  const result = [...lines]
  for (let index = 0; index < result.length - 1; index++) {
    const current = result[index]!, next = result[index + 1]!
    if (current.kind === 'remove' && next.kind === 'add' && result[index - 1]?.kind !== 'remove' && result[index + 2]?.kind !== 'add') {
      const paired = pairWordDiff(current.text, next.text)
      if (paired) {
        result[index] = { ...current, spans: paired[0] }
        result[index + 1] = { ...next, spans: paired[1] }
      }
    }
  }
  return result
}

/** Structured diff preview with 1-line hunk context and inline word-level change spans. */
export function diffPreview(before: string, after: string, maxLines = 10, contextLines = 1): DiffPreviewLine[] {
  if (!canComputeDiff(before, after)) return []
  const lines: DiffPreviewLine[] = []
  for (const hunk of computeHunks(before, after, contextLines)) {
    if (lines.length) lines.push({ kind: 'gap', text: '…' })
    for (const line of hunk.lines) {
      const number = line.kind === 'remove' ? line.oldLine : line.newLine ?? line.oldLine
      lines.push({ kind: line.kind, text: line.text, ...(number === undefined ? {} : { line: number }) })
      if (lines.length >= maxLines) return [...annotateInlineSpans(lines), { kind: 'gap', text: '…' }]
    }
  }
  return annotateInlineSpans(lines)
}

export function resultDiff(result: ToolResult, maxLines = 10): DiffPreviewLine[] {
  const change = result.changeSummary
  if (!change || result.isError) return []
  if (typeof change.before === 'string' && typeof change.after === 'string') return diffPreview(change.before, change.after, maxLines)
  if (change.preview) return change.preview.split('\n').slice(0, maxLines).map((text, idx) => ({ kind: 'add' as const, text, line: idx + 1 }))
  return []
}

export function proposedDiff(call: ToolCall | undefined): DiffPreviewLine[] {
  if (!call) return []
  const before = call.arguments.old_content
  const after = call.arguments.new_content
  if (typeof before === 'string' && typeof after === 'string') return diffPreview(before, after, 12, 1)
  const content = call.arguments.content
  if (typeof content === 'string') return content.split('\n').slice(0, 12).map((text, idx) => ({ kind: 'add' as const, text, line: idx + 1 }))
  const patch = call.arguments.patch
  if (typeof patch === 'string') {
    return patch.split('\n')
      .filter(line => (line.startsWith('+') || line.startsWith('-')) && !/^(?:\+\+\+|---)[ \t]/.test(line))
      .slice(0, 12)
      .map(line => ({ kind: line.startsWith('+') ? 'add' as const : 'remove' as const, text: line.slice(1) }))
  }
  return []
}

/* eslint-disable no-control-regex -- Strip terminal control sequences from untrusted text. */
export function sanitizeTerminalText(value: string): string {
  return value
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[P^_][\s\S]*?(?:\x1b\\|$)/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
}
/* eslint-enable no-control-regex */

export function toolOutput(call: ToolCall, result: ToolResult): { title: string; text: string } {
  const data = result.data
  if (data?.kind !== 'command') return { title: call.name, text: result.output }
  const parts: string[] = []
  const command = data.command ?? (typeof call.arguments.command === 'string' ? call.arguments.command : undefined)
  if (command) parts.push(`$ ${command}`)
  if (data.cwd) parts.push(`${english() ? 'Directory' : '目录'}: ${data.cwd}`)
  if (data.stdout) parts.push(`${english() ? 'stdout' : '标准输出'}:\n${data.stdout}`)
  if (data.stderr) parts.push(`${english() ? 'stderr' : '标准错误'}:\n${data.stderr}`)
  if (result.output && !data.stdout && !data.stderr) parts.push(result.output)
  else if (result.isError && result.output) {
    let explanation = result.output
    for (const captured of [data.stdout, data.stderr]) if (captured) explanation = explanation.split(captured).join('')
    explanation = explanation.replace(/^Error(?: \([^)]*\))?:\s*/, '').trim()
    if (explanation) parts.push(explanation)
  }
  return { title: call.name, text: parts.join('\n') }
}

export function isCompactRetrieval(call: ToolCall): boolean {
  return INLINE_METADATA_TOOLS.has(call.name)
}

/**
 * Concise, stutter-free single-line inline badge for collapsed tool headers
 * (e.g. `2 行`, `100+ 项`, `5 个文件`, `2 处匹配`), modelled on Claude Code & Codex CLI.
 */
export function toolInlineBadge(call: ToolCall, result: ToolResult): string {
  if (result.isError) return ''
  const retrieval = result.retrieval
  if (call.name === 'read_file' || call.name === 'read_tool_result') {
    if (retrieval?.byteRange) {
      const bytes = Math.max(0, retrieval.byteRange.endOffset - retrieval.byteRange.offset)
      return formatByteSize(bytes)
    }
    const ranges = retrieval?.resources.filter(r => r.line !== undefined && r.endLine !== undefined)
    const lines = ranges?.length
      ? ranges.reduce((sum, r) => sum + Math.max(0, r.endLine! - r.line! + 1), 0)
      : countLines(result.output)
    const explicitWindow = call.arguments.start_line !== undefined
      || call.arguments.end_line !== undefined
      || call.arguments.offset !== undefined
      || call.arguments.limit !== undefined
    const showRange = Boolean(ranges?.length === 1 && (ranges[0]!.line! > 1 || explicitWindow || retrieval?.truncated))
    const rangeTag = showRange ? ` (L${ranges![0]!.line}–${ranges![0]!.endLine})` : ''
    const partial = retrieval?.truncated ? (english() ? ' · partial' : ' · 部分') : ''
    const outBytes = result.output ? Buffer.byteLength(result.output, 'utf8') : 0
    const sizeSuffix = outBytes >= 4096 ? ` · ${formatByteSize(outBytes)}` : ''
    return (english() ? `${lines} ${lines === 1 ? 'line' : 'lines'}` : `${lines} 行`) + rangeTag + partial + sizeSuffix
  }
  if (call.name === 'run_command' && result.data?.kind === 'command') {
    const totalLines = countLines(result.data.stdout) + countLines(result.data.stderr ?? '')
    return totalLines > 0
      ? (english() ? `${totalLines} ${totalLines === 1 ? 'line' : 'lines'}` : `${totalLines} 行`)
      : ''
  }
  if (result.data?.kind === 'web_search') {
    const n = result.data.response.results.length
    return english() ? `${n} ${n === 1 ? 'source' : 'sources'}` : `${n} 个来源`
  }
  if (result.data?.kind === 'web_fetch') {
    const bytes = result.output ? Buffer.byteLength(result.output, 'utf8') : 0
    return bytes > 0 ? formatByteSize(bytes) : (english() ? 'done' : '完成')
  }
  const summary = toolResultSummary(call, result).text
  return oneLine(summary, 42)
}

function stripInternalShellReceipt(text: string): string {
  return text
    .replace(/^log:\s+.*runtime_shell_[^\s]+\.jsonl\s*$/gm, '')
    .replace(/^Process exited with code 0\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function toolEvidenceOutput(_call: ToolCall, result: ToolResult): string {
  const data = result.data
  if (data?.kind !== 'command') return result.output
  const parts: string[] = []
  const stdout = data.stdout ? data.stdout.replace(/\n$/, '') : ''
  const stderr = data.stderr ? data.stderr.replace(/\n$/, '') : ''
  if (stdout) parts.push(stdout)
  if (stderr) parts.push(stderr)
  const isFailure = result.isError || toolResultFailed(result)
  if (!stdout && !stderr && isFailure) {
    const cleaned = stripInternalShellReceipt(result.output || data.error || '')
    if (cleaned && cleaned !== 'No output') parts.push(cleaned)
  } else if (result.isError && result.output) {
    let explanation = result.output
    for (const captured of [data.stdout, data.stderr]) if (captured) explanation = explanation.split(captured).join('')
    explanation = stripInternalShellReceipt(explanation.replace(/^Error(?: \([^)]*\))?:\s*/, ''))
    if (explanation && explanation !== 'No output') parts.push(explanation)
  }
  return parts.join('\n')
}

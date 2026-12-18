import { readFileSync } from 'node:fs'
import chalk from 'chalk'
import type { ReasoningEffort } from '@kailoongos/contracts/agentTypes'
import type { HostStatus, MemoryFile, McpServerStatus, ProjectMcpTrust } from '../host/terminalHost.js'
import { getLocale } from '../i18n.js'
import { displayWidth } from '../terminal/index.js'
import { formatByteSize } from './format.js'
import { formatTokenCount } from './motion.js'
import { glyphs, theme } from './theme.js'
import type { TranscriptState } from './transcript.js'

function padRightDisplay(text: string, width: number): string {
  const pad = Math.max(0, width - displayWidth(text))
  return text + ' '.repeat(pad)
}

function padLeftDisplay(text: string, width: number): string {
  const pad = Math.max(0, width - displayWidth(text))
  return ' '.repeat(pad) + text
}

let cachedPackageVersion: string | undefined

function readPackageVersion(): string {
  if (cachedPackageVersion !== undefined) return cachedPackageVersion
  for (const rel of ['../../package.json', '../package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        name?: string
        version?: string
      }
      if (parsed.version && (!parsed.name || parsed.name === 'kailoong-harness')) {
        cachedPackageVersion = parsed.version
        return cachedPackageVersion
      }
    } catch {
      // Try next candidate relative path (source vs bundled dist layout).
    }
  }
  cachedPackageVersion = 'unknown'
  return cachedPackageVersion
}

export interface DetailedTokenUsage {
  readonly input: number
  readonly output: number
  readonly cached: number
  readonly reasoning: number
  readonly cacheHitRate: number
  readonly turns: number
}

interface ContextVisualInput {
  readonly status: HostStatus
  readonly usage: { input: number; output: number }
  readonly detailedUsage?: DetailedTokenUsage
  readonly memoryFiles: readonly MemoryFile[]
  readonly transcript: TranscriptState
  readonly compactedSegments: number
  readonly width: number
}

/**
 * Renders a visual Context Window Matrix modelled on Claude Code `/context` (`ctx_viz`):
 * displays real reported context window occupancy & `detailedUsage` token totals,
 * with an explicitly labelled approximate character-ratio split across categories.
 */
export function renderContextVisualization(input: ContextVisualInput): string {
  const zh = getLocale() === 'zh-CN'
  const { status, usage, detailedUsage, memoryFiles, transcript, compactedSegments } = input
  const windowTokens = Math.max(0, status.contextWindow)
  const usedTotal = Math.max(0, status.contextTokens)

  // Measure actual loaded character/byte sizes to compute honest proportional weights.
  const memoryBytes = memoryFiles.reduce((sum, item) => sum + Math.max(0, item.sizeBytes ?? 0), 0)
  let proseChars = 0
  let toolChars = 0
  for (const block of transcript.blocks) {
    if (block.kind === 'user' || block.kind === 'assistant' || block.kind === 'thinking') {
      proseChars += block.text.length
    } else if (block.kind === 'tool') {
      toolChars += JSON.stringify(block.call.arguments).length + (block.result?.output.length ?? 0)
    }
  }
  const totalMeasuredChars = memoryBytes + proseChars + toolChars
  const hasEstimatedSplit = usedTotal > 0 && totalMeasuredChars > 0

  let sysTokens = 0
  let chatTokens = 0
  let toolTokens = 0
  if (hasEstimatedSplit) {
    sysTokens = memoryBytes > 0 ? Math.round(usedTotal * (memoryBytes / totalMeasuredChars)) : 0
    toolTokens = toolChars > 0 ? Math.round(usedTotal * (toolChars / totalMeasuredChars)) : 0
    chatTokens = proseChars > 0 ? Math.max(0, usedTotal - sysTokens - toolTokens) : 0
    const remainder = usedTotal - (sysTokens + chatTokens + toolTokens)
    if (remainder !== 0) {
      if (proseChars > 0) chatTokens = Math.max(0, chatTokens + remainder)
      else if (toolChars > 0) toolTokens = Math.max(0, toolTokens + remainder)
      else sysTokens = Math.max(0, sysTokens + remainder)
    }
  } else if (usedTotal > 0) {
    sysTokens = usedTotal
  }

  const freeTokens = windowTokens > 0 ? Math.max(0, windowTokens - usedTotal) : 0
  const percent = windowTokens > 0 ? Math.min(100, Math.round((usedTotal / windowTokens) * 100)) : 0

  const barWidth = Math.max(24, Math.min(54, Math.floor((input.width - 8) * 0.72)))
  const denom = Math.max(1, windowTokens || usedTotal || 1)
  let sysCells = sysTokens > 0 ? Math.max(1, Math.round((sysTokens / denom) * barWidth)) : 0
  let chatCells = chatTokens > 0 ? Math.max(1, Math.round((chatTokens / denom) * barWidth)) : 0
  let toolCells = toolTokens > 0 ? Math.max(1, Math.round((toolTokens / denom) * barWidth)) : 0
  while (sysCells + chatCells + toolCells > barWidth) {
    if (chatCells >= toolCells && chatCells >= sysCells && chatCells > 0) chatCells--
    else if (toolCells >= sysCells && toolCells > 0) toolCells--
    else if (sysCells > 0) sysCells--
    else break
  }
  const freeCells = Math.max(0, barWidth - sysCells - chatCells - toolCells)

  const bar = [
    theme.focus('█'.repeat(sysCells)),
    theme.brand('█'.repeat(chatCells)),
    theme.ok('█'.repeat(toolCells)),
    theme.muted('░'.repeat(freeCells)),
  ].join('')

  const pctPaint = percent >= 90 ? theme.error : percent >= 75 ? theme.warning : theme.ok
  const windowDesc = windowTokens > 0
    ? `${theme.heading(formatTokenCount(usedTotal))} ${theme.muted('/')} ${formatTokenCount(windowTokens)} tokens  ${pctPaint(`${percent}%`)}`
    : `${theme.heading(formatTokenCount(usedTotal))} tokens`

  const pct = (part: number) => (windowTokens > 0 ? `${((part / windowTokens) * 100).toFixed(1)}%` : '—')
  const fmtPart = (part: number) => {
    const formatted = formatTokenCount(part)
    return hasEstimatedSplit && part > 0 ? `~${formatted}` : formatted
  }
  const labelCol = zh ? 16 : 20
  const metricRow = (dot: string, label: string, value: string, share: string) =>
    `${dot} ${padRightDisplay(label, labelCol)} ${padLeftDisplay(value, 9)}   ${theme.muted(padLeftDisplay(share, 6))}`

  const totalInput = detailedUsage ? detailedUsage.input : usage.input
  const totalOutput = detailedUsage ? detailedUsage.output : usage.output
  const hitPct = detailedUsage && detailedUsage.cached > 0 ? Math.round(detailedUsage.cacheHitRate) : 0
  const hitPaint = hitPct >= 50 ? theme.ok : hitPct > 0 ? theme.focus : theme.muted
  const rule = theme.muted('─'.repeat(Math.min(54, Math.max(24, input.width - 6))))

  const rows = [
    `${theme.heading(status.model || (zh ? '未配置模型' : 'unconfigured'))}  ${theme.muted('·')}  ${windowDesc}`,
    '',
    bar,
    '',
    theme.muted(zh ? '当前窗口构成' : 'Current Window Breakdown'),
    metricRow(theme.focus('●'), zh ? '系统与项目规则' : 'System & Memory', fmtPart(sysTokens), pct(sysTokens)),
    metricRow(theme.brand('●'), zh ? '对话与思考历史' : 'Messages & Thought', fmtPart(chatTokens), pct(chatTokens)),
    metricRow(theme.ok('●'), zh ? '工具调用与输出' : 'Tool Calls & Output', fmtPart(toolTokens), pct(toolTokens)),
    ...(windowTokens > 0
      ? [metricRow(theme.muted('○'), zh ? '剩余可用窗口' : 'Free Capacity', formatTokenCount(freeTokens), pct(freeTokens))]
      : []),
    ...(hasEstimatedSplit
      ? [
          '',
          theme.muted(
            zh
              ? `注：分类按已加载字符比例估算（对话 ${proseChars.toLocaleString()} · 工具 ${toolChars.toLocaleString()} 字符）`
              : `Note: category split estimated by loaded chars (${proseChars.toLocaleString()} prose · ${toolChars.toLocaleString()} tool)`,
          ),
        ]
      : []),
    '',
    rule,
    theme.muted(zh ? '累计会话用量（多轮合计）' : 'Cumulative Session Usage'),
    `${padRightDisplay(theme.muted(zh ? '累计输入' : 'Total input'), 14)} ${theme.heading(totalInput.toLocaleString())} tokens`,
    `${padRightDisplay(theme.muted(zh ? '累计输出' : 'Total output'), 14)} ${theme.heading(totalOutput.toLocaleString())} tokens`,
    ...(detailedUsage && detailedUsage.cached > 0
      ? [`${padRightDisplay(theme.muted(zh ? '缓存命中' : 'Prompt cache'), 14)} ${detailedUsage.cached.toLocaleString()} tokens  ${hitPaint(`(${hitPct}%)`)}`]
      : []),
    ...(detailedUsage && detailedUsage.reasoning > 0
      ? [`${padRightDisplay(theme.muted(zh ? '推理消耗' : 'Reasoning'), 14)} ${detailedUsage.reasoning.toLocaleString()} tokens`]
      : []),
    ...(detailedUsage && detailedUsage.turns > 0
      ? [`${padRightDisplay(theme.muted(zh ? '模型调用' : 'Model turns'), 14)} ${detailedUsage.turns}`]
      : []),
    ...(compactedSegments > 0
      ? [`${padRightDisplay(theme.muted(zh ? '上下文压缩' : 'Compacted'), 14)} ${zh ? `${compactedSegments} 段` : `${compactedSegments} segment(s)`}`]
      : []),
  ]

  return rows.join('\n')
}

export interface CostReportInput {
  readonly status: HostStatus
  readonly usage: { input: number; output: number }
  readonly detailedUsage?: DetailedTokenUsage
  readonly userTurns: number
  readonly toolCalls: number
  readonly sizeBytes: number
}

/** Renders a clean aligned `/cost` session usage & token report. */
export function renderCostReport(input: CostReportInput): string {
  const zh = getLocale() === 'zh-CN'
  const { status, usage, detailedUsage, userTurns, toolCalls, sizeBytes } = input
  const totalInput = detailedUsage ? detailedUsage.input : usage.input
  const totalOutput = detailedUsage ? detailedUsage.output : usage.output
  const pct = status.contextWindow > 0 && status.contextTokens > 0
    ? Math.min(100, Math.round((status.contextTokens / status.contextWindow) * 100))
    : 0
  const contextText = status.contextWindow > 0
    ? `${status.contextTokens.toLocaleString()} / ${status.contextWindow.toLocaleString()} tokens (${pct}%)`
    : '—'
  const modelLabel = status.provider ? `${status.provider} / ${status.model}` : status.model
  const labelW = zh ? 14 : 16
  const kv = (label: string, value: string) => `${padRightDisplay(theme.muted(label), labelW)} ${value}`

  const lines = [
    kv(zh ? '当前模型' : 'Model', theme.heading(modelLabel || '—')),
    kv(zh ? '当前窗口' : 'Context', contextText),
    '',
    kv(zh ? '累计输入' : 'Input', `${theme.heading(totalInput.toLocaleString())} tokens`),
    kv(zh ? '累计输出' : 'Output', `${theme.heading(totalOutput.toLocaleString())} tokens`),
  ]
  if (detailedUsage && detailedUsage.cached > 0) {
    const hitPct = Math.round(detailedUsage.cacheHitRate)
    const hitPaint = hitPct >= 50 ? theme.ok : theme.focus
    lines.push(kv(zh ? '缓存命中' : 'Cached', `${detailedUsage.cached.toLocaleString()} tokens  ${hitPaint(`(${hitPct}%)`)}`))
  }
  if (detailedUsage && detailedUsage.reasoning > 0) {
    lines.push(kv(zh ? '推理消耗' : 'Reasoning', `${detailedUsage.reasoning.toLocaleString()} tokens`))
  }
  lines.push(
    '',
    kv(
      zh ? '会话统计' : 'Session',
      zh
        ? `${userTurns} 轮提问 · ${toolCalls} 次工具${sizeBytes > 0 ? ` · 存储 ${formatByteSize(sizeBytes)}` : ''}`
        : `${userTurns} turn(s) · ${toolCalls} tool call(s)${sizeBytes > 0 ? ` · ${formatByteSize(sizeBytes)} on disk` : ''}`,
    ),
  )
  return lines.join('\n')
}

export const EFFORT_CHOICES: ReadonlyArray<{
  value: ReasoningEffort | 'off'
  glyph: string
  labelZh: string
  labelEn: string
  descZh: string
  descEn: string
}> = [
  { value: 'off', glyph: '○', labelZh: '关闭推理 (off)', labelEn: 'Off', descZh: '最快响应，关闭扩展思考链', descEn: 'Fastest replies, extended thinking disabled' },
  { value: 'low', glyph: '◔', labelZh: '低强度 (low)', labelEn: 'Low', descZh: '轻量思考，适合快速问答与小改动', descEn: 'Light reasoning for quick edits & questions' },
  { value: 'medium', glyph: '◐', labelZh: '标准强度 (medium)', labelEn: 'Medium', descZh: '速度与深度均衡的日常默认档位', descEn: 'Balanced speed and depth for daily coding' },
  { value: 'high', glyph: '●', labelZh: '高强度 (high)', labelEn: 'High', descZh: '深度推理，适合多文件重构与复杂排障', descEn: 'Deep reasoning for multi-file refactors & bugs' },
  { value: 'max', glyph: '◉', labelZh: '极限强度 (max)', labelEn: 'Max', descZh: '最大化思考预算，适合架构设计与疑难攻坚', descEn: 'Maximum thinking budget for hard architecture' },
]

export function parseEffortArg(raw: string): (ReasoningEffort | 'off') | null {
  const norm = raw.trim().toLowerCase()
  if (norm === 'off' || norm === 'none' || norm === 'disable' || norm === '0') return 'off'
  if (norm === 'minimal' || norm === 'low' || norm === 'medium' || norm === 'high' || norm === 'xhigh' || norm === 'max') {
    return norm
  }
  return null
}

interface DoctorDiagnosticInput {
  readonly version?: string
  readonly workspacePath: string
  readonly status: HostStatus
  readonly baseUrl: string
  readonly configured: boolean
  readonly memoryFiles: readonly MemoryFile[]
  readonly skillsCount: number
  readonly mcpServers: readonly McpServerStatus[]
  readonly projectMcp: ProjectMcpTrust
  readonly columns: number
  readonly rows: number
  readonly reducedMotion: boolean
  readonly vimMode: boolean
}

/** Renders a structured `/doctor` (`/status`) environment & runtime health report. */
export function renderDoctorReport(input: DoctorDiagnosticInput): string {
  const zh = getLocale() === 'zh-CN'
  const ok = theme.ok(glyphs.tick)
  const warn = theme.warning(glyphs.warn)
  const err = theme.error(glyphs.cross)

  let hostLabel = '—'
  if (input.baseUrl) {
    try { hostLabel = new URL(input.baseUrl).host } catch { hostLabel = input.baseUrl }
  }

  const colorTier = chalk.level >= 3
    ? (process.env.TERM_PROGRAM === 'Apple_Terminal' ? 'ANSI-256 (Apple_Terminal safe)' : '24-bit Truecolor')
    : chalk.level === 2
      ? 'ANSI-256'
      : chalk.level === 1
        ? 'ANSI-16'
        : 'Monochrome'

  const reasoningText = !input.status.reasoning || input.status.reasoning.enabled === false || input.status.reasoning.effort === 'none'
    ? (zh ? '关闭' : 'off')
    : (input.status.reasoning.effort ?? (zh ? '已开启' : 'enabled'))

  const gitInfo = input.status.git.enabled && input.status.git.snapshot?.branch
    ? `${input.status.git.snapshot.branch}${input.status.git.snapshot.clean ? (zh ? '（干净）' : ' (clean)') : (zh ? '（有未提交改动）' : ' (dirty)')}`
    : (zh ? '非 Git 仓库' : 'not a git repository')

  const connectedMcp = input.mcpServers.filter(s => s.status === 'connected').length
  const errorMcp = input.mcpServers.filter(s => s.status === 'error').length
  const mcpIcon = errorMcp > 0 ? err : input.projectMcp.untrusted.length > 0 ? warn : ok
  const mcpDesc = zh
    ? `已连接 ${connectedMcp}/${input.mcpServers.length} 个服务${input.projectMcp.untrusted.length ? ` · ${input.projectMcp.untrusted.length} 个待信任` : ''}`
    : `${connectedMcp}/${input.mcpServers.length} connected${input.projectMcp.untrusted.length ? ` · ${input.projectMcp.untrusted.length} untrusted` : ''}`

  const labelCol = zh ? 12 : 17
  const row = (icon: string, label: string, detail: string) =>
    `${icon} ${padRightDisplay(theme.heading(label), labelCol)}  ${detail}`

  const lines = [
    row(input.configured ? ok : warn, zh ? '模型与服务' : 'Model & Service', `${input.status.model || '—'} · ${hostLabel} · ctx ${input.status.contextWindow ? formatTokenCount(input.status.contextWindow) : '—'} · ${zh ? '推理' : 'effort'} ${reasoningText}`),
    row(ok, zh ? '工作区环境' : 'Workspace & Git', `${input.workspacePath} · ${gitInfo}`),
    row(ok, zh ? '指令与技能' : 'Memory & Skills', zh ? `${input.memoryFiles.length} 组项目说明 · ${input.skillsCount} 个技能命令` : `${input.memoryFiles.length} memory group(s) · ${input.skillsCount} skill(s)`),
    row(mcpIcon, zh ? 'MCP 扩展服务' : 'MCP Servers', mcpDesc),
    row(ok, zh ? '终端渲染层' : 'Terminal Engine', `KaiLoong Harness ${input.version ?? readPackageVersion()} · ${input.columns}×${input.rows} · ${colorTier} · ${input.reducedMotion ? (zh ? '减少动效' : 'reduced motion') : '20fps glimmer'}${input.vimMode ? ' · vim' : ''}`),
  ]
  return lines.join('\n')
}

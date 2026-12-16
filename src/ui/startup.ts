import { homedir } from 'node:os'
import type { HostStatus } from '../host/terminalHost'
import { t } from '../i18n'
import { displayWidth, middleTruncate, truncateAnsi } from '../terminal/index.js'
import { KAILOONG_MARK_COMPACT, KAILOONG_MARK_TIGHT, KAILOONG_MARK_WIDE, paintBrandMark } from './brandMark.js'
import { glyphs, theme } from './theme.js'
import { sanitizeTerminalText } from './toolPresentation.js'

const plain = (value: string) => sanitizeTerminalText(value).replace(/[\r\n\t]+/g, ' ')

const PROVIDERS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  glm: 'GLM',
  openrouter: 'OpenRouter',
}

/** Abbreviates only the exact home directory prefix and middle-truncates long paths. */
export function workspaceLabel(path: string, width: number, home = homedir()): string {
  const normalized = plain(path).replaceAll('\\', '/')
  const root = home.replaceAll('\\', '/').replace(/\/$/, '')
  const value = normalized === root ? '~' : normalized.startsWith(`${root}/`) ? `~${normalized.slice(root.length)}` : normalized
  return middleTruncate(value, width)
}

function accessLabel(profile: HostStatus['capabilityProfile']): string {
  return t(profile === 'read-only' ? 'identity.access.readOnly' : profile === 'workspace-write' ? 'identity.access.workspace' : 'identity.access.full')
}

export function permissionBadge(status: Pick<HostStatus, 'approvalPolicy' | 'capabilityProfile'>, compact = false): string {
  const policy = status.approvalPolicy
  const text = t(policy === 'full' ? 'identity.approval.full' : policy === 'agent' ? 'identity.approval.agent' : 'identity.approval.ask')
  const paint = policy === 'full' ? theme.warning : policy === 'agent' ? theme.agent : theme.ok
  const icon = policy === 'full' ? '!' : policy === 'agent' ? '◇' : '✓'
  const label = paint(`${icon} ${text}`)
  if (compact) return label
  return `${label}${theme.muted(` · ${accessLabel(status.capabilityProfile)}`)}`
}

export function reasoningLabel(status: Pick<HostStatus, 'reasoning'>): string {
  const reasoning = status.reasoning
  if (!reasoning) return ''
  if (reasoning.enabled === false || reasoning.effort === 'none') return t('identity.reasoning.off')
  if (reasoning.effort) {
    const levels = {
      minimal: 'identity.effort.minimal',
      low: 'identity.effort.low',
      medium: 'identity.effort.medium',
      high: 'identity.effort.high',
      xhigh: 'identity.effort.xhigh',
      max: 'identity.effort.max',
    } as const
    const dot = glyphs.effort[reasoning.effort]
    return `${dot} ${t('identity.reasoning.effort', { effort: t(levels[reasoning.effort]) })}`
  }
  return reasoning.enabled ? t('identity.reasoning.on') : ''
}

export interface StartupHeaderOptions {
  width: number
  maxRows: number
  version?: string
  workspacePath: string
  status: HostStatus
}

/** Keep session details aligned beside the mark, or use the full width below 44 columns. */
export function startupHeader({ width, maxRows, version, workspacePath, status }: StartupHeaderOptions): string[] {
  if (maxRows < 3 || width < 20) return []

  const title = theme.heading('KaiLoong Harness') + (version ? theme.muted(` v${plain(version)}`) : '')
  const providerName = PROVIDERS[status.provider] ?? (status.provider === 'custom' ? t('identity.provider.custom') : plain(status.provider))
  const providerPart = providerName ? `${providerName} · API` : 'API'
  const reasoning = reasoningLabel(status)
  const modelRaw = plain(status.model || t('status.noModel'))
  const gitBranch = status.git.enabled && status.git.snapshot?.branch
    ? `${plain(status.git.snapshot.branch)}${status.git.snapshot.clean ? '' : '*'}`
    : ''

  const mark = width >= 54 && maxRows >= 4
    ? KAILOONG_MARK_WIDE
    : width >= 50 && maxRows >= 3
      ? KAILOONG_MARK_COMPACT
      : width >= 44 && maxRows >= 3
        ? KAILOONG_MARK_TIGHT
        : null
  const markPrefixWidth = mark ? mark.width + 2 : 0
  const infoWidth = Math.max(12, width - markPrefixWidth)

  const reasoningPart = reasoning ? ` · ${theme.brand(reasoning)}` : ''
  const providerSuffix = theme.muted(` · ${providerPart}`)
  const fullModelLine = `${modelRaw}${reasoningPart}${providerSuffix}`
  const compactModelLine = displayWidth(fullModelLine) <= infoWidth
    ? fullModelLine
    : reasoning
      ? truncateAnsi(modelRaw, Math.max(6, infoWidth - displayWidth(reasoningPart) - 1), '…') + reasoningPart
      : truncateAnsi(modelRaw, Math.max(6, infoWidth - displayWidth(providerSuffix)), '…') + providerSuffix

  const permissions = permissionBadge(status)
  const branchPrefix = gitBranch ? theme.muted(` · ${gitBranch}`) : ''
  const cwdBudgetWithPerms = infoWidth - displayWidth(permissions) - displayWidth(branchPrefix) - 3

  let infoLines: string[]
  if (cwdBudgetWithPerms >= 14 && maxRows === 3) {
    const cwdText = theme.muted(workspaceLabel(workspacePath, cwdBudgetWithPerms)) + branchPrefix
    infoLines = [
      truncateAnsi(title, infoWidth, '…'),
      truncateAnsi(compactModelLine, infoWidth, '…'),
      truncateAnsi(`${cwdText}${theme.muted(' · ')}${permissions}`, infoWidth, '…'),
    ]
  } else {
    const cwdText = theme.muted(workspaceLabel(workspacePath, Math.max(8, infoWidth - displayWidth(branchPrefix)))) + branchPrefix
    const permRows = displayWidth(permissions) <= infoWidth
      ? [permissions]
      : [permissionBadge(status, true), theme.muted(accessLabel(status.capabilityProfile))]
    const candidate = [
      truncateAnsi(title, infoWidth, '…'),
      truncateAnsi(compactModelLine, infoWidth, '…'),
      truncateAnsi(cwdText, infoWidth, '…'),
      ...permRows.map(line => truncateAnsi(line, infoWidth, '…')),
    ]
    infoLines = candidate.slice(0, maxRows)
  }

  if (!mark) return infoLines

  const paintedMark = paintBrandMark(mark)
  const totalRows = Math.min(maxRows, Math.max(infoLines.length, paintedMark.length))
  const textOffset = totalRows > infoLines.length ? Math.floor((totalRows - infoLines.length) / 2) : 0
  const blankArt = ' '.repeat(mark.width)
  const rows: string[] = []
  for (let index = 0; index < totalRows; index++) {
    const art = paintedMark[index] ?? blankArt
    const infoIndex = index - textOffset
    const info = infoIndex >= 0 && infoIndex < infoLines.length ? infoLines[infoIndex]! : ''
    rows.push(info ? `${art}  ${info}` : art)
  }
  return rows
}

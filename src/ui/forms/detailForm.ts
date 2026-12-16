import { getLocale } from '../../i18n'
import { stripAnsi, wrapAnsi } from '../../terminal/index.js'
import type { EditorState } from '../editorModel.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { theme } from '../theme.js'
import { clip, type FormCallbacks, type NativeForm } from './formPrimitives.js'

/**
 * Full-panel read-only inspection overlay for `/context`, `/cost`, `/doctor`,
 * `/memory`, `/mcp`, `/hooks`, `/sandbox`, `/todos`, and `/help`.
 * Keeps diagnostic output out of the main conversation transcript and exits cleanly on Esc / q / Enter.
 */
export class DetailForm implements NativeForm {
  readonly kind = 'detail' as const
  editor: EditorState | null = null
  readonly masked = false
  readonly editorLabel = ''
  private scrollOffset = 0
  private lastBodyHeight = 16
  private lastTotalLines = 0
  private disposed = false

  constructor(
    private readonly title: string,
    private readonly body: string,
    private readonly callbacks: FormCallbacks,
  ) {}

  get footerHint(): string {
    const zh = getLocale() === 'zh-CN'
    if (this.lastTotalLines > this.lastBodyHeight) {
      return zh
        ? 'Esc / q 关闭 · ↑↓ / PgUp PgDn 滚动 · c 复制'
        : 'Esc / q close · ↑↓ / PgUp PgDn scroll · c copy'
    }
    return zh ? 'Esc / q 关闭 · c 复制' : 'Esc / q close · c copy'
  }

  private wrappedBodyLines(width: number): string[] {
    const innerWidth = Math.max(12, width - 2)
    const rawLines = this.body.replace(/\r\n?/g, '\n').split('\n')
    const out: string[] = []
    for (const raw of rawLines) {
      if (!raw.length) {
        out.push('')
        continue
      }
      const wrapped = wrapAnsi(raw, innerWidth)
      for (const line of wrapped) out.push(`  ${line}`)
    }
    return out
  }

  rows(width: number, height: number): string[] {
    const measure = Math.max(16, width)
    const bodyLines = this.wrappedBodyLines(measure)
    this.lastTotalLines = bodyLines.length

    // Reserve 2 rows for header + rule when height permits
    const headerRows = height >= 5 ? 2 : height >= 3 ? 1 : 0
    const bodyBudget = Math.max(1, height - headerRows)
    this.lastBodyHeight = bodyBudget

    const maxScroll = Math.max(0, bodyLines.length - bodyBudget)
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll))

    const visible = bodyLines.slice(this.scrollOffset, this.scrollOffset + bodyBudget)
    const zh = getLocale() === 'zh-CN'
    const rightMeta = bodyLines.length > bodyBudget
      ? theme.muted(`${this.scrollOffset + 1}–${Math.min(bodyLines.length, this.scrollOffset + bodyBudget)} / ${bodyLines.length}`)
      : theme.muted(zh ? 'Esc 返回对话' : 'Esc to return')

    const header: string[] = []
    if (headerRows >= 1) {
      header.push(pairedLine(theme.focusBold(`◈ ${this.title}`), rightMeta, measure))
    }
    if (headerRows >= 2) {
      header.push(theme.muted('─'.repeat(Math.min(measure, 96))))
    }

    return clip([...header, ...visible], width)
  }

  handle(key: InputKey): void {
    if (this.disposed || key.paste) return
    const maxScroll = Math.max(0, this.lastTotalLines - this.lastBodyHeight)
    if (key.name === 'escape' || key.name === 'enter') {
      this.callbacks.onClose()
      return
    }
    if (!key.ctrl && !key.alt && key.name === 'text') {
      const ch = (key.text ?? '').toLowerCase()
      if (ch === 'q') {
        this.callbacks.onClose()
        return
      }
      if (ch === 'c') {
        const plainText = `${this.title}\n\n${stripAnsi(this.body)}`
        this.callbacks.onCopy?.(plainText)
        return
      }
      if (ch === 'j') {
        if (this.scrollOffset < maxScroll) { this.scrollOffset += 1; this.callbacks.onChange() }
        return
      }
      if (ch === 'k') {
        if (this.scrollOffset > 0) { this.scrollOffset -= 1; this.callbacks.onChange() }
        return
      }
    }
    if (key.name === 'down' || key.name === 'wheeldown') {
      const step = key.name === 'wheeldown' ? 3 : 1
      const next = Math.min(maxScroll, this.scrollOffset + step)
      if (next !== this.scrollOffset) { this.scrollOffset = next; this.callbacks.onChange() }
    } else if (key.name === 'up' || key.name === 'wheelup') {
      const step = key.name === 'wheelup' ? 3 : 1
      const next = Math.max(0, this.scrollOffset - step)
      if (next !== this.scrollOffset) { this.scrollOffset = next; this.callbacks.onChange() }
    } else if (key.name === 'pagedown') {
      const next = Math.min(maxScroll, this.scrollOffset + Math.max(1, this.lastBodyHeight - 2))
      if (next !== this.scrollOffset) { this.scrollOffset = next; this.callbacks.onChange() }
    } else if (key.name === 'pageup') {
      const next = Math.max(0, this.scrollOffset - Math.max(1, this.lastBodyHeight - 2))
      if (next !== this.scrollOffset) { this.scrollOffset = next; this.callbacks.onChange() }
    } else if (key.name === 'home') {
      if (this.scrollOffset !== 0) { this.scrollOffset = 0; this.callbacks.onChange() }
    } else if (key.name === 'end') {
      if (this.scrollOffset !== maxScroll) { this.scrollOffset = maxScroll; this.callbacks.onChange() }
    }
  }

  dispose(): void {
    this.disposed = true
  }
}

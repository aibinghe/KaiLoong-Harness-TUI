import { effectiveColorLevel, theme } from './theme.js'

export interface BrandMark {
  readonly width: number
  readonly height: number
  readonly rows: readonly string[]
}

export type BrandMarkVariant = 'wide' | 'compact' | 'tight'

// The diagonal advances by half a cell. The cursor sits below the K's lower arm.
export const KAILOONG_MARK_WIDE: BrandMark = Object.freeze({
  width: 11,
  height: 4,
  rows: Object.freeze([
    '██   ▄███  ',
    '██ ▄███    ',
    '██████     ',
    '██   ███ ▂▂',
  ]),
})

export const KAILOONG_MARK_COMPACT: BrandMark = Object.freeze({
  width: 9,
  height: 3,
  rows: Object.freeze([
    '██  ██   ',
    '█████    ',
    '██  ██ ▂▂',
  ]),
})

export const KAILOONG_MARK_TIGHT: BrandMark = Object.freeze({
  width: 6,
  height: 3,
  rows: Object.freeze([
    '█  █  ',
    '███   ',
    '█  █ ▂',
  ]),
})

export interface BrandMarkOptions {
  variant?: BrandMarkVariant
  maxColumns?: number
  maxRows?: number
}

const MARKS: Readonly<Record<BrandMarkVariant, BrandMark>> = Object.freeze({
  wide: KAILOONG_MARK_WIDE,
  compact: KAILOONG_MARK_COMPACT,
  tight: KAILOONG_MARK_TIGHT,
})

const EMPTY: readonly string[] = Object.freeze([])

export function brandMark(options: BrandMarkOptions = {}): readonly string[] {
  const mark = MARKS[options.variant ?? 'compact']
  const columns = options.maxColumns ?? Infinity
  const rows = options.maxRows ?? Infinity
  if (Number.isNaN(columns) || Number.isNaN(rows) || columns < mark.width || rows < mark.height) return EMPTY
  return mark.rows
}

export function paintBrandMark(mark: BrandMark): string[] {
  // Terminal.app leaves gaps between full blocks. Reverse video fills the line
  // spacing too. Keep actual glyphs when ANSI is disabled.
  const fillCells = process.env.TERM_PROGRAM === 'Apple_Terminal' && effectiveColorLevel() > 0
  return mark.rows.map(row => row.replace(/█+|▄+|▂+/gu, run => {
    if (run[0] === '▂') return theme.brand(run)
    if (fillCells && run[0] === '█') return theme.inverse(' '.repeat(run.length))
    return theme.heading(run)
  }))
}

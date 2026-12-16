import chalk from 'chalk'
import stripAnsi from 'strip-ansi'
import { describe, expect, it, vi } from 'vitest'
import { displayWidth } from '../terminal/index.js'
import {
  brandMark,
  KAILOONG_MARK_COMPACT,
  KAILOONG_MARK_TIGHT,
  KAILOONG_MARK_WIDE,
  paintBrandMark,
  type BrandMarkVariant,
} from './brandMark.js'

const variants = [
  ['wide', KAILOONG_MARK_WIDE],
  ['compact', KAILOONG_MARK_COMPACT],
  ['tight', KAILOONG_MARK_TIGHT],
] as const

describe('KaiLoong Harness K_ monogram', () => {
  it.each(variants)('keeps the stem continuous and the cursor separate at %s size', (variant, mark) => {
    const rows = brandMark({ variant })
    expect(rows).toBe(mark.rows)
    expect(brandMark({ variant })).toBe(rows)
    expect(rows).toHaveLength(mark.height)
    expect(rows.every(row => displayWidth(row) === mark.width)).toBe(true)
    expect(Object.isFrozen(mark) && Object.isFrozen(rows)).toBe(true)
    expect(rows.every(row => /^█[ █▄▂]+$/u.test(row))).toBe(true)
    expect(rows.slice(0, -1).join('')).not.toContain('▂')
    expect(rows.at(-1)).toMatch(/█ ▂+$/u)
  })

  it.each(variants)('omits %s emblem cleanly when bounds cannot fit whole geometry', (variant, mark) => {
    expect(brandMark({ variant, maxColumns: mark.width - 1, maxRows: mark.height })).toEqual([])
    expect(brandMark({ variant, maxColumns: mark.width, maxRows: mark.height - 1 })).toEqual([])
    expect(brandMark({ variant, maxColumns: mark.width, maxRows: mark.height })).toBe(mark.rows)
  })

  it.each(['Apple_Terminal', 'Ghostty'])('preserves cell widths at every color level in %s', program => {
    vi.stubEnv('TERM_PROGRAM', program)
    const prev = chalk.level
    try {
      for (const level of [0, 1, 2, 3] as const) {
        chalk.level = level
        for (const [, mark] of variants) {
          const rows = paintBrandMark(mark)
          expect(rows).toHaveLength(mark.height)
          expect(rows.every(row => displayWidth(row) === mark.width)).toBe(true)
          const inverse = program === 'Apple_Terminal' && level > 0
          expect(rows.every(row => row.includes('\x1b[7m') === inverse)).toBe(true)
          const plain = mark.rows.join('')
          expect(stripAnsi(rows.join(''))).toBe(inverse ? plain.replaceAll('█', ' ') : plain)
          if (!level) expect(rows).toEqual(mark.rows)
        }
      }
    } finally {
      vi.unstubAllEnvs()
      chalk.level = prev
    }
  })

  it('returns empty array for invalid bounds', () => {
    for (const variant of ['wide', 'compact', 'tight'] satisfies BrandMarkVariant[]) {
      for (const limit of [0, -1, Number.NaN]) {
        expect(brandMark({ variant, maxColumns: limit })).toEqual([])
        expect(brandMark({ variant, maxRows: limit })).toEqual([])
      }
    }
  })
})

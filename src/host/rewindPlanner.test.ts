import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentTurn, ToolResult } from '@kailoongos/contracts/agentTypes'
import { hashText } from '@kailoongos/platform/fileIO'
import { previewWorkspaceRewind, WorkspaceCasStore } from '@kailoongos/agent-runtime'
import { rewindWithOptions } from './rewindPlanner'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function edit(path: string, before: string, after: string): ToolResult {
  return {
    name: 'edit_file', toolCallId: path, output: '', isError: false,
    changeSummary: { path, operation: 'edit', before, after, beforeVersion: hashText(before), afterVersion: hashText(after) },
  }
}

function setup(...toolResults: ToolResult[]) {
  const root = mkdtempSync(join(tmpdir(), 'flux-rewind-'))
  roots.push(root)
  const workspacePath = join(root, 'workspace')
  mkdirSync(workspacePath)
  const store = new WorkspaceCasStore(join(root, 'objects'), { workspaceRoot: workspacePath })
  const turns: AgentTurn[] = [
    { id: 'u', role: 'user', content: 'change', timestamp: 1 },
    { id: 'r', role: 'tool_result', content: '', timestamp: 2, toolResults },
  ]
  const ctx = {
    turns,
    engine: {
      previewRewind: (id: string) => previewWorkspaceRewind(turns, id, store),
      rewindFilesystemToTurn: (id: string, previewId: string, commit?: () => void) => store.restore(turns, id, previewId, commit),
    },
    rewindConversation: vi.fn(() => turns[0]!),
    onConversationRewound: vi.fn(),
  }
  const path = (file: string) => join(workspacePath, file)
  const read = (file: string) => readFileSync(path(file), 'utf8')
  const write = (file: string, value: string) => writeFileSync(path(file), value)
  for (const result of toolResults) {
    const summary = result.changeSummary
    if (summary) {
      write(summary.path, summary.before!)
      const record = store.observe(result.name, { path: summary.path })
      write(summary.path, summary.after!)
      record?.(result)
    } else if (result.data?.kind === 'patch') {
      write('old', 'start')
      const record = store.observe(result.name, { patch: '*** Begin Patch\n*** Add File: new\n+moved\n*** Delete File: old\n*** End Patch' })
      write('new', 'moved')
      rmSync(path('old'))
      record!(result)
    }
  }
  const preview = () => ctx.engine.previewRewind('u')
  return { ctx, path, read, write, preview }
}

describe('preview-bound file rewind', () => {
  it('never treats a checkpoint or later disk contents as authorization', () => {
    const { ctx, write, read, preview } = setup()
    write('a', 'start')
    write('a', 'manual')
    write('other', 'work')
    const plan = preview()
    expect(plan.filesChanged).toEqual([])
    expect(() => rewindWithOptions(ctx, 'u', 'code', plan.previewId)).toThrow(/Incomplete/)
    expect(read('a')).toBe('manual')
    expect(read('other')).toBe('work')
  })

  it('preflights all targets after confirmation and preserves the conversation on conflict', () => {
    const { ctx, write, read, preview } = setup(edit('a', '0', '1'), edit('b', '0', '1'))
    write('a', '1')
    write('b', '1')
    const plan = preview()
    write('b', 'concurrent')
    expect(() => rewindWithOptions(ctx, 'u', 'both', plan.previewId)).toThrow(/changed/)
    expect(read('a')).toBe('1')
    expect(read('b')).toBe('concurrent')
    expect(ctx.rewindConversation).not.toHaveBeenCalled()
  })

  it('requires the exact reviewed file set even if the turn identifiers are unchanged', () => {
    const { ctx, write, read, preview } = setup(edit('a', '0', '1'))
    write('a', '1')
    write('b', '1')
    const plan = preview()
    ctx.turns[1]!.toolResults!.push(edit('b', '0', '1'))
    expect(() => rewindWithOptions(ctx, 'u', 'code')).toThrow(/Preview/)
    expect(() => rewindWithOptions(ctx, 'u', 'code', plan.previewId)).toThrow(/Preview/)
    expect(read('b')).toBe('1')
  })

  it('coalesces consecutive edits and restores the postimage if saving the conversation fails', () => {
    const { ctx, write, read, preview } = setup(edit('a', '0', '1'), edit('a', '1', '2'))
    write('a', '2')
    const plan = preview()
    ctx.rewindConversation.mockImplementationOnce(() => { throw new Error('disk full') })
    expect(() => rewindWithOptions(ctx, 'u', 'both', plan.previewId)).toThrow('disk full')
    expect(ctx.onConversationRewound).not.toHaveBeenCalled()
    expect(read('a')).toBe('2')
    expect(rewindWithOptions(ctx, 'u', 'both', plan.previewId).restoredFiles).toEqual(['a'])
    expect(read('a')).toBe('0')
  })

  it('limits broken version chains and out-of-workspace changes to conversation rewind', () => {
    const { ctx, write, read, preview } = setup(edit('a', '0', '1'), edit('a', 'manual', '2'), edit('../outside', 'x', 'y'))
    write('a', '2')
    const plan = preview()
    expect(plan.unrestorableFiles).toBe(2)
    expect(() => rewindWithOptions(ctx, 'u', 'code', plan.previewId)).toThrow(/Incomplete/)
    expect(rewindWithOptions(ctx, 'u', 'conversation', plan.previewId).prompt).toBe('change')
    expect(read('a')).toBe('2')
  })

  it('refuses a symlink even when its target contains the expected bytes', () => {
    const { ctx, path, write, read, preview } = setup(edit('a', '0', '1'))
    write('other', '1')
    rmSync(path('a'))
    symlinkSync(path('other'), path('a'))
    expect(() => rewindWithOptions(ctx, 'u', 'code', preview().previewId)).toThrow()
    expect(read('other')).toBe('1')
  })

  it('reverses only committed paths of a partial move and leaves pending additions alone', () => {
    const { ctx, write, read, path, preview } = setup({
      name: 'apply_patch', toolCallId: 'patch', output: '', isError: true,
      data: {
        kind: 'patch', status: 'partial', beforeSnapshots: { old: 'start' }, unknown: [],
        committed: [
          { operationIndex: 0, action: 'create', path: 'new', displayPath: 'new', afterVersion: hashText('moved') },
          { operationIndex: 0, action: 'delete', path: 'old', displayPath: 'old', beforeVersion: hashText('start') },
        ],
        pending: [{ operationIndex: 1, action: 'write', path: 'later', displayPath: 'later' }],
      },
    })
    write('new', 'moved')
    write('later', 'manual')
    const plan = preview()
    expect(plan.removedOnRestore).toEqual(['new'])
    rewindWithOptions(ctx, 'u', 'code', plan.previewId)
    expect(read('old')).toBe('start')
    expect(existsSync(path('new'))).toBe(false)
    expect(read('later')).toBe('manual')
  })
})

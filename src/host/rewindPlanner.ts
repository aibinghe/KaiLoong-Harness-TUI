import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { AgentTurn } from '@kailoongos/contracts/agentTypes'
import { hashText } from '@kailoongos/platform/fileIO'
import { CapabilityBoundary } from '@kailoongos/tools/capabilityBoundary'
import type { WorkspaceCheckpointStore, WorkspaceRestoreEntry } from '@kailoongos/tools/workspaceCheckpointStore'
import type { RewindExecutionResult, RewindMode, TurnDiffStats } from './hostTypes'
import { splitShellContext } from './shellContext'
import { MUTATING_FILE_TOOLS } from './toolNames'

interface Edit {
  path: string
  before?: string
  beforeVersion: string | null
  afterVersion: string | null
  mode?: number
  tree?: string
  conflict?: boolean
}

// File-tool receipts establish ownership. A shadow tree can supply missing bytes,
// but files found only in that tree or on the live disk never enter the plan.
function planRange(
  turns: readonly AgentTurn[], workspace: string, start: number, end: number,
  store?: WorkspaceCheckpointStore,
): { stats: TurnDiffStats; entries: WorkspaceRestoreEntry[] } {
  const edits = new Map<string, Edit>()
  const root = resolve(workspace)
  const blocked: string[] = []
  let tree: string | undefined
  let insertions = 0
  let deletions = 0
  function record(edit: Edit) {
    const path = relative(root, resolve(root, edit.path)).split(sep).join('/')
    if (!path || isAbsolute(path) || path === '..' || path.startsWith('../') || path.includes('\\')
      || path.split('/').some(part => part.toLowerCase() === '.git')
      || [...path].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
      blocked.push('[invalid path]')
      return
    }
    const previous = edits.get(path)
    if (!previous) edits.set(path, { ...edit, path, tree })
    else {
      // Never undo through an intervening manual edit, including delete/recreate.
      if (previous.afterVersion !== edit.beforeVersion || edit.conflict) previous.conflict = true
      previous.afterVersion = edit.afterVersion
    }
  }
  let unverifiedCommand = false
  let hasShellChanges = false
  for (let i = start; i < end; i++) {
    const turn = turns[i]!
    if (turn.role === 'user') tree = turn.metadata?.workspaceCheckpointTree
    for (const result of turn.toolResults ?? []) {
      if (result.name === 'run_command' && result.data?.kind === 'command' && result.data.workspaceDelta === null) {
        unverifiedCommand = true
      }
      if (result.name === 'run_command' && result.data?.kind === 'command' && result.data.workspaceDelta) {
        const { before, after } = result.data.workspaceDelta
        const changes = store?.commandChangesSync(before, after)
        if (!changes) unverifiedCommand = true
        else for (const change of changes) {
          hasShellChanges = true
          record({ ...change, before: change.before ?? undefined, beforeVersion: change.before === null ? null : hashText(change.before) })
        }
      }
      if (!MUTATING_FILE_TOOLS.has(result.name)) continue
      const summary = result.changeSummary
      if (result.name === 'apply_patch' && result.data?.kind === 'patch') {
        const patch = result.data
        for (const effect of patch.committed) {
          record({
            path: effect.displayPath || effect.path,
            before: patch.beforeSnapshots?.[effect.displayPath],
            beforeVersion: effect.beforeVersion ?? null,
            afterVersion: effect.afterVersion ?? null,
            conflict: effect.action === 'write' ? !effect.afterVersion : !effect.beforeVersion,
          })
        }
        for (const effect of patch.unknown) {
          record({ path: effect.displayPath || effect.path, beforeVersion: null, afterVersion: null, conflict: true })
        }
      } else if (summary && !result.isError) {
        insertions += summary.addedLines ?? 0
        deletions += summary.removedLines ?? 0
        record({
          path: summary.path,
          before: summary.before,
          beforeVersion: summary.createdNewFile ? null : summary.beforeVersion ?? (typeof summary.before === 'string' ? hashText(summary.before) : ''),
          afterVersion: summary.afterVersion ?? (typeof summary.after === 'string' ? hashText(summary.after) : ''),
        })
      } else if (!result.isError) {
        blocked.push(result.name)
      }
    }
  }

  const entries: WorkspaceRestoreEntry[] = []
  for (const edit of edits.values()) {
    const { path, beforeVersion, afterVersion } = edit
    if (!edit.conflict && beforeVersion === afterVersion && beforeVersion !== '') continue
    const before = beforeVersion === null ? null : edit.before
      ?? (edit.tree && store ? store.readCheckpointText(edit.tree, path, beforeVersion) : undefined)
    if (edit.conflict || before === undefined || (before !== null && hashText(before) !== beforeVersion)
      || afterVersion === '') {
      blocked.push(path)
      continue
    }
    entries.push({ path, before, afterVersion, mode: edit.mode })
  }
  const filesChanged = [...entries.map(entry => entry.path), ...blocked]
  const versions = entries.map(({ path, afterVersion, mode }) => [path, edits.get(path)!.beforeVersion, afterVersion, mode])
  const previewId = hashText(JSON.stringify([root, turns.slice(start, end).map(t => t.id), versions, blocked, unverifiedCommand, hasShellChanges]))
  return {
    entries,
    stats: {
      previewId, hasShellChanges, filesChanged, insertions, deletions,
      removedOnRestore: entries.filter(entry => entry.before === null).map(entry => entry.path),
      restorableFiles: entries.length,
      unrestorableFiles: blocked.length + Number(unverifiedCommand),
    },
  }
}

export function summarizeTurnRangeDiff(
  turns: readonly AgentTurn[], workspace: string, start: number, end = turns.length,
): TurnDiffStats {
  return planRange(turns, workspace, start, end).stats
}

export function inspectRewindDiff(
  turns: readonly AgentTurn[], workspace: string, store: WorkspaceCheckpointStore,
  fromTurnId: string, toTurnId?: string,
): TurnDiffStats {
  const start = turns.findIndex(turn => turn.id === fromTurnId)
  const end = toTurnId ? turns.findIndex(turn => turn.id === toTurnId) : turns.length
  if (start < 0 || end <= start) throw new Error('This conversation changed. Reopen /rewind.')
  return planRange(turns, workspace, start, end, store).stats
}

export interface RewindExecutionContext {
  turns: readonly AgentTurn[]
  workspacePath: string
  checkpointStore: WorkspaceCheckpointStore
  invalidateObservedFiles(): void
  rewindConversation(turnId: string): AgentTurn
  onConversationRewound(): void
}

export function rewindWithOptions(
  ctx: RewindExecutionContext, turnId: string, mode: RewindMode = 'conversation', previewId?: string,
): RewindExecutionResult {
  const { turns, workspacePath, checkpointStore } = ctx
  const start = turns.findIndex(turn => turn.id === turnId && turn.role === 'user' && !turn.metadata?.internal)
  if (start < 0) throw new Error('This conversation changed. Reopen /rewind.')
  let prompt: string | undefined
  const commit = () => {
    if (mode !== 'code') prompt = splitShellContext(ctx.rewindConversation(turnId).content).text
  }
  let restoredFiles: string[] = []
  if (mode === 'conversation') {
    if (previewId && previewId !== inspectRewindDiff(turns, workspacePath, checkpointStore, turnId).previewId) {
      throw new Error('Preview changed. Reopen /rewind.')
    }
    commit()
  } else {
    const { entries, stats } = planRange(turns, workspacePath, start, turns.length, checkpointStore)
    if (!previewId || previewId !== stats.previewId) throw new Error('Preview changed. Reopen /rewind.')
    if (!entries.length || stats.unrestorableFiles) throw new Error('Incomplete file history. Only conversation rewind is available.')
    const boundary = new CapabilityBoundary(workspacePath, 'workspace-write')
    for (const entry of entries) boundary.resolvePath(resolve(workspacePath, entry.path), 'write')
    try {
      restoredFiles = checkpointStore.restoreCheckpointSync(entries, commit).restoredFiles
    } finally {
      ctx.invalidateObservedFiles()
    }
  }
  if (mode !== 'code') ctx.onConversationRewound()
  return { mode, prompt, restoredFiles, skippedFiles: [] }
}

export function findIncompleteTrailingUserTurn(allTurns: readonly AgentTurn[]): { turnId: string; prompt: string } | null {
  let lastUserIdx = -1
  for (let idx = allTurns.length - 1; idx >= 0; idx--) {
    if (allTurns[idx]!.role === 'user' && !allTurns[idx]!.metadata?.internal) {
      lastUserIdx = idx
      break
    }
  }
  if (lastUserIdx < 0) return null
  const hasCompletedReplyAfterLastUser = allTurns.slice(lastUserIdx + 1).some(turn =>
    turn.role === 'assistant'
    && !turn.metadata?.internal
    && turn.metadata?.internalKind !== 'empty_conclusion'
    && Boolean(turn.content?.trim() || turn.toolCalls?.length),
  )
  if (hasCompletedReplyAfterLastUser) return null
  const targetTurn = allTurns[lastUserIdx]!
  return { turnId: targetTurn.id, prompt: splitShellContext(targetTurn.content).text }
}

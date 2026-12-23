import type { AgentTurn } from '@kailoongos/contracts/agentTypes'
import type { AgentEngine } from '@kailoongos/agent-runtime/agentEngine'
import type { RewindExecutionResult, RewindMode } from './hostTypes'
import { splitShellContext } from './shellContext'

export interface RewindExecutionContext {
  engine: Pick<AgentEngine, 'previewRewind' | 'rewindFilesystemToTurn'>
  rewindConversation(turnId: string): AgentTurn
  onConversationRewound(): void
}

export function rewindWithOptions(
  ctx: RewindExecutionContext, turnId: string, mode: RewindMode = 'conversation', previewId?: string,
): RewindExecutionResult {
  let prompt: string | undefined
  const commit = () => {
    if (mode !== 'code') prompt = splitShellContext(ctx.rewindConversation(turnId).content).text
  }
  let restoredFiles: string[] = []
  if (mode === 'conversation') {
    if (previewId && previewId !== ctx.engine.previewRewind(turnId).previewId) {
      throw new Error('Preview changed. Reopen /rewind.')
    }
    commit()
  } else {
    if (!previewId) throw new Error('Preview required before rewinding.')
    restoredFiles = ctx.engine.rewindFilesystemToTurn(turnId, previewId, mode === 'both' ? commit : undefined)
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

import { composeRuntimeProfileSystemPrompt } from '@kailoongos/agent-runtime/runtime/agentRuntime'
import type { NativeReasoningConfig, ReasoningEffort } from '@kailoongos/contracts/agentTypes'
import type { ModelPreset } from '@kailoongos/contracts/modelConfigTypes'
import {
  createApiConfigProfile,
  getActiveApiConfigProfile,
  getApiConfigProfiles,
  saveApiConfigProfile,
  switchActiveApiConfig,
  type FluxAgentConfig,
} from '@kailoongos/models/config'
import { applyConnectionPreset, discoverModelPresets, resolveConnectionPreset, type ModelDiscoveryResult } from '@kailoongos/models/modelDiscovery'
import { normalizeNativeReasoningConfig } from '@kailoongos/models/modelRegistry'
import { inferProviderFromBaseUrl } from '@kailoongos/models/normalizeBaseUrl'
import { loadProfile } from '@kailoongos/models/profile'
import { TERMINAL_SURFACE_PROMPT, type ConversationSession } from './conversationSession'
import type { HostEvent, HostStatus, ModelChoices, ModelConnectionInput } from './hostTypes'

export function isModelConfigured(config: FluxAgentConfig): boolean {
  return Boolean(config.apiKey && config.baseUrl && config.model)
}

export function computeHostStatus(
  session: ConversationSession,
  configuration: FluxAgentConfig,
  reasoningOverride?: NativeReasoningConfig,
): HostStatus {
  const engine = session.engine
  const runtime = session.runtime
  const activeModel = runtime.stateProvider.getActiveModel()
  const activeConfig = runtime.stateProvider.getActiveConfig()
  const effectiveProvider = activeConfig?.provider === 'custom'
    ? inferProviderFromBaseUrl(activeConfig.baseUrl, 'custom')
    : activeConfig?.provider
  const reasoning = (activeConfig ? normalizeNativeReasoningConfig(
    activeConfig.defaultModel, activeConfig.reasoning, effectiveProvider, activeConfig.modelCapabilities,
  ) : undefined) ?? reasoningOverride
  const usage = engine.getContextUsage()
  return {
    model: activeModel?.id ?? configuration.model,
    provider: activeModel?.provider ?? configuration.provider,
    mode: engine.getMode(),
    approvalPolicy: engine.getApprovalPolicy(),
    capabilityProfile: runtime.toolExecutor.getCapabilityProfile(),
    ...(reasoning ? { reasoning } : {}),
    busy: session.isBusy(),
    contextTokens: usage.input ?? usage.total ?? 0,
    contextWindow: activeModel?.contextWindow ?? configuration.contextWindow,
    git: engine.getGitState(),
  }
}

export function applySessionRuntimeOverrides(
  session: ConversationSession,
  systemPromptOverride?: string,
  allowedToolsOverride?: readonly string[],
  disallowedToolsOverride?: readonly string[],
): void {
  if (systemPromptOverride !== undefined) {
    const combined = [TERMINAL_SURFACE_PROMPT, systemPromptOverride].filter(Boolean).join('\n\n')
    session.engine.updateRuntimeConfiguration({ profileSystemPrompt: composeRuntimeProfileSystemPrompt(loadProfile(), combined) })
  }
  if (allowedToolsOverride !== undefined || disallowedToolsOverride !== undefined) {
    const disallowedSet = new Set(disallowedToolsOverride ?? [])
    if (allowedToolsOverride !== undefined) {
      session.engine.setAllowedTools(allowedToolsOverride.filter(name => !disallowedSet.has(name)))
    }
    if (disallowedToolsOverride !== undefined) {
      session.engine.setDisabledTools([...new Set([...session.engine.getDisabledTools(), ...disallowedToolsOverride])])
    }
  }
}

export async function modelChoices(
  configuration: FluxAgentConfig,
  session: ConversationSession | undefined,
): Promise<ModelChoices> {
  const discovery = await discoverModelPresets(configuration)
  if (!discovery.stale) {
    const apiModels = discovery.models.filter(item => item.availability === 'api')
    session?.engine.setAvailableModelPresets(apiModels.length > 0 ? apiModels : undefined)
  }
  const active = configuration.activeApiConfigId
  return {
    models: discovery.models.filter(model => model.model?.trim()),
    connections: getApiConfigProfiles(configuration).map(profile => ({
      id: profile.id,
      name: profile.name,
      model: profile.model,
      active: profile.id === active,
      provider: profile.provider,
      baseUrl: profile.baseUrl,
      contextWindow: profile.contextWindow,
      maxTokens: profile.maxTokens,
      maxOutputTokens: profile.maxOutputTokens,
      capabilities: profile.modelCapabilities,
      reasoning: profile.reasoning,
    })),
    ...(discovery.error ? { error: discovery.error } : {}),
  }
}

export function selectModel(
  configuration: FluxAgentConfig,
  model: string,
  preset?: ModelPreset,
): FluxAgentConfig {
  const active = getActiveApiConfigProfile(configuration)
  if (!active) throw new Error('No model connection is configured')
  const sameModel = active.model === model
  const profile = applyConnectionPreset(createApiConfigProfile({
    ...active,
    model,
    ...(sameModel ? {} : {
      contextWindow: undefined, maxTokens: undefined, maxOutputTokens: undefined, autoOutputBudget: true,
      modelMetadataSources: undefined, reasoning: undefined,
      modelCapabilities: { supportedEndpoints: active.modelCapabilities?.supportedEndpoints },
    }),
  }), preset)
  return saveApiConfigProfile(configuration, profile)
}

export function switchConnection(configuration: FluxAgentConfig, id: string): FluxAgentConfig {
  return switchActiveApiConfig(configuration, id)
}

export function buildReasoningEffortConfig(
  configuration: FluxAgentConfig,
  effort: ReasoningEffort | 'off',
): { nextReasoning: NativeReasoningConfig; nextConfig: FluxAgentConfig } {
  const nextReasoning: NativeReasoningConfig = effort === 'off' || effort === 'none'
    ? { enabled: false, effort: 'none' }
    : { enabled: true, effort }
  const active = getActiveApiConfigProfile(configuration)
  if (active) {
    const modelCapabilities = nextReasoning.enabled && active.modelCapabilities?.reasoning === undefined
      ? { ...active.modelCapabilities, reasoning: true }
      : active.modelCapabilities
    const updated = createApiConfigProfile({ ...active, modelCapabilities, reasoning: nextReasoning })
    return {
      nextReasoning: updated.reasoning ?? nextReasoning,
      nextConfig: saveApiConfigProfile({ ...configuration, modelCapabilities, reasoning: nextReasoning }, updated),
    }
  }
  const modelCapabilities = nextReasoning.enabled && configuration.modelCapabilities?.reasoning === undefined
    ? { ...configuration.modelCapabilities, reasoning: true }
    : configuration.modelCapabilities
  return {
    nextReasoning,
    nextConfig: { ...configuration, modelCapabilities, reasoning: nextReasoning },
  }
}

export async function discoverModels(
  configuration: FluxAgentConfig,
  input: ModelConnectionInput,
): Promise<ModelDiscoveryResult> {
  const draft = saveApiConfigProfile(configuration, createApiConfigProfile({ ...input, model: input.model ?? '' }))
  return discoverModelPresets(draft, { force: true })
}

export function saveModelConnection(
  configuration: FluxAgentConfig,
  input: ModelConnectionInput & { model: string },
  preset?: ModelPreset,
): FluxAgentConfig {
  const profile = applyConnectionPreset(createApiConfigProfile(input), preset)
  const firstConnection = !configuration.apiConfigs?.length
  const next = saveApiConfigProfile(configuration, profile)
  return firstConnection ? { ...next, approvalPolicy: 'ask', capabilityProfile: 'workspace-write' } : next
}

export function resolveNewModelConnection(configuration: FluxAgentConfig, input: ModelConnectionInput & { model: string }): Promise<ModelPreset | undefined> {
  return resolveConnectionPreset(saveApiConfigProfile(configuration, createApiConfigProfile(input)))
}

export function reconcileConfiguredModelInBackground(deps: {
  snapshot: FluxAgentConfig
  canApply: () => boolean
  getConfiguration: () => FluxAgentConfig
  getSession: () => ConversationSession
  commitConfiguration: (next: FluxAgentConfig) => void
}): void {
  void discoverModelPresets(deps.snapshot)
    .then(discovery => {
      if (!deps.canApply()) return
      const session = deps.getSession()
      const apiModels = discovery.models.filter(item => item.availability === 'api')
      if (!discovery.stale && apiModels.length > 0) {
        session.engine.setAvailableModelPresets(apiModels)
      }
      const matched = apiModels.find(item => item.model.trim().toLowerCase() === deps.snapshot.model.trim().toLowerCase())
      if (!matched) return
      const currentConfig = deps.getConfiguration()
      const active = getActiveApiConfigProfile(currentConfig)
      if (!active) return
      const profile = applyConnectionPreset({ ...active, autoOutputBudget: active.autoOutputBudget ?? false }, matched)
      deps.commitConfiguration(saveApiConfigProfile(currentConfig, profile))
    })
    .catch(() => undefined)
}

export function readDetailedTokenUsage(session: ConversationSession): {
  input: number
  output: number
  cached: number
  reasoning: number
  cacheHitRate: number
  turns: number
} {
  return session.engine.getDetailedTokenUsage()
}

export function compactSessionContext(deps: {
  session: ConversationSession
  isCurrentSession: () => boolean
  status: () => HostStatus
  emit: (event: HostEvent) => void
  onFinally: (running: Promise<void>) => void
}): Promise<void> {
  const { session } = deps
  session.cancelIdleMaintenance()
  const { contextTokens: before, contextWindow: window } = deps.status()
  const segments = session.engine.getContextSegments().length
  deps.emit({ type: 'compaction', status: 'started', before, window })
  const running = session.engine.compactContext().then(() => {
    if (!deps.isCurrentSession()) return
    session.conversations.persist(true)
    const status = session.engine.getContextCompactionState()?.phase === 'interrupted' ? 'interrupted'
      : session.engine.getContextSegments().length === segments ? 'unchanged' : 'completed'
    deps.emit({ type: 'compaction', status, before, after: deps.status().contextTokens, window })
  }, error => {
    if (!deps.isCurrentSession()) return
    deps.emit({ type: 'compaction', status: 'failed', before, window, error: error instanceof Error ? error.message : String(error) })
  }).finally(() => deps.onFinally(running))
  return running
}

"use client"

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"

import {
  useOptionalConnectionStore,
  type ConnectionState,
} from "@/contexts/acp-connections-context"
import {
  getChildTelemetry,
  getChildTelemetryVersion,
  rememberChildTelemetry,
  subscribeChildTelemetry,
} from "@/lib/child-telemetry-cache"
import { currentModelLabel } from "@/lib/child-telemetry"
import {
  normalizeUsagePair,
  resolveContextWindow,
  type SessionUsagePair,
} from "@/lib/session-context-usage"
import {
  getModelLabels,
  subscribeModelLabels,
  type ModelLabels,
} from "@/lib/model-label-store"
import { blockingPrompts } from "@/lib/blocking-prompts"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import type { AgentType, ConnectionStatus, SessionStats } from "@/lib/types"

const EMPTY_LABELS: ModelLabels = new Map()

export interface ChildSessionTelemetryInput {
  /** DB/runtime conversation id of the child, when known. */
  conversationId: number | null
  /** Live connection id bound to the child, when one exists. */
  connectionId: string | null
  /** Agent type for model-label lookup, when known by the caller. */
  agentType?: AgentType | null
  /** Persisted model id known by the caller (e.g. DB child summary). */
  fallbackModel?: string | null
}

export interface ChildSessionTelemetry {
  /** Verified model display label, or null when unknown (never a placeholder). */
  model: string | null
  /** Verified context-window occupancy pair (live/retained), when available. */
  usage: SessionUsagePair | null
  /** Retained snapshot's occupancy pair, safe to pass as a fallback pill source. */
  retainedUsage: SessionUsagePair | null
  contextUsed: number | null
  contextMax: number | null
  contextPercent: number | null
  sessionStats: SessionStats | null
  liveStatus: ConnectionStatus | null
  hasLiveConnection: boolean
  /** The live child is parked on a permission/question/plan decision. */
  awaitingUser: boolean
  agentType: AgentType | null
}

/** Resolve a raw model id through the agent's advertised display-name table. */
export function useModelLabel(
  agentType: AgentType | null | undefined,
  model: string | null | undefined
): string | null {
  const labels = useSyncExternalStore(
    subscribeModelLabels,
    () => (agentType ? getModelLabels(agentType) : EMPTY_LABELS),
    () => (agentType ? getModelLabels(agentType) : EMPTY_LABELS)
  )
  if (!model) return null
  return labels.get(model) ?? model
}

function lastAssistantModelFromDetail(
  detail:
    | {
        turns?: Array<{ role?: string | null; model?: string | null }> | null
      }
    | null
    | undefined
): string | null {
  const turns = detail?.turns
  if (!turns?.length) return null
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (turn.role === "assistant" && turn.model) return turn.model
  }
  return null
}

/**
 * Read verified telemetry for a delegation child from three sources, in
 * priority order:
 *   1. Its live `ConnectionState` (status, configOptions model, usage,
 *      blocking prompts).
 *   2. The bounded in-memory snapshot retained before detach (and refreshed
 *      whenever the live connection is observed).
 *   3. Persisted history already loaded into the runtime store for the child
 *      (summary/last-turn model and session stats) — never a fetch of its own.
 *
 * Unknown model/usage stays null rather than defaulting to idle or 0%.
 */
export function useChildSessionTelemetry({
  conversationId,
  connectionId,
  agentType = null,
  fallbackModel = null,
}: ChildSessionTelemetryInput): ChildSessionTelemetry {
  const store = useOptionalConnectionStore()

  const subscribeConn = useCallback(
    (cb: () => void) => {
      if (!connectionId || !store) return () => {}
      return store.subscribeKey(connectionId, cb)
    },
    [store, connectionId]
  )
  const getConn = useCallback(
    (): ConnectionState | undefined =>
      connectionId && store ? store.getConnection(connectionId) : undefined,
    [store, connectionId]
  )
  const liveStatus = useSyncExternalStore(
    subscribeConn,
    () => getConn()?.status ?? null,
    () => getConn()?.status ?? null
  )
  const liveAgentType = useSyncExternalStore(
    subscribeConn,
    () => getConn()?.agentType ?? null,
    () => getConn()?.agentType ?? null
  )
  const liveModel = useSyncExternalStore(
    subscribeConn,
    () => currentModelLabel(getConn()?.configOptions),
    () => currentModelLabel(getConn()?.configOptions)
  )
  const liveUsage = useSyncExternalStore(
    subscribeConn,
    () => getConn()?.usage ?? null,
    () => getConn()?.usage ?? null
  )
  const liveAwaitingUser = useSyncExternalStore(
    subscribeConn,
    () => blockingPrompts(getConn()) != null,
    () => blockingPrompts(getConn()) != null
  )

  const sessionStats = useConversationRuntimeStore((s) => {
    if (conversationId == null) return null
    return s.byConversationId.get(conversationId)?.sessionStats ?? null
  })
  const summaryModel = useConversationRuntimeStore((s) => {
    if (conversationId == null) return null
    return (
      s.byConversationId.get(conversationId)?.detail?.summary?.model ?? null
    )
  })
  const summaryAgentType = useConversationRuntimeStore((s) => {
    if (conversationId == null) return null
    return (
      s.byConversationId.get(conversationId)?.detail?.summary?.agent_type ??
      null
    )
  })
  const detailTurnModel = useConversationRuntimeStore((s) => {
    if (conversationId == null) return null
    const session = s.byConversationId.get(conversationId)
    if (!session) return null
    const localModel = lastAssistantModelFromDetail({
      turns: session.localTurns,
    })
    if (localModel) return localModel
    return lastAssistantModelFromDetail(session.detail)
  })

  // Refresh the retained snapshot whenever this surface observes a verified
  // live value, so it survives both the provider's detach timer and a viewer
  // opened just before teardown.
  useEffect(() => {
    const normalizedLive = normalizeUsagePair(liveUsage)
    if (liveModel == null && normalizedLive == null) return
    rememberChildTelemetry(
      { conversationId, connectionId },
      {
        ...(liveModel != null ? { model: liveModel } : {}),
        ...(normalizedLive != null ? { usage: normalizedLive } : {}),
      }
    )
  }, [conversationId, connectionId, liveModel, liveUsage])

  const cacheVersion = useSyncExternalStore(
    subscribeChildTelemetry,
    getChildTelemetryVersion,
    getChildTelemetryVersion
  )
  const retained = useMemo(() => {
    void cacheVersion
    return getChildTelemetry({ conversationId, connectionId })
  }, [conversationId, connectionId, cacheVersion])

  const resolvedAgentType: AgentType | null =
    agentType ?? liveAgentType ?? summaryAgentType ?? null
  const persistedModelId =
    summaryModel ?? detailTurnModel ?? fallbackModel ?? null
  const persistedModel = useModelLabel(resolvedAgentType, persistedModelId)

  const contextWindow = resolveContextWindow({
    liveUsage,
    fallbackUsage: retained?.usage ?? null,
    sessionStats,
  })
  const model = liveModel ?? retained?.model ?? persistedModel

  return {
    model,
    usage: contextWindow.pair,
    retainedUsage: retained?.usage ?? null,
    contextUsed: contextWindow.contextUsed,
    contextMax: contextWindow.contextMax,
    contextPercent: contextWindow.contextPercent,
    sessionStats,
    liveStatus,
    hasLiveConnection: liveStatus != null,
    awaitingUser: liveAwaitingUser,
    agentType: resolvedAgentType,
  }
}

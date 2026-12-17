import { getModelLabels } from "@/lib/model-label-store"
import {
  resolveContextWindow,
  validContextPercent,
} from "@/lib/session-context-usage"
import type { AgentType, ConversationDetail, MessageTurn } from "@/lib/types"

export interface NativeSessionTelemetry {
  /** Verified model label, or null when neither summary nor turns named one. */
  model: string | null
  contextUsed: number | null
  contextMax: number | null
  /** Verified context-window percentage (0..100), or null when unknown. */
  contextPercent: number | null
}

function lastAssistantModel(turns: readonly MessageTurn[]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (turn.role === "assistant" && turn.model) return turn.model
  }
  return null
}

function displayModel(
  agentType: AgentType,
  model: string | null
): string | null {
  if (!model) return null
  const label = getModelLabels(agentType).get(model)
  return label ?? model
}

/** Extract read-only telemetry from the loaded native transcript detail. */
export function telemetryFromConversationDetail(
  detail: ConversationDetail | null | undefined,
  agentType: AgentType
): NativeSessionTelemetry {
  const rawModel =
    detail?.summary?.model ??
    (detail?.turns ? lastAssistantModel(detail.turns) : null)
  const context = resolveContextWindow({
    sessionStats: detail?.session_stats ?? null,
  })
  return {
    model: displayModel(agentType, rawModel),
    contextUsed: context.contextUsed,
    contextMax: context.contextMax,
    contextPercent: context.contextPercent,
  }
}

/** Read-only telemetry carried directly by the launch request (when present). */
export function telemetryFromRequest(input: {
  agentType: AgentType
  model?: string | null
  contextUsagePct?: number | null
}): Pick<NativeSessionTelemetry, "model" | "contextPercent"> {
  return {
    model: displayModel(input.agentType, input.model ?? null),
    contextPercent: validContextPercent(input.contextUsagePct),
  }
}

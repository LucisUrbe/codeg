import type { ConnectionState } from "@/contexts/acp-connections-context"
import {
  isModelConfigOption,
  MODEL_CONFIG_OPTION_ID,
} from "@/lib/model-config-groups"
import {
  normalizeUsagePair,
  type SessionUsagePair,
} from "@/lib/session-context-usage"
import type { SessionConfigOptionInfo } from "@/lib/types"

function modelOptionOf(
  options: SessionConfigOptionInfo[] | null | undefined
): SessionConfigOptionInfo | null {
  if (!options?.length) return null
  // Prefer the exact `model` id over the category fallback, matching the
  // backend's `is_model_config_option` and `model-label-store`.
  return (
    options.find((option) => option.id === MODEL_CONFIG_OPTION_ID) ??
    options.find(isModelConfigOption) ??
    null
  )
}

/**
 * The current model's display label from a connection's advertised config
 * options. Returns null when no verified select model option/value exists —
 * never guesses a default.
 */
export function currentModelLabel(
  options: SessionConfigOptionInfo[] | null | undefined
): string | null {
  const option = modelOptionOf(options)
  if (!option || option.kind.type !== "select") return null
  const current = option.kind.current_value
  if (typeof current !== "string" || current.trim().length === 0) return null
  const match =
    option.kind.options.find((entry) => entry.value === current) ??
    option.kind.groups
      ?.flatMap((group) => group.options)
      .find((entry) => entry.value === current)
  const label = match?.name?.trim()
  return label && label.length > 0 ? label : current
}

export interface ChildTelemetrySnapshot {
  /** Display model label, when verified from live config options. */
  model: string | null
  /** Context-window occupancy `{used, size}` only, when both sides are > 0. */
  usage: SessionUsagePair | null
}

export const EMPTY_CHILD_TELEMETRY: ChildTelemetrySnapshot = {
  model: null,
  usage: null,
}

/** Extract the verified, serializable telemetry slice from a live child connection. */
export function extractChildTelemetry(
  conn: ConnectionState | null | undefined
): ChildTelemetrySnapshot {
  if (!conn) return EMPTY_CHILD_TELEMETRY
  return {
    model: currentModelLabel(conn.configOptions),
    usage: normalizeUsagePair(conn.usage),
  }
}

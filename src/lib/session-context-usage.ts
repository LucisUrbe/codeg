import type { SessionStats, SessionUsageUpdateInfo } from "@/lib/types"

/** A verified context-window occupancy pair (`used` and `size` both positive). */
export interface SessionUsagePair {
  used: number
  size: number
}

/**
 * Normalize a context-window occupancy report. Both sides must be real
 * positive numbers: an empty/zero report (Claude's synthetic local commands
 * send `used = 0`) or a missing denominator is "no data", never `0%`.
 */
export function normalizeUsagePair(
  usage: SessionUsageUpdateInfo | SessionUsagePair | null | undefined
): SessionUsagePair | null {
  if (!usage) return null
  const { used, size } = usage
  if (
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used <= 0 ||
    typeof size !== "number" ||
    !Number.isFinite(size) ||
    size <= 0
  ) {
    return null
  }
  return { used, size }
}

export type ContextWindowSource = "live" | "retained" | "session_stats"

export interface ContextWindowResolution {
  /** The verified occupancy pair behind the headline, when one exists. */
  pair: SessionUsagePair | null
  contextUsed: number | null
  contextMax: number | null
  /** 0..100, or null when no verified occupancy was reported. */
  contextPercent: number | null
  source: ContextWindowSource | null
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

function positiveFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null
}

function explicitPercent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? clampPercent(value)
    : null
}

/**
 * Resolve context-window utilization from the three verified sources, in
 * priority order: the live connection (or retained snapshot of it), then the
 * session stats loaded from persisted history. Never derives context occupancy
 * from cumulative token counters, and never invents a zero when the denominator
 * or report is missing.
 */
export function resolveContextWindow(input: {
  liveUsage?: SessionUsageUpdateInfo | SessionUsagePair | null
  fallbackUsage?: SessionUsagePair | null
  sessionStats?: SessionStats | null
}): ContextWindowResolution {
  const live = normalizeUsagePair(input.liveUsage)
  const fallback = normalizeUsagePair(input.fallbackUsage)
  const pair = live ?? fallback
  const statsUsed = positiveFinite(
    input.sessionStats?.context_window_used_tokens
  )
  const statsMax = positiveFinite(input.sessionStats?.context_window_max_tokens)
  const contextUsed = pair?.used ?? statsUsed
  const contextMax = pair?.size ?? statsMax

  let contextPercent: number | null = null
  if (pair) {
    contextPercent = clampPercent((pair.used / pair.size) * 100)
  } else {
    const statsPercent = explicitPercent(
      input.sessionStats?.context_window_usage_percent
    )
    if (statsPercent != null) {
      contextPercent = statsPercent
    } else if (contextUsed != null && contextMax != null) {
      contextPercent = clampPercent((contextUsed / contextMax) * 100)
    }
  }

  const hasAny =
    contextPercent != null || contextUsed != null || contextMax != null
  const source: ContextWindowSource | null = !hasAny
    ? null
    : live
      ? "live"
      : fallback
        ? "retained"
        : "session_stats"

  return {
    pair,
    contextUsed,
    contextMax,
    contextPercent,
    source,
  }
}

/**
 * A context occupancy known from an explicit percentage alone (e.g. Grok's
 * live sub-agent progress ticker, which reports occupancy without counts).
 */
export function validContextPercent(value: unknown): number | null {
  return explicitPercent(value)
}

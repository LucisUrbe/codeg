/**
 * Per-turn fine-grained execution telemetry, captured from the live stream and
 * persisted client-side (no SQLite schema change).
 *
 * The backend transcript only knows coarse per-turn `duration_ms` and token
 * usage. This store keeps what only the client can observe while a turn
 * streams: wall-clock duration, union of tool intervals (parallel calls never
 * double-count), model duration, average time-to-first-token per step, steps
 * and a measured output rate. Completed turns are written to localStorage under
 * a bounded LRU so the completed reply's stats panel can show them after a
 * reload, even after the promoted live turn is replaced by the parser's own
 * turn id.
 */

import { toolStatusTerminal } from "@/lib/tool-call-lifecycle"
import { getActiveRemoteConnectionId } from "@/lib/transport"
import type { TurnUsage } from "@/lib/types"

export const TURN_TELEMETRY_STORAGE_KEY = "codeg-turn-telemetry-v1"
export const TURN_TELEMETRY_MAX_ENTRIES = 300
export const TURN_TELEMETRY_MATCH_WINDOW_MS = 10_000

export interface TurnTelemetry {
  totalDurationMs: number
  toolDurationMs: number
  modelDurationMs: number
  avgTtftMs: number | null
  stepCount: number
  measuredTokPerSec: number | null
  recordedAt: number
}

export interface TurnTelemetryLookup {
  /** The rendered turn / message id (promoted `live-…` or parser id). */
  turnId?: string | null
  /** Conversation the turn belongs to, for the completedAt fallback. */
  conversationId?: number | null
  /** Wall-clock completion time (ms) of the rendered turn. */
  completedAtMs?: number | null
}

interface StoredTurnTelemetry {
  turnId: string
  conversationId: number | null
  /** Backend scope: desktop-local backend (null) or a remote connection id. */
  scope: string | null
  telemetry: TurnTelemetry
}

function currentScope(): string | null {
  try {
    const remote = getActiveRemoteConnectionId()
    return remote == null ? null : String(remote)
  } catch {
    return null
  }
}

// ─── Pure helpers ───────────────────────────────────────────────────────

/**
 * Union duration (ms) of tool intervals. Parallel tool calls overlap, so
 * summing each call's duration would charge the same wall-clock span twice;
 * merging intervals counts every instant at most once.
 */
export function mergeToolIntervals(
  intervals: ReadonlyArray<readonly [number, number]>
): number {
  const spans: Array<[number, number]> = []
  for (const interval of intervals) {
    const rawStart = interval[0]
    const rawEnd = interval[1]
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue
    const start = Math.min(rawStart, rawEnd)
    const end = Math.max(rawStart, rawEnd)
    if (end <= start) continue
    spans.push([start, end])
  }
  if (spans.length === 0) return 0
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  let total = 0
  let currentStart = spans[0][0]
  let currentEnd = spans[0][1]
  for (let i = 1; i < spans.length; i++) {
    const [start, end] = spans[i]
    if (start <= currentEnd) {
      if (end > currentEnd) currentEnd = end
    } else {
      total += currentEnd - currentStart
      currentStart = start
      currentEnd = end
    }
  }
  total += currentEnd - currentStart
  return total
}

/**
 * Overall request output rate (tok/s): reported output tokens over model time
 * when both exist, else over the turn's reported duration, else the tracker's
 * measured estimate.
 */
export function computeOverallTokensPerSecond(
  usage: TurnUsage | null | undefined,
  durationMs: number | null | undefined,
  telemetry: TurnTelemetry | null | undefined
): number | null {
  if (usage && usage.output_tokens > 0) {
    if (telemetry && telemetry.modelDurationMs > 0) {
      return usage.output_tokens / (telemetry.modelDurationMs / 1000)
    }
    if (typeof durationMs === "number" && durationMs > 0) {
      return usage.output_tokens / (durationMs / 1000)
    }
  }
  if (
    telemetry?.measuredTokPerSec != null &&
    Number.isFinite(telemetry.measuredTokPerSec)
  ) {
    return telemetry.measuredTokPerSec
  }
  return null
}

/** `~82 tok/s` (one decimal below 10 tok/s). */
export function formatTokenRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "~0 tok/s"
  const formatted = rate < 10 ? rate.toFixed(1) : String(Math.round(rate))
  return `~${formatted} tok/s`
}

/** `3m 17s` / `10.9s` / `2.0s` — compact, readable turn-stat duration. */
export function formatTurnDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  const totalSeconds = ms / 1000
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) {
    return `${minutes}m ${String(Math.floor(seconds)).padStart(2, "0")}s`
  }
  if (totalSeconds >= 10) {
    return `${totalSeconds.toFixed(1).replace(/\.0$/, "")}s`
  }
  return `${totalSeconds.toFixed(1)}s`
}

/** Arithmetic mean of measured TTFTs (ms), or `null` when none was measured. */
export function averageTtft(samples: readonly number[]): number | null {
  let sum = 0
  let count = 0
  for (const sample of samples) {
    if (!Number.isFinite(sample) || sample < 0) continue
    sum += sample
    count += 1
  }
  return count > 0 ? sum / count : null
}

/**
 * Live per-turn telemetry accumulator. Feed it the timestamps the connection
 * already sees; it does the interval/TTFT bookkeeping with near-zero overhead.
 *
 * TTFT steps:
 * - turn start → the first root `text`/`thinking` chunk;
 * - after ALL in-flight tool calls finish → the next root `text`/`thinking`
 *   chunk.
 * Chunks that arrive while a tool is still running do not open or close a
 * model step; the tool wait belongs to `toolDurationMs`, not latency.
 */
export class TurnTelemetryTracker {
  readonly turnId: string
  conversationId: number | null
  private readonly startedAt: number
  private readonly toolIds = new Set<string>()
  private readonly terminalTools = new Set<string>()
  private readonly toolStarts = new Map<string, number>()
  private readonly toolIntervals: Array<[number, number]> = []
  private readonly ttftSamples: number[] = []
  private modelSegments = 0
  private awaitingFirstToken = true
  private stepStartedAt: number

  constructor(
    turnId: string,
    startedAt: number,
    conversationId: number | null = null
  ) {
    this.turnId = turnId
    this.startedAt = Number.isFinite(startedAt) ? startedAt : Date.now()
    this.conversationId =
      conversationId != null && Number.isFinite(conversationId)
        ? conversationId
        : null
    this.stepStartedAt = this.startedAt
  }

  setConversationId(conversationId: number | null | undefined): void {
    if (conversationId != null && Number.isFinite(conversationId)) {
      this.conversationId = conversationId
    }
  }

  /** A root `text`/`thinking` chunk arrived at `at` (ms epoch). */
  noteOutput(at: number): void {
    if (!Number.isFinite(at)) return
    if (this.toolStarts.size > 0) return
    if (!this.awaitingFirstToken) return
    this.ttftSamples.push(Math.max(0, at - this.stepStartedAt))
    this.modelSegments += 1
    this.awaitingFirstToken = false
  }

  /**
   * A tool call was announced or updated. Starts its interval on first
   * non-terminal observation and closes it once its status turns terminal.
   * Parallel calls each keep their own interval; merging happens at finish.
   */
  noteToolCall(
    toolCallId: string,
    status: string | null | undefined,
    at: number
  ): void {
    if (!toolCallId || !Number.isFinite(at)) return
    if (!this.toolIds.has(toolCallId)) this.toolIds.add(toolCallId)

    const hadActiveTool = this.toolStarts.size > 0
    if (toolStatusTerminal(status)) {
      if (!this.terminalTools.has(toolCallId)) {
        this.terminalTools.add(toolCallId)
        const start = this.toolStarts.get(toolCallId)
        if (start !== undefined) {
          this.toolIntervals.push([start, Math.max(start, at)])
          this.toolStarts.delete(toolCallId)
        }
      }
    } else if (
      !this.terminalTools.has(toolCallId) &&
      !this.toolStarts.has(toolCallId)
    ) {
      this.toolStarts.set(toolCallId, at)
    }

    // All in-flight tools just settled: the model's next segment begins now.
    if (hadActiveTool && this.toolStarts.size === 0) {
      this.stepStartedAt = Math.max(this.stepStartedAt, at)
      this.awaitingFirstToken = true
    }
  }

  /** Close the turn at `recordedAt` and produce its telemetry snapshot. */
  finish(
    recordedAt: number,
    estimatedOutputTokens: number | null = null
  ): TurnTelemetry {
    const end = Number.isFinite(recordedAt)
      ? Math.max(this.startedAt, recordedAt)
      : this.startedAt
    for (const [toolId, start] of this.toolStarts) {
      this.toolIntervals.push([start, Math.max(start, end)])
      this.toolStarts.delete(toolId)
    }
    const totalDurationMs = Math.max(0, end - this.startedAt)
    const toolDurationMs = mergeToolIntervals(this.toolIntervals)
    const modelDurationMs = Math.max(0, totalDurationMs - toolDurationMs)
    const avgTtftMs = averageTtft(this.ttftSamples)
    const measuredTokPerSec =
      estimatedOutputTokens != null &&
      Number.isFinite(estimatedOutputTokens) &&
      estimatedOutputTokens > 0 &&
      modelDurationMs > 0
        ? estimatedOutputTokens / (modelDurationMs / 1000)
        : null
    return {
      totalDurationMs,
      toolDurationMs,
      modelDurationMs,
      avgTtftMs,
      stepCount: this.toolIds.size + this.modelSegments,
      measuredTokPerSec,
      recordedAt: end,
    }
  }
}

// ─── Persisted store ────────────────────────────────────────────────────

let records: StoredTurnTelemetry[] | null = null
let storageListenerBound = false
/** Every record key this window has seen/recorded (including evicted ones),
 *  so a persist re-read cannot resurrect an entry this window just evicted. */
const knownRecordKeys = new Set<string>()

function recordKey(scope: string | null, turnId: string): string {
  return `${scope ?? "local"}:${turnId}`
}

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null
    return window.localStorage ?? null
  } catch {
    return null
  }
}

function bindStorageListener(): void {
  if (storageListenerBound || typeof window === "undefined") return
  storageListenerBound = true
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === TURN_TELEMETRY_STORAGE_KEY) {
      records = null
    }
  })
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null
}

function finiteNonNegativeOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null
  return finiteNonNegative(value)
}

function parseRecord(value: unknown): StoredTurnTelemetry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.turnId !== "string" || raw.turnId.length === 0) return null
  const conversationId =
    typeof raw.conversationId === "number" &&
    Number.isFinite(raw.conversationId)
      ? raw.conversationId
      : null
  const scope =
    typeof raw.scope === "string" && raw.scope.length > 0 ? raw.scope : null
  if (!raw.telemetry || typeof raw.telemetry !== "object") return null
  const t = raw.telemetry as Record<string, unknown>
  const totalDurationMs = finiteNonNegative(t.totalDurationMs)
  const toolDurationMs = finiteNonNegative(t.toolDurationMs)
  const modelDurationMs = finiteNonNegative(t.modelDurationMs)
  const stepCount = finiteNonNegative(t.stepCount)
  const recordedAt = finiteNonNegative(t.recordedAt)
  if (
    totalDurationMs === null ||
    toolDurationMs === null ||
    modelDurationMs === null ||
    stepCount === null ||
    recordedAt === null
  ) {
    return null
  }
  return {
    turnId: raw.turnId,
    conversationId,
    scope,
    telemetry: {
      totalDurationMs,
      toolDurationMs,
      modelDurationMs,
      avgTtftMs: finiteNonNegativeOrNull(t.avgTtftMs),
      stepCount,
      measuredTokPerSec: finiteNonNegativeOrNull(t.measuredTokPerSec),
      recordedAt,
    },
  }
}

function readStoredRecords(): StoredTurnTelemetry[] {
  const s = storage()
  if (!s) return []
  let raw: string | null = null
  try {
    raw = s.getItem(TURN_TELEMETRY_STORAGE_KEY)
  } catch {
    return []
  }
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: StoredTurnTelemetry[] = []
    for (const item of parsed) {
      const record = parseRecord(item)
      if (record) out.push(record)
    }
    return out
  } catch {
    return []
  }
}

function loadRecords(): StoredTurnTelemetry[] {
  bindStorageListener()
  if (records) return records
  records = readStoredRecords()
  for (const record of records) {
    knownRecordKeys.add(recordKey(record.scope, record.turnId))
  }
  return records
}

function persistRecords(): void {
  const s = storage()
  if (!s || !records) return
  const scope = currentScope()
  // Re-read before writing so another window's new records are not clobbered.
  // Keep this window's MRU order, folding fresh foreign records in front.
  const fresh = readStoredRecords()
  const freshCurrent = fresh.filter((r) => r.scope === scope)
  const memoryCurrent = records.filter((r) => r.scope === scope)
  const freshExtras = freshCurrent.filter(
    (r) => !knownRecordKeys.has(recordKey(r.scope, r.turnId))
  )
  const mergedCurrent = [...freshExtras, ...memoryCurrent].slice(
    0,
    TURN_TELEMETRY_MAX_ENTRIES
  )
  const otherScopes = fresh.filter((r) => r.scope !== scope)
  const merged = [...mergedCurrent, ...otherScopes]
  for (const record of merged) {
    knownRecordKeys.add(recordKey(record.scope, record.turnId))
  }
  records = merged
  try {
    s.setItem(TURN_TELEMETRY_STORAGE_KEY, JSON.stringify(merged))
  } catch {
    /* quota / private mode / unavailable storage — keep the in-memory copy */
  }
}

/** Record a finished turn. Same `turnId` replaces its previous entry. */
export function recordTurnTelemetry(
  turnId: string,
  conversationId: number | null | undefined,
  telemetry: TurnTelemetry
): void {
  if (!turnId) return
  const scope = currentScope()
  const list = loadRecords()
  const record: StoredTurnTelemetry = {
    turnId,
    conversationId:
      conversationId != null &&
      Number.isFinite(conversationId) &&
      conversationId > 0
        ? conversationId
        : null,
    scope,
    telemetry: {
      totalDurationMs: Math.max(0, telemetry.totalDurationMs),
      toolDurationMs: Math.max(0, telemetry.toolDurationMs),
      modelDurationMs: Math.max(0, telemetry.modelDurationMs),
      avgTtftMs: telemetry.avgTtftMs,
      stepCount: Math.max(0, telemetry.stepCount),
      measuredTokPerSec: telemetry.measuredTokPerSec,
      recordedAt: telemetry.recordedAt,
    },
  }
  const existing = list.findIndex(
    (entry) => entry.scope === scope && entry.turnId === turnId
  )
  if (existing !== -1) list.splice(existing, 1)
  list.unshift(record)
  knownRecordKeys.add(recordKey(scope, turnId))
  let currentCount = 0
  for (let i = 0; i < list.length; ) {
    if (list[i].scope === scope) {
      currentCount += 1
      if (currentCount > TURN_TELEMETRY_MAX_ENTRIES) {
        list.splice(i, 1)
        continue
      }
    }
    i += 1
  }
  persistRecords()
}

/** Move a hit to the front of the in-memory LRU (persisted on next write). */
function touchRecord(record: StoredTurnTelemetry): void {
  const list = loadRecords()
  const index = list.indexOf(record)
  if (index <= 0) return
  list.splice(index, 1)
  list.unshift(record)
}

const LIVE_TURN_ID = /^live-(-?\d+)-(.+)$/

/** `live-<conversationId>-<messageId>[-<segment>]` vs stored message id. */
function liveIdMatches(
  renderedTurnId: string,
  storedMessageId: string
): boolean {
  const match = LIVE_TURN_ID.exec(renderedTurnId)
  if (!match) return false
  const rest = match[2]
  if (rest === storedMessageId) return true
  const segment = /^(.*)-\d+$/.exec(rest)
  return segment?.[1] === storedMessageId
}

/**
 * Find telemetry for a rendered completed turn:
 * 1. exact turn id;
 * 2. a live-promoted id (`live-<conversationId>-<liveMessageId>[-i]`) with a
 *    strict message-id match;
 * 3. fallback by the same positive DB conversation + completion time within
 *    ±10s (the backend reparse can rename the turn's id after completion).
 */
export function getTurnTelemetry(
  lookup: TurnTelemetryLookup
): TurnTelemetry | null {
  const scope = currentScope()
  const list = loadRecords().filter((record) => record.scope === scope)
  if (list.length === 0) return null
  const { turnId, conversationId, completedAtMs } = lookup

  if (turnId) {
    const exact = list.find((record) => record.turnId === turnId)
    if (exact) {
      touchRecord(exact)
      return exact.telemetry
    }
    const liveMatched = turnId.startsWith("live-")
      ? list.find((record) => liveIdMatches(turnId, record.turnId))
      : undefined
    if (liveMatched) {
      touchRecord(liveMatched)
      return liveMatched.telemetry
    }
  }

  const requestedConversationId =
    typeof conversationId === "number" &&
    Number.isFinite(conversationId) &&
    conversationId > 0
      ? conversationId
      : null
  if (
    requestedConversationId != null &&
    completedAtMs != null &&
    Number.isFinite(completedAtMs)
  ) {
    let best: StoredTurnTelemetry | null = null
    let bestDiff = Number.POSITIVE_INFINITY
    for (const record of list) {
      const recordConversationId = record.conversationId
      if (
        recordConversationId == null ||
        recordConversationId <= 0 ||
        recordConversationId !== requestedConversationId
      ) {
        continue
      }
      const diff = Math.abs(record.telemetry.recordedAt - completedAtMs)
      if (diff > TURN_TELEMETRY_MATCH_WINDOW_MS) continue
      if (
        diff < bestDiff ||
        (diff === bestDiff &&
          best != null &&
          record.telemetry.recordedAt > best.telemetry.recordedAt)
      ) {
        best = record
        bestDiff = diff
      }
    }
    if (best) {
      touchRecord(best)
      return best.telemetry
    }
  }

  return null
}

/** Clear memory and storage — tests only. */
export function resetTurnTelemetryStoreForTests(): void {
  records = null
  knownRecordKeys.clear()
  const s = storage()
  if (!s) return
  try {
    s.removeItem(TURN_TELEMETRY_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

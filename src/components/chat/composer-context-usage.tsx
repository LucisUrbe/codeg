"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react"
import { Coins } from "lucide-react"
import { useTranslations } from "next-intl"
import { useShallow } from "zustand/react/shallow"
import {
  useConnectionStore,
  useOptionalConnectionStore,
  type ConnectionStoreApi,
  type LiveMessage,
} from "@/contexts/acp-connections-context"
import { useTabStore } from "@/contexts/tab-context"
import {
  useConversationRuntimeStore,
  type BackgroundOverlayEntry,
} from "@/stores/conversation-runtime-store"
import { ComposerUsageLimits } from "@/components/usage-limits/composer-usage-limits"
import { useTokenOutputSpeed } from "@/hooks/use-token-output-speed"
import { useModelRateIndex } from "@/hooks/use-model-rate-index"
import { estimateItemCost, resolveRate } from "@/lib/model-api-rates"
import type { AgentType, MessageTurn, TurnUsage } from "@/lib/types"
import { formatTokenCount } from "@/lib/token-format"
import { formatContextWindowPercent } from "@/lib/context-window"
import {
  resolveContextWindow,
  type SessionUsagePair,
} from "@/lib/session-context-usage"
import {
  CACHE_HIT_RATE_DIGITS,
  cacheHitRatio,
  formatPercent,
  formatUsd,
} from "@/lib/token-usage"
import {
  computeOverallTokensPerSecond,
  formatTokenRate,
  formatTurnDuration,
  getTurnTelemetry,
} from "@/lib/turn-telemetry-store"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

const ICON_RADIUS = 6
const ICON_CENTER = 8
const ICON_VIEWBOX = 16
const ICON_CIRCUMFERENCE = 2 * Math.PI * ICON_RADIUS

interface LastTurnSnapshot {
  id: string | null
  usage: TurnUsage | null
  model: string | null
  durationMs: number | null
  completedAt: string | null
}

const EMPTY_LAST_TURN: LastTurnSnapshot = {
  id: null,
  usage: null,
  model: null,
  durationMs: null,
  completedAt: null,
}

/**
 * Aggregate the trailing consecutive assistant sub-turns the same way the
 * transcript merges a reply: summed usage/duration, latest completed_at, first
 * model in the run.
 */
function aggregateAssistantRun(
  turns: readonly MessageTurn[]
): LastTurnSnapshot {
  let end = -1
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "assistant") {
      end = i
      break
    }
  }
  if (end === -1) return EMPTY_LAST_TURN
  const start = (() => {
    let i = end
    while (i > 0 && turns[i - 1].role === "assistant") i -= 1
    return i
  })()
  let usage: TurnUsage | null = null
  let durationMs: number | null = null
  let completedAt: string | null = null
  let model: string | null = null
  for (let i = start; i <= end; i++) {
    const turn = turns[i]
    if (turn.usage) {
      if (!usage) usage = { ...turn.usage }
      else {
        usage.input_tokens += turn.usage.input_tokens
        usage.output_tokens += turn.usage.output_tokens
        usage.cache_creation_input_tokens +=
          turn.usage.cache_creation_input_tokens
        usage.cache_read_input_tokens += turn.usage.cache_read_input_tokens
      }
    }
    if (typeof turn.duration_ms === "number") {
      durationMs = (durationMs ?? 0) + turn.duration_ms
    }
    if (turn.completed_at) completedAt = turn.completed_at
    if (!model && turn.model) model = turn.model
  }
  if (!model) model = turns[end].model ?? null
  return { id: turns[start].id, usage, model, durationMs, completedAt }
}

const EMPTY_TURNS: readonly MessageTurn[] = []
const EMPTY_BACKGROUND_TURNS: readonly BackgroundOverlayEntry[] = []

interface TurnSources {
  localTurns: readonly MessageTurn[]
  backgroundTurns: readonly BackgroundOverlayEntry[]
  detailTurns: readonly MessageTurn[]
}

const EMPTY_TURN_SOURCES: TurnSources = {
  localTurns: EMPTY_TURNS,
  backgroundTurns: EMPTY_BACKGROUND_TURNS,
  detailTurns: EMPTY_TURNS,
}

function lastAssistantTurnSnapshot(sources: TurnSources): LastTurnSnapshot {
  const local = aggregateAssistantRun(sources.localTurns)
  if (local.id != null) return local
  if (sources.backgroundTurns.length > 0) {
    const background = aggregateAssistantRun(
      sources.backgroundTurns.map((entry) => entry.turn)
    )
    if (background.id != null) return background
  }
  return aggregateAssistantRun(sources.detailTurns)
}

function TurnSummaryCard({
  title,
  rows,
}: {
  title: string
  rows: Array<{ key: string; label: string; value: string }>
}) {
  return (
    <div className="space-y-1 border-t border-border pt-1.5">
      <div className="text-xs leading-none font-medium">{title}</div>
      <div className="space-y-0.5">
        {rows.map((row) => (
          <div
            key={row.key}
            className="flex items-center justify-between gap-2 py-0.5 text-xs leading-none text-muted-foreground"
          >
            <span className="whitespace-nowrap">{row.label}</span>
            <span className="shrink-0 tabular-nums">{row.value}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function LiveTurnSummary({
  connectionId,
  store,
}: {
  connectionId: string
  store: ConnectionStoreApi
}) {
  const t = useTranslations("Folder.statusBar.tokens")
  const liveStartedAt =
    store.getConnection(connectionId)?.liveMessage?.startedAt ?? null
  const [now, setNow] = useState(() => Date.now())
  const readMessage = useCallback((): LiveMessage | null => {
    const conn = store.getConnection(connectionId)
    if (conn?.status !== "prompting") return null
    return conn.liveMessage ?? null
  }, [store, connectionId])
  const speed = useTokenOutputSpeed(null, false, readMessage)

  useEffect(() => {
    const tick = () => setNow(Date.now())
    const resume = setTimeout(tick, 0)
    const timer = setInterval(tick, 1_000)
    return () => {
      clearTimeout(resume)
      clearInterval(timer)
    }
  }, [])

  const rows: Array<{ key: string; label: string; value: string }> = []
  if (liveStartedAt != null) {
    rows.push({
      key: "elapsed",
      label: t("turnElapsed"),
      value: formatTurnDuration(Math.max(0, now - liveStartedAt)),
    })
  }
  if (speed != null) {
    rows.push({
      key: "speed",
      label: t("turnSpeed"),
      value: formatTokenRate(speed),
    })
  }
  if (rows.length === 0) return null
  return <TurnSummaryCard title={t("turnSummary")} rows={rows} />
}

function LastTurnSummary({
  runtimeConversationId,
  telemetryConversationId,
}: {
  runtimeConversationId: number | null
  telemetryConversationId: number | null
}) {
  const t = useTranslations("Folder.statusBar.tokens")
  const turnSources = useConversationRuntimeStore(
    useShallow((state): TurnSources => {
      if (runtimeConversationId == null) return EMPTY_TURN_SOURCES
      const session = state.byConversationId.get(runtimeConversationId)
      if (!session) return EMPTY_TURN_SOURCES
      return {
        localTurns: session.localTurns ?? EMPTY_TURNS,
        backgroundTurns: session.backgroundTurns ?? EMPTY_BACKGROUND_TURNS,
        detailTurns: session.detail?.turns ?? EMPTY_TURNS,
      }
    })
  )
  const lastTurn = useMemo(
    () => lastAssistantTurnSnapshot(turnSources),
    [turnSources]
  )
  const completedAtMs = useMemo(() => {
    if (!lastTurn.completedAt) return null
    const ms = Date.parse(lastTurn.completedAt)
    return Number.isFinite(ms) ? ms : null
  }, [lastTurn.completedAt])
  const telemetry = getTurnTelemetry({
    turnId: lastTurn.id,
    conversationId: telemetryConversationId,
    completedAtMs,
  })
  const durationMs = lastTurn.durationMs
  const hasTurnUsage =
    lastTurn.usage != null &&
    lastTurn.usage.input_tokens +
      lastTurn.usage.output_tokens +
      lastTurn.usage.cache_creation_input_tokens +
      lastTurn.usage.cache_read_input_tokens >
      0
  const rateIndex = useModelRateIndex(hasTurnUsage && lastTurn.model != null)
  const costUsd = useMemo(() => {
    if (!rateIndex || !lastTurn.usage || !lastTurn.model) return null
    const rate = resolveRate(rateIndex, lastTurn.model)
    if (!rate) return null
    const cost = estimateItemCost(
      {
        input_tokens: lastTurn.usage.input_tokens,
        output_tokens: lastTurn.usage.output_tokens,
        cache_creation_tokens: lastTurn.usage.cache_creation_input_tokens,
        cache_read_tokens: lastTurn.usage.cache_read_input_tokens,
      },
      rate
    )
    return cost.usd
  }, [rateIndex, lastTurn.usage, lastTurn.model])

  const elapsedMs =
    telemetry && telemetry.totalDurationMs > 0
      ? telemetry.totalDurationMs
      : typeof durationMs === "number" && durationMs > 0
        ? durationMs
        : null
  const speed = computeOverallTokensPerSecond(
    lastTurn.usage,
    durationMs,
    telemetry
  )

  const rows: Array<{ key: string; label: string; value: string }> = []
  if (elapsedMs != null) {
    rows.push({
      key: "elapsed",
      label: t("turnElapsed"),
      value: formatTurnDuration(elapsedMs),
    })
  }
  if (speed != null) {
    rows.push({
      key: "speed",
      label: t("turnSpeed"),
      value: formatTokenRate(speed),
    })
  }
  if (costUsd != null) {
    rows.push({
      key: "cost",
      label: t("turnCost"),
      value: formatUsd(costUsd),
    })
  }
  if (rows.length === 0) return null
  return <TurnSummaryCard title={t("turnSummary")} rows={rows} />
}

function SessionTurnSummary({
  connectionId,
  store,
  runtimeConversationId,
  telemetryConversationId,
}: {
  connectionId: string | null
  store: ConnectionStoreApi | null
  runtimeConversationId: number | null
  telemetryConversationId: number | null
}) {
  const subscribeConn = useCallback(
    (cb: () => void) => {
      if (!connectionId || !store) return () => {}
      return store.subscribeKey(connectionId, cb)
    },
    [store, connectionId]
  )
  const getLiveStreamingId = useCallback(() => {
    if (!connectionId || !store) return null
    const conn = store.getConnection(connectionId)
    if (conn?.status !== "prompting") return null
    return conn.liveMessage?.id ?? null
  }, [store, connectionId])
  const liveStreamingId = useSyncExternalStore(
    subscribeConn,
    getLiveStreamingId,
    getLiveStreamingId
  )
  if (liveStreamingId && connectionId && store) {
    return (
      <LiveTurnSummary
        key={`${connectionId}:${liveStreamingId}`}
        connectionId={connectionId}
        store={store}
      />
    )
  }
  return (
    <LastTurnSummary
      runtimeConversationId={runtimeConversationId}
      telemetryConversationId={telemetryConversationId}
    />
  )
}

export interface SessionContextUsageProps {
  /** Runtime conversation id whose per-conversation stats/turns to read. */
  conversationId: number | null
  /** Live connection key to read context-window usage from. */
  connectionId: string | null
  /**
   * Last-known context window occupancy retained after a child connection
   * detaches. Only `{used, size}` — never cumulative token totals.
   */
  fallbackUsage?: SessionUsagePair | null
  /** Optional agent for the account-limits section (composer only). */
  agentType?: AgentType | null
  className?: string
}

/**
 * Context-window usage circle (+ token breakdown popover) for an explicit
 * conversation/connection pair — no tab required. Used by the composer through
 * `ComposerContextUsage` and by sub-agent viewers with the child's own ids.
 *
 * Metrics stay strictly separate: the ring is context-window utilization
 * (used / max), the breakdown below is cumulative session tokens, and the
 * optional limits section is the account's quota. Missing/zero occupancy is
 * treated as absent, never rendered as `0%`.
 */
function ContextUsageView({
  conversationId,
  connectionId,
  fallbackUsage = null,
  agentType = null,
  className,
  store,
}: SessionContextUsageProps & { store: ConnectionStoreApi | null }) {
  const t = useTranslations("Folder.statusBar.tokens")
  // Per-conversation session stats, read straight from the runtime store that
  // already holds them for every loaded/tiled conversation and viewer.
  const sessionStats = useConversationRuntimeStore((s) =>
    conversationId != null
      ? (s.byConversationId.get(conversationId)?.sessionStats ?? null)
      : null
  )
  const telemetryConversationId = useConversationRuntimeStore((s) => {
    if (conversationId == null) return null
    const session = s.byConversationId.get(conversationId)
    if (!session) return null
    return (
      session.dbConversationId ?? (conversationId > 0 ? conversationId : null)
    )
  })

  const subscribeConn = useCallback(
    (cb: () => void) => {
      if (!connectionId || !store) return () => {}
      return store.subscribeKey(connectionId, cb)
    },
    [store, connectionId]
  )
  // The connection's `usage` alone, not the connection: the connection is a
  // new object on every event a streaming reply brings, and reading it whole
  // drew this ring and its popover again some forty times a second for figures
  // that change once a turn or so.
  const getUsageSnapshot = useCallback(
    () =>
      connectionId && store
        ? store.getConnection(connectionId)?.usage
        : undefined,
    [store, connectionId]
  )
  const liveUsage = useSyncExternalStore(
    subscribeConn,
    getUsageSnapshot,
    getUsageSnapshot
  )
  // The usage report this session's own login draws on, when the backend
  // bound one (a hook may have moved the agent off its configured account):
  // the limits below are that login's.
  const getUsageReportId = useCallback(
    () =>
      connectionId && store
        ? (store.getConnection(connectionId)?.usageReportId ?? null)
        : null,
    [store, connectionId]
  )
  const usageReportId = useSyncExternalStore(
    subscribeConn,
    getUsageReportId,
    getUsageReportId
  )

  const contextWindow = resolveContextWindow({
    liveUsage,
    fallbackUsage,
    sessionStats,
  })
  const { contextUsed, contextMax, contextPercent } = contextWindow
  const hasContext = contextPercent != null

  const usage = sessionStats?.total_usage
  // All-zero counters are "nobody said", not "nothing was spent" — the same
  // judgement the cache rows below already make, applied to the whole section.
  // A session that produced replies cannot have cost zero tokens; qoder zeroes
  // every counter for its own hosted models (see `QODER_EXPOSE_TOKEN_USAGE` in
  // the registry), and a breakdown of zeros reads as a broken counter. Those
  // sessions still light the ring — qoder states its occupancy separately, as
  // a ratio that survives the redaction.
  const hasUsage =
    usage != null &&
    usage.input_tokens +
      usage.output_tokens +
      usage.cache_creation_input_tokens +
      usage.cache_read_input_tokens >
      0
  const fallbackTotal = hasUsage
    ? usage.input_tokens +
      usage.output_tokens +
      usage.cache_creation_input_tokens +
      usage.cache_read_input_tokens
    : null
  const reportedTotal = sessionStats?.total_tokens
  const total =
    reportedTotal != null && reportedTotal > 0 ? reportedTotal : fallbackTotal

  const dashOffset = ICON_CIRCUMFERENCE * (1 - (contextPercent ?? 0) / 100)

  const rows: {
    key: "input" | "output" | "cacheRead" | "cacheWrite" | "total"
    value: number
  }[] = []
  if (hasUsage) {
    rows.push(
      { key: "input", value: usage.input_tokens },
      { key: "output", value: usage.output_tokens },
      { key: "cacheRead", value: usage.cache_read_input_tokens },
      { key: "cacheWrite", value: usage.cache_creation_input_tokens }
    )
  }
  if (total != null) {
    rows.push({ key: "total", value: total })
  }

  const hasTokenSection = rows.length > 0

  // Cache hit rate, by the dashboard's definition (one shared `cacheHitRatio`,
  // so the popover and the Token Usage page can never disagree about what the
  // number means): cache reads over everything that entered as context.
  //
  // Gated on the session having ANY cache activity. Plenty of backends — a
  // self-hosted OpenAI-compatible endpoint above all — report no cache counters
  // at all, and codeg cannot tell "the cache did nothing" from "nobody said".
  // Rendering a confident `0.0%` for the latter is worse than rendering
  // nothing. A session with writes but no reads yet is genuinely 0% and still
  // shows.
  const hasCacheActivity =
    hasUsage &&
    usage.cache_read_input_tokens + usage.cache_creation_input_tokens > 0
  const cacheHit = hasCacheActivity
    ? cacheHitRatio(
        usage.input_tokens,
        usage.cache_creation_input_tokens,
        usage.cache_read_input_tokens
      )
    : null

  if (!hasContext && !hasTokenSection) return null

  // Native hover hint mirroring the popover's headline (the popover stays for
  // the full breakdown on click).
  const triggerTitle = hasContext
    ? contextUsed != null && contextMax != null
      ? `${t("contextWindow")}: ${formatContextWindowPercent(contextPercent)} (${formatTokenCount(contextUsed)} / ${formatTokenCount(contextMax)})`
      : `${t("contextWindow")}: ${formatContextWindowPercent(contextPercent)}`
    : `${t("tokenUsage")}: ${formatTokenCount(total ?? 0)}`

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          title={triggerTitle}
          className={`flex items-center gap-1 hover:text-foreground transition-colors${className ? ` ${className}` : ""}`}
        >
          {hasContext ? (
            <>
              <svg
                aria-label={t("contextWindowUsageAria")}
                className="size-3.5"
                viewBox={`0 0 ${ICON_VIEWBOX} ${ICON_VIEWBOX}`}
              >
                <circle
                  cx={ICON_CENTER}
                  cy={ICON_CENTER}
                  r={ICON_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  opacity="0.25"
                />
                <circle
                  cx={ICON_CENTER}
                  cy={ICON_CENTER}
                  r={ICON_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeDasharray={`${ICON_CIRCUMFERENCE} ${ICON_CIRCUMFERENCE}`}
                  strokeDashoffset={dashOffset}
                  style={{
                    transformOrigin: "center",
                    transform: "rotate(-90deg)",
                  }}
                  opacity="0.75"
                />
              </svg>
              <span>{formatContextWindowPercent(contextPercent)}</span>
            </>
          ) : (
            <>
              <Coins className="size-3.5" />
              <span>{formatTokenCount(total ?? 0)}</span>
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-56 gap-2 p-3 text-xs">
        {hasContext || cacheHit != null ? (
          <div
            className={`space-y-1 ${
              hasUsage ? "mb-0.5 border-b border-border pb-0.5" : ""
            }`}
          >
            {hasContext ? (
              <>
                <div className="flex items-center justify-between gap-2 text-xs font-medium whitespace-nowrap">
                  <span>{t("contextWindow")}</span>
                  <span className="tabular-nums shrink-0">
                    {formatContextWindowPercent(contextPercent)}
                  </span>
                </div>
                <div className="relative h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className="absolute inset-y-0 left-0 bg-foreground/70"
                    style={{ width: `${contextPercent ?? 0}%` }}
                  />
                </div>
                {/* Dropped entirely rather than shown as "--": an agent can
                    state its occupancy as a percentage without ever naming the
                    two token counts behind it (qoder does exactly that once it
                    has redacted them), and a labelled row with nothing in it
                    reads as a figure that failed to load rather than one that
                    was never reported. */}
                {contextUsed != null && contextMax != null ? (
                  <div className="flex items-center justify-between text-xs leading-none text-muted-foreground">
                    <span>{t("usedMax")}</span>
                    <span className="tabular-nums">
                      {`${formatTokenCount(contextUsed)} / ${formatTokenCount(contextMax)}`}
                    </span>
                  </div>
                ) : null}
              </>
            ) : null}
            {/* Sits with the context figures rather than under the token
                breakdown: it is a ratio, not a count, and a rule of its own
                above it only fenced off a single line. */}
            {cacheHit != null ? (
              <div className="flex items-center justify-between gap-2 text-xs leading-none text-muted-foreground">
                <span className="whitespace-nowrap">{t("cacheHit")}</span>
                <span className="tabular-nums shrink-0">
                  {formatPercent(cacheHit, CACHE_HIT_RATE_DIGITS)}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
        {hasTokenSection ? (
          <>
            <div className="mb-0 mt-0.5 text-xs leading-none font-medium">
              {t("tokenUsage")}
            </div>
            <div className="space-y-0">
              {rows.map((row) => (
                <div
                  key={row.key}
                  className={`flex items-center justify-between py-0.5 text-xs leading-none ${
                    row.key === "total"
                      ? "mt-0.5 border-t border-border pt-0.5 font-medium"
                      : "text-muted-foreground"
                  }`}
                >
                  <span>{t(row.key)}</span>
                  <span className="tabular-nums">
                    {formatTokenCount(row.value)}
                  </span>
                </div>
              ))}
            </div>
          </>
        ) : null}
        <SessionTurnSummary
          connectionId={connectionId}
          store={store}
          runtimeConversationId={conversationId}
          telemetryConversationId={telemetryConversationId}
        />
        {agentType ? (
          <ComposerUsageLimits agentType={agentType} reportId={usageReportId} />
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/**
 * Context-window usage circle for an explicit conversation/connection pair.
 * Reads the live connection store optionally so non-tab surfaces (docked and
 * drawer sub-agent viewers) can use it without faking a tab.
 */
export function SessionContextUsage(props: SessionContextUsageProps) {
  const store = useOptionalConnectionStore()
  return <ContextUsageView {...props} store={store} />
}

/**
 * Context-window usage circle (+ token breakdown popover) shown in the row below
 * the composer. Scoped to its own conversation via `tabId`: the live context
 * window comes from that tab's connection (`contextKey`), and the fallback /
 * token breakdown from that conversation's own runtime-store session stats — so
 * every loaded/tiled composer shows its own context, not the active one's.
 *
 * With `agentType`, the popover ends with the limits of the account that
 * agent draws on — the session's own login's, once the backend bound it.
 */
export function ComposerContextUsage({
  tabId,
  agentType = null,
}: {
  tabId: string | null
  agentType?: AgentType | null
}) {
  const store = useConnectionStore()
  // This tab's own conversation → its per-conversation session stats, read
  // straight from the runtime store where every panel already keeps them (keyed
  // by the tab's runtime conversation id — the same resolution the panel uses
  // for `effectiveConversationId`: runtimeConversationId ?? conversationId).
  // Reading per-conversation (rather than one shared "active session" value) is
  // what lets every loaded / tiled composer show its own context.
  const runtimeConversationId = useTabStore((s) => {
    const tab = s.tabs.find((x) => x.id === tabId)
    if (!tab || tab.kind !== "conversation") return null
    return tab.runtimeConversationId ?? tab.conversationId ?? null
  })
  return (
    <ContextUsageView
      conversationId={runtimeConversationId}
      connectionId={tabId}
      agentType={agentType}
      store={store}
    />
  )
}

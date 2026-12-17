"use client"

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { useModelRateIndex } from "@/hooks/use-model-rate-index"
import {
  estimateItemCost,
  resolveRate,
  type ModelApiRate,
} from "@/lib/model-api-rates"
import {
  CACHE_HIT_RATE_DIGITS,
  cacheHitRatio,
  formatPercent,
  formatUsd,
} from "@/lib/token-usage"
import { formatTokenCount } from "@/lib/token-format"
import {
  computeOverallTokensPerSecond,
  formatTokenRate,
  formatTurnDuration,
  type TurnTelemetry,
} from "@/lib/turn-telemetry-store"
import { cn } from "@/lib/utils"
import type { TurnUsage } from "@/lib/types"

interface TurnStatsBreakdownProps {
  usage?: TurnUsage | null
  durationMs?: number | null
  telemetry: TurnTelemetry | null
  /** Steps computed from the reply's parts; falls back to telemetry.stepCount. */
  stepCount: number
  model?: string | null
  models?: string[]
}

/**
 * Tool-call count + model-segment count for a completed reply, computed from
 * the adapted parts when the persisted turn carries no live telemetry. A model
 * segment is a run of text/reasoning separated by tool calls.
 */
export function computeTurnStepCount(parts: AdaptedContentPart[]): number {
  const counter = { toolCalls: 0, segments: 0, inModelSegment: false }
  const seenTools = new Set<string>()
  const noteTool = (id: string | null | undefined): void => {
    if (id) {
      if (seenTools.has(id)) return
      seenTools.add(id)
    }
    counter.toolCalls += 1
  }
  const visit = (part: AdaptedContentPart): void => {
    switch (part.type) {
      case "text":
        if (part.text.trim().length === 0) return
        if (!counter.inModelSegment) {
          counter.segments += 1
          counter.inModelSegment = true
        }
        return
      case "reasoning":
        if (part.content.trim().length === 0) return
        if (!counter.inModelSegment) {
          counter.segments += 1
          counter.inModelSegment = true
        }
        return
      case "tool-call":
        noteTool(part.toolCallId)
        counter.inModelSegment = false
        return
      case "tool-result":
        counter.inModelSegment = false
        return
      case "delegation-status-group":
      case "background-task-group":
        for (const poll of part.polls) noteTool(poll.toolCallId)
        counter.inModelSegment = false
        return
      case "goal-run":
        noteTool(part.start.toolCallId)
        if (part.end) noteTool(part.end.toolCallId)
        counter.inModelSegment = false
        for (const item of part.items) visit(item)
        counter.inModelSegment = false
        return
      default:
        counter.inModelSegment = false
    }
  }
  for (const part of parts) visit(part)
  return counter.toolCalls + counter.segments
}

interface BreakdownRow {
  key: string
  label: string
  value: string
  className?: string
}

export function TurnStatsBreakdown({
  usage,
  durationMs,
  telemetry,
  stepCount,
  model,
  models,
}: TurnStatsBreakdownProps) {
  const t = useTranslations("Folder.chat.messageList")

  const hasTokenCounts =
    usage != null &&
    usage.input_tokens +
      usage.output_tokens +
      usage.cache_creation_input_tokens +
      usage.cache_read_input_tokens >
      0

  const modelIds = useMemo(() => {
    const raw = [...(models ?? []), ...(model ? [model] : [])]
    return [...new Set(raw.filter((id) => id.trim().length > 0))]
  }, [models, model])
  const canPrice = hasTokenCounts && modelIds.length > 0
  const rateIndex = useModelRateIndex(canPrice)

  const costUsd = useMemo(() => {
    if (!rateIndex || !usage || !hasTokenCounts) return null
    let rate: ModelApiRate | null = null
    for (const id of modelIds) {
      rate = resolveRate(rateIndex, id)
      if (rate) break
    }
    if (!rate) return null
    const cost = estimateItemCost(
      {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_creation_tokens: usage.cache_creation_input_tokens,
        cache_read_tokens: usage.cache_read_input_tokens,
      },
      rate
    )
    return cost.usd
  }, [rateIndex, usage, hasTokenCounts, modelIds])

  const rows: BreakdownRow[] = []

  const rate = computeOverallTokensPerSecond(usage, durationMs, telemetry)
  if (rate != null) {
    rows.push({
      key: "overall",
      label: t("turnStatsOverall"),
      value: formatTokenRate(rate),
    })
  }

  const elapsedMs =
    telemetry && telemetry.totalDurationMs > 0
      ? telemetry.totalDurationMs
      : typeof durationMs === "number" && durationMs > 0
        ? durationMs
        : null
  if (elapsedMs != null) {
    rows.push({
      key: "elapsed",
      label: t("turnStatsElapsed"),
      value: formatTurnDuration(elapsedMs),
    })
  }

  if (telemetry && telemetry.modelDurationMs > 0) {
    rows.push({
      key: "model",
      label: t("turnStatsModelTime"),
      value: formatTurnDuration(telemetry.modelDurationMs),
    })
  }

  if (telemetry && telemetry.toolDurationMs > 0) {
    rows.push({
      key: "tool",
      label: t("turnStatsToolTime"),
      value: formatTurnDuration(telemetry.toolDurationMs),
    })
  }

  if (telemetry?.avgTtftMs != null) {
    rows.push({
      key: "ttft",
      label: t("turnStatsAvgFirstToken"),
      value: formatTurnDuration(telemetry.avgTtftMs),
    })
  }

  const steps = stepCount > 0 ? stepCount : (telemetry?.stepCount ?? 0)
  if (steps > 0) {
    rows.push({
      key: "steps",
      label: t("turnStatsSteps"),
      value: String(steps),
    })
  }

  if (hasTokenCounts && usage) {
    const totalInput =
      usage.input_tokens +
      usage.cache_read_input_tokens +
      usage.cache_creation_input_tokens
    rows.push({
      key: "tokens",
      label: t("turnStatsTokens"),
      value: `${formatTokenCount(totalInput)} ↑ · ${formatTokenCount(usage.output_tokens)} ↓`,
    })
  }

  const hasCacheActivity =
    hasTokenCounts &&
    usage != null &&
    usage.cache_read_input_tokens + usage.cache_creation_input_tokens > 0
  const cacheHit =
    hasCacheActivity && usage
      ? cacheHitRatio(
          usage.input_tokens,
          usage.cache_creation_input_tokens,
          usage.cache_read_input_tokens
        )
      : null
  if (cacheHit != null) {
    rows.push({
      key: "cache",
      label: t("turnStatsCacheHitRate"),
      value: formatPercent(cacheHit, CACHE_HIT_RATE_DIGITS),
      className:
        cacheHit >= 0.5 ? "text-emerald-500 dark:text-emerald-400" : undefined,
    })
  }

  if (costUsd != null) {
    rows.push({
      key: "cost",
      label: t("turnStatsCost"),
      value: formatUsd(costUsd),
    })
  }

  if (rows.length === 0) return null

  return (
    <div className="mt-1.5 w-fit min-w-[14rem] max-w-sm rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
        {rows.map((row) => (
          <div key={row.key} className="contents">
            <dt className="whitespace-nowrap text-muted-foreground">
              {row.label}
            </dt>
            <dd
              className={cn(
                "whitespace-nowrap text-right font-mono tabular-nums",
                row.className
              )}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

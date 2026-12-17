"use client"

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import { SessionContextUsage } from "@/components/chat/composer-context-usage"
import { ChildSessionStopButton } from "@/components/message/child-session-stop-control"
import { DelegationStatusWord } from "@/components/message/delegation-status-badge"
import { useOptionalDelegation } from "@/contexts/delegation-context"
import { useChildSessionTelemetry } from "@/hooks/use-child-session-telemetry"
import type { DelegationCardStatus } from "@/lib/delegation-card"
import { formatContextWindowPercent } from "@/lib/context-window"
import type { AgentType } from "@/lib/types"
import { cn } from "@/lib/utils"

export interface ChildSessionTelemetryControlsProps {
  conversationId: number | null
  connectionId: string | null
  agentType: AgentType | null
  /** Known card/persisted status; terminal states hide the stop control. */
  status?: DelegationCardStatus | null
  errorCode?: string
  /** Render the verified status word here (fallback drawer); the docked header
   *  renders its own status node beside this slot. */
  showStatus?: boolean
  className?: string
}

/**
 * Compact read-only telemetry (verified model, context usage) + targeted stop
 * for a Codeg delegation child. Never rendered for native harness sessions,
 * and never borrows the parent's tab, connection or account data: every value
 * comes from the child's own ids or reads as absent.
 */
export function ChildSessionTelemetryControls({
  conversationId,
  connectionId,
  agentType,
  status = null,
  errorCode,
  showStatus = false,
  className,
}: ChildSessionTelemetryControlsProps) {
  const t = useTranslations("Folder.subAgents")
  const delegation = useOptionalDelegation()
  const binding = useMemo(() => {
    if (!delegation || conversationId == null) return undefined
    return delegation.findByChildConversationId(conversationId)
  }, [delegation, conversationId])

  const telemetry = useChildSessionTelemetry({
    conversationId,
    connectionId,
    agentType,
  })

  const bindingStatus = binding?.status ?? null
  const baseStatus: DelegationCardStatus | null =
    status ??
    bindingStatus ??
    (telemetry.liveStatus === "prompting" ? "running" : null)
  const effectiveStatus: DelegationCardStatus | null =
    baseStatus === "running" && telemetry.awaitingUser ? "waiting" : baseStatus
  const terminalStatus: DelegationCardStatus | null =
    status === "ok" || status === "err"
      ? status
      : bindingStatus === "ok" || bindingStatus === "err"
        ? bindingStatus
        : baseStatus
  const effectiveErrorCode = errorCode ?? binding?.errorCode

  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {telemetry.model ? (
        <span
          title={telemetry.model}
          className="max-w-24 shrink truncate text-2xs text-muted-foreground"
        >
          {telemetry.model}
        </span>
      ) : null}
      {showStatus && effectiveStatus ? (
        effectiveStatus === "waiting" && telemetry.awaitingUser ? (
          <span className="shrink-0 text-2xs text-tone-warning">
            {t("awaitingUser")}
          </span>
        ) : (
          <span className="flex shrink-0 items-center text-2xs">
            <DelegationStatusWord
              status={effectiveStatus}
              errorCode={effectiveErrorCode}
            />
          </span>
        )
      ) : null}
      <SessionContextUsage
        conversationId={conversationId}
        connectionId={connectionId}
        fallbackUsage={telemetry.retainedUsage}
        className="shrink-0 text-2xs"
      />
      <ChildSessionStopButton
        connectionId={connectionId}
        status={terminalStatus}
      />
    </span>
  )
}

/**
 * Read-only telemetry for a native harness sub-agent (`agentSession`). Only
 * shows verified values already present on the request or loaded detail; no
 * stop control (native harnesses have no targeted cancel here).
 */
export function NativeSessionTelemetryView({
  model,
  contextPercent,
  className,
}: {
  model: string | null
  contextPercent: number | null
  className?: string
}) {
  const t = useTranslations("Folder.statusBar.tokens")
  if (model == null && contextPercent == null) return null
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {model ? (
        <span
          title={model}
          className="max-w-24 shrink truncate text-2xs text-muted-foreground"
        >
          {model}
        </span>
      ) : null}
      {contextPercent != null ? (
        <span
          title={`${t("contextWindow")}: ${formatContextWindowPercent(contextPercent)}`}
          className="shrink-0 text-2xs text-muted-foreground tabular-nums"
        >
          {formatContextWindowPercent(contextPercent)}
        </span>
      ) : null}
    </span>
  )
}

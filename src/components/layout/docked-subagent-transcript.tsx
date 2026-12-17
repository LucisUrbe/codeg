"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { ChevronLeft, ExternalLink, Loader2, X } from "lucide-react"

import { AgentIcon } from "@/components/agent-icon"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import { formatConversationTitle } from "@/lib/conversation-title"
import { getAgentLabel } from "@/lib/custom-agents"
import { useDelegationCardModel } from "@/hooks/use-delegation-card-model"
import { useDbChildViewerModel } from "@/components/message/db-child-viewer-model"
import {
  DelegationIdentityAvatar,
  DelegationIdentityName,
} from "@/components/message/delegation-identity"
import { DelegationStatusWord } from "@/components/message/delegation-status-badge"
import {
  ChildSessionTelemetryControls,
  NativeSessionTelemetryView,
} from "@/components/message/child-session-telemetry"
import { AgentSessionTranscriptView } from "@/components/message/subagent-session-dialog"
import {
  telemetryFromRequest,
  type NativeSessionTelemetry,
} from "@/lib/native-session-telemetry"
import { LiveTranscriptView } from "@/components/message/live-transcript-view"
import { SessionViewerHost } from "@/components/message/session-viewer-host"
import {
  DockedViewerScope,
  useOptionalDockedSubagentContext,
  type DockedSubagentEntry,
} from "@/contexts/docked-subagent-context"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useSubsessionTreeStore } from "@/stores/subsession-tree-store"
import { useTabStore } from "@/contexts/tab-context"
import type { AgentType, ConversationStatus } from "@/lib/types"

interface DockedSubagentTranscriptViewProps {
  entry: DockedSubagentEntry
  stackLength: number
  /** One level back: pops a grandchild or returns to the list at top level. */
  onBack: () => void
  onClose: () => void
}

const HEADER_BUTTON_CLASS =
  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"

/** Minimal per-tab info needed for the "open in tab" action. */
function useChildTabTarget(
  conversationId: number | null,
  agentType: AgentType | null,
  parentConversationId?: number | null,
  fallbackTitle?: string | null
) {
  const childrenByParent = useSubsessionTreeStore((s) => s.childrenByParent)
  const conversations = useAppWorkspaceStore((s) => s.conversations)
  const activeFolderId = useTabStore((s) => {
    const active = s.rawTabs.find((tab) => tab.id === s.activeTabId)
    return active?.folderId ?? null
  })

  return useMemo(() => {
    if (conversationId == null || agentType == null) return null
    let summary: (typeof conversations)[number] | undefined
    for (const kids of childrenByParent.values()) {
      summary = kids.find((c) => c.id === conversationId)
      if (summary) break
    }
    if (!summary) {
      summary = conversations.find((c) => c.id === conversationId)
    }
    let parentFolderId: number | null = null
    if (parentConversationId != null) {
      for (const kids of childrenByParent.values()) {
        const parent = kids.find((c) => c.id === parentConversationId)
        if (parent) {
          parentFolderId = parent.folder_id
          break
        }
      }
      if (parentFolderId == null) {
        parentFolderId =
          conversations.find((c) => c.id === parentConversationId)?.folder_id ??
          null
      }
    }
    const folderId = summary?.folder_id ?? parentFolderId ?? activeFolderId
    if (folderId == null) return null
    return {
      folderId,
      conversationId,
      agentType: summary?.agent_type ?? agentType,
      title: summary?.title ?? fallbackTitle ?? null,
    }
  }, [
    conversationId,
    agentType,
    parentConversationId,
    fallbackTitle,
    childrenByParent,
    conversations,
    activeFolderId,
  ])
}

function openChildInTab(target: {
  folderId: number
  conversationId: number
  agentType: AgentType
  title: string | null
}) {
  useTabStore
    .getState()
    .openTab(
      target.folderId,
      target.conversationId,
      target.agentType,
      true,
      target.title ?? undefined
    )
}

function DockedHeader({
  onBack,
  backLabel,
  leading,
  title,
  subtitle,
  telemetry,
  status,
  openInTab,
  onOpenTab,
  onClose,
}: {
  onBack: () => void
  backLabel: string
  leading: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  telemetry?: ReactNode
  status?: ReactNode
  openInTab: boolean
  onOpenTab?: () => void
  onClose: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  return (
    <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
      <button
        type="button"
        onClick={onBack}
        aria-label={backLabel}
        title={backLabel}
        className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ChevronLeft className="size-3.5 shrink-0" aria-hidden />
        <span className="max-w-24 truncate">{backLabel}</span>
      </button>
      {leading}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-foreground">
          {title}
        </div>
        {subtitle ? (
          <div className="min-w-0 truncate text-xs text-muted-foreground">
            {subtitle}
          </div>
        ) : null}
      </div>
      {/* P2: compact telemetry (model / status / usage / stop) plus actions. */}
      <div
        data-docked-header-slot="telemetry-stop"
        className="flex min-w-0 shrink items-center justify-end gap-1.5 whitespace-nowrap"
      >
        {telemetry}
        {status}
        {openInTab && onOpenTab ? (
          <button
            type="button"
            onClick={onOpenTab}
            aria-label={t("openInTab")}
            title={t("openInTab")}
            className={HEADER_BUTTON_CLASS}
          >
            <ExternalLink className="size-3.5" aria-hidden />
          </button>
        ) : null}
        <button
          type="button"
          onClick={onClose}
          aria-label={t("close")}
          title={t("close")}
          className={HEADER_BUTTON_CLASS}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
    </header>
  )
}

function DockedPanelShell({
  kind,
  children,
}: {
  kind: DockedSubagentEntry["kind"]
  children: ReactNode
}) {
  return (
    <DockedViewerScope>
      <div
        data-docked-viewer=""
        data-docked-kind={kind}
        className="flex h-full min-h-0 flex-col overflow-hidden select-text"
      >
        {children}
      </div>
    </DockedViewerScope>
  )
}

function PendingBody({
  message,
  spinning = true,
}: {
  message: string
  spinning?: boolean
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
      {spinning ? (
        <Loader2 className="size-4 animate-spin" aria-hidden />
      ) : null}
      <p>{message}</p>
    </div>
  )
}

function DeletedBody({ message }: { message: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-muted-foreground">
      <p>{message}</p>
    </div>
  )
}

export function DockedSubagentTranscriptView({
  entry,
  stackLength,
  onBack,
  onClose,
}: DockedSubagentTranscriptViewProps) {
  if (entry.kind === "delegation") {
    return (
      <DockedDelegationView
        key={entry.source.parentToolUseId}
        entry={entry}
        stackLength={stackLength}
        onBack={onBack}
        onClose={onClose}
      />
    )
  }
  if (entry.kind === "dbChild") {
    return (
      <DockedDbChildView
        key={`${entry.conversationId}:${entry.parentToolUseId ?? ""}`}
        entry={entry}
        stackLength={stackLength}
        onBack={onBack}
        onClose={onClose}
      />
    )
  }
  return (
    <DockedAgentSessionView
      key={`${entry.agentType}:${entry.sessionId}`}
      entry={entry}
      stackLength={stackLength}
      onBack={onBack}
      onClose={onClose}
    />
  )
}

function useDockedUnavailable(gone: boolean, stackLength: number) {
  const docked = useOptionalDockedSubagentContext()
  useEffect(() => {
    if (!gone || !docked) return
    if (stackLength > 1) docked.pop()
    else docked.backToList()
  }, [gone, stackLength, docked])
}

function DockedDelegationView({
  entry,
  stackLength,
  onBack,
  onClose,
}: {
  entry: Extract<DockedSubagentEntry, { kind: "delegation" }>
  stackLength: number
  onBack: () => void
  onClose: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  const {
    identity,
    task,
    status,
    errorCode,
    childConversationId,
    childConnectionId,
  } = useDelegationCardModel(entry.source)
  const gone = useSubsessionTreeStore(
    (s) =>
      childConversationId != null &&
      (s.deletedChildIds.has(childConversationId) ||
        s.rootIds.has(childConversationId))
  )
  useDockedUnavailable(gone, stackLength)
  const tabTarget = useChildTabTarget(
    childConversationId,
    identity.agentType,
    null,
    task
  )
  const backLabel = stackLength > 1 ? t("backToParent") : t("backToList")
  return (
    <DockedPanelShell kind="delegation">
      <DockedHeader
        onBack={onBack}
        backLabel={backLabel}
        leading={<DelegationIdentityAvatar identity={identity} size="header" />}
        title={
          <DelegationIdentityName
            identity={identity}
            className="min-w-0 truncate text-sm font-semibold text-foreground"
          />
        }
        subtitle={task ? <span title={task}>{task}</span> : null}
        telemetry={
          <ChildSessionTelemetryControls
            conversationId={childConversationId}
            connectionId={childConnectionId}
            agentType={identity.agentType}
            status={status}
            errorCode={errorCode}
          />
        }
        status={
          <span className="flex shrink-0 items-center text-2xs">
            <DelegationStatusWord status={status} errorCode={errorCode} />
          </span>
        }
        openInTab={tabTarget != null}
        onOpenTab={tabTarget ? () => openChildInTab(tabTarget) : undefined}
        onClose={onClose}
      />
      {childConversationId == null ? (
        <PendingBody
          message={t("pending")}
          spinning={status === "starting" || status === "running"}
        />
      ) : gone ? (
        <DeletedBody message={t("deleted")} />
      ) : (
        <LiveTranscriptView
          conversationId={childConversationId}
          connectionId={childConnectionId}
          agentType={identity.agentType}
          kickoffText={task}
        />
      )}
    </DockedPanelShell>
  )
}

function DockedDbChildView({
  entry,
  stackLength,
  onBack,
  onClose,
}: {
  entry: Extract<DockedSubagentEntry, { kind: "dbChild" }>
  stackLength: number
  onBack: () => void
  onClose: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  const tStatus = useTranslations("Folder.statusLabels")
  const { identity, childConnectionId, kickoffTask, binding } =
    useDbChildViewerModel({
      conversationId: entry.conversationId,
      parentToolUseId: entry.parentToolUseId,
      agentType: entry.agentType,
      assistantId: entry.assistantId,
      assistantName: entry.assistantName,
      botUid: entry.botUid,
    })
  const gone = useSubsessionTreeStore(
    (s) =>
      s.deletedChildIds.has(entry.conversationId) ||
      s.rootIds.has(entry.conversationId)
  )
  useDockedUnavailable(gone, stackLength)
  const persistedStatus = useSubsessionTreeStore((s) => {
    for (const kids of s.childrenByParent.values()) {
      const child = kids.find((c) => c.id === entry.conversationId)
      if (child) return child.status
    }
    return null
  })
  const tabTarget = useChildTabTarget(
    entry.conversationId,
    identity.agentType ?? entry.agentType,
    entry.parentConversationId,
    entry.title ?? kickoffTask
  )
  const backLabel = stackLength > 1 ? t("backToParent") : t("backToList")
  const titleText =
    formatConversationTitle(entry.title) || kickoffTask || t("untitled")
  const status =
    binding != null ? (
      <span className="flex shrink-0 items-center text-2xs">
        <DelegationStatusWord status={binding.status} />
      </span>
    ) : persistedStatus != null ? (
      <span className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
        <ConversationStatusDot
          status={persistedStatus as ConversationStatus}
          size="sm"
        />
        {persistedStatus in
        { in_progress: 1, pending_review: 1, completed: 1, cancelled: 1 }
          ? tStatus(persistedStatus as ConversationStatus)
          : persistedStatus}
      </span>
    ) : null
  return (
    <DockedPanelShell kind="dbChild">
      <DockedHeader
        onBack={onBack}
        backLabel={backLabel}
        leading={<DelegationIdentityAvatar identity={identity} size="header" />}
        title={
          <DelegationIdentityName
            identity={identity}
            className="min-w-0 truncate text-sm font-semibold text-foreground"
          />
        }
        subtitle={<span title={titleText}>{titleText}</span>}
        telemetry={
          <ChildSessionTelemetryControls
            conversationId={entry.conversationId}
            connectionId={childConnectionId}
            agentType={identity.agentType ?? entry.agentType}
            status={binding?.status ?? null}
            errorCode={binding?.errorCode}
          />
        }
        status={status}
        openInTab={tabTarget != null}
        onOpenTab={tabTarget ? () => openChildInTab(tabTarget) : undefined}
        onClose={onClose}
      />
      {gone ? (
        <DeletedBody message={t("deleted")} />
      ) : (
        <LiveTranscriptView
          conversationId={entry.conversationId}
          connectionId={childConnectionId}
          agentType={identity.agentType}
          kickoffText={kickoffTask}
        />
      )}
    </DockedPanelShell>
  )
}

function DockedAgentSessionView({
  entry,
  stackLength,
  onBack,
  onClose,
}: {
  entry: Extract<DockedSubagentEntry, { kind: "agentSession" }>
  stackLength: number
  onBack: () => void
  onClose: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  const backLabel = stackLength > 1 ? t("backToParent") : t("backToList")
  const title = entry.description || entry.subagentType || t("nativeTitle")
  const subtitle = [entry.subagentType, entry.description]
    .filter((v, i, arr) => v && (i === 0 || v !== arr[0]))
    .join(" · ")
  const [detailTelemetry, setDetailTelemetry] =
    useState<NativeSessionTelemetry | null>(null)
  const requestTelemetry = useMemo(
    () =>
      telemetryFromRequest({
        agentType: entry.agentType,
        model: entry.model,
        contextUsagePct: entry.contextUsagePct,
      }),
    [entry.agentType, entry.model, entry.contextUsagePct]
  )
  return (
    <DockedPanelShell kind="agentSession">
      <DockedHeader
        onBack={onBack}
        backLabel={backLabel}
        leading={
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted">
            <AgentIcon agentType={entry.agentType} className="size-4" />
          </span>
        }
        title={<span className="min-w-0 truncate">{title}</span>}
        subtitle={
          <span title={subtitle || getAgentLabel(entry.agentType)}>
            {getAgentLabel(entry.agentType)}
            {subtitle && subtitle !== title ? ` · ${subtitle}` : ""}
          </span>
        }
        telemetry={
          <NativeSessionTelemetryView
            model={detailTelemetry?.model ?? requestTelemetry.model}
            contextPercent={
              detailTelemetry?.contextPercent ?? requestTelemetry.contextPercent
            }
          />
        }
        status={
          entry.live ? (
            <Loader2
              aria-hidden
              className="size-3.5 shrink-0 animate-spin text-muted-foreground"
            />
          ) : null
        }
        openInTab={false}
        onClose={onClose}
      />
      <SessionViewerHost>
        <AgentSessionTranscriptView
          key={`${entry.agentType}:${entry.sessionId}`}
          sessionId={entry.sessionId}
          agentType={entry.agentType}
          subagentType={entry.subagentType}
          description={entry.description}
          live={entry.live}
          active
          onTelemetryChange={setDetailTelemetry}
        />
      </SessionViewerHost>
    </DockedPanelShell>
  )
}

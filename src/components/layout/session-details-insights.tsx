"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  Bot,
  Check,
  ChevronDown,
  ListChecks,
  Loader2,
  MessageCircleQuestionMark,
  MessageCirclePlus,
  MessagesSquare,
  ShieldCheck,
  Unlink,
} from "lucide-react"

import { AgentIcon } from "@/components/agent-icon"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import { useDetachAskConversation } from "@/components/conversations/use-detach-ask-conversation"
import { MessageNavList } from "@/components/message/conversation-message-nav"
import {
  useIdentityAssistant,
  DelegationIdentityAvatar,
} from "@/components/message/delegation-identity"
import { BotAvatar } from "@/components/personal-agent/bot-avatar"
import { getPriorityKey, getStatusKey } from "@/components/message/plan-card"
import { SelectionAskComposer } from "@/components/message/selection-ask-composer"
import { SessionViewerHost } from "@/components/message/session-viewer-host"
import { useSessionViewerHost } from "@/components/message/session-viewer-host-context"
import { DelegationStatusWord } from "@/components/message/delegation-status-badge"
import type {
  AgentSessionRequest,
  DbChildRequest,
} from "@/components/message/session-viewer-host-context"
import {
  useOptionalDockedSubagentContext,
  type DockedSubagentEntry,
} from "@/contexts/docked-subagent-context"
import { useOptionalDelegation } from "@/contexts/delegation-context"
import { useSubsessionTreeSync } from "@/hooks/use-subsession-tree-sync"
import {
  useDelegationCardModel,
  type DelegationCardSource,
} from "@/hooks/use-delegation-card-model"
import {
  useChildSessionTelemetry,
  useModelLabel,
} from "@/hooks/use-child-session-telemetry"
import { parseDelegationMeta, parseToolOutput } from "@/lib/delegation-card"
import { formatContextWindowPercent } from "@/lib/context-window"
import { validContextPercent } from "@/lib/session-context-usage"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  useLinkedConversations,
  type LinkedConversationKind,
} from "@/hooks/use-ask-conversations"
import { formatConversationTitle } from "@/lib/conversation-title"
import { useSessionDetailsSectionOpen } from "@/lib/session-details-prefs"
import type {
  AgentType,
  ConversationStatus,
  DbConversationSummary,
  PlanEntryInfo,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { useOptionalWorkspaceActions } from "@/contexts/workspace-context"
import { SESSION_DETAILS_GUTTER } from "./session-details-layout"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"
import { useSubsessionTreeStore } from "@/stores/subsession-tree-store"
import {
  demandTranscriptNav,
  useTranscriptInsightsPart,
} from "@/stores/transcript-insights-store"

/** What a question asked from the panel starts from: the conversation's own
 *  agent, in its folder — where the ask's row is created. */
export interface SessionDetailsAskTarget {
  agentType: AgentType
  folderId: number
  workingDir: string
  /** The conversation's title, for the composer's mention of it. */
  title: string | null
}

interface SessionDetailsInsightsProps {
  /** The active tab's runtime conversation id (`runtimeConversationId ??
   *  conversationId`) — the key its transcript publishes under. */
  conversationId: number | null
  /** The active tab's persisted conversation id — what its ask and check
   *  conversations are linked to. */
  dbConversationId: number | null
  /** Where a question asked from the ask section goes; `null` while the
   *  conversation has nowhere to open one (no folder known yet). */
  askTarget?: SessionDetailsAskTarget | null
  /** The panel and this tab are on screen. The navigator's rows are only
   *  computed while they are. */
  active: boolean
}

/**
 * The part of the Session Details side panel that follows the conversation's
 * transcript, each part a section under the summary: the agent's plan,
 * the ask conversations opened from it ("ask about this selection"), the
 * personal agent's checks of its messages ("is this right?") and the message
 * navigator, whose messages carry
 * the sub-agents they started and the files they changed — what the
 * conversation page used to stack as chips over the messages' top inline-start
 * corner. The transcript derives them and publishes them to the insights store
 * (see `MessageListView`'s `insightsInSidebar`); each section reads its own
 * part and renders nothing while that part is empty.
 *
 * Both lay their rows, headers included, on one grid: a narrow left column
 * — the headers' icons, the plan's step icons, the navigator's message
 * numbers — and the text beside it. Nothing reaches past the hairlines
 * between the sections: rows run from where they start to where they end, and
 * take no fill.
 *
 * The navigator's sub-agent cards open their "查看会话" drawer through a host
 * of their own: the transcript's host is in another branch of the tree, and
 * keeping the drawer here rather than in a card means a card leaving the list
 * doesn't close it. File rows use it too, to open a file beside the transcript
 * on routes that cover the workspace's file column.
 */
export function SessionDetailsInsights({
  conversationId,
  dbConversationId,
  askTarget = null,
  active,
}: SessionDetailsInsightsProps) {
  return (
    // The sections are the tab's own children, spaced like the rest of it.
    <SessionViewerHost>
      <PlanSection conversationId={conversationId} />
      <LinkedConversationsSection
        kind="ask"
        parentConversationId={dbConversationId}
        askTarget={askTarget}
      />
      <LinkedConversationsSection
        kind="check"
        parentConversationId={dbConversationId}
      />
      <SubAgentsSection
        conversationId={conversationId}
        dbConversationId={dbConversationId}
        active={active}
      />
      <MessageNavSection conversationId={conversationId} active={active} />
    </SessionViewerHost>
  )
}

/**
 * A section of the panel: a header row — the section's icon and title, then
 * at its end a summary of what it holds and the chevron that folds it — then
 * its body. The icon takes the rows' left column, over their step icons and
 * message numbers, so the title lines up with the text of the rows under it.
 * The body renders in either state: what a section still shows while folded
 * is its own business. A `sticky` header stays at the top of the panel while
 * the section scrolls under it, painted the panel's colour across its full
 * width so the rows going under it don't show through.
 */
function InsightsSection({
  icon,
  title,
  summary,
  open,
  onOpenChange,
  sticky = false,
  children,
}: {
  icon: ReactNode
  title: string
  summary: ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  sticky?: boolean
  children: ReactNode
}) {
  return (
    <section className={cn("min-w-0 py-1.5", open && "pb-3")}>
      <h3
        className={cn(
          "min-w-0",
          sticky &&
            cn(
              "ws-surface island-backdrop sticky top-0 z-10",
              SESSION_DETAILS_GUTTER
            )
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
          className="group/section flex h-9 w-full min-w-0 items-center gap-2 rounded-md text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span
            aria-hidden="true"
            className="flex w-5 shrink-0 justify-center text-foreground [&>svg]:size-4"
          >
            {icon}
          </span>
          {/* Hovered, the header says it is a control the way a link does:
              its title underlined. */}
          <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-semibold text-foreground decoration-foreground/40 underline-offset-4 group-hover/section:underline">
            {title}
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums transition-colors group-hover/section:text-foreground">
            {summary}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/section:text-foreground motion-safe:transition-[color,rotate]",
              // Folded it points along the line, at the end it sits at;
              // open, down at what it shows.
              !open && "-rotate-90 rtl:rotate-90"
            )}
          />
        </button>
      </h3>
      {children}
    </section>
  )
}

/** The plan's progress, one segment per step: done, under way, to do. */
function PlanProgress({ entries }: { entries: readonly PlanEntryInfo[] }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "mt-0.5 mb-1.5 flex",
        entries.length > 12 ? "gap-0.5" : "gap-1"
      )}
    >
      {entries.map((entry, index) => (
        <span
          key={index}
          data-plan-segment={entry.status}
          className={cn(
            "h-1 min-w-0 flex-1 rounded-4xl",
            entry.status === "completed"
              ? "bg-emerald-500"
              : entry.status === "in_progress"
                ? "bg-blue-500"
                : "bg-muted-foreground/15"
          )}
        />
      ))}
    </div>
  )
}

function PlanStepIcon({
  status,
  streaming,
}: {
  status: string
  streaming: boolean
}) {
  if (status === "completed") {
    return (
      <span className="flex size-3.5 items-center justify-center rounded-full bg-emerald-500 text-white">
        <Check className="size-2.5" strokeWidth={3} />
      </span>
    )
  }
  if (status === "in_progress") {
    // Spinning only while the agent is at work; a reply that stopped leaves
    // the step it was on marked, not moving.
    return streaming ? (
      <Loader2 className="size-3.5 animate-spin text-blue-500" />
    ) : (
      <span className="flex size-3.5 items-center justify-center rounded-full border-[1.5px] border-blue-500">
        <span className="size-1.5 rounded-full bg-blue-500" />
      </span>
    )
  }
  return (
    <span className="size-3.5 rounded-full border-[1.5px] border-muted-foreground/35" />
  )
}

/** Plan steps, one line each, the whole step — with its status and priority
 *  — in its tooltip. The step under way is set in a heavier weight. */
function PlanSteps({
  entries,
  streaming,
}: {
  entries: readonly PlanEntryInfo[]
  streaming: boolean
}) {
  const t = useTranslations("Folder.chat.agentPlanOverlay")
  return (
    <ul className="space-y-px">
      {entries.map((entry, index) => {
        const status = t(getStatusKey(entry.status))
        const priority = t(getPriorityKey(entry.priority))
        return (
          <li
            key={`${entry.content}-${index}`}
            title={`${entry.content}\n${status} · ${priority}`}
            className="flex h-7 min-w-0 items-center gap-2"
          >
            <span
              aria-hidden="true"
              className="flex w-5 shrink-0 justify-center"
            >
              <PlanStepIcon status={entry.status} streaming={streaming} />
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[0.8125rem]",
                entry.status === "completed"
                  ? "text-muted-foreground line-through decoration-muted-foreground/40"
                  : entry.status === "in_progress"
                    ? "font-medium text-foreground"
                    : "text-foreground/85"
              )}
            >
              {entry.content}
            </span>
            <span className="sr-only">{status}</span>
          </li>
        )
      })}
    </ul>
  )
}

function PlanSection({ conversationId }: { conversationId: number | null }) {
  const t = useTranslations("Folder.chat.agentPlanOverlay")
  const plan = useTranscriptInsightsPart(conversationId, (i) => i.plan)
  const [open, setOpen] = useSessionDetailsSectionOpen("plan")
  if (plan == null || plan.entries.length === 0) return null
  const completed = plan.entries.filter(
    (entry) => entry.status === "completed"
  ).length
  // Folded, the plan still shows how far it has come and the step under way:
  // what the agent is doing now.
  const steps = open
    ? plan.entries
    : plan.entries.filter((entry) => entry.status === "in_progress")
  return (
    <InsightsSection
      icon={<ListChecks />}
      title={t("title")}
      summary={`${completed}/${plan.entries.length}`}
      open={open}
      onOpenChange={setOpen}
    >
      <PlanProgress entries={plan.entries} />
      {steps.length > 0 && (
        <PlanSteps entries={steps} streaming={plan.streaming} />
      )}
    </InsightsSection>
  )
}

/** What each list of `LinkedConversationsSection` is called and drawn by. */
const LINKED_SECTION = {
  ask: {
    namespace: "Folder.askConversations",
    icon: <MessageCircleQuestionMark />,
    pref: "askConversations",
  },
  check: {
    namespace: "Folder.checkConversations",
    icon: <ShieldCheck />,
    pref: "checkConversations",
  },
} as const

/**
 * The conversations linked to this one, newest first — the same rows the
 * sidebar nests under it: the asks opened from its transcript ("ask about this
 * selection"), or the personal agent's checks of its messages ("is this
 * right?"), a section each. A row opens its conversation in the ask drawer to go
 * on with it (or watch it), and its button turns it into an ordinary
 * conversation, which moves it to the root of the sidebar.
 *
 * The asks' section is always there for a conversation that exists, empty or
 * not: it is also where a question about the whole conversation is asked
 * (`AskThisConversation`), no selection needed. The checks' renders nothing
 * while there are none.
 */
function LinkedConversationsSection({
  kind,
  parentConversationId,
  askTarget = null,
}: {
  kind: LinkedConversationKind
  parentConversationId: number | null
  askTarget?: SessionDetailsAskTarget | null
}) {
  const section = LINKED_SECTION[kind]
  // The words of converting, and its dialog's, are the asks' for both.
  const t = useTranslations("Folder.askConversations")
  const tSection = useTranslations(section.namespace)
  const asks = useLinkedConversations(parentConversationId, kind)
  const [open, setOpen] = useSessionDetailsSectionOpen(section.pref)
  const openExisting = useAskConversationDrawerStore((s) => s.openExisting)
  const openId = useAskConversationDrawerStore(
    (s) => s.target?.conversationId ?? null
  )
  const detach = useDetachAskConversation()
  const revealDrawer = useRevealAskDrawer()
  // The row to confirm converting, kept after the dialog closes so its text
  // doesn't empty out while it animates away.
  const [confirming, setConfirming] = useState<{
    id: number
    title: string
  } | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  // The section outlives a switch to another tab — it is handed the new
  // tab's conversation — so a confirmation left open belongs to the last
  // one: drop it rather than let it convert that conversation's row from here.
  const [confirmParentId, setConfirmParentId] = useState(parentConversationId)
  if (confirmParentId !== parentConversationId) {
    setConfirmParentId(parentConversationId)
    setConfirmOpen(false)
    setConfirming(null)
  }
  const resident = kind === "ask"
  if (
    parentConversationId == null ||
    (!resident && (asks == null || asks.length === 0))
  ) {
    return null
  }
  const rows = asks ?? []
  const handleOpen = (ask: DbConversationSummary) => {
    const opened = openExisting({
      kind,
      parentConversationId,
      conversationId: ask.id,
      agentType: ask.agent_type,
      folderId: ask.folder_id,
      // The folder list resolves the cwd by id; this is only its fallback.
      workingDir:
        useAppWorkspaceStore
          .getState()
          .allFolders.find((folder) => folder.id === ask.folder_id)?.path ??
        null,
    })
    if (opened) revealDrawer()
    else toast.warning(t("pendingFirstMessage"))
  }
  return (
    <InsightsSection
      icon={section.icon}
      title={tSection("title")}
      summary={t("total", { count: rows.length })}
      open={open}
      onOpenChange={setOpen}
    >
      {resident && askTarget && (
        // Folded, it is only hidden: a question half typed survives folding.
        <div hidden={!open}>
          <AskThisConversation
            // A draft belongs to the conversation it was typed against.
            key={parentConversationId}
            parentConversationId={parentConversationId}
            target={askTarget}
          />
        </div>
      )}
      {open && rows.length > 0 && (
        <ul className="space-y-px">
          {rows.map((ask) => {
            const title =
              formatConversationTitle(ask.title) || tSection("untitled")
            const status = ask.status as ConversationStatus
            return (
              <li
                key={ask.id}
                className="group/ask flex h-7 min-w-0 items-center gap-1"
              >
                {/* The agent's icon — the assistant's avatar, for a row run as
                    one — takes the header icon's column, its status a dot on
                    its corner as the summary draws it, so the title lines
                    up with the section's. */}
                <button
                  type="button"
                  title={title}
                  onClick={() => handleOpen(ask)}
                  className="group/askrow flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  <span
                    aria-hidden="true"
                    className="flex w-5 shrink-0 justify-center"
                  >
                    <span className="relative flex">
                      <LinkedRowIcon conversation={ask} />
                      <ConversationStatusDot
                        status={status}
                        size="sm"
                        className={cn(
                          "absolute -end-0.5 -bottom-0.5 ring-2 ring-background",
                          status === "in_progress" &&
                            "motion-safe:animate-pulse"
                        )}
                      />
                    </span>
                  </span>
                  {/* No fill on hover: only the title turns the accent
                      colour, as a navigator row's does. The one open in the
                      drawer stays in it. */}
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-[0.8125rem] transition-colors group-hover/askrow:text-primary",
                      openId === ask.id
                        ? "font-medium text-primary"
                        : "text-foreground/85"
                    )}
                  >
                    {title}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={t("convertToRegular")}
                  title={t("convertToRegular")}
                  onClick={() => {
                    setConfirming({ id: ask.id, title })
                    setConfirmOpen(true)
                  }}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity outline-none group-hover/ask:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50 [@media(hover:none)]:opacity-100"
                >
                  <Unlink className="size-3.5" />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <AlertDialog
        open={confirmOpen && confirming != null}
        onOpenChange={setConfirmOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("convertConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("convertConfirmDescription", {
                title: confirming?.title ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirming) detach(confirming.id)
              }}
            >
              {t("convertConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </InsightsSection>
  )
}

/**
 * Bring the ask drawer into view after opening something in it. The drawer is
 * mounted by the conversation column, which a maximized file hides — drawer
 * included — while this panel stays on screen: without this, what was just
 * opened (or sent) would run unseen until the column came back.
 */
function useRevealAskDrawer(): () => void {
  const workspace = useOptionalWorkspaceActions()
  const activate = workspace?.activateConversationPane
  return useCallback(() => activate?.(), [activate])
}

/**
 * Ask about the conversation as a whole: the same composer the selection
 * bubble opens ("ask about this selection"), minus the quote — it holds only
 * the mention of this conversation, the question typed after it. Sending opens
 * the ask in the side drawer, linked to this conversation, as a selection's
 * ask does. Folded to a row until clicked: the composer probes its agent's
 * options as it opens.
 */
function AskThisConversation({
  parentConversationId,
  target,
}: {
  parentConversationId: number
  target: SessionDetailsAskTarget
}) {
  const t = useTranslations("Folder.askConversations")
  const openNew = useAskConversationDrawerStore((s) => s.openNew)
  const revealDrawer = useRevealAskDrawer()
  const [composing, setComposing] = useState(false)
  if (!composing) {
    return (
      <button
        type="button"
        onClick={() => setComposing(true)}
        className="group/askthis flex h-7 w-full min-w-0 items-center gap-2 rounded-md text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <span
          aria-hidden="true"
          className="flex w-5 shrink-0 justify-center text-muted-foreground transition-colors group-hover/askthis:text-primary"
        >
          <MessageCirclePlus className="size-4" />
        </span>
        <span className="min-w-0 flex-1 truncate text-[0.8125rem] text-muted-foreground transition-colors group-hover/askthis:text-primary">
          {t("askThis")}
        </span>
      </button>
    )
  }
  return (
    <div className="pt-1.5 pb-1">
      <SelectionAskComposer
        selection=""
        mention={{
          conversationId: parentConversationId,
          label:
            formatConversationTitle(target.title).trim() ||
            `#${parentConversationId}`,
        }}
        defaultAgentType={target.agentType}
        defaultPath={target.workingDir}
        placeholder={t("askThisPlaceholder")}
        onClose={() => setComposing(false)}
        onSubmit={(draft, pick) => {
          const opened = openNew({
            parentConversationId,
            agentType: pick.agentType,
            folderId: target.folderId,
            workingDir: target.workingDir,
            initialSend: { draft, modeId: pick.modeId },
            configValues: pick.configValues,
          })
          // The drawer still holds another ask's unsent first message: keep
          // this one in the composer rather than dropping either.
          if (opened) {
            setComposing(false)
            revealDrawer()
          } else toast.warning(t("pendingFirstMessage"))
          return opened
        }}
      />
    </div>
  )
}

/** A linked conversation's icon: the assistant it ran as, else its agent. */
function LinkedRowIcon({
  conversation,
}: {
  conversation: DbConversationSummary
}) {
  const ranAs =
    conversation.assistant_id != null || conversation.bot_uid != null
  return ranAs ? (
    <LinkedRowAssistantAvatar conversation={conversation} />
  ) : (
    <AgentIcon agentType={conversation.agent_type} className="size-4" />
  )
}

function LinkedRowAssistantAvatar({
  conversation,
}: {
  conversation: DbConversationSummary
}) {
  const assistant = useIdentityAssistant({
    assistantId: conversation.assistant_id ?? null,
    botUid: conversation.bot_uid ?? null,
  })
  return (
    <BotAvatar
      avatar={assistant?.avatar ?? null}
      name={assistant?.name ?? conversation.assistant_name ?? ""}
      size={16}
    />
  )
}

interface DbChildSubAgentItem {
  key: string
  kind: "dbChild"
  child: DbConversationSummary
  source: DelegationCardSource | null
  entry: DbChildRequest
}

interface DelegationSubAgentItem {
  key: string
  kind: "delegation"
  source: DelegationCardSource
  entry: Extract<DockedSubagentEntry, { kind: "delegation" }>
}

interface NativeSubAgentItem {
  key: string
  kind: "agentSession"
  session: AgentSessionRequest
  entry: Extract<DockedSubagentEntry, { kind: "agentSession" }>
}

type SubAgentItem =
  | DbChildSubAgentItem
  | DelegationSubAgentItem
  | NativeSubAgentItem

/** Static identity resolution for matching a delegation source to its DB child.
 *  Only real identity fields (the parent tool-use id, live binding's child id,
 *  broker meta or ack output child id) are consulted — never title/text/model. */
function delegationChildIdOf(
  source: DelegationCardSource,
  bindings: ReturnType<typeof useOptionalDelegation>
): number | null {
  const direct = bindings?.findByParentToolUseId(source.parentToolUseId)
  const meta = parseDelegationMeta(source.meta)
  const output =
    parseToolOutput(source.output ?? null, false) ??
    (source.errorText ? parseToolOutput(source.errorText, true) : null)
  return (
    direct?.childConversationId ??
    meta?.childConversationId ??
    output?.childConversationId ??
    null
  )
}

function sourceMatchesChild(
  source: DelegationCardSource,
  child: DbConversationSummary,
  bindings: ReturnType<typeof useOptionalDelegation>
): boolean {
  if (
    child.parent_tool_use_id != null &&
    child.parent_tool_use_id === source.parentToolUseId
  ) {
    return true
  }
  return delegationChildIdOf(source, bindings) === child.id
}

function makeDbChildEntry(
  child: DbConversationSummary,
  source: DelegationCardSource | null,
  parentConversationId: number
): DbChildRequest {
  return {
    kind: "dbChild",
    conversationId: child.id,
    parentConversationId: child.parent_id ?? parentConversationId,
    agentType: child.agent_type,
    title: child.title,
    assistantId: child.assistant_id ?? null,
    assistantName: child.assistant_name ?? null,
    botUid: child.bot_uid ?? null,
    parentToolUseId:
      source?.parentToolUseId ?? child.parent_tool_use_id ?? null,
    delegationCallId: child.delegation_call_id ?? null,
  }
}

function flattenNavSubAgents(
  entries: readonly { subAgents: readonly DelegationCardSource[] }[]
): DelegationCardSource[] {
  const byId = new Map<string, DelegationCardSource>()
  for (const entry of entries) {
    for (const source of entry.subAgents) {
      byId.set(source.parentToolUseId, source)
    }
  }
  return byId.size > 0 ? [...byId.values()] : []
}

/**
 * Sub-agents the active conversation started: the durable directory of direct
 * `delegate` DB children, enriched/supplemented by live delegation sources
 * from the transcript insights (pending delegations not yet persisted, live
 * status/task), plus verified native harness sessions with real session ids.
 * Strictly deduplicated by real identity — DB conversation id or parent
 * tool-use id for Codeg delegations, `${agentType}:${sessionId}` for native.
 */
function SubAgentsSection({
  conversationId,
  dbConversationId,
  active,
}: {
  conversationId: number | null
  dbConversationId: number | null
  active: boolean
}) {
  const t = useTranslations("Folder.subAgents")
  const [open, setOpen] = useSessionDetailsSectionOpen("subAgents")
  const viewerHost = useSessionViewerHost()
  const docked = useOptionalDockedSubagentContext()
  const bindings = useOptionalDelegation()
  const childrenByParent = useSubsessionTreeStore((s) => s.childrenByParent)
  const childrenLoading = useSubsessionTreeStore((s) => s.childrenLoading)
  const childrenFailed = useSubsessionTreeStore((s) => s.childrenFailed)
  const ensureChildrenLoaded = useSubsessionTreeStore(
    (s) => s.ensureChildrenLoaded
  )
  const retryChildrenLoaded = useSubsessionTreeStore(
    (s) => s.retryChildrenLoaded
  )
  useSubsessionTreeSync()
  const published = useTranscriptInsightsPart(
    conversationId,
    (i) => i.subAgents ?? null
  )
  const fallbackNavEntries = useTranscriptInsightsPart(conversationId, (i) =>
    i.subAgents ? null : i.nav.entries.length > 0 ? i.nav.entries : null
  )

  useEffect(() => {
    if (!active || dbConversationId == null) return
    void ensureChildrenLoaded(dbConversationId)
  }, [active, dbConversationId, ensureChildrenLoaded])

  const items = useMemo<SubAgentItem[]>(() => {
    const delegations =
      published?.delegations ??
      (fallbackNavEntries ? flattenNavSubAgents(fallbackNavEntries) : [])
    const nativeSessions = published?.nativeSessions ?? []
    const loadedChildren =
      dbConversationId != null
        ? (childrenByParent.get(dbConversationId) ?? [])
        : []
    const dbChildren = loadedChildren.filter((c) => c.kind === "delegate")
    const remaining = [...delegations]
    const dbItems: DbChildSubAgentItem[] = []
    const seenChildIds = new Set<number>()
    for (const child of dbChildren) {
      if (seenChildIds.has(child.id)) continue
      seenChildIds.add(child.id)
      const idx = remaining.findIndex((source) =>
        sourceMatchesChild(source, child, bindings)
      )
      const source = idx >= 0 ? remaining.splice(idx, 1)[0]! : null
      dbItems.push({
        key: `db:${child.id}`,
        kind: "dbChild",
        child,
        source,
        entry: makeDbChildEntry(child, source, dbConversationId ?? 0),
      })
    }
    const pending: DelegationSubAgentItem[] = []
    const seenDelegationChildIds = new Set<number>()
    for (const source of remaining) {
      const childId = delegationChildIdOf(source, bindings)
      if (childId != null) {
        if (seenChildIds.has(childId) || seenDelegationChildIds.has(childId)) {
          continue
        }
        seenDelegationChildIds.add(childId)
      }
      pending.push({
        key: `delegation:${source.parentToolUseId}`,
        kind: "delegation",
        source,
        entry: { kind: "delegation", source },
      })
    }
    const native: NativeSubAgentItem[] = []
    const seenNative = new Set<string>()
    for (const session of nativeSessions) {
      if (!session.sessionId) continue
      const key = `${session.agentType}:${session.sessionId}`
      if (seenNative.has(key)) continue
      seenNative.add(key)
      native.push({
        key: `native:${key}`,
        kind: "agentSession",
        session,
        entry: session,
      })
    }
    return [...pending, ...dbItems, ...native]
  }, [
    published,
    fallbackNavEntries,
    dbConversationId,
    childrenByParent,
    bindings,
  ])

  const loading =
    dbConversationId != null && childrenLoading.has(dbConversationId)
  const failed =
    dbConversationId != null && childrenFailed.has(dbConversationId)

  if (items.length === 0 && !loading && !failed) return null

  const handleOpen = (entry: DockedSubagentEntry) => {
    if (viewerHost) {
      viewerHost.open(entry)
      return
    }
    if (docked?.canDock) docked.open(entry)
  }

  return (
    <InsightsSection
      icon={<Bot />}
      title={t("title")}
      summary={t("total", { count: items.length })}
      open={open}
      onOpenChange={setOpen}
    >
      {open && items.length === 0 && loading ? (
        <p className="flex h-7 items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          {t("loading")}
        </p>
      ) : open && items.length === 0 && failed ? (
        <p className="flex h-7 items-center gap-2 text-xs text-muted-foreground">
          <span>{t("loadFailed")}</span>
          <button
            type="button"
            onClick={() => {
              if (dbConversationId != null) {
                retryChildrenLoaded(dbConversationId)
              }
            }}
            className="cursor-pointer rounded-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            {t("retry")}
          </button>
        </p>
      ) : open && items.length > 0 ? (
        <ul className="space-y-px">
          {items.map((item) => (
            <li key={item.key} className="min-w-0">
              <SubAgentListItemRow
                item={item}
                onOpen={() => handleOpen(item.entry)}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </InsightsSection>
  )
}

function SubAgentListItemRow({
  item,
  onOpen,
}: {
  item: SubAgentItem
  onOpen: () => void
}) {
  const bindings = useOptionalDelegation()
  if (item.kind === "dbChild") {
    if (item.source) {
      return <DbChildLiveRow item={item} source={item.source} onOpen={onOpen} />
    }
    const binding = bindings?.findByChildConversationId(item.child.id)
    if (binding) {
      return (
        <DbChildLiveRow
          item={item}
          source={{
            parentToolUseId: binding.parentToolUseId,
            taskIdHint: binding.taskId,
          }}
          onOpen={onOpen}
        />
      )
    }
    return <DbChildStaticRow item={item} onOpen={onOpen} />
  }
  if (item.kind === "delegation") {
    return <DelegationSubAgentRow item={item} onOpen={onOpen} />
  }
  return <NativeSubAgentRow item={item} onOpen={onOpen} />
}

function rowClassName() {
  return "group/subagent flex min-h-9 w-full min-w-0 items-center gap-2 rounded-md py-1 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
}

function SubAgentIconColumn({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="flex w-5 shrink-0 items-center justify-center"
    >
      {children}
    </span>
  )
}

function SubAgentRowText({ title, meta }: { title: string; meta?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span
        className="min-w-0 truncate text-[0.8125rem] text-foreground/85 transition-colors group-hover/subagent:text-primary"
        title={title}
      >
        {title}
      </span>
      {meta ? (
        <span className="min-w-0 truncate text-2xs text-muted-foreground">
          {meta}
        </span>
      ) : null}
    </span>
  )
}

function SubAgentTelemetryMeta({
  model,
  contextPercent,
}: {
  model: string | null
  contextPercent: number | null
}) {
  if (model == null && contextPercent == null) return null
  return (
    <>
      {model ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="truncate" title={model}>
            {model}
          </span>
        </>
      ) : null}
      {contextPercent != null ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="shrink-0 tabular-nums">
            {formatContextWindowPercent(contextPercent)}
          </span>
        </>
      ) : null}
    </>
  )
}

function DbChildStaticRow({
  item,
  onOpen,
}: {
  item: DbChildSubAgentItem
  onOpen: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  const tStatus = useTranslations("Folder.statusLabels")
  const { child } = item
  const title = formatConversationTitle(child.title) || t("untitled")
  const status = child.status as ConversationStatus
  const statusLabel =
    status in { in_progress: 1, pending_review: 1, completed: 1, cancelled: 1 }
      ? tStatus(status)
      : child.status
  const telemetry = useChildSessionTelemetry({
    conversationId: child.id,
    connectionId: null,
    agentType: child.agent_type,
    fallbackModel: child.model ?? null,
  })
  return (
    <button
      type="button"
      title={title}
      onClick={onOpen}
      className={rowClassName()}
    >
      <SubAgentIconColumn>
        <span className="relative flex">
          <LinkedRowIcon conversation={child} />
          <ConversationStatusDot
            status={status}
            size="sm"
            className={cn(
              "absolute -end-0.5 -bottom-0.5 ring-2 ring-background",
              status === "in_progress" && "motion-safe:animate-pulse"
            )}
          />
        </span>
      </SubAgentIconColumn>
      <SubAgentRowText
        title={title}
        meta={
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate">
              {`${getAgentLabel(child.agent_type)} · ${statusLabel}`}
            </span>
            <SubAgentTelemetryMeta
              model={telemetry.model}
              contextPercent={telemetry.contextPercent}
            />
          </span>
        }
      />
    </button>
  )
}

function DbChildLiveRow({
  item,
  source,
  onOpen,
}: {
  item: DbChildSubAgentItem
  source: DelegationCardSource
  onOpen: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  const { child } = item
  const model = useDelegationCardModel(source)
  const title =
    formatConversationTitle(child.title) || model.task || t("untitled")
  const agentLabel = getAgentLabel(model.identity.agentType ?? child.agent_type)
  const telemetry = useChildSessionTelemetry({
    conversationId: model.childConversationId,
    connectionId: model.childConnectionId,
    agentType: model.identity.agentType ?? child.agent_type,
    fallbackModel: child.model ?? null,
  })
  const meta = (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="truncate">{agentLabel}</span>
      <span aria-hidden="true">·</span>
      <DelegationStatusWord status={model.status} errorCode={model.errorCode} />
      <SubAgentTelemetryMeta
        model={telemetry.model}
        contextPercent={telemetry.contextPercent}
      />
      {model.task && model.task !== title ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="truncate">{model.task}</span>
        </>
      ) : null}
    </span>
  )
  return (
    <button
      type="button"
      title={title}
      onClick={onOpen}
      className={rowClassName()}
    >
      <SubAgentIconColumn>
        <DelegationIdentityAvatar identity={model.identity} size="overlay" />
      </SubAgentIconColumn>
      <SubAgentRowText title={title} meta={meta} />
    </button>
  )
}

function DelegationSubAgentRow({
  item,
  onOpen,
}: {
  item: DelegationSubAgentItem
  onOpen: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  const model = useDelegationCardModel(item.source)
  const title = model.task || t("untitled")
  const agentLabel = getAgentLabel(model.identity.agentType ?? "codex")
  const telemetry = useChildSessionTelemetry({
    conversationId: model.childConversationId,
    connectionId: model.childConnectionId,
    agentType: model.identity.agentType,
  })
  const meta = (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="truncate">{agentLabel}</span>
      <span aria-hidden="true">·</span>
      <DelegationStatusWord status={model.status} errorCode={model.errorCode} />
      <SubAgentTelemetryMeta
        model={telemetry.model}
        contextPercent={telemetry.contextPercent}
      />
    </span>
  )
  return (
    <button
      type="button"
      title={title}
      onClick={onOpen}
      className={rowClassName()}
    >
      <SubAgentIconColumn>
        <DelegationIdentityAvatar identity={model.identity} size="overlay" />
      </SubAgentIconColumn>
      <SubAgentRowText title={title} meta={meta} />
    </button>
  )
}

function NativeSubAgentRow({
  item,
  onOpen,
}: {
  item: NativeSubAgentItem
  onOpen: () => void
}) {
  const t = useTranslations("Folder.subAgents")
  const { session } = item
  const title = session.description || session.subagentType || t("nativeTitle")
  const subtitle = [session.subagentType, session.description]
    .filter((v, i, arr) => v && (i === 0 || v !== arr[0]))
    .join(" · ")
  const modelLabel = useModelLabel(session.agentType, session.model ?? null)
  const contextPercent = validContextPercent(session.contextUsagePct)
  const meta = (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="truncate">{getAgentLabel(session.agentType)}</span>
      <SubAgentTelemetryMeta
        model={modelLabel}
        contextPercent={contextPercent}
      />
      {subtitle ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="truncate">{subtitle}</span>
        </>
      ) : null}
    </span>
  )
  return (
    <button
      type="button"
      title={title}
      onClick={onOpen}
      className={rowClassName()}
    >
      <SubAgentIconColumn>
        <AgentIcon agentType={session.agentType} className="size-4" />
      </SubAgentIconColumn>
      <SubAgentRowText title={title} meta={meta} />
      {session.live ? (
        <Loader2
          aria-hidden
          className="size-3.5 shrink-0 animate-spin text-muted-foreground"
        />
      ) : null}
    </button>
  )
}

function MessageNavSection({
  conversationId,
  active,
}: {
  conversationId: number | null
  active: boolean
}) {
  const t = useTranslations("Folder.chat.messageNav")
  const nav = useTranscriptInsightsPart(conversationId, (i) => i.nav)
  const actions = useTranscriptInsightsPart(conversationId, (i) => i.actions)
  const [open, setOpen] = useSessionDetailsSectionOpen("messageNav")
  const count = nav?.count ?? 0
  // Ask the transcript for the rows only while they are on screen: building
  // them parses every turn's diffs.
  const showRows = active && open && count > 0
  useEffect(() => {
    if (!showRows || conversationId == null) return
    return demandTranscriptNav(conversationId)
  }, [showRows, conversationId])
  if (nav == null || actions == null || count === 0) return null
  return (
    <InsightsSection
      icon={<MessagesSquare />}
      title={t("title")}
      summary={t("total", { count })}
      open={open}
      onOpenChange={setOpen}
      sticky
    >
      {open && (
        <MessageNavList
          // What is open is one conversation's: turn ids repeat across
          // conversations.
          key={conversationId}
          entries={nav.entries}
          onSelect={actions.selectNavEntry}
          revealingTurnId={nav.revealingTurnId}
          currentTurnId={nav.currentTurnId}
          running={nav.running}
          earlier={nav.earlier}
          onRetryEarlier={actions.retryEarlierNav}
        />
      )}
    </InsightsSection>
  )
}

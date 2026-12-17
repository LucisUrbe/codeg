import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { DbConversationSummary } from "@/lib/types"
import {
  useInsideDockedViewer,
  type DockedSubagentEntry,
} from "@/contexts/docked-subagent-context"

const tabCtl = vi.hoisted(() => ({
  activeTabId: "tab-7" as string | null,
  tabs: [] as Array<Record<string, unknown>>,
  rawTabs: [] as Array<Record<string, unknown>>,
  openTab: vi.fn(),
}))
vi.mock("@/contexts/tab-context", () => {
  const snapshot = () => ({
    activeTabId: tabCtl.activeTabId,
    tabs: tabCtl.tabs,
    rawTabs: tabCtl.rawTabs,
  })
  const useTabStore = (
    selector: (state: ReturnType<typeof snapshot>) => unknown
  ) => selector(snapshot())
  Object.assign(useTabStore, {
    getState: () => ({ ...snapshot(), openTab: tabCtl.openTab }),
  })
  return {
    useTabStore,
    useTabActions: () => ({ openTab: tabCtl.openTab }),
  }
})

const auxCtl = vi.hoisted(() => ({
  value: {
    isOpen: true,
    restored: true,
    width: 480,
    minWidth: 200,
    maxWidth: 900,
    activeTab: "session_details",
    toggle: () => {},
    setOpen: vi.fn(),
    setWidth: vi.fn(),
    setActiveTab: vi.fn(),
    openTab: vi.fn(),
    pendingRevealPath: null,
    revealInFileTree: vi.fn(),
    consumePendingRevealPath: vi.fn(),
  },
}))
vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => auxCtl.value,
  useOptionalAuxPanelContext: () => auxCtl.value,
}))

const workspaceCtl = vi.hoisted(() => ({
  conversations: [] as DbConversationSummary[],
  allFolders: [
    {
      id: 1,
      name: "codeg",
      path: "/work/codeg",
      git_branch: null,
      kind: "regular",
    },
  ],
}))
vi.mock("@/stores/app-workspace-store", () => {
  const state = () => ({
    conversations: workspaceCtl.conversations,
    allFolders: workspaceCtl.allFolders,
    branches: new Map<number, string>(),
  })
  const useAppWorkspaceStore = (
    selector: (s: ReturnType<typeof state>) => unknown
  ) => selector(state())
  Object.assign(useAppWorkspaceStore, {
    getState: state,
    subscribe: () => () => {},
  })
  return { useAppWorkspaceStore }
})

vi.mock("@/stores/conversation-runtime-store", () => ({
  useConversationRuntimeStore: (selector: (s: unknown) => unknown) =>
    selector({ byConversationId: new Map() }),
}))

const listChildConversationsMock = vi.hoisted(() => vi.fn(async () => []))
vi.mock("@/lib/api", () => ({
  listChildConversations: listChildConversationsMock,
}))

vi.mock("@/hooks/use-subsession-tree-sync", () => ({
  useSubsessionTreeSync: () => {},
}))

vi.mock("./session-details-insights", () => ({
  SessionDetailsInsights: () => <div data-testid="session-insights" />,
}))

vi.mock("@/components/message/live-transcript-view", () => ({
  LiveTranscriptView: ({
    conversationId,
    connectionId,
    kickoffText,
  }: {
    conversationId: number
    connectionId: string | null
    kickoffText?: string | null
  }) => {
    const insideDocked = useInsideDockedViewer()
    return (
      <div
        data-testid="live-transcript"
        data-conversation-id={String(conversationId)}
        data-connection-id={connectionId ?? "null"}
        data-kickoff={kickoffText ?? ""}
        data-inside-docked={String(insideDocked)}
      />
    )
  },
}))

vi.mock("@/components/message/subagent-session-dialog", () => ({
  AgentSessionTranscriptView: ({
    sessionId,
    agentType,
    live,
  }: {
    sessionId: string
    agentType: string
    live?: boolean
  }) => (
    <div
      data-testid="agent-session-transcript"
      data-session-id={sessionId}
      data-agent-type={agentType}
      data-live={String(live)}
    />
  ),
  SubagentSessionDialog: () => null,
}))

vi.mock("@/components/message/session-viewer-host", () => ({
  SessionViewerHost: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/message/db-child-viewer-model", () => ({
  useDbChildViewerModel: (input: {
    agentType: string
    assistantName?: string | null
  }) => ({
    binding: undefined,
    identity: {
      agentType: input.agentType,
      assistantId: null,
      assistantName: input.assistantName ?? null,
      botUid: null,
    },
    childConnectionId: null,
    kickoffTask: null,
  }),
}))

const delegationModels = vi.hoisted(
  () => new Map<string, Record<string, unknown>>()
)
vi.mock("@/hooks/use-delegation-card-model", () => ({
  useDelegationCardModel: (source: { parentToolUseId: string }) =>
    delegationModels.get(source.parentToolUseId) ?? {
      agentType: "codex",
      identity: {
        agentType: "codex",
        assistantId: null,
        assistantName: null,
        botUid: null,
      },
      task: "Fallback task",
      taskId: null,
      status: "running",
      errorCode: undefined,
      childConversationId: 99,
      childConnectionId: "conn-99",
      hasModel: true,
    },
}))

vi.mock("@/components/message/delegation-identity", () => ({
  DelegationIdentityAvatar: () => <span data-testid="identity-avatar" />,
  DelegationIdentityName: ({
    identity,
  }: {
    identity: { assistantName?: string | null; agentType?: string | null }
  }) => (
    <span data-testid="identity-name">
      {identity.assistantName ?? identity.agentType ?? "Sub-agent"}
    </span>
  ),
  useIdentityAssistant: () => null,
}))

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => <span data-testid="agent-icon" />,
}))
vi.mock("@/components/conversations/conversation-status-dot", () => ({
  ConversationStatusDot: () => <span data-testid="status-dot" />,
}))

import {
  DockedSubagentProvider,
  useDockedSubagentContext,
} from "@/contexts/docked-subagent-context"
import {
  resetSubsessionTreeStore,
  useSubsessionTreeStore,
} from "@/stores/subsession-tree-store"
import { SessionDetailsTab } from "./aux-panel-session-details-tab"

function summary(
  id: number,
  over: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: 1,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status: "in_progress",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 1,
    child_count: 0,
    created_at: "2026-06-10T10:00:00.000Z",
    updated_at: "2026-06-12T12:00:00.000Z",
    pinned_at: null,
    ...over,
  }
}

function setActiveConversation(id: number, agentType = "claude_code") {
  tabCtl.activeTabId = `tab-${id}`
  tabCtl.tabs = [
    {
      id: `tab-${id}`,
      kind: "conversation",
      conversationId: id,
      folderId: 1,
      agentType,
      title: `Fix login ${id}`,
    },
  ]
  tabCtl.rawTabs = [
    {
      id: `tab-${id}`,
      kind: "conversation",
      conversationId: id,
      folderId: 1,
      agentType,
      title: `Fix login ${id}`,
      isPinned: true,
    },
  ]
}

const DELEGATION: DockedSubagentEntry = {
  kind: "delegation",
  source: {
    parentToolUseId: "tu-1",
    input: '{"agent_type":"codex","task":"Audit auth"}',
  },
}
const PENDING: DockedSubagentEntry = {
  kind: "delegation",
  source: { parentToolUseId: "tu-pending" },
}
const DB_CHILD: DockedSubagentEntry = {
  kind: "dbChild",
  conversationId: 2,
  parentConversationId: 1,
  agentType: "codex",
  title: "Fix bug",
  assistantName: "Reviewer",
}
const AGENT_SESSION: DockedSubagentEntry = {
  kind: "agentSession",
  sessionId: "sess-7",
  agentType: "grok",
  subagentType: "explore",
  description: "Explore the repo",
  live: true,
}

function Controller() {
  const docked = useDockedSubagentContext()
  return (
    <div>
      <span data-testid="depth">{docked.stack.length}</span>
      <button type="button" onClick={() => docked.open(DELEGATION)}>
        open-delegation
      </button>
      <button type="button" onClick={() => docked.open(PENDING)}>
        open-pending
      </button>
      <button type="button" onClick={() => docked.open(DB_CHILD)}>
        open-db
      </button>
      <button type="button" onClick={() => docked.open(AGENT_SESSION)}>
        open-agent
      </button>
      <button type="button" onClick={() => docked.push(AGENT_SESSION)}>
        push-grandchild
      </button>
    </div>
  )
}

function renderTab() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <DockedSubagentProvider canDock availableRightWidth={700}>
        <SessionDetailsTab />
        <Controller />
      </DockedSubagentProvider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  resetSubsessionTreeStore()
  listChildConversationsMock.mockReset()
  listChildConversationsMock.mockResolvedValue([])
  tabCtl.openTab.mockReset()
  auxCtl.value = {
    ...auxCtl.value,
    isOpen: true,
    activeTab: "session_details",
    width: 480,
    setOpen: vi.fn(),
    setWidth: vi.fn(),
    setActiveTab: vi.fn(),
  }
  setActiveConversation(7)
  workspaceCtl.conversations = [summary(7), summary(1)]
  delegationModels.clear()
  delegationModels.set("tu-1", {
    agentType: "codex",
    identity: {
      agentType: "codex",
      assistantId: null,
      assistantName: "Reviewer",
      botUid: null,
    },
    task: "Audit auth",
    taskId: null,
    status: "running",
    errorCode: undefined,
    childConversationId: 42,
    childConnectionId: "child-conn",
    hasModel: true,
  })
  delegationModels.set("tu-pending", {
    agentType: "codex",
    identity: {
      agentType: "codex",
      assistantId: null,
      assistantName: null,
      botUid: null,
    },
    task: "Queued task",
    taskId: null,
    status: "starting",
    errorCode: undefined,
    childConversationId: null,
    childConnectionId: null,
    hasModel: true,
  })
})

describe("SessionDetailsTab — docked sub-agent viewer", () => {
  it("renders the normal details list when nothing is docked", () => {
    renderTab()
    expect(screen.getByTestId("session-insights")).toBeInTheDocument()
    expect(document.querySelector("[data-docked-viewer]")).toBeNull()
  })

  it("renders a docked delegation transcript and returns to the list", () => {
    renderTab()
    act(() => screen.getByText("open-delegation").click())
    const panel = document.querySelector("[data-docked-viewer]")
    expect(panel).not.toBeNull()
    expect(panel).toHaveAttribute("data-docked-kind", "delegation")
    expect(panel).toHaveClass(
      "flex",
      "h-full",
      "min-h-0",
      "flex-col",
      "overflow-hidden",
      "select-text"
    )
    expect(screen.getByTestId("live-transcript")).toHaveAttribute(
      "data-conversation-id",
      "42"
    )
    expect(screen.getByTestId("live-transcript")).toHaveAttribute(
      "data-connection-id",
      "child-conn"
    )
    expect(screen.queryByTestId("session-insights")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Back to list" }))
    expect(screen.getByTestId("session-insights")).toBeInTheDocument()
    expect(document.querySelector("[data-docked-viewer]")).toBeNull()
  })

  it("renders a persisted DB child read-only with its live binding only when active", () => {
    useSubsessionTreeStore.setState({
      childrenByParent: new Map([
        [
          1,
          [
            summary(2, {
              parent_id: 1,
              parent_tool_use_id: "tu-1",
              kind: "delegate",
              agent_type: "codex",
              title: "Fix bug",
            }),
          ],
        ],
      ]),
    })
    renderTab()
    act(() => screen.getByText("open-db").click())
    expect(document.querySelector("[data-docked-viewer]")).toHaveAttribute(
      "data-docked-kind",
      "dbChild"
    )
    expect(screen.getByTestId("live-transcript")).toHaveAttribute(
      "data-conversation-id",
      "2"
    )
    expect(screen.getByTestId("live-transcript")).toHaveAttribute(
      "data-connection-id",
      "null"
    )
    expect(screen.getByTestId("identity-name")).toHaveTextContent("Reviewer")

    fireEvent.click(screen.getByRole("button", { name: "Open in tab" }))
    expect(tabCtl.openTab).toHaveBeenCalledWith(1, 2, "codex", true, "Fix bug")

    fireEvent.click(screen.getByRole("button", { name: "Close sub-agent" }))
    expect(screen.getByTestId("session-insights")).toBeInTheDocument()
  })

  it("drills into a grandchild and steps back to its parent", () => {
    renderTab()
    act(() => screen.getByText("open-delegation").click())
    act(() => screen.getByText("push-grandchild").click())
    expect(screen.getByTestId("agent-session-transcript")).toHaveAttribute(
      "data-session-id",
      "sess-7"
    )
    expect(document.querySelector("[data-docked-viewer]")).toHaveAttribute(
      "data-docked-kind",
      "agentSession"
    )
    expect(screen.getByTestId("depth")).toHaveTextContent("2")

    fireEvent.click(screen.getByRole("button", { name: "Back to parent" }))
    expect(screen.getByTestId("live-transcript")).toHaveAttribute(
      "data-conversation-id",
      "42"
    )
    expect(screen.getByTestId("depth")).toHaveTextContent("1")

    fireEvent.click(screen.getByRole("button", { name: "Back to list" }))
    expect(screen.getByTestId("session-insights")).toBeInTheDocument()
  })

  it("shows a clean pending state before a delegation has its child id", () => {
    renderTab()
    act(() => screen.getByText("open-pending").click())
    expect(
      screen.getByText("Waiting for the sub-agent to start…")
    ).toBeInTheDocument()
    expect(screen.queryByTestId("live-transcript")).not.toBeInTheDocument()
  })

  it("shows the native transcript for an agentSession entry", () => {
    renderTab()
    act(() => screen.getByText("open-agent").click())
    const body = screen.getByTestId("agent-session-transcript")
    expect(body).toHaveAttribute("data-session-id", "sess-7")
    expect(body).toHaveAttribute("data-agent-type", "grok")
    expect(body).toHaveAttribute("data-live", "true")
  })

  it("clears the docked viewer when the main conversation changes", () => {
    const view = renderTab()
    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("live-transcript")).toBeInTheDocument()

    setActiveConversation(8)
    workspaceCtl.conversations = [summary(8), summary(1)]
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <DockedSubagentProvider canDock availableRightWidth={700}>
          <SessionDetailsTab />
          <Controller />
        </DockedSubagentProvider>
      </NextIntlClientProvider>
    )
    expect(screen.queryByTestId("live-transcript")).not.toBeInTheDocument()
    expect(screen.getByTestId("session-insights")).toBeInTheDocument()
    expect(screen.getByTestId("depth")).toHaveTextContent("0")
  })

  it("returns to the list when the docked DB child is deleted", () => {
    useSubsessionTreeStore.setState({
      childrenByParent: new Map([
        [1, [summary(2, { parent_id: 1, kind: "delegate" })]],
      ]),
    })
    renderTab()
    act(() => screen.getByText("open-db").click())
    expect(screen.getByTestId("live-transcript")).toBeInTheDocument()
    act(() => {
      useSubsessionTreeStore.getState().applyChildRemove(2)
    })
    expect(screen.queryByTestId("live-transcript")).not.toBeInTheDocument()
    expect(screen.getByTestId("session-insights")).toBeInTheDocument()
  })

  it("renders docked transcripts inside DockedViewerScope so grandchild opens push", () => {
    renderTab()
    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("live-transcript")).toHaveAttribute(
      "data-inside-docked",
      "true"
    )
  })
})

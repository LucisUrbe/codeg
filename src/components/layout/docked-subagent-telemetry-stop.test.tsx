import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { DockedSubagentEntry } from "@/contexts/docked-subagent-context"
import { resetSubsessionTreeStore } from "@/stores/subsession-tree-store"
import { resetChildTelemetryCache } from "@/lib/child-telemetry-cache"
import { ChildSessionStopButton } from "@/components/message/child-session-stop-control"

const connCtl = vi.hoisted(() => {
  const connections = new Map<string, Record<string, unknown>>()
  const listeners = new Map<string, Set<() => void>>()
  const notify = (key: string) => {
    for (const cb of listeners.get(key) ?? []) cb()
  }
  return {
    connections,
    notify,
    store: {
      getConnection: (key: string) => connections.get(key),
      subscribeKey: (key: string, cb: () => void) => {
        let set = listeners.get(key)
        if (!set) {
          set = new Set()
          listeners.set(key, set)
        }
        set.add(cb)
        return () => set!.delete(cb)
      },
      getConnectPending: () => undefined,
      getConnectError: () => undefined,
      getActiveKey: () => null,
      subscribeActiveKey: () => () => {},
    },
  }
})

vi.mock("@/contexts/acp-connections-context", () => ({
  useOptionalConnectionStore: () => connCtl.store,
  useConnectionStore: () => connCtl.store,
  useAcpActions: () => ({
    attachDelegationChild: vi.fn(),
    detachDelegationChild: vi.fn(),
  }),
  useAcpEvent: () => {},
}))

const acpCancelMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())
const listChildConversationsMock = vi.hoisted(() => vi.fn(async () => []))
vi.mock("@/lib/api", () => ({
  acpCancel: acpCancelMock,
  listChildConversations: listChildConversationsMock,
  opencodeProviderCatalog: vi.fn(async () => []),
  usageLimitsRefresh: vi.fn(async () => null),
}))
vi.mock("sonner", () => ({
  toast: { error: toastErrorMock },
}))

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

const workspaceCtl = vi.hoisted(() => ({
  conversations: [] as Array<Record<string, unknown>>,
  allFolders: [] as Array<Record<string, unknown>>,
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

vi.mock("@/components/message/live-transcript-view", () => ({
  LiveTranscriptView: ({
    conversationId,
    connectionId,
  }: {
    conversationId: number
    connectionId: string | null
  }) => (
    <div
      data-testid="live-transcript"
      data-conversation-id={String(conversationId)}
      data-connection-id={connectionId ?? "null"}
    />
  ),
}))

vi.mock("@/components/message/subagent-session-dialog", () => ({
  AgentSessionTranscriptView: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="agent-session-transcript" data-session-id={sessionId} />
  ),
  SubagentSessionDialog: () => null,
}))

vi.mock("@/components/message/session-viewer-host", () => ({
  SessionViewerHost: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

const delegationModels = vi.hoisted(
  () => new Map<string, Record<string, unknown>>()
)
vi.mock("@/hooks/use-delegation-card-model", () => ({
  useDelegationCardModel: (source: { parentToolUseId: string }) =>
    delegationModels.get(source.parentToolUseId),
}))

const dbChildModels = vi.hoisted(
  () => new Map<string, Record<string, unknown>>()
)
vi.mock("@/components/message/db-child-viewer-model", () => ({
  useDbChildViewerModel: (input: { conversationId: number }) =>
    dbChildModels.get(String(input.conversationId)) ?? {
      binding: undefined,
      identity: {
        agentType: "codex",
        assistantId: null,
        assistantName: null,
        botUid: null,
      },
      childConnectionId: null,
      kickoffTask: null,
    },
}))

vi.mock("@/components/message/delegation-identity", () => ({
  DelegationIdentityAvatar: () => <span data-testid="identity-avatar" />,
  DelegationIdentityName: ({
    identity,
  }: {
    identity: { agentType?: string | null }
  }) => (
    <span data-testid="identity-name">{identity.agentType ?? "agent"}</span>
  ),
  useIdentityAssistant: () => null,
}))
vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => <span data-testid="agent-icon" />,
}))
vi.mock("@/components/conversations/conversation-status-dot", () => ({
  ConversationStatusDot: () => <span data-testid="status-dot" />,
}))

import { DockedSubagentTranscriptView } from "./docked-subagent-transcript"

function connection(over: Record<string, unknown> = {}) {
  return {
    connectionId: "child-1",
    status: "prompting",
    agentType: "codex",
    configOptions: [
      {
        id: "model",
        name: "Model",
        kind: {
          type: "select",
          current_value: "gpt-5",
          options: [{ value: "gpt-5", name: "GPT-5" }],
          groups: [],
        },
      },
    ],
    usage: { used: 50_000, size: 200_000 },
    liveMessage: null,
    pendingPermission: null,
    ...over,
  }
}

function setConnection(id: string, conn: Record<string, unknown> | null) {
  if (conn) connCtl.connections.set(id, conn)
  else connCtl.connections.delete(id)
  connCtl.notify(id)
}

function delegationEntry(parentToolUseId: string): DockedSubagentEntry {
  return {
    kind: "delegation",
    source: { parentToolUseId },
  }
}

function renderEntry(entry: DockedSubagentEntry) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <DockedSubagentTranscriptView
        entry={entry}
        stackLength={1}
        onBack={() => {}}
        onClose={() => {}}
      />
    </NextIntlClientProvider>
  )
}

function setDelegationModel(
  parentToolUseId: string,
  over: Record<string, unknown> = {}
) {
  delegationModels.set(parentToolUseId, {
    agentType: "codex",
    identity: {
      agentType: "codex",
      assistantId: null,
      assistantName: null,
      botUid: null,
    },
    task: "Audit auth",
    taskId: null,
    status: "running",
    errorCode: undefined,
    childConversationId: 42,
    childConnectionId: "child-1",
    hasModel: true,
    ...over,
  })
}

beforeEach(() => {
  resetSubsessionTreeStore()
  resetChildTelemetryCache()
  connCtl.connections.clear()
  delegationModels.clear()
  dbChildModels.clear()
  acpCancelMock.mockReset()
  toastErrorMock.mockReset()
  tabCtl.openTab.mockReset()
  setDelegationModel("tu-live")
})

describe("docked sub-agent telemetry and targeted stop", () => {
  it("shows verified model/usage and stops only the target live child", async () => {
    setDelegationModel("tu-live")
    setConnection("child-1", connection())
    setConnection("child-2", connection({ connectionId: "child-2" }))
    setConnection("parent", connection({ connectionId: "parent" }))
    acpCancelMock.mockReturnValue(new Promise(() => {}))

    renderEntry(delegationEntry("tu-live"))
    expect(screen.getByText("GPT-5")).toBeInTheDocument()
    const usage = screen.getByTitle(/25\.0%/)
    expect(usage.getAttribute("title")).toContain("25.0%")

    const stop = screen.getByRole("button", { name: "Stop" })
    expect(stop).toBeEnabled()
    fireEvent.click(stop)

    await waitFor(() => expect(acpCancelMock).toHaveBeenCalledWith("child-1"))
    expect(acpCancelMock.mock.calls).toEqual([["child-1"]])
    const stopping = screen.getByRole("button", { name: "Stopping…" })
    expect(stopping).toBeDisabled()
    // No optimistic completion: the transcript remains mounted.
    expect(screen.getByTestId("live-transcript")).toBeInTheDocument()
    fireEvent.click(stopping)
    expect(acpCancelMock).toHaveBeenCalledTimes(1)

    act(() => {
      setConnection("child-1", connection({ status: "connected" }))
    })
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled()

    act(() => setConnection("child-1", null))
    expect(
      screen.queryByRole("button", { name: "Stop" })
    ).not.toBeInTheDocument()
  })

  it("keeps the viewer and retry available when acpCancel rejects", async () => {
    setDelegationModel("tu-live")
    setConnection("child-1", connection())
    acpCancelMock.mockRejectedValueOnce(new Error("already finished"))
    acpCancelMock.mockResolvedValueOnce(undefined)

    renderEntry(delegationEntry("tu-live"))
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(
      screen.getByRole("alert").textContent ??
        screen.getByRole("alert").textContent
    ).toBeTruthy()
    const retry = screen.getByRole("button", { name: "Stop" })
    expect(retry).toBeEnabled()
    expect(screen.getByTestId("live-transcript")).toBeInTheDocument()

    fireEvent.click(retry)
    await waitFor(() => expect(acpCancelMock).toHaveBeenCalledTimes(2))
  })

  it("hides stop for historical, completed, disconnected, pending and native views", () => {
    // Historical read-only DB child (no live connection).
    setConnection("child-1", connection())
    dbChildModels.set("42", {
      binding: undefined,
      identity: {
        agentType: "codex",
        assistantId: null,
        assistantName: null,
        botUid: null,
      },
      childConnectionId: null,
      kickoffTask: null,
    })
    const historical = renderEntry({
      kind: "dbChild",
      conversationId: 42,
      parentConversationId: 1,
      agentType: "codex",
      title: "Historical",
    })
    expect(
      screen.queryByRole("button", { name: /Stop/i })
    ).not.toBeInTheDocument()
    historical.unmount()

    // Completed child whose connection is still in the grace window.
    setDelegationModel("tu-done", { status: "ok", errorCode: undefined })
    setConnection("child-1", connection())
    const completed = renderEntry(delegationEntry("tu-done"))
    expect(
      screen.queryByRole("button", { name: /Stop/i })
    ).not.toBeInTheDocument()
    completed.unmount()

    // Disconnected child.
    setDelegationModel("tu-disc", { status: "running" })
    setConnection("child-1", connection({ status: "disconnected" }))
    const disconnected = renderEntry(delegationEntry("tu-disc"))
    expect(
      screen.queryByRole("button", { name: /Stop/i })
    ).not.toBeInTheDocument()
    disconnected.unmount()

    // Pending delegation with no child connection id.
    setDelegationModel("tu-pending", {
      status: "starting",
      childConversationId: null,
      childConnectionId: null,
    })
    const pending = renderEntry(delegationEntry("tu-pending"))
    expect(
      screen.queryByRole("button", { name: /Stop/i })
    ).not.toBeInTheDocument()
    pending.unmount()

    // Native harness sub-agent: read-only telemetry only, never Stop.
    const native = renderEntry({
      kind: "agentSession",
      sessionId: "sess-1",
      agentType: "grok",
      subagentType: "explore",
      description: "Explore repo",
      model: "grok-4",
      contextUsagePct: 42,
      live: true,
    })
    expect(screen.getByText("grok-4")).toBeInTheDocument()
    expect(screen.getByText("42.0%")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: /Stop/i })
    ).not.toBeInTheDocument()
    expect(screen.getByTestId("agent-session-transcript")).toBeInTheDocument()
    native.unmount()
  })

  it("resets stop state and targets the new child when switching sessions", async () => {
    setDelegationModel("tu-1", { childConnectionId: "child-1" })
    setDelegationModel("tu-2", {
      childConnectionId: "child-2",
      childConversationId: 43,
    })
    setConnection("child-1", connection())
    setConnection("child-2", connection({ connectionId: "child-2" }))
    acpCancelMock.mockReturnValue(new Promise(() => {}))

    const view = renderEntry(delegationEntry("tu-1"))
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    await waitFor(() => expect(acpCancelMock).toHaveBeenCalledWith("child-1"))
    expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled()

    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <DockedSubagentTranscriptView
          entry={delegationEntry("tu-2")}
          stackLength={1}
          onBack={() => {}}
          onClose={() => {}}
        />
      </NextIntlClientProvider>
    )
    const next = screen.getByRole("button", { name: "Stop" })
    expect(next).toBeEnabled()
    fireEvent.click(next)
    await waitFor(() =>
      expect(acpCancelMock).toHaveBeenLastCalledWith("child-2")
    )
  })

  it("resets ChildSessionStopButton state when its connection target changes", async () => {
    setConnection("child-1", connection())
    setConnection("child-2", connection({ connectionId: "child-2" }))
    acpCancelMock.mockReturnValue(new Promise(() => {}))
    const view = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ChildSessionStopButton connectionId="child-1" status="running" />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled()
    )
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ChildSessionStopButton connectionId="child-2" status="running" />
      </NextIntlClientProvider>
    )
    const next = screen.getByRole("button", { name: "Stop" })
    expect(next).toBeEnabled()
    fireEvent.click(next)
    await waitFor(() =>
      expect(acpCancelMock).toHaveBeenLastCalledWith("child-2")
    )
  })
})

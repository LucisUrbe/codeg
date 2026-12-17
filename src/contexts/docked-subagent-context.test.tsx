import { act, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  AuxPanelProvider,
  useAuxPanelContext,
} from "@/contexts/aux-panel-context"
import {
  DockedSubagentProvider,
  resolveDockCapacity,
  useDockedSubagentContext,
  type DockedSubagentEntry,
} from "@/contexts/docked-subagent-context"
import {
  resetSubsessionTreeStore,
  useSubsessionTreeStore,
} from "@/stores/subsession-tree-store"
import { useTabStore } from "@/stores/tab-store"
import type { DbConversationSummary } from "@/lib/types"

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isDesktop: () => false,
}))
vi.mock("@/hooks/use-platform", () => ({ detectPlatform: () => "macos" }))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolderId: null, activeFolder: null }),
}))

const DELEGATION: DockedSubagentEntry = {
  kind: "delegation",
  source: { parentToolUseId: "tu-1" },
}
const CHILD: DockedSubagentEntry = {
  kind: "dbChild",
  conversationId: 2,
  parentConversationId: 1,
  agentType: "codex",
}
const GRANDCHILD: DockedSubagentEntry = {
  kind: "agentSession",
  sessionId: "sess-9",
  agentType: "grok",
  live: true,
}

function summary(
  id: number,
  over: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const at = new Date(1_700_000_000_000 + id * 1000).toISOString()
  return {
    id,
    folder_id: 1,
    title: `c-${id}`,
    title_locked: false,
    agent_type: "codex",
    status: "in_progress",
    kind: "delegate",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: at,
    updated_at: at,
    pinned_at: null,
    parent_id: 1,
    ...over,
  }
}

function Probe() {
  const docked = useDockedSubagentContext()
  const aux = useAuxPanelContext()
  return (
    <div>
      <span data-testid="canDock">{String(docked.canDock)}</span>
      <span data-testid="owner">{String(docked.ownerConversationId)}</span>
      <span data-testid="depth">{docked.stack.length}</span>
      <span data-testid="active">{docked.activeEntry?.kind ?? "none"}</span>
      <span data-testid="aux-open">{String(aux.isOpen)}</span>
      <span data-testid="aux-tab">{aux.activeTab}</span>
      <span data-testid="aux-width">{aux.width}</span>
      <button type="button" onClick={() => docked.open(DELEGATION)}>
        open-delegation
      </button>
      <button type="button" onClick={() => docked.open(CHILD)}>
        open-child
      </button>
      <button type="button" onClick={() => docked.push(GRANDCHILD)}>
        push-grandchild
      </button>
      <button type="button" onClick={() => docked.pop()}>
        pop
      </button>
      <button type="button" onClick={() => docked.backToList()}>
        back
      </button>
      <button type="button" onClick={() => aux.setWidth(520)}>
        drag-width
      </button>
    </div>
  )
}

function renderDocked(canDock = true, availableRightWidth = 700) {
  return render(
    <AuxPanelProvider>
      <DockedSubagentProvider
        canDock={canDock}
        availableRightWidth={availableRightWidth}
      >
        <Probe />
      </DockedSubagentProvider>
    </AuxPanelProvider>
  )
}

function seedActive(conversationId: number) {
  useTabStore.setState({
    activeTabId: `tab-${conversationId}`,
    rawTabs: [
      {
        id: `tab-${conversationId}`,
        kind: "conversation",
        folderId: 1,
        conversationId,
        agentType: "codex",
        title: `conv-${conversationId}`,
        isPinned: true,
      },
    ],
  })
}

beforeEach(() => {
  localStorage.clear()
  resetSubsessionTreeStore()
  useTabStore.setState({
    rawTabs: [],
    activeTabId: null,
    tabs: [],
    draftRetargetRequests: [],
  })
})

describe("resolveDockCapacity", () => {
  const base = {
    isMobile: false,
    isConversations: true,
    windowWidth: 1440,
    shellWidth: 1440,
    sidebarOpen: true,
    sidebarWidth: 320,
    sidebarMinWidth: 300,
  }

  it("docks on a wide desktop conversations view", () => {
    const result = resolveDockCapacity(base)
    expect(result.canDock).toBe(true)
    expect(result.availableRightWidth).toBe(700)
  })

  it("does not dock on mobile, non-conversation routes, or a narrow window", () => {
    expect(resolveDockCapacity({ ...base, isMobile: true }).canDock).toBe(false)
    expect(
      resolveDockCapacity({ ...base, isConversations: false }).canDock
    ).toBe(false)
    expect(
      resolveDockCapacity({ ...base, windowWidth: 900, shellWidth: 900 })
        .canDock
    ).toBe(false)
  })

  it("does not dock when the sidebar and docked panel would squeeze the center", () => {
    expect(
      resolveDockCapacity({
        ...base,
        windowWidth: 1024,
        shellWidth: 1024,
      }).canDock
    ).toBe(false)
    // Same width with the sidebar closed has room.
    expect(
      resolveDockCapacity({
        ...base,
        windowWidth: 1024,
        shellWidth: 1024,
        sidebarOpen: false,
        sidebarWidth: 0,
      }).canDock
    ).toBe(true)
  })
})

describe("DockedSubagentProvider", () => {
  it("pushes/pops a grandchild stack and replaces on a top-level open", () => {
    renderDocked()
    expect(screen.getByTestId("active")).toHaveTextContent("none")

    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("active")).toHaveTextContent("delegation")
    expect(screen.getByTestId("depth")).toHaveTextContent("1")

    act(() => screen.getByText("push-grandchild").click())
    expect(screen.getByTestId("active")).toHaveTextContent("agentSession")
    expect(screen.getByTestId("depth")).toHaveTextContent("2")

    act(() => screen.getByText("pop").click())
    expect(screen.getByTestId("active")).toHaveTextContent("delegation")
    expect(screen.getByTestId("depth")).toHaveTextContent("1")

    act(() => screen.getByText("open-child").click())
    expect(screen.getByTestId("active")).toHaveTextContent("dbChild")
    expect(screen.getByTestId("depth")).toHaveTextContent("1")
  })

  it("opens the aux panel on Session Details and widens it while docked, then restores it", async () => {
    renderDocked()
    expect(screen.getByTestId("aux-open")).toHaveTextContent("false")
    expect(screen.getByTestId("aux-width")).toHaveTextContent("320")

    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("aux-open")).toHaveTextContent("true")
    expect(screen.getByTestId("aux-tab")).toHaveTextContent("session_details")
    expect(screen.getByTestId("aux-width")).toHaveTextContent("480")

    act(() => screen.getByText("back").click())
    expect(screen.getByTestId("active")).toHaveTextContent("none")
    expect(screen.getByTestId("aux-width")).toHaveTextContent("320")
    expect(screen.getByTestId("aux-open")).toHaveTextContent("false")
  })

  it("clamps the temporary widen to the available right width", () => {
    renderDocked(true, 400)
    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("aux-width")).toHaveTextContent("400")
  })

  it("does not undo a width the user chose while docked", () => {
    renderDocked()
    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("aux-width")).toHaveTextContent("480")
    act(() => screen.getByText("drag-width").click())
    expect(screen.getByTestId("aux-width")).toHaveTextContent("520")
    act(() => screen.getByText("back").click())
    expect(screen.getByTestId("aux-width")).toHaveTextContent("520")
  })

  it("clears the stack and restores the panel when the main conversation changes", () => {
    seedActive(7)
    renderDocked()
    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("depth")).toHaveTextContent("1")

    act(() => seedActive(8))
    expect(screen.getByTestId("active")).toHaveTextContent("none")
    expect(screen.getByTestId("depth")).toHaveTextContent("0")
    expect(screen.getByTestId("aux-width")).toHaveTextContent("320")
  })

  it("returns to the list when the docked DB child is deleted or promoted to root", () => {
    renderDocked()
    act(() => screen.getByText("open-child").click())
    expect(screen.getByTestId("active")).toHaveTextContent("dbChild")

    act(() => {
      useSubsessionTreeStore.setState({
        childrenByParent: new Map([[1, [summary(2)]]]),
      })
    })
    act(() => {
      useSubsessionTreeStore.getState().applyChildRemove(2)
    })
    expect(screen.getByTestId("active")).toHaveTextContent("none")

    act(() => screen.getByText("open-child").click())
    act(() => {
      useSubsessionTreeStore
        .getState()
        .applyChildUpsert(summary(2, { parent_id: null, kind: "regular" }))
    })
    expect(screen.getByTestId("active")).toHaveTextContent("none")
  })

  it("clears the stack when docking is unavailable", () => {
    const view = render(
      <AuxPanelProvider>
        <DockedSubagentProvider canDock availableRightWidth={700}>
          <Probe />
        </DockedSubagentProvider>
      </AuxPanelProvider>
    )
    act(() => screen.getByText("open-delegation").click())
    expect(screen.getByTestId("depth")).toHaveTextContent("1")
    view.rerender(
      <AuxPanelProvider>
        <DockedSubagentProvider canDock={false} availableRightWidth={700}>
          <Probe />
        </DockedSubagentProvider>
      </AuxPanelProvider>
    )
    expect(screen.getByTestId("depth")).toHaveTextContent("0")
  })
})

import { act, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { ConnectionState } from "@/contexts/acp-connections-context"
import type { SessionConfigOptionInfo, SessionStats } from "@/lib/types"
import {
  getChildTelemetry,
  resetChildTelemetryCache,
} from "@/lib/child-telemetry-cache"
import {
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"
import {
  useChildSessionTelemetry,
  type ChildSessionTelemetryInput,
} from "./use-child-session-telemetry"

const connCtl = vi.hoisted(() => {
  const connections = new Map<string, unknown>()
  const listeners = new Map<string, Set<() => void>>()
  return {
    connections,
    notify(key: string) {
      for (const cb of listeners.get(key) ?? []) cb()
    },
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
    },
  }
})

vi.mock("@/contexts/acp-connections-context", () => ({
  useOptionalConnectionStore: () => connCtl.store,
}))

function connection(over: Record<string, unknown> = {}): ConnectionState {
  return {
    connectionId: "c1",
    status: "prompting",
    agentType: "codex",
    configOptions: null,
    usage: null,
    liveMessage: null,
    pendingPermission: null,
    pendingAskQuestion: null,
    pendingPlanApproval: null,
    ...over,
  } as unknown as ConnectionState
}

function setConnection(id: string, conn: ConnectionState | null) {
  if (conn) connCtl.connections.set(id, conn)
  else connCtl.connections.delete(id)
  connCtl.notify(id)
}

function modelOption(
  value: string,
  label: string,
  over: Partial<SessionConfigOptionInfo> = {}
): SessionConfigOptionInfo {
  return {
    id: "model",
    name: "Model",
    kind: {
      type: "select",
      current_value: value,
      options: [{ value, name: label }],
      groups: [],
    },
    ...over,
  }
}

function Probe({ input }: { input: ChildSessionTelemetryInput }) {
  const t = useChildSessionTelemetry(input)
  return (
    <div
      data-testid="probe"
      data-model={t.model ?? ""}
      data-pct={t.contextPercent == null ? "" : String(t.contextPercent)}
      data-status={t.liveStatus ?? ""}
      data-awaiting={String(t.awaitingUser)}
      data-retained-used={t.retainedUsage?.used ?? ""}
      data-context-used={t.contextUsed ?? ""}
      data-context-max={t.contextMax ?? ""}
    />
  )
}

function probe() {
  const el = screen.getByTestId("probe")
  return {
    model: el.getAttribute("data-model"),
    pct: el.getAttribute("data-pct"),
    status: el.getAttribute("data-status"),
    awaiting: el.getAttribute("data-awaiting"),
    retainedUsed: el.getAttribute("data-retained-used"),
    contextUsed: el.getAttribute("data-context-used"),
    contextMax: el.getAttribute("data-context-max"),
  }
}

beforeEach(() => {
  resetChildTelemetryCache()
  connCtl.connections.clear()
  useConversationRuntimeStore.setState({ byConversationId: new Map() })
})

describe("useChildSessionTelemetry", () => {
  it("reads verified live model, usage, status and blocking state", () => {
    setConnection(
      "c1",
      connection({
        configOptions: [modelOption("gpt-5", "GPT-5")],
        usage: { used: 50_000, size: 200_000 },
        pendingPermission: { request_id: "r1" },
      })
    )
    render(
      <Probe
        input={{
          conversationId: 42,
          connectionId: "c1",
          agentType: "codex",
        }}
      />
    )
    expect(probe()).toMatchObject({
      model: "GPT-5",
      pct: "25",
      status: "prompting",
      awaiting: "true",
      contextUsed: "50000",
      contextMax: "200000",
    })
  })

  it("prefers the exact model option id over a category match", () => {
    setConnection(
      "c1",
      connection({
        configOptions: [
          {
            id: "effort",
            name: "Reasoning effort",
            category: "model",
            kind: {
              type: "select",
              current_value: "high",
              options: [{ value: "high", name: "High" }],
              groups: [],
            },
          },
          modelOption("opus", "Claude Opus"),
        ],
      })
    )
    render(<Probe input={{ conversationId: 42, connectionId: "c1" }} />)
    expect(probe().model).toBe("Claude Opus")
  })

  it("isolates two concurrent child sessions with different models and usage", () => {
    setConnection(
      "c-a",
      connection({
        configOptions: [modelOption("gpt-5", "GPT-5")],
        usage: { used: 50_000, size: 200_000 },
      })
    )
    setConnection(
      "c-b",
      connection({
        configOptions: [modelOption("claude-sonnet", "Claude Sonnet")],
        usage: { used: 120_000, size: 200_000 },
      })
    )
    render(
      <>
        <div data-testid="a">
          <Probe
            input={{
              conversationId: 101,
              connectionId: "c-a",
              agentType: "codex",
            }}
          />
        </div>
        <div data-testid="b">
          <Probe
            input={{
              conversationId: 102,
              connectionId: "c-b",
              agentType: "claude_code",
            }}
          />
        </div>
      </>
    )
    const a = screen.getByTestId("a").querySelector("[data-testid=probe]")!
    const b = screen.getByTestId("b").querySelector("[data-testid=probe]")!
    expect(a.getAttribute("data-model")).toBe("GPT-5")
    expect(a.getAttribute("data-pct")).toBe("25")
    expect(b.getAttribute("data-model")).toBe("Claude Sonnet")
    expect(b.getAttribute("data-pct")).toBe("60")
  })

  it("treats missing or zero-denominator usage as absent, never 0%", () => {
    setConnection(
      "c1",
      connection({
        configOptions: [modelOption("gpt-5", "GPT-5")],
        usage: { used: 0, size: 200_000 },
      })
    )
    const view = render(
      <Probe input={{ conversationId: 42, connectionId: "c1" }} />
    )
    expect(probe()).toMatchObject({ model: "GPT-5", pct: "" })

    act(() => {
      setConnection(
        "c1",
        connection({
          configOptions: [modelOption("gpt-5", "GPT-5")],
          usage: { used: 12_000, size: 0 },
        })
      )
    })
    expect(probe().pct).toBe("")
    expect(probe().contextUsed).toBe("")
    expect(probe().contextMax).toBe("")

    view.unmount()
    setConnection(
      "c-none",
      connection({ connectionId: "c-none", status: "connected" })
    )
    render(<Probe input={{ conversationId: 43, connectionId: "c-none" }} />)
    expect(probe().model).toBe("")
    expect(probe().pct).toBe("")
  })

  it("retains model and usage after the live connection detaches", async () => {
    setConnection(
      "c1",
      connection({
        configOptions: [modelOption("gpt-5", "GPT-5")],
        usage: { used: 50_000, size: 200_000 },
      })
    )
    render(
      <Probe
        input={{
          conversationId: 42,
          connectionId: "c1",
          agentType: "codex",
        }}
      />
    )
    await waitFor(() =>
      expect(
        getChildTelemetry({ conversationId: 42, connectionId: "c1" })
      ).not.toBeNull()
    )
    expect(probe()).toMatchObject({
      model: "GPT-5",
      pct: "25",
      status: "prompting",
    })

    act(() => setConnection("c1", null))
    expect(probe()).toMatchObject({
      model: "GPT-5",
      pct: "25",
      status: "",
      retainedUsed: "50000",
    })
  })

  it("falls back to loaded persisted stats/model without a live connection", () => {
    useConversationRuntimeStore.setState({
      byConversationId: new Map([
        [
          77,
          {
            sessionStats: {
              total_usage: {
                input_tokens: 1_000,
                output_tokens: 100,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
              total_tokens: 1_100,
              total_duration_ms: 0,
              context_window_used_tokens: 30_000,
              context_window_max_tokens: 120_000,
              context_window_usage_percent: 25,
            } as SessionStats,
            detail: {
              summary: { model: "gpt-5", agent_type: "codex" },
              turns: [],
            },
            localTurns: [],
          } as unknown as ConversationRuntimeSession,
        ],
      ]),
    })
    render(
      <Probe
        input={{
          conversationId: 77,
          connectionId: null,
          agentType: "codex",
        }}
      />
    )
    expect(probe()).toMatchObject({
      model: "gpt-5",
      pct: "25",
      status: "",
      contextUsed: "30000",
      contextMax: "120000",
    })
  })

  it("never derives context occupancy from cumulative token totals", () => {
    useConversationRuntimeStore.setState({
      byConversationId: new Map([
        [
          88,
          {
            sessionStats: {
              total_usage: {
                input_tokens: 10_000,
                output_tokens: 2_000,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
              total_tokens: 12_000,
              total_duration_ms: 0,
            } as SessionStats,
            detail: null,
            localTurns: [],
          } as unknown as ConversationRuntimeSession,
        ],
      ]),
    })
    render(
      <Probe
        input={{
          conversationId: 88,
          connectionId: null,
          agentType: "codex",
        }}
      />
    )
    expect(probe()).toMatchObject({
      pct: "",
      contextUsed: "",
      contextMax: "",
      retainedUsed: "",
    })
  })
})

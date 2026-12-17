import { act, render, screen } from "@testing-library/react"
import { Profiler } from "react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { MessageTurn, SessionStats, TurnUsage } from "@/lib/types"

// The connection store only supplies the LIVE context window. Most tests here
// are about the token breakdown, which comes from the runtime store, so the
// connection is absent (a composer with no live agent attached) unless a test
// sets one.
const live = vi.hoisted(() => {
  const state = {
    conn: undefined as unknown,
    connections: null as Map<string, unknown> | null,
    listeners: new Set<() => void>(),
  }
  return {
    state,
    // Stable: the component's useCallback deps include it.
    store: {
      getConnection: (key?: string) => {
        if (state.connections && key && state.connections.has(key)) {
          return state.connections.get(key)
        }
        return state.conn
      },
      subscribeKey: (_key: string, cb: () => void) => {
        state.listeners.add(cb)
        return () => state.listeners.delete(cb)
      },
    },
  }
})
vi.mock("@/contexts/acp-connections-context", () => ({
  useConnectionStore: () => live.store,
  useOptionalConnectionStore: () => live.store,
}))
vi.mock("@/contexts/tab-context", () => ({ useTabStore: vi.fn() }))
// The account limits at the popover's end have their own tests; here only
// what they are asked to show.
const limits = vi.hoisted(() => ({
  props: [] as Array<{ agentType: string; reportId?: string | null }>,
}))
vi.mock("@/components/usage-limits/composer-usage-limits", () => ({
  ComposerUsageLimits: (props: {
    agentType: string
    reportId?: string | null
  }) => {
    limits.props.push(props)
    return null
  },
}))
vi.mock("@/stores/conversation-runtime-store", async () => {
  const { create } = await import("zustand")
  const store = create<{ byConversationId: Map<number, unknown> }>(() => ({
    byConversationId: new Map(),
  }))
  return { useConversationRuntimeStore: store }
})

import {
  ComposerContextUsage,
  SessionContextUsage,
} from "./composer-context-usage"
import { useTabStore } from "@/contexts/tab-context"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"

const mockTabs = useTabStore as unknown as Mock
const runtimeStore = useConversationRuntimeStore as unknown as {
  setState: (state: RuntimeSlice) => void
}

const copy = enMessages.Folder.statusBar.tokens

type TabSlice = {
  tabs: Array<{
    id: string
    kind: string
    conversationId: number | null
    runtimeConversationId?: number
  }>
}
type RuntimeSessionSlice = {
  dbConversationId?: number | null
  sessionStats: SessionStats | null
  localTurns?: MessageTurn[]
  backgroundTurns?: Array<{ turn: MessageTurn; watermark: number }>
  detail?: { turns: MessageTurn[] } | null
}
type RuntimeSlice = {
  byConversationId: Map<number, RuntimeSessionSlice>
}

function usage(over: Partial<TurnUsage> = {}): TurnUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    ...over,
  }
}

/** Render the indicator for a conversation whose session reports `total`. */
function renderUsage(total: TurnUsage | null) {
  const tabs: TabSlice = {
    tabs: [{ id: "tab-1", kind: "conversation", conversationId: 7 }],
  }
  const runtime: RuntimeSlice = {
    byConversationId: new Map([
      [
        7,
        {
          sessionStats: total
            ? ({
                total_usage: total,
                total_duration_ms: 0,
              } as SessionStats)
            : null,
        },
      ],
    ]),
  }
  mockTabs.mockImplementation((sel: (s: TabSlice) => unknown) => sel(tabs))
  runtimeStore.setState(runtime)
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ComposerContextUsage tabId="tab-1" />
    </NextIntlClientProvider>
  )
}

async function openPopover() {
  await userEvent.click(screen.getByRole("button"))
}

/** The value rendered next to `label` inside the popover. */
function valueFor(label: string): string {
  const row = screen.getByText(label).parentElement
  return row?.lastElementChild?.textContent ?? ""
}

describe("ComposerContextUsage cache hit rate", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    live.state.conn = undefined
    live.state.listeners.clear()
  })

  it("measures cache reads against everything that entered as context", async () => {
    renderUsage(
      usage({
        input_tokens: 1_000,
        output_tokens: 500,
        cache_creation_input_tokens: 1_000,
        cache_read_input_tokens: 8_000,
      })
    )
    await openPopover()

    // 8000 / (1000 + 1000 + 8000). Cache WRITES stay in the denominator —
    // dropping them would read 88.9% and make re-written context look free.
    expect(valueFor(copy.cacheHit)).toBe("80.0%")
  })

  it("stays silent when the session reports no cache counters at all", async () => {
    // The shape a self-hosted OpenAI-compatible endpoint produces: real input
    // and output, no cache accounting anywhere. "0.0%" would be a confident
    // wrong answer — codeg cannot tell an idle cache from an unreported one.
    renderUsage(usage({ input_tokens: 5_000, output_tokens: 400 }))
    await openPopover()

    expect(screen.getByText(copy.input)).toBeInTheDocument()
    expect(screen.queryByText(copy.cacheHit)).not.toBeInTheDocument()
  })

  it("still reports a genuine 0% once anything has been written to cache", async () => {
    // A first turn writes the cache and reads nothing back: the miss is real
    // and measured, so it is shown rather than hidden.
    renderUsage(
      usage({ input_tokens: 2_000, cache_creation_input_tokens: 6_000 })
    )
    await openPopover()

    expect(valueFor(copy.cacheHit)).toBe("0.0%")
  })

  it("renders nothing at all for a conversation with no usage", () => {
    renderUsage(null)
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})

/** Render the indicator for a session whose stats are supplied wholesale. */
function renderStats(stats: SessionStats | null) {
  const tabs: TabSlice = {
    tabs: [{ id: "tab-1", kind: "conversation", conversationId: 7 }],
  }
  const runtime: RuntimeSlice = {
    byConversationId: new Map([[7, { sessionStats: stats }]]),
  }
  mockTabs.mockImplementation((sel: (s: TabSlice) => unknown) => sel(tabs))
  runtimeStore.setState(runtime)
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ComposerContextUsage tabId="tab-1" />
    </NextIntlClientProvider>
  )
}

describe("ComposerContextUsage zeroed counters", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("hides a breakdown of zeros rather than claiming nothing was spent", async () => {
    // Qoder redacts every counter to 0 for its own hosted models, so a session
    // that plainly produced replies arrives with an all-zero usage. "Total 0"
    // is a confident wrong answer; the occupancy it DOES report still shows.
    renderStats({
      total_usage: usage(),
      total_tokens: 0,
      total_duration_ms: 0,
      context_window_usage_percent: 16.74,
    } as SessionStats)

    expect(screen.getByText("16.7%")).toBeInTheDocument()
    await openPopover()
    expect(screen.queryByText(copy.input)).not.toBeInTheDocument()
    expect(screen.queryByText(copy.total)).not.toBeInTheDocument()
    // Nor a "Used / Max --": the two counts were never reported, and an empty
    // labelled row reads as a figure that failed to load.
    expect(screen.queryByText(copy.usedMax)).not.toBeInTheDocument()
  })

  it("renders nothing when the counters are zero and no occupancy is known", () => {
    // What the qoder session looked like before the ratio was read: a lone
    // "0" that was neither a measurement nor an affordance.
    renderStats({
      total_usage: usage(),
      total_tokens: 0,
      total_duration_ms: 0,
    } as SessionStats)

    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("keeps the cache hit rate with the context figures, under Used / Max", async () => {
    // It is a ratio, not a token count, so it belongs beside the other context
    // figures rather than at the foot of the breakdown — and as an immediate
    // sibling of "Used / Max", with no rule of its own fencing off one line.
    renderStats({
      total_usage: usage({
        input_tokens: 1_000,
        output_tokens: 500,
        cache_creation_input_tokens: 1_000,
        cache_read_input_tokens: 8_000,
      }),
      total_tokens: 10_500,
      total_duration_ms: 0,
      context_window_used_tokens: 10_000,
      context_window_max_tokens: 200_000,
      context_window_usage_percent: 5,
    } as SessionStats)
    await openPopover()

    const usedMaxRow = screen.getByText(copy.usedMax).parentElement
    const cacheRow = screen.getByText(copy.cacheHit).parentElement
    expect(usedMaxRow?.nextElementSibling).toBe(cacheRow)
    expect(cacheRow?.className).not.toMatch(/border-t/)
  })

  it("still shows the breakdown once any counter is non-zero", async () => {
    renderStats({
      total_usage: usage({ input_tokens: 2_803, output_tokens: 19 }),
      total_tokens: 2_822,
      total_duration_ms: 0,
      context_window_used_tokens: 2_803,
      context_window_max_tokens: 180_000,
      context_window_usage_percent: 1.5572,
    } as SessionStats)

    expect(screen.getByText("1.6%")).toBeInTheDocument()
    await openPopover()
    expect(valueFor(copy.usedMax)).toBe("2.8K / 180K")
    expect(valueFor(copy.input)).toBe("2.8K")
    expect(valueFor(copy.total)).toBe("2.8K")
  })
})

describe("ComposerContextUsage live context window", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    live.state.conn = undefined
    live.state.listeners.clear()
  })

  it("draws nothing again while only a streaming reply moves through the connection", () => {
    // The store hands out a new connection on every event of a streaming
    // reply; the ring reads only its `usage`. Read whole, it drew the ring
    // and its popover again some forty times a second.
    const used = { used: 50_000, size: 200_000 }
    live.state.conn = { usage: used, liveMessage: null }
    mockTabs.mockImplementation((sel: (s: { tabs: unknown[] }) => unknown) =>
      sel({ tabs: [{ id: "tab-1", kind: "conversation", conversationId: 7 }] })
    )
    runtimeStore.setState({ byConversationId: new Map() })
    let draws = 0
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <Profiler id="usage" onRender={() => (draws += 1)}>
          <ComposerContextUsage tabId="tab-1" />
        </Profiler>
      </NextIntlClientProvider>
    )
    const settled = draws
    const emit = (conn: unknown) =>
      act(() => {
        live.state.conn = conn
        for (const cb of live.state.listeners) cb()
      })
    emit({ usage: used, liveMessage: { id: "m", content: [] } })
    emit({ usage: used, liveMessage: { id: "m", content: [{}] } })
    expect(draws).toBe(settled)
    expect(screen.getByRole("button").getAttribute("title")).toContain("25.0%")

    // A new figure still reaches it.
    emit({ usage: { used: 100_000, size: 200_000 }, liveMessage: null })
    expect(draws).toBeGreaterThan(settled)
    expect(screen.getByRole("button").getAttribute("title")).toContain("50.0%")
  })
})

describe("ComposerContextUsage account limits", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    live.state.listeners.clear()
    limits.props.length = 0
    mockTabs.mockImplementation((sel: (s: { tabs: unknown[] }) => unknown) =>
      sel({ tabs: [{ id: "tab-1", kind: "conversation", conversationId: 7 }] })
    )
    runtimeStore.setState({ byConversationId: new Map() })
  })

  function renderWithAgent() {
    return render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ComposerContextUsage tabId="tab-1" agentType="claude_code" />
      </NextIntlClientProvider>
    )
  }

  it("asks for the report the session's own login draws on", async () => {
    live.state.conn = {
      usage: { used: 50_000, size: 200_000 },
      liveMessage: null,
      usageReportId: "claude:work",
    }
    renderWithAgent()
    await openPopover()
    expect(limits.props[limits.props.length - 1]).toEqual({
      agentType: "claude_code",
      reportId: "claude:work",
    })
  })

  it("leaves the agent's configured account while the session has none", async () => {
    live.state.conn = {
      usage: { used: 50_000, size: 200_000 },
      liveMessage: null,
    }
    renderWithAgent()
    await openPopover()
    expect(limits.props[limits.props.length - 1]).toEqual({
      agentType: "claude_code",
      reportId: null,
    })
  })
})

describe("ComposerContextUsage last turn summary", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    live.state.conn = undefined
    live.state.listeners.clear()
    mockTabs.mockImplementation((sel: (s: TabSlice) => unknown) =>
      sel({
        tabs: [{ id: "tab-1", kind: "conversation", conversationId: 7 }],
      })
    )
  })

  it("opens without looping when the last assistant turn carries token usage", async () => {
    runtimeStore.setState({
      byConversationId: new Map([
        [
          7,
          {
            dbConversationId: 7,
            sessionStats: {
              total_usage: usage({
                input_tokens: 4_000,
                output_tokens: 600,
              }),
              total_tokens: 4_600,
              total_duration_ms: 6_000,
              context_window_used_tokens: 82_400,
              context_window_max_tokens: 200_000,
              context_window_usage_percent: 41.2,
            } as SessionStats,
            localTurns: [
              {
                id: "u-1",
                role: "user",
                blocks: [],
                timestamp: "2026-12-17T00:00:00.000Z",
              },
              {
                id: "a-1",
                role: "assistant",
                blocks: [],
                timestamp: "2026-12-17T00:00:01.000Z",
                duration_ms: 4_000,
                usage: usage({ input_tokens: 2_000, output_tokens: 400 }),
              },
              {
                id: "a-2",
                role: "assistant",
                blocks: [],
                timestamp: "2026-12-17T00:00:05.000Z",
                completed_at: "2026-12-17T00:00:07.000Z",
                duration_ms: 2_000,
                usage: usage({ input_tokens: 2_000, output_tokens: 200 }),
              },
            ],
          },
        ],
      ]),
    })

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ComposerContextUsage tabId="tab-1" />
      </NextIntlClientProvider>
    )

    expect(screen.getByText("41.2%")).toBeInTheDocument()
    await openPopover()

    expect(screen.getByText(copy.turnSummary)).toBeInTheDocument()
    expect(valueFor(copy.turnElapsed)).toBe("6.0s")
    expect(valueFor(copy.turnSpeed)).toBe("~100 tok/s")
  })

  it("opens persisted detail turns with model and usage without crashing", async () => {
    runtimeStore.setState({
      byConversationId: new Map([
        [
          7,
          {
            dbConversationId: 7,
            sessionStats: {
              total_usage: usage({
                input_tokens: 1_500,
                output_tokens: 300,
              }),
              total_tokens: 1_800,
              total_duration_ms: 3_000,
              context_window_used_tokens: 20_000,
              context_window_max_tokens: 200_000,
              context_window_usage_percent: 10,
            } as SessionStats,
            localTurns: [],
            backgroundTurns: [],
            detail: {
              turns: [
                {
                  id: "p-1",
                  role: "assistant",
                  blocks: [],
                  timestamp: "2026-12-17T00:00:01.000Z",
                  duration_ms: 3_000,
                  model: "claude-sonnet-4-5",
                  usage: usage({ input_tokens: 1_500, output_tokens: 300 }),
                },
              ],
            },
          },
        ],
      ]),
    })

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ComposerContextUsage tabId="tab-1" />
      </NextIntlClientProvider>
    )

    await openPopover()
    expect(screen.getByText(copy.turnSummary)).toBeInTheDocument()
    expect(valueFor(copy.turnElapsed)).toBe("3.0s")
    expect(valueFor(copy.turnSpeed)).toBe("~100 tok/s")
  })

  it("does not render an inline tok/s badge beside the context ring while streaming", () => {
    vi.useFakeTimers()
    try {
      live.state.conn = {
        status: "prompting",
        usage: { used: 16_000, size: 200_000 },
        liveMessage: {
          id: "m-live",
          role: "assistant",
          startedAt: Date.now(),
          content: [{ type: "text", text: "streaming text" }],
        },
      }
      runtimeStore.setState({ byConversationId: new Map() })

      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <ComposerContextUsage tabId="tab-1" />
        </NextIntlClientProvider>
      )

      act(() => {
        live.state.conn = {
          ...(live.state.conn as Record<string, unknown>),
          liveMessage: {
            id: "m-live",
            role: "assistant",
            startedAt: Date.now() - 1_000,
            content: [
              {
                type: "text",
                text: "streaming text ".repeat(40),
              },
            ],
          },
        }
        vi.advanceTimersByTime(1_500)
      })

      const button = screen.getByRole("button")
      expect(button.textContent).toBe("8.0%")
      expect(button.textContent).not.toContain("tok/s")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("SessionContextUsage explicit targets", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    live.state.conn = undefined
    live.state.connections = null
    live.state.listeners.clear()
    runtimeStore.setState({ byConversationId: new Map() })
    mockTabs.mockImplementation((sel: (s: { tabs: unknown[] }) => unknown) =>
      sel({ tabs: [] })
    )
  })

  it("renders from explicit conversation and connection ids without a tab", () => {
    live.state.connections = new Map([
      [
        "child-conn",
        { usage: { used: 50_000, size: 200_000 }, liveMessage: null },
      ],
    ])
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionContextUsage conversationId={101} connectionId="child-conn" />
      </NextIntlClientProvider>
    )
    const button = screen.getByRole("button")
    expect(button.textContent).toBe("25.0%")
    expect(button.getAttribute("title")).toContain("25.0%")
    expect(button.getAttribute("title")).toContain("50K / 200K")
  })

  it("keeps two concurrent child sessions' usage strictly isolated", () => {
    live.state.connections = new Map([
      [
        "child-a",
        { usage: { used: 50_000, size: 200_000 }, liveMessage: null },
      ],
      [
        "child-b",
        { usage: { used: 120_000, size: 200_000 }, liveMessage: null },
      ],
    ])
    runtimeStore.setState({
      byConversationId: new Map([
        [
          201,
          {
            sessionStats: {
              total_usage: usage({ input_tokens: 1_000 }),
              total_tokens: 1_000,
              total_duration_ms: 0,
            } as SessionStats,
          },
        ],
        [
          202,
          {
            sessionStats: {
              total_usage: usage({ input_tokens: 2_000 }),
              total_tokens: 2_000,
              total_duration_ms: 0,
            } as SessionStats,
          },
        ],
      ]),
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <div data-testid="a">
          <SessionContextUsage conversationId={201} connectionId="child-a" />
        </div>
        <div data-testid="b">
          <SessionContextUsage conversationId={202} connectionId="child-b" />
        </div>
      </NextIntlClientProvider>
    )
    const a = screen.getByTestId("a").querySelector("button")
    const b = screen.getByTestId("b").querySelector("button")
    expect(a?.getAttribute("title")).toContain("25.0%")
    expect(b?.getAttribute("title")).toContain("60.0%")
  })

  it("uses an explicit retained fallback pair when no connection is live", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionContextUsage
          conversationId={null}
          connectionId={null}
          fallbackUsage={{ used: 10_000, size: 40_000 }}
        />
      </NextIntlClientProvider>
    )
    const button = screen.getByRole("button")
    expect(button.textContent).toBe("25.0%")
    expect(button.getAttribute("title")).toContain("10K / 40K")
  })

  it("hides zero/negative or missing-denominator reports instead of showing 0%", () => {
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionContextUsage
          conversationId={null}
          connectionId={null}
          fallbackUsage={{ used: 1_000, size: 0 }}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionContextUsage
          conversationId={7}
          connectionId="child-zero"
          fallbackUsage={{ used: 0, size: 0 }}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()

    runtimeStore.setState({
      byConversationId: new Map([
        [
          7,
          {
            sessionStats: {
              total_usage: usage(),
              total_tokens: 0,
              total_duration_ms: 0,
              context_window_used_tokens: 0,
              context_window_max_tokens: 0,
              context_window_usage_percent: 0,
            } as SessionStats,
          },
        ],
      ]),
    })
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionContextUsage conversationId={7} connectionId={null} />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("never conflates cumulative token totals with context-window occupancy", async () => {
    runtimeStore.setState({
      byConversationId: new Map([
        [
          301,
          {
            sessionStats: {
              total_usage: usage({ input_tokens: 5_000, output_tokens: 500 }),
              total_tokens: 5_500,
              total_duration_ms: 0,
            } as SessionStats,
          },
        ],
      ]),
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionContextUsage conversationId={301} connectionId={null} />
      </NextIntlClientProvider>
    )
    const button = screen.getByRole("button")
    expect(button.getAttribute("title")).toContain(copy.tokenUsage)
    expect(button.getAttribute("title")).not.toContain(copy.contextWindow)
    expect(button.textContent).not.toContain("%")
    await openPopover()
    expect(screen.getByText(copy.tokenUsage)).toBeInTheDocument()
    expect(screen.queryByText(copy.contextWindow)).not.toBeInTheDocument()
  })

  it("opens its popover with live usage and loaded detail turns without crashing", async () => {
    live.state.connections = new Map([
      [
        "child-pop",
        { usage: { used: 40_000, size: 200_000 }, liveMessage: null },
      ],
    ])
    runtimeStore.setState({
      byConversationId: new Map([
        [
          401,
          {
            dbConversationId: 401,
            sessionStats: {
              total_usage: usage({ input_tokens: 1_500, output_tokens: 300 }),
              total_tokens: 1_800,
              total_duration_ms: 3_000,
              context_window_used_tokens: 20_000,
              context_window_max_tokens: 200_000,
              context_window_usage_percent: 10,
            } as SessionStats,
            localTurns: [
              {
                id: "p-1",
                role: "assistant",
                blocks: [],
                timestamp: "2026-12-17T00:00:01.000Z",
                duration_ms: 3_000,
                model: "claude-sonnet-4-5",
                usage: usage({ input_tokens: 1_500, output_tokens: 300 }),
              },
            ],
          },
        ],
      ]),
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionContextUsage conversationId={401} connectionId="child-pop" />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button").textContent).toBe("20.0%")
    await openPopover()
    expect(screen.getByText(copy.turnSummary)).toBeInTheDocument()
    expect(valueFor(copy.usedMax)).toBe("40K / 200K")
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  TURN_TELEMETRY_MATCH_WINDOW_MS,
  TURN_TELEMETRY_MAX_ENTRIES,
  TURN_TELEMETRY_STORAGE_KEY,
  TurnTelemetryTracker,
  averageTtft,
  getTurnTelemetry,
  mergeToolIntervals,
  recordTurnTelemetry,
  resetTurnTelemetryStoreForTests,
  type TurnTelemetry,
} from "./turn-telemetry-store"

function telemetry(over: Partial<TurnTelemetry> = {}): TurnTelemetry {
  return {
    totalDurationMs: 10_000,
    toolDurationMs: 2_000,
    modelDurationMs: 8_000,
    avgTtftMs: 1_000,
    stepCount: 3,
    measuredTokPerSec: 42,
    recordedAt: 1_000_000,
    ...over,
  }
}

beforeEach(() => {
  resetTurnTelemetryStoreForTests()
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetTurnTelemetryStoreForTests()
})

describe("mergeToolIntervals", () => {
  it("returns zero for no intervals", () => {
    expect(mergeToolIntervals([])).toBe(0)
  })

  it("sums disjoint intervals", () => {
    expect(
      mergeToolIntervals([
        [0, 1_000],
        [2_000, 3_500],
      ])
    ).toBe(2_500)
  })

  it("merges overlapping parallel tool calls without double counting", () => {
    expect(
      mergeToolIntervals([
        [1_000, 3_000],
        [1_500, 4_000],
        [3_500, 5_000],
      ])
    ).toBe(4_000)
  })

  it("handles containment, touching intervals and unsorted input", () => {
    expect(
      mergeToolIntervals([
        [5_000, 6_000],
        [0, 4_000],
        [1_000, 2_000],
      ])
    ).toBe(5_000)
    expect(
      mergeToolIntervals([
        [0, 1_000],
        [1_000, 2_000],
      ])
    ).toBe(2_000)
  })

  it("ignores empty or non-finite intervals", () => {
    expect(
      mergeToolIntervals([
        [1_000, 1_000],
        [Number.NaN, 5_000],
        [2_000, 3_000],
      ])
    ).toBe(1_000)
  })
})

describe("averageTtft", () => {
  it("averages measured samples and ignores invalid ones", () => {
    expect(averageTtft([1_000, 2_000, 3_000])).toBe(2_000)
    expect(averageTtft([1_000, Number.NaN, -5])).toBe(1_000)
  })

  it("returns null when no sample was measured", () => {
    expect(averageTtft([])).toBeNull()
  })
})

describe("TurnTelemetryTracker", () => {
  it("measures initial and post-tool TTFT steps and merged tool time", () => {
    const tracker = new TurnTelemetryTracker("msg-1", 1_000, 7)
    // Initial step: turn start 1000 → first output at 1500.
    tracker.noteOutput(1_500)
    // Parallel tools overlap; the second settles last at 3200.
    tracker.noteToolCall("a", "in_progress", 2_000)
    tracker.noteToolCall("b", "pending", 2_100)
    tracker.noteToolCall("a", "completed", 3_000)
    tracker.noteToolCall("b", "failed", 3_200)
    // Tokens during tools would be ignored, but the real next segment starts at 3200.
    tracker.noteOutput(4_200)

    const result = tracker.finish(5_000, 100)
    expect(result.totalDurationMs).toBe(4_000)
    expect(result.toolDurationMs).toBe(1_200)
    expect(result.modelDurationMs).toBe(2_800)
    expect(result.avgTtftMs).toBe(750)
    expect(result.stepCount).toBe(4) // 2 tool calls + 2 model segments
    expect(result.measuredTokPerSec).toBeCloseTo(100 / 2.8)
    expect(result.recordedAt).toBe(5_000)
  })

  it("closes still-open tools at turn completion", () => {
    const tracker = new TurnTelemetryTracker("msg-2", 1_000)
    tracker.noteToolCall("a", "in_progress", 1_500)
    const result = tracker.finish(3_500, null)
    expect(result.toolDurationMs).toBe(2_000)
    expect(result.modelDurationMs).toBe(500)
    expect(result.avgTtftMs).toBeNull()
    expect(result.measuredTokPerSec).toBeNull()
  })

  it("records the conversation id resolved after turn start", () => {
    const tracker = new TurnTelemetryTracker("msg-3", 1_000, null)
    tracker.setConversationId(42)
    expect(tracker.conversationId).toBe(42)
    tracker.setConversationId(null)
    expect(tracker.conversationId).toBe(42)
  })
})

describe("turn telemetry store lookup and LRU", () => {
  it("finds exact ids, live-promoted ids and completedAt-window matches", () => {
    const recorded = telemetry({ recordedAt: 100_000 })
    recordTurnTelemetry("live-message-id", 42, recorded)

    expect(getTurnTelemetry({ turnId: "live-message-id" })).toEqual(recorded)
    expect(getTurnTelemetry({ turnId: "live-99-live-message-id" })).toEqual(
      recorded
    )
    // Parser reparse renamed the turn; conversation + completion time still matches.
    expect(
      getTurnTelemetry({
        turnId: "turn-12",
        conversationId: 42,
        completedAtMs: 103_000,
      })
    ).toEqual(recorded)
    // Outside the ±10s window or another conversation does not.
    expect(
      getTurnTelemetry({
        turnId: "turn-12",
        conversationId: 42,
        completedAtMs: 100_000 + TURN_TELEMETRY_MATCH_WINDOW_MS + 1,
      })
    ).toBeNull()
    expect(
      getTurnTelemetry({
        turnId: "turn-12",
        conversationId: 43,
        completedAtMs: 100_000,
      })
    ).toBeNull()
  })

  it("picks the closest completion time inside the window", () => {
    recordTurnTelemetry(
      "old",
      42,
      telemetry({ recordedAt: 100_000, stepCount: 1 })
    )
    recordTurnTelemetry(
      "near",
      42,
      telemetry({ recordedAt: 106_000, stepCount: 2 })
    )
    const found = getTurnTelemetry({
      turnId: "renamed",
      conversationId: 42,
      completedAtMs: 105_000,
    })
    expect(found?.stepCount).toBe(2)
  })

  it("evicts the least-recently-used entry past the cap", () => {
    for (let i = 0; i < TURN_TELEMETRY_MAX_ENTRIES; i++) {
      recordTurnTelemetry(`turn-${i}`, 1, telemetry({ recordedAt: i + 1 }))
    }
    // Touch the oldest so it moves to the MRU end in memory.
    expect(getTurnTelemetry({ turnId: "turn-0" })?.recordedAt).toBe(1)
    recordTurnTelemetry("turn-new", 1, telemetry({ recordedAt: 999_999 }))

    expect(getTurnTelemetry({ turnId: "turn-0" })).not.toBeNull()
    expect(getTurnTelemetry({ turnId: "turn-1" })).toBeNull()
    expect(getTurnTelemetry({ turnId: "turn-new" })).not.toBeNull()
  })

  it("persists records to localStorage and reloads them", () => {
    const recorded = telemetry({ recordedAt: 500_000 })
    recordTurnTelemetry("persisted", 7, recorded)
    const raw = localStorage.getItem(TURN_TELEMETRY_STORAGE_KEY)
    expect(raw).toBeTruthy()
    const parsed = JSON.parse(raw!) as unknown[]
    expect(parsed).toHaveLength(1)

    // Simulate a fresh module read: drop the in-memory copy but keep storage.
    resetTurnTelemetryStoreForTests()
    localStorage.setItem(TURN_TELEMETRY_STORAGE_KEY, raw!)
    expect(getTurnTelemetry({ turnId: "persisted" })).toEqual(recorded)
  })
})

describe("turn telemetry store storage safety", () => {
  it("survives malformed stored JSON and invalid entries", () => {
    localStorage.setItem(TURN_TELEMETRY_STORAGE_KEY, "{not-json")
    expect(getTurnTelemetry({ turnId: "x" })).toBeNull()

    resetTurnTelemetryStoreForTests()
    localStorage.setItem(
      TURN_TELEMETRY_STORAGE_KEY,
      JSON.stringify([
        null,
        { turnId: 42, telemetry: {} },
        {
          turnId: "bad",
          conversationId: 1,
          telemetry: { totalDurationMs: "nope" },
        },
      ])
    )
    expect(getTurnTelemetry({ turnId: "bad" })).toBeNull()
  })

  it("keeps working in memory when localStorage writes throw", () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError")
      })
    expect(() =>
      recordTurnTelemetry("mem-only", 1, telemetry({ recordedAt: 123 }))
    ).not.toThrow()
    expect(getTurnTelemetry({ turnId: "mem-only" })?.recordedAt).toBe(123)
    setItem.mockRestore()
  })

  it("returns null instead of throwing when localStorage reads throw", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError")
    })
    expect(getTurnTelemetry({ turnId: "missing" })).toBeNull()
  })
})

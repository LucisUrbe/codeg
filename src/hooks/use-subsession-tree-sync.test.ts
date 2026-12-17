import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { ConversationChange, DbConversationSummary } from "@/lib/types"

const ctl = vi.hoisted(() => ({
  handler: null as ((change: ConversationChange) => void) | null,
  reconnect: null as (() => void) | null,
  subscribeCalls: 0,
  disposals: 0,
  offReconnects: 0,
}))

vi.mock("@/lib/platform", () => ({
  subscribe: async (
    _event: string,
    handler: (change: ConversationChange) => void
  ) => {
    ctl.subscribeCalls += 1
    ctl.handler = handler
    return () => {
      ctl.disposals += 1
    }
  },
  onTransportReconnect: (cb: () => void) => {
    ctl.reconnect = cb
    return () => {
      ctl.offReconnects += 1
    }
  },
}))

import {
  resetSubsessionTreeStore,
  useSubsessionTreeStore,
} from "@/stores/subsession-tree-store"
import { useSubsessionTreeSync } from "./use-subsession-tree-sync"

function child(
  id: number,
  parentId: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const created = new Date(1_700_000_000_000 + id * 1000).toISOString()
  return {
    id,
    folder_id: 1,
    title: `c-${id}`,
    title_locked: false,
    agent_type: "codex",
    status: "pending",
    kind: "delegate",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: created,
    updated_at: created,
    pinned_at: null,
    parent_id: parentId,
    ...overrides,
  }
}

beforeEach(() => {
  resetSubsessionTreeStore()
  ctl.handler = null
  ctl.reconnect = null
  ctl.subscribeCalls = 0
  ctl.disposals = 0
  ctl.offReconnects = 0
})

describe("useSubsessionTreeSync", () => {
  it("keeps one shared listener across mounted consumers and routes events into the store", async () => {
    useSubsessionTreeStore.setState({
      childrenByParent: new Map([[1, [child(100, 1)]]]),
    })
    const a = renderHook(() => useSubsessionTreeSync())
    const b = renderHook(() => useSubsessionTreeSync())
    await act(async () => {})
    expect(ctl.subscribeCalls).toBe(1)

    act(() => ctl.handler?.({ kind: "status", id: 100, status: "completed" }))
    expect(
      useSubsessionTreeStore.getState().childrenByParent.get(1)?.[0].status
    ).toBe("completed")

    act(() => ctl.handler?.({ kind: "upsert", summary: child(101, 1) }))
    expect(
      useSubsessionTreeStore
        .getState()
        .childrenByParent.get(1)
        ?.map((c) => c.id)
    ).toEqual([101, 100])

    act(() => ctl.handler?.({ kind: "deleted", id: 101 }))
    expect(
      useSubsessionTreeStore
        .getState()
        .childrenByParent.get(1)
        ?.map((c) => c.id)
    ).toEqual([100])

    a.unmount()
    expect(ctl.disposals).toBe(0)
    b.unmount()
    expect(ctl.disposals).toBe(1)
    expect(ctl.offReconnects).toBe(1)
  })

  it("clears the cache and failed parents on reconnect", async () => {
    useSubsessionTreeStore.setState({
      childrenByParent: new Map([[1, [child(100, 1)]]]),
      childrenFailed: new Set([2]),
    })
    const hook = renderHook(() => useSubsessionTreeSync())
    await act(async () => {})
    act(() => ctl.reconnect?.())
    expect(useSubsessionTreeStore.getState().childrenByParent.size).toBe(0)
    expect(useSubsessionTreeStore.getState().childrenFailed.size).toBe(0)
    hook.unmount()
  })
})

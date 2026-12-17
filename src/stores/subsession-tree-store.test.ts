import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DbConversationSummary } from "@/lib/types"

const listChildConversationsMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api", () => ({
  listChildConversations: listChildConversationsMock,
}))

import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  findConversationSummaryById,
  isSubsessionChildGone,
  resetSubsessionTreeStore,
  useSubsessionTreeStore,
} from "./subsession-tree-store"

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
  listChildConversationsMock.mockReset()
  useAppWorkspaceStore.setState({ conversations: [] })
})

describe("subsession-tree-store", () => {
  it("lazily fetches, dedupes concurrent requests, and marks loading until settled", async () => {
    let resolve!: (kids: DbConversationSummary[]) => void
    listChildConversationsMock.mockImplementationOnce(
      () => new Promise((r) => (resolve = r))
    )
    const first = useSubsessionTreeStore.getState().ensureChildrenLoaded(1)
    const second = useSubsessionTreeStore.getState().ensureChildrenLoaded(1)
    expect(useSubsessionTreeStore.getState().childrenLoading.has(1)).toBe(true)
    expect(useSubsessionTreeStore.getState().childrenByParent.has(1)).toBe(true)
    expect(listChildConversationsMock).toHaveBeenCalledTimes(1)

    resolve([child(100, 1), child(102, 1)])
    await Promise.all([first, second])
    expect(useSubsessionTreeStore.getState().childrenLoading.has(1)).toBe(false)
    expect(
      useSubsessionTreeStore
        .getState()
        .childrenByParent.get(1)
        ?.map((c) => c.id)
    ).toEqual([102, 100])
  })

  it("merges live upserts buffered during the fetch and drops tombstoned/root ids", async () => {
    useAppWorkspaceStore.setState({
      conversations: [child(103, 1, { parent_id: null, kind: "regular" })],
    })
    let resolve!: (kids: DbConversationSummary[]) => void
    listChildConversationsMock.mockImplementationOnce(
      () => new Promise((r) => (resolve = r))
    )
    const loading = useSubsessionTreeStore.getState().ensureChildrenLoaded(1)
    useSubsessionTreeStore
      .getState()
      .applyChildUpsert(child(101, 1, { title: "live copy" }))
    resolve([
      child(100, 1),
      child(101, 1, { title: "stale snapshot" }),
      child(102, 1),
      child(103, 1),
    ])
    await loading

    useSubsessionTreeStore.getState().applyChildRemove(102)
    const kids = useSubsessionTreeStore.getState().childrenByParent.get(1)!
    expect(kids.map((c) => c.id)).toEqual([101, 100])
    expect(kids[0].title).toBe("live copy")
    expect(isSubsessionChildGone(102)).toBe(true)
    expect(kids.some((c) => c.id === 103)).toBe(false)
  })

  it("keeps a failed parent out of the cache without retrying until cleared", async () => {
    listChildConversationsMock.mockRejectedValueOnce(new Error("boom"))
    await useSubsessionTreeStore.getState().ensureChildrenLoaded(1)
    expect(useSubsessionTreeStore.getState().childrenFailed.has(1)).toBe(true)
    expect(useSubsessionTreeStore.getState().childrenByParent.has(1)).toBe(
      false
    )

    await useSubsessionTreeStore.getState().ensureChildrenLoaded(1)
    expect(listChildConversationsMock).toHaveBeenCalledTimes(1)

    listChildConversationsMock.mockResolvedValueOnce([child(100, 1)])
    useSubsessionTreeStore.getState().retryChildrenLoaded(1)
    await vi.waitFor(() =>
      expect(
        useSubsessionTreeStore.getState().childrenByParent.get(1)
      ).toHaveLength(1)
    )
    expect(useSubsessionTreeStore.getState().childrenFailed.has(1)).toBe(false)
    expect(listChildConversationsMock).toHaveBeenCalledTimes(2)
  })

  it("clears the cache and failed markers on reconnect", async () => {
    listChildConversationsMock.mockRejectedValueOnce(new Error("boom"))
    await useSubsessionTreeStore.getState().ensureChildrenLoaded(1)
    expect(useSubsessionTreeStore.getState().childrenFailed.has(1)).toBe(true)
    useSubsessionTreeStore.getState().handleReconnect()
    expect(useSubsessionTreeStore.getState().childrenFailed.size).toBe(0)
    expect(useSubsessionTreeStore.getState().childrenByParent.size).toBe(0)
  })

  it("removes a deleted child's cached descendant subtree and prevents resurrection", async () => {
    useSubsessionTreeStore.setState({
      childrenByParent: new Map([
        [1, [child(100, 1)]],
        [100, [child(101, 100)]],
      ]),
    })
    useSubsessionTreeStore.getState().applyChildRemove(100)
    expect(useSubsessionTreeStore.getState().childrenByParent.get(1)).toEqual(
      []
    )
    expect(useSubsessionTreeStore.getState().childrenByParent.has(100)).toBe(
      false
    )
    useSubsessionTreeStore.getState().applyChildUpsert(child(100, 1))
    expect(useSubsessionTreeStore.getState().childrenByParent.get(1)).toEqual(
      []
    )
  })

  it("treats a promoted root as gone and never nests it again", async () => {
    useSubsessionTreeStore.setState({
      childrenByParent: new Map([[1, [child(100, 1, { kind: "ask" })]]]),
    })
    useSubsessionTreeStore
      .getState()
      .applyChildUpsert(child(100, 1, { parent_id: null, kind: "regular" }))
    expect(useSubsessionTreeStore.getState().childrenByParent.get(1)).toEqual(
      []
    )
    expect(isSubsessionChildGone(100)).toBe(true)
    useSubsessionTreeStore.getState().applyChildUpsert(child(100, 1))
    expect(useSubsessionTreeStore.getState().childrenByParent.get(1)).toEqual(
      []
    )
  })

  it("finds a conversation summary across the shared child cache and root list", () => {
    useSubsessionTreeStore.setState({
      childrenByParent: new Map([[1, [child(100, 1)]]]),
    })
    expect(findConversationSummaryById(100)?.id).toBe(100)
    useAppWorkspaceStore.setState({
      conversations: [child(200, 1, { parent_id: null })],
    })
    expect(findConversationSummaryById(200)?.id).toBe(200)
  })
})

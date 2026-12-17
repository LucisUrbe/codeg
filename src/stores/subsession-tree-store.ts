import { create } from "zustand"

import { mergeChildrenById } from "@/components/conversations/sidebar-conversation-grouping"
import { listChildConversations } from "@/lib/api"
import type { DbConversationSummary } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

type ChildrenMap = Map<number, DbConversationSummary[]>

function byCreatedAtDesc(
  a: DbConversationSummary,
  b: DbConversationSummary
): number {
  if (a.created_at > b.created_at) return -1
  if (a.created_at < b.created_at) return 1
  return b.id - a.id
}

// FIFO bound for the deleted-child tombstone set (mirrors the root list's
// DELETED_TOMBSTONE_CAP). DB ids are autoincrement and never reused, so each
// tombstone is permanent until FIFO-evicted.
const DELETED_TOMBSTONE_CAP = 512

// FIFO bound for ids seen as roots, so a stale child fetch cannot nest a
// converted-to-root conversation back under its old parent.
const ROOT_IDS_CAP = 512

const inFlight = new Set<number>()
let fetchGeneration = 0

function addFifo(set: Set<number>, id: number, cap: number): Set<number> {
  const next = new Set(set)
  next.delete(id)
  next.add(id)
  if (next.size > cap) {
    const oldest = next.values().next().value
    if (oldest !== undefined) next.delete(oldest)
  }
  return next
}

export interface SubsessionTreeState {
  /** Lazily fetched direct children per parent. Key absent = not fetched. */
  childrenByParent: ChildrenMap
  /** Parents whose direct-child fetch is in flight. */
  childrenLoading: Set<number>
  /** Parents whose direct-child fetch failed; kept out of the cache so a
   *  restore loop does not retry them forever. */
  childrenFailed: Set<number>
  /** Soft-deleted child ids, guarded against resurrection. */
  deletedChildIds: Set<number>
  /** Ids seen as roots (`parent_id` null). A root never becomes a child again. */
  rootIds: Set<number>

  applyChildUpsert: (summary: DbConversationSummary) => void
  applyChildStatus: (id: number, status: string) => void
  applyChildRemove: (id: number) => void
  handleReconnect: () => void
  clearChildrenFailed: (id: number) => void
  clearAllChildrenFailed: () => void
  ensureChildrenLoaded: (id: number) => Promise<void>
  retryChildrenLoaded: (id: number) => void
}

export const useSubsessionTreeStore = create<SubsessionTreeState>(
  (set, get) => ({
    childrenByParent: new Map(),
    childrenLoading: new Set(),
    childrenFailed: new Set(),
    deletedChildIds: new Set(),
    rootIds: new Set(),

    applyChildUpsert: (summary) => {
      const { childrenByParent, deletedChildIds, rootIds } = get()
      const parentId = summary.parent_id
      if (parentId == null) {
        // A child became a root: remember it and leave the subtree it was nested
        // in. Not a deletion: no tombstone.
        const nextRoots = addFifo(rootIds, summary.id, ROOT_IDS_CAP)
        let nextMap: ChildrenMap | null = null
        for (const [loadedParentId, kids] of childrenByParent) {
          if (!kids.some((c) => c.id === summary.id)) continue
          nextMap = nextMap ?? new Map(childrenByParent)
          nextMap.set(
            loadedParentId,
            kids.filter((c) => c.id !== summary.id)
          )
          break
        }
        set({
          rootIds: nextRoots,
          childrenByParent: nextMap ?? childrenByParent,
        })
        return
      }
      if (deletedChildIds.has(summary.id) || rootIds.has(summary.id)) return
      const existing = childrenByParent.get(parentId)
      if (existing === undefined) return
      const idx = existing.findIndex((c) => c.id === summary.id)
      let nextArr: DbConversationSummary[]
      if (idx >= 0) {
        if (existing[idx] === summary) return
        nextArr = existing.slice()
        nextArr[idx] = summary
      } else {
        nextArr = [...existing, summary].sort(byCreatedAtDesc)
      }
      const nextMap = new Map(childrenByParent)
      nextMap.set(parentId, nextArr)
      set({ childrenByParent: nextMap })
    },

    applyChildStatus: (id, status) => {
      const { childrenByParent } = get()
      for (const [parentId, kids] of childrenByParent) {
        const idx = kids.findIndex((c) => c.id === id)
        if (idx < 0) continue
        if (kids[idx].status === status) return
        const nextArr = kids.slice()
        nextArr[idx] = {
          ...kids[idx],
          status,
          updated_at: new Date().toISOString(),
        }
        const nextMap = new Map(childrenByParent)
        nextMap.set(parentId, nextArr)
        set({ childrenByParent: nextMap })
        return
      }
    },

    applyChildRemove: (id) => {
      const { childrenByParent, deletedChildIds } = get()
      const nextTombstones = addFifo(deletedChildIds, id, DELETED_TOMBSTONE_CAP)
      let nextMap: ChildrenMap | null = null
      for (const [parentId, kids] of childrenByParent) {
        const idx = kids.findIndex((c) => c.id === id)
        if (idx >= 0) {
          const arr = kids.slice()
          arr.splice(idx, 1)
          nextMap = nextMap ?? new Map(childrenByParent)
          nextMap.set(parentId, arr)
          break
        }
      }
      // If the removed id was itself a loaded parent, drop its entire cached
      // descendant subtree: a deleted parent orphans its children and their
      // cache entries must not leak.
      if (childrenByParent.has(id)) {
        nextMap = nextMap ?? new Map(childrenByParent)
        const stack = [id]
        while (stack.length > 0) {
          const cur = stack.pop()!
          const kids = nextMap.get(cur)
          if (kids === undefined) continue
          for (const k of kids) stack.push(k.id)
          nextMap.delete(cur)
        }
      }
      set({
        deletedChildIds: nextTombstones,
        childrenByParent: nextMap ?? childrenByParent,
      })
    },

    handleReconnect: () => {
      const { childrenByParent, childrenFailed } = get()
      set({
        childrenByParent:
          childrenByParent.size === 0 ? childrenByParent : new Map(),
        childrenFailed: childrenFailed.size === 0 ? childrenFailed : new Set(),
      })
    },

    clearChildrenFailed: (id) => {
      const { childrenFailed } = get()
      if (!childrenFailed.has(id)) return
      const next = new Set(childrenFailed)
      next.delete(id)
      set({ childrenFailed: next })
    },

    clearAllChildrenFailed: () => {
      const { childrenFailed } = get()
      if (childrenFailed.size === 0) return
      set({ childrenFailed: new Set() })
    },

    ensureChildrenLoaded: async (id) => {
      const state = get()
      if (state.childrenFailed.has(id)) return
      if (state.childrenByParent.has(id)) return
      if (inFlight.has(id)) return
      inFlight.add(id)
      const gen = fetchGeneration

      // Placeholder before the fetch: `childrenByParent` is the routing surface
      // for live child upserts, so a concurrent upsert buffers into it and the
      // fetch merges them (closing the lost-update race). `childrenLoading`
      // distinguishes "still fetching" from a settled-empty result.
      set((prev) => {
        const childrenByParent = prev.childrenByParent.has(id)
          ? prev.childrenByParent
          : new Map(prev.childrenByParent).set(id, [])
        const childrenLoading = prev.childrenLoading.has(id)
          ? prev.childrenLoading
          : new Set(prev.childrenLoading).add(id)
        return { childrenByParent, childrenLoading }
      })

      try {
        const fetched = await listChildConversations(id)
        if (gen !== fetchGeneration) return
        set((prev) => {
          const { deletedChildIds, rootIds, childrenByParent } = prev
          const listedRoots = new Set(
            fetched.length > 0
              ? useAppWorkspaceStore.getState().conversations.map((c) => c.id)
              : []
          )
          const liveFetched = fetched.filter(
            (c) =>
              !deletedChildIds.has(c.id) &&
              !rootIds.has(c.id) &&
              !listedRoots.has(c.id)
          )
          const buffered = childrenByParent.get(id)
          const merged = mergeChildrenById(liveFetched, buffered ?? [])
          const next = new Map(childrenByParent)
          next.set(id, merged)
          return { childrenByParent: next }
        })
      } catch {
        if (gen !== fetchGeneration) return
        set((prev) => {
          const childrenFailed = prev.childrenFailed.has(id)
            ? prev.childrenFailed
            : new Set(prev.childrenFailed).add(id)
          const cur = prev.childrenByParent.get(id)
          if (cur && cur.length > 0) {
            return { childrenFailed }
          }
          const childrenByParent = new Map(prev.childrenByParent)
          childrenByParent.delete(id)
          return { childrenFailed, childrenByParent }
        })
      } finally {
        if (gen === fetchGeneration) {
          inFlight.delete(id)
          set((prev) => {
            if (!prev.childrenLoading.has(id)) return prev
            const childrenLoading = new Set(prev.childrenLoading)
            childrenLoading.delete(id)
            return { childrenLoading }
          })
        }
      }
    },

    retryChildrenLoaded: (id) => {
      get().clearChildrenFailed(id)
      void get().ensureChildrenLoaded(id)
    },
  })
)

/** Reset the shared cache and tombstones (tests / backend switch). */
export function resetSubsessionTreeStore(): void {
  fetchGeneration += 1
  inFlight.clear()
  useSubsessionTreeStore.setState({
    childrenByParent: new Map(),
    childrenLoading: new Set(),
    childrenFailed: new Set(),
    deletedChildIds: new Set(),
    rootIds: new Set(),
  })
}

/** Whether a child was removed or promoted to root while a viewer holds it. */
export function isSubsessionChildGone(id: number): boolean {
  const state = useSubsessionTreeStore.getState()
  return state.deletedChildIds.has(id) || state.rootIds.has(id)
}

/** Look a conversation summary up in the loaded subtree cache, then the root
 *  workspace list. Used by entry points that only hold an id. */
export function findConversationSummaryById(
  id: number
): DbConversationSummary | undefined {
  const { childrenByParent } = useSubsessionTreeStore.getState()
  for (const kids of childrenByParent.values()) {
    const found = kids.find((c) => c.id === id)
    if (found) return found
  }
  return useAppWorkspaceStore.getState().conversations.find((c) => c.id === id)
}

/** Find the summary for a child id inside a specific parent's loaded children. */
export function findChildSummary(
  parentId: number,
  childId: number
): DbConversationSummary | undefined {
  return useSubsessionTreeStore
    .getState()
    .childrenByParent.get(parentId)
    ?.find((c) => c.id === childId)
}

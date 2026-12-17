"use client"

import { useEffect } from "react"

import { onTransportReconnect, subscribe } from "@/lib/platform"
import {
  CONVERSATION_CHANGED_EVENT,
  type ConversationChange,
} from "@/lib/types"
import { useSubsessionTreeStore } from "@/stores/subsession-tree-store"

// One shared listener for the whole window, acquired by every consumer that
// needs the sub-session tree alive (the sidebar, the Session Details insights
// and the workspace-level bridge). Ref-counting keeps a single subscription
// even when several mount, while letting standalone tests that render one
// consumer still receive live events.

let refCount = 0
let disposeBridge: (() => void) | null = null

function routeChange(change: ConversationChange): void {
  const store = useSubsessionTreeStore.getState()
  if (change.kind === "upsert") {
    store.applyChildUpsert(change.summary)
  } else if (change.kind === "status") {
    store.applyChildStatus(change.id, change.status)
  } else {
    store.applyChildRemove(change.id)
  }
}

function acquireSync(): () => void {
  refCount += 1
  if (refCount === 1) {
    let disposed = false
    let unlisten: (() => void) | undefined
    let offReconnect: (() => void) | null | undefined
    void (async () => {
      try {
        const dispose = await subscribe<ConversationChange>(
          CONVERSATION_CHANGED_EVENT,
          routeChange
        )
        if (disposed) dispose()
        else unlisten = dispose
      } catch {
        // Standalone/non-workspace renders (tests, static surfaces) may not
        // have a live transport; the tree still works via lazy fetches.
      }
    })()
    try {
      offReconnect = onTransportReconnect(() => {
        useSubsessionTreeStore.getState().handleReconnect()
      })
    } catch {
      offReconnect = null
    }
    disposeBridge = () => {
      disposed = true
      unlisten?.()
      offReconnect?.()
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0) {
      disposeBridge?.()
      disposeBridge = null
    }
  }
}

/**
 * Keep the shared sub-session tree cache live from `conversation://changed`
 * events, and refresh it after a transport reconnect. Safe to call from every
 * consumer: the underlying subscription is acquired once and ref-counted.
 */
export function useSubsessionTreeSync(): void {
  useEffect(() => acquireSync(), [])
}

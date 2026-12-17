"use client"

import { useCallback, useSyncExternalStore } from "react"

import { opencodeProviderCatalog } from "@/lib/api"
import { buildRateIndex, type RateIndex } from "@/lib/model-api-rates"

/**
 * Shared models.dev API-rate index. The catalog is fetched at most once per
 * app session and every stats surface reads the same built index, so a page
 * full of completed replies does not issue one catalog request per turn.
 *
 * Failures stay quiet (the index stays `null`): a missing price only hides the
 * estimated-cost row, never blocks the other turn stats.
 */
let cachedIndex: RateIndex | null = null
let loadStarted = false
const listeners = new Set<() => void>()

function ensureLoaded(): void {
  if (loadStarted) return
  loadStarted = true
  void opencodeProviderCatalog()
    .then((providers) => {
      cachedIndex = providers.length > 0 ? buildRateIndex(providers) : null
    })
    .catch(() => {
      cachedIndex = null
    })
    .finally(() => {
      for (const listener of Array.from(listeners)) listener()
    })
}

function getSnapshot(): RateIndex | null {
  return cachedIndex
}

function getServerSnapshot(): RateIndex | null {
  return null
}

/**
 * The shared rate index, or `null` until the catalog has loaded (or when the
 * caller has nothing to price yet and passes `enabled = false`).
 */
export function useModelRateIndex(enabled = true): RateIndex | null {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => {}
      listeners.add(onStoreChange)
      ensureLoaded()
      return () => {
        listeners.delete(onStoreChange)
      }
    },
    [enabled]
  )
  const snapshot = useCallback(
    () => (enabled ? getSnapshot() : null),
    [enabled]
  )
  return useSyncExternalStore(subscribe, snapshot, getServerSnapshot)
}

/** Test-only: forget the cached catalogue/index and pending listeners. */
export function resetModelRateIndexForTests(): void {
  cachedIndex = null
  loadStarted = false
  listeners.clear()
}

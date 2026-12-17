import type { ChildTelemetrySnapshot } from "@/lib/child-telemetry"
import {
  normalizeUsagePair,
  type SessionUsagePair,
} from "@/lib/session-context-usage"

/**
 * Lightweight in-memory retention for a delegation child's last-known model and
 * context-window occupancy. `DelegationProvider` tears down the synthetic child
 * connection two seconds after `delegation_completed`; without this snapshot
 * the viewer would lose verified telemetry while the persisted transcript is
 * still loading (or when the child is only viewed from DB history). Bounded and
 * process-local: nothing is persisted, and no other session can borrow it.
 */
export interface ChildTelemetryKeys {
  conversationId?: number | null
  connectionId?: string | null
}

export interface ChildTelemetryWrite extends Partial<ChildTelemetrySnapshot> {
  usage?: SessionUsagePair | null
}

const MAX_ENTRIES = 200

const byConversation = new Map<number, ChildTelemetrySnapshot>()
const byConnection = new Map<string, ChildTelemetrySnapshot>()
const listeners = new Set<() => void>()
let version = 0

function sameUsage(
  a: SessionUsagePair | null | undefined,
  b: SessionUsagePair | null | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.used === b.used && a.size === b.size
}

function sameSnapshot(
  a: ChildTelemetrySnapshot | null | undefined,
  b: ChildTelemetrySnapshot
): boolean {
  if (!a) return false
  return a.model === b.model && sameUsage(a.usage, b.usage)
}

function touch<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

function merge(
  base: ChildTelemetrySnapshot | null,
  incoming: ChildTelemetryWrite
): ChildTelemetrySnapshot {
  // "Last-known": a missing/null field in a later observation never erases a
  // value that was verified earlier.
  const model = incoming.model ?? base?.model ?? null
  const usage =
    normalizeUsagePair(incoming.usage) ??
    normalizeUsagePair(base?.usage) ??
    null
  return { model, usage }
}

/** Read the retained snapshot, preferring the stable conversation key. */
export function getChildTelemetry(
  keys: ChildTelemetryKeys
): ChildTelemetrySnapshot | null {
  const conv =
    keys.conversationId != null
      ? byConversation.get(keys.conversationId)
      : undefined
  const conn =
    keys.connectionId != null ? byConnection.get(keys.connectionId) : undefined
  if (!conv && !conn) return null
  if (conv && conn) {
    const merged: ChildTelemetrySnapshot = {
      model: conv.model ?? conn.model,
      usage: conv.usage ?? conn.usage,
    }
    return merged
  }
  return conv ?? conn ?? null
}

/**
 * Record the last-known model/usage for a child. Merges with the previous
 * record so a later report with only one field never erases the other, and a
 * no-op when nothing changed (no listener churn during streaming renders).
 */
export function rememberChildTelemetry(
  keys: ChildTelemetryKeys,
  incoming: ChildTelemetryWrite
): void {
  const conversationId = keys.conversationId
  const connectionId = keys.connectionId
  if (conversationId == null && !connectionId) return
  const previous =
    (conversationId != null ? byConversation.get(conversationId) : undefined) ??
    (connectionId != null ? byConnection.get(connectionId) : undefined) ??
    null
  let next = merge(previous, incoming)
  // Do not manufacture a record when nothing verified arrived.
  if (next.model == null && next.usage == null) return
  if (conversationId != null && connectionId != null) {
    const convPrev = byConversation.get(conversationId)
    const connPrev = byConnection.get(connectionId)
    next = {
      model: next.model ?? convPrev?.model ?? connPrev?.model ?? null,
      usage:
        normalizeUsagePair(next.usage) ??
        normalizeUsagePair(convPrev?.usage) ??
        normalizeUsagePair(connPrev?.usage) ??
        null,
    }
  }
  let changed = false
  if (conversationId != null) {
    const prev = byConversation.get(conversationId)
    if (!sameSnapshot(prev, next)) {
      touch(byConversation, conversationId, next)
      changed = true
    }
  }
  if (connectionId) {
    const prev = byConnection.get(connectionId)
    if (!sameSnapshot(prev, next)) {
      touch(byConnection, connectionId, next)
      changed = true
    }
  }
  if (!changed) return
  version += 1
  for (const listener of listeners) listener()
}

export function subscribeChildTelemetry(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getChildTelemetryVersion(): number {
  return version
}

/** Test helper: clear retained snapshots and reset subscriber state. */
export function resetChildTelemetryCache(): void {
  byConversation.clear()
  byConnection.clear()
  version += 1
  for (const listener of listeners) listener()
}

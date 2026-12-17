"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

import type {
  AgentSessionRequest,
  DbChildRequest,
  DelegationRequest,
} from "@/components/message/session-viewer-host-context"
import { useOptionalAuxPanelContext } from "@/contexts/aux-panel-context"
import { useSubsessionTreeStore } from "@/stores/subsession-tree-store"
import { useTabStore } from "@/contexts/tab-context"

/** One thing the docked right-panel viewer can show. */
export type DockedSubagentEntry =
  | DelegationRequest
  | DbChildRequest
  | AgentSessionRequest

export interface DockedSubagentContextValue {
  /** Whether the current shell/viewport can host a docked transcript. */
  canDock: boolean
  /** The active main conversation the docked stack is scoped to. */
  ownerConversationId: number | null
  /** Top-level entry is index 0; nested drill-downs append. */
  stack: readonly DockedSubagentEntry[]
  activeEntry: DockedSubagentEntry | null
  /** Replace the stack with a single top-level entry. */
  open: (
    entry: DockedSubagentEntry,
    options?: { ownerConversationId?: number | null }
  ) => void
  /** Append a grandchild onto the current stack. */
  push: (entry: DockedSubagentEntry) => void
  /** Step back one level (no-op at the top level). */
  pop: () => void
  /** Clear the stack and return to the list. */
  backToList: () => void
  /** Same as `backToList`; the viewer's close control. */
  close: () => void
}

const DockedSubagentContext = createContext<DockedSubagentContextValue | null>(
  null
)

/**
 * Marks a subtree as being INSIDE the docked transcript. A nested
 * `SessionViewerHost` (the transcript rendered by `LiveTranscriptView`) reads
 * this so a grandchild click pushes onto the stack instead of replacing the
 * top-level entry.
 */
const DockedViewerScopeContext = createContext(false)

export function useOptionalDockedSubagentContext(): DockedSubagentContextValue | null {
  return useContext(DockedSubagentContext)
}

export function useDockedSubagentContext(): DockedSubagentContextValue {
  const ctx = useContext(DockedSubagentContext)
  if (!ctx) {
    throw new Error(
      "useDockedSubagentContext must be used within DockedSubagentProvider"
    )
  }
  return ctx
}

export function useInsideDockedViewer(): boolean {
  return useContext(DockedViewerScopeContext)
}

export function DockedViewerScope({ children }: { children: ReactNode }) {
  return (
    <DockedViewerScopeContext.Provider value={true}>
      {children}
    </DockedViewerScopeContext.Provider>
  )
}

const EMPTY_STACK: readonly DockedSubagentEntry[] = []

const DOCKED_AUX_WIDEN_BELOW = 440
const DOCKED_AUX_TARGET_WIDTH = 480

/** Below this window width docking never engages; the Drawer fallback is used. */
export const DOCKED_MIN_WINDOW_WIDTH = 1024
/** Width reserved for the docked right panel when estimating capacity. */
const DOCKED_RESERVED_AUX_WIDTH = 420
/** Minimum comfortable width left for the main conversation. */
const DOCKED_MIN_CENTER_WIDTH = 380
/** The main column's own minimum width in the shell layout. */
const WORKSPACE_MIN_CENTER_WIDTH_PX = 420

export interface DockCapacityParams {
  isMobile: boolean
  isConversations: boolean
  windowWidth: number
  /** Panel area width left over by the shell dividers; 0 before measured. */
  shellWidth: number
  sidebarOpen: boolean
  sidebarWidth: number
  sidebarMinWidth: number
}

export interface DockCapacity {
  canDock: boolean
  /** Space the right panel may take beside the workspace minimum center. */
  availableRightWidth: number
}

/**
 * Decide whether the current window/shell can host a docked sub-agent
 * transcript beside the main conversation, and how much width the aux panel
 * may use for it. Kept pure so the thresholds are unit-testable.
 */
export function resolveDockCapacity({
  isMobile,
  isConversations,
  windowWidth,
  shellWidth,
  sidebarOpen,
  sidebarWidth,
  sidebarMinWidth,
}: DockCapacityParams): DockCapacity {
  const total = shellWidth > 0 ? shellWidth : windowWidth
  const effectiveSidebar = sidebarOpen
    ? Math.max(sidebarWidth, sidebarMinWidth)
    : 0
  const availableRightWidth = Math.max(
    0,
    total - effectiveSidebar - WORKSPACE_MIN_CENTER_WIDTH_PX
  )
  const remainingForDock = sidebarOpen ? total - sidebarMinWidth : total
  const canDock =
    !isMobile &&
    isConversations &&
    windowWidth >= DOCKED_MIN_WINDOW_WIDTH &&
    total > 0 &&
    remainingForDock - DOCKED_RESERVED_AUX_WIDTH >= DOCKED_MIN_CENTER_WIDTH
  return { canDock, availableRightWidth }
}

interface Snapshot {
  ownerConversationId: number | null
  stack: DockedSubagentEntry[]
}

interface DockingRestore {
  preOpen: boolean
  preWidth: number | null
  widened: boolean
  widenedTo: number | null
  widthObserved: boolean
  userResized: boolean
}

function computeDockedAuxWidth(
  current: number,
  minWidth: number,
  maxWidth: number,
  availableRightWidth: number | undefined
): number {
  if (current >= DOCKED_AUX_WIDEN_BELOW) return current
  const cap =
    availableRightWidth != null
      ? Math.min(DOCKED_AUX_TARGET_WIDTH, availableRightWidth)
      : DOCKED_AUX_TARGET_WIDTH
  const target = Math.max(minWidth, Math.min(maxWidth, cap))
  return target > current ? target : current
}

export interface DockedSubagentProviderProps {
  canDock: boolean
  /** Space available to the right panel beside the minimum width the main
   *  conversation keeps, used to clamp the temporary widen. */
  availableRightWidth?: number
  children: ReactNode
}

export function DockedSubagentProvider({
  canDock,
  availableRightWidth,
  children,
}: DockedSubagentProviderProps) {
  const activeOwnerId = useTabStore((state) => {
    const active = state.rawTabs.find((tab) => tab.id === state.activeTabId)
    return active
      ? (active.conversationId ?? active.runtimeConversationId ?? null)
      : null
  })
  const aux = useOptionalAuxPanelContext()
  const deletedChildIds = useSubsessionTreeStore((s) => s.deletedChildIds)
  const rootIds = useSubsessionTreeStore((s) => s.rootIds)

  const [snapshot, setSnapshot] = useState<Snapshot>(() => ({
    ownerConversationId: activeOwnerId,
    stack: [],
  }))

  const snapshotRef = useRef(snapshot)
  const activeOwnerRef = useRef(activeOwnerId)
  const auxRef = useRef(aux)
  const availableRightWidthRef = useRef(availableRightWidth)
  const restoreRef = useRef<DockingRestore | null>(null)

  useEffect(() => {
    activeOwnerRef.current = activeOwnerId
  }, [activeOwnerId])
  useEffect(() => {
    auxRef.current = aux
  }, [aux])
  useEffect(() => {
    availableRightWidthRef.current = availableRightWidth
  }, [availableRightWidth])

  const updateSnapshot = useCallback((next: Snapshot) => {
    snapshotRef.current = next
    setSnapshot(next)
  }, [])

  const restoreAux = useCallback(() => {
    const info = restoreRef.current
    restoreRef.current = null
    if (!info) return
    const currentAux = auxRef.current
    if (!currentAux) return
    if (
      info.widened &&
      !info.userResized &&
      info.widenedTo != null &&
      info.preWidth != null
    ) {
      currentAux.setWidth(info.preWidth)
    }
    if (!info.preOpen) {
      currentAux.setOpen(false)
    }
  }, [])

  const beginDocked = useCallback(() => {
    if (restoreRef.current) return
    const currentAux = auxRef.current
    const info: DockingRestore = {
      preOpen: currentAux?.isOpen ?? false,
      preWidth: currentAux?.width ?? null,
      widened: false,
      widenedTo: null,
      widthObserved: false,
      userResized: false,
    }
    restoreRef.current = info
    if (!currentAux) return
    if (!currentAux.isOpen) {
      currentAux.setOpen(true)
      currentAux.setActiveTab("session_details")
    } else if (currentAux.activeTab !== "session_details") {
      currentAux.setActiveTab("session_details")
    }
    const target = computeDockedAuxWidth(
      currentAux.width,
      currentAux.minWidth,
      currentAux.maxWidth,
      availableRightWidthRef.current
    )
    if (target > currentAux.width) {
      currentAux.setWidth(target)
      info.widened = true
      info.widenedTo = target
    }
  }, [])

  // A manual drag while widened is the user's choice: don't undo it on close.
  useEffect(() => {
    const info = restoreRef.current
    if (!info || !info.widened || !aux) return
    if (aux.width === info.widenedTo) {
      info.widthObserved = true
    } else if (info.widthObserved && aux.width !== info.widenedTo) {
      info.userResized = true
    }
  }, [aux])

  // Switching main conversation tabs clears the docked stack (and restores any
  // temporary width / auto-opened panel) so no child can flash across owners.
  useEffect(() => {
    const prev = snapshotRef.current
    if (prev.ownerConversationId === activeOwnerId) return
    if (prev.stack.length > 0) restoreAux()
    updateSnapshot({ ownerConversationId: activeOwnerId, stack: [] })
  }, [activeOwnerId, restoreAux, updateSnapshot])

  // A narrow window / non-conversations route loses its dock host: return to
  // the list and let future opens take the Drawer fallback.
  useEffect(() => {
    if (canDock) return
    const prev = snapshotRef.current
    if (prev.stack.length === 0) return
    restoreAux()
    updateSnapshot({ ownerConversationId: activeOwnerRef.current, stack: [] })
  }, [canDock, restoreAux, updateSnapshot])

  // A docked DB child deleted or promoted to root leaves the stack.
  useEffect(() => {
    const prev = snapshotRef.current
    if (prev.stack.length === 0) return
    const gone = (entry: DockedSubagentEntry) =>
      entry.kind === "dbChild" &&
      (deletedChildIds.has(entry.conversationId) ||
        rootIds.has(entry.conversationId))
    if (!prev.stack.some(gone)) return
    const stack = prev.stack.filter((entry) => !gone(entry))
    if (stack.length === 0) restoreAux()
    updateSnapshot({ ...prev, stack })
  }, [deletedChildIds, rootIds, restoreAux, updateSnapshot])

  const open = useCallback(
    (
      entry: DockedSubagentEntry,
      options?: { ownerConversationId?: number | null }
    ) => {
      const owner =
        options?.ownerConversationId !== undefined
          ? options.ownerConversationId
          : activeOwnerRef.current
      beginDocked()
      updateSnapshot({ ownerConversationId: owner, stack: [entry] })
    },
    [beginDocked, updateSnapshot]
  )

  const push = useCallback(
    (entry: DockedSubagentEntry) => {
      const prev = snapshotRef.current
      const owner =
        prev.ownerConversationId === activeOwnerRef.current
          ? prev.ownerConversationId
          : activeOwnerRef.current
      if (prev.stack.length === 0) beginDocked()
      updateSnapshot({
        ownerConversationId: owner,
        stack: [...prev.stack, entry],
      })
    },
    [beginDocked, updateSnapshot]
  )

  const pop = useCallback(() => {
    const prev = snapshotRef.current
    if (prev.stack.length <= 1) return
    updateSnapshot({ ...prev, stack: prev.stack.slice(0, -1) })
  }, [updateSnapshot])

  const backToList = useCallback(() => {
    const prev = snapshotRef.current
    restoreAux()
    updateSnapshot({
      ownerConversationId: activeOwnerRef.current ?? prev.ownerConversationId,
      stack: [],
    })
  }, [restoreAux, updateSnapshot])

  const matchesOwner = snapshot.ownerConversationId === activeOwnerId
  const stack = matchesOwner ? snapshot.stack : EMPTY_STACK

  const value = useMemo<DockedSubagentContextValue>(
    () => ({
      canDock,
      ownerConversationId: activeOwnerId,
      stack,
      activeEntry: stack.length > 0 ? stack[stack.length - 1] : null,
      open,
      push,
      pop,
      backToList,
      close: backToList,
    }),
    [canDock, activeOwnerId, stack, open, push, pop, backToList]
  )

  return (
    <DockedSubagentContext.Provider value={value}>
      {children}
    </DockedSubagentContext.Provider>
  )
}

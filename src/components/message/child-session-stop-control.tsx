"use client"

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useTranslations } from "next-intl"
import { Loader2, Square } from "lucide-react"
import { toast } from "sonner"

import { useOptionalConnectionStore } from "@/contexts/acp-connections-context"
import type { DelegationCardStatus } from "@/lib/delegation-card"
import { cn } from "@/lib/utils"

export interface ChildSessionStopButtonProps {
  /** Live connection id of the viewed child; null for read-only history. */
  connectionId: string | null
  /** Known card/binding status; terminal states hide the control. */
  status?: DelegationCardStatus | null
  className?: string
}

/**
 * Targeted stop for a live Codeg delegation child. Only ever calls
 * `acpCancel` with the child's own connection id, re-validating against the
 * live store at click time. Never optimistically marks the child finished:
 * the "stopping" state stays until the real event stream leaves `prompting`,
 * and a rejection clears it so the user can retry.
 */
export function ChildSessionStopButton({
  connectionId,
  status = null,
  className,
}: ChildSessionStopButtonProps) {
  const t = useTranslations("Folder.subAgents")
  const store = useOptionalConnectionStore()
  const subscribeKey = useCallback(
    (cb: () => void) => {
      if (!connectionId || !store) return () => {}
      return store.subscribeKey(connectionId, cb)
    },
    [store, connectionId]
  )
  const getStatus = useCallback(
    () =>
      connectionId && store
        ? (store.getConnection(connectionId)?.status ?? null)
        : null,
    [store, connectionId]
  )
  const liveStatus = useSyncExternalStore(subscribeKey, getStatus, getStatus)

  const [pendingFor, setPendingFor] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inFlightRef = useRef<string | null>(null)
  const acceptedRef = useRef<string | null>(null)
  const activeConnectionRef = useRef(connectionId)

  // Reset per-connection state when the viewed child changes: a cancelled
  // state for child A must never follow the viewer to child B.
  useEffect(() => {
    activeConnectionRef.current = connectionId
    inFlightRef.current = null
    acceptedRef.current = null
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset keyed UI state on target change
    setPendingFor(null)
    setError(null)
  }, [connectionId])

  // Once the real connection leaves `prompting` (completion, cancel or
  // disconnect), drop the speculative "stopping" feedback and any error.
  useEffect(() => {
    if (liveStatus === "prompting") return
    acceptedRef.current = null
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reflect live status transition
    setPendingFor((prev) => (prev != null ? null : prev))
    setError((prev) => (prev != null ? null : prev))
  }, [liveStatus])

  const terminal = status === "ok" || status === "err"
  const liveUnavailable =
    liveStatus == null ||
    liveStatus === "disconnected" ||
    liveStatus === "error"
  if (!connectionId || terminal || liveUnavailable) return null

  const isCancelling = pendingFor === connectionId && liveStatus === "prompting"
  const enabled = liveStatus === "prompting" && !isCancelling

  const handleClick = async () => {
    const target = connectionId
    if (!target || terminal) return
    if (
      isCancelling ||
      inFlightRef.current === target ||
      acceptedRef.current === target
    ) {
      return
    }
    // Re-validate the live binding/status at click time — the reactive state
    // may be a render behind an event that just landed.
    const current = store?.getConnection(target)
    if (!current || current.status !== "prompting") return

    inFlightRef.current = target
    setError(null)
    setPendingFor(target)
    try {
      // Dynamic import keeps this control importable in surfaces/tests whose
      // API module mock only exposes what the surrounding page needs.
      const { acpCancel } = await import("@/lib/api")
      await acpCancel(target)
      if (activeConnectionRef.current === target) {
        acceptedRef.current = target
      }
    } catch {
      if (activeConnectionRef.current !== target) return
      setPendingFor((prev) => (prev === target ? null : prev))
      const message = t("stopFailed")
      setError(message)
      toast.error(message)
    } finally {
      if (inFlightRef.current === target) inFlightRef.current = null
    }
  }

  const label = isCancelling ? t("stopping") : t("stop")

  return (
    <>
      <button
        type="button"
        disabled={!enabled}
        aria-label={label}
        title={error ?? label}
        onClick={() => void handleClick()}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border px-1.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-destructive focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-60",
          className
        )}
      >
        {isCancelling ? (
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
        ) : (
          <Square aria-hidden="true" className="size-3" />
        )}
        <span>{label}</span>
      </button>
      {error ? (
        <span role="alert" className="sr-only">
          {error}
        </span>
      ) : null}
    </>
  )
}

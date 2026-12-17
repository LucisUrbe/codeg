"use client"

/**
 * Renders `send_notification` tool requests as in-app toasts where no OS
 * notification backend exists — browser/server mode and remote-desktop windows
 * pointed at a server.
 *
 * The backend broadcasts `utility-notification://requested` in every runtime,
 * but a local desktop window already posts the native notification itself
 * (`DbUtilityTools::with_app`). Gating on `isLocalDesktop()` keeps that window
 * from raising a duplicate toast while still covering every server client.
 */

import { useEffect, useState } from "react"
import { toast } from "sonner"

import { isLocalDesktop, subscribe } from "@/lib/platform"
import { onActiveTransportChange } from "@/lib/transport"
import {
  UTILITY_NOTIFICATION_EVENT,
  type UtilityNotificationEvent,
} from "@/lib/types"

export function UtilityNotificationListener() {
  const [transport, setTransport] = useState(0)

  useEffect(() => onActiveTransportChange(() => setTransport((n) => n + 1)), [])

  useEffect(() => {
    let live = true
    let off: (() => void) | null = null
    subscribe<UtilityNotificationEvent>(UTILITY_NOTIFICATION_EVENT, (note) => {
      if (!live || !note) return
      // A local desktop window has already shown this as an OS notification.
      if (isLocalDesktop()) return
      toast(note.title, { description: note.body })
    })
      .then((unsubscribe) => {
        if (live) off = unsubscribe
        else unsubscribe()
      })
      .catch(() => {})
    return () => {
      live = false
      off?.()
    }
  }, [transport])

  return null
}

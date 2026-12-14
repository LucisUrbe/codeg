"use client"

import { useEffect } from "react"
import { detectPlatform } from "@/hooks/use-platform"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { isDesktop } from "@/lib/platform"

const PRESERVE_CONTEXT_MENU = [
  "input",
  "textarea",
  "select",
  "[contenteditable]",
  ".ProseMirror",
  ".monaco-editor",
  ".monaco-diff-editor",
  ".monaco-menu-container",
  ".xterm",
  '[data-terminal-panel-region="true"]',
  "[data-diff-row]",
  "[data-diff-cell]",
  "[data-native-context-menu]",
  "iframe",
  "object",
  "embed",
  "a[href]",
  "img",
  "video",
  "audio",
].join(",")

const PRESS_TIMEOUT_MS = 250
const PRESS_TOLERANCE_PX = 4

/** Classify a context menu whose physical secondary press has been matched. */
export function shouldSuppressContextMenu(
  event: MouseEvent,
  selection: Selection | null
): boolean {
  if (event.defaultPrevented || !event.cancelable || event.ctrlKey) return false

  let hasElement = false
  for (const node of event.composedPath()) {
    if (!(node instanceof Element)) continue
    hasElement = true
    if (
      node.matches(PRESERVE_CONTEXT_MENU) ||
      (node instanceof HTMLElement && node.isContentEditable)
    ) {
      return false
    }
  }

  return (
    hasElement &&
    (!selection || selection.isCollapsed || selection.toString().length === 0)
  )
}

export function DesktopContextMenuInit() {
  useEffect(() => {
    if (
      !isDesktop() ||
      detectPlatform() !== "macos" ||
      window.self !== window.top
    ) {
      return
    }
    const label = getCurrentWindowLabel()
    if (label.startsWith("browser-") || label.startsWith("codeg-doc-")) return

    let press: {
      target: EventTarget
      x: number
      y: number
      expiresAt: number
    } | null = null
    let expiryTimer: number | undefined

    const clearPress = () => {
      press = null
      window.clearTimeout(expiryTimer)
      expiryTimer = undefined
    }

    const onMouseDown = (event: MouseEvent) => {
      clearPress()
      // Keyboard context menus can also report button 2 and pointer coordinates.
      if (!event.isTrusted || event.button !== 2 || event.ctrlKey) return

      const target = event.composedPath()[0]
      if (!target) return
      press = {
        target,
        x: event.clientX,
        y: event.clientY,
        expiresAt: performance.now() + PRESS_TIMEOUT_MS,
      }
      expiryTimer = window.setTimeout(clearPress, PRESS_TIMEOUT_MS)
    }

    const onContextMenu = (event: MouseEvent) => {
      const candidate = press
      clearPress()
      if (
        candidate &&
        event.isTrusted &&
        performance.now() < candidate.expiresAt &&
        event.composedPath()[0] === candidate.target &&
        Math.abs(event.clientX - candidate.x) <= PRESS_TOLERANCE_PX &&
        Math.abs(event.clientY - candidate.y) <= PRESS_TOLERANCE_PX &&
        shouldSuppressContextMenu(event, window.getSelection())
      ) {
        event.preventDefault()
      }
    }

    // Observe the press before component handlers. Decide at window bubble,
    // after React and native document handlers have had their turn.
    window.addEventListener("mousedown", onMouseDown, true)
    window.addEventListener("mouseup", clearPress, true)
    window.addEventListener("keydown", clearPress, true)
    window.addEventListener("blur", clearPress)
    window.addEventListener("contextmenu", onContextMenu)

    return () => {
      window.removeEventListener("mousedown", onMouseDown, true)
      window.removeEventListener("mouseup", clearPress, true)
      window.removeEventListener("keydown", clearPress, true)
      window.removeEventListener("blur", clearPress)
      window.removeEventListener("contextmenu", onContextMenu)
      clearPress()
    }
  }, [])

  return null
}

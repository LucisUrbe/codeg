import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { StrictMode, useRef, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { PetMenu } from "@/app/pet/_components/PetMenu"
import { useCanvasRightDragPan } from "@/components/canvas/use-canvas-right-drag-pan"
import { PdfViewer } from "@/components/files/pdf-viewer"
import { RowMoreButton } from "@/components/layout/row-more-button"
import { SelectionActionBubble } from "@/components/message/selection-action-bubble"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"

import { DesktopContextMenuInit } from "./desktop-context-menu-init"

vi.mock("next-intl", () => {
  const t = (key: string) => key
  return { useTranslations: () => t }
})

const showPetContextMenu = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("@/lib/pet/api", () => ({ showPetContextMenu }))
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }))
const setViewport = vi.hoisted(() => vi.fn())
vi.mock("@xyflow/react", () => ({
  useReactFlow: () => ({
    getViewport: () => ({ x: 10, y: 20, zoom: 1 }),
    setViewport,
  }),
}))
vi.mock("@/lib/pdfjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pdfjs")>()),
  // Leave the document container mounted while we supply PDF.js's child DOM.
  loadPdfjs: () => new Promise(() => {}),
}))

// jsdom's public dispatchEvent forces isTrusted to false. Its internal
// dispatcher delivers the same DOM event and preserves the simulated trust.
const jsdomImpl = Object.getOwnPropertySymbols(
  new MouseEvent("mousedown")
).find((key) => key.description === "impl")!

function mouseEvent(type: string, options: MouseEventInit = {}) {
  return new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 2,
    clientX: 40,
    clientY: 60,
    ...options,
  })
}

function dispatchTrusted(target: EventTarget, event: MouseEvent) {
  const eventImpl = Reflect.get(event, jsdomImpl) as { isTrusted: boolean }
  const targetImpl = Reflect.get(target, jsdomImpl) as {
    _dispatch: (event: typeof eventImpl) => boolean
  }
  eventImpl.isTrusted = true
  act(() => {
    targetImpl._dispatch(eventImpl)
  })
  return event
}

function press(target: EventTarget, options?: MouseEventInit) {
  return dispatchTrusted(target, mouseEvent("mousedown", options))
}

function contextMenu(target: EventTarget, options?: MouseEventInit) {
  return dispatchTrusted(target, mouseEvent("contextmenu", options))
}

function secondaryClick(target: EventTarget) {
  press(target)
  return contextMenu(target)
}

function mount(children: ReactNode = <div data-testid="background" />) {
  return render(
    <>
      <DesktopContextMenuInit />
      {children}
    </>
  )
}

function tauriWindow(label: string) {
  return { metadata: { currentWindow: { label } } }
}

function selectText(text: Node) {
  const selection = window.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(text)
  selection.addRange(range)
  return selection
}

let listeners: AbortController

beforeEach(() => {
  window.__TAURI_INTERNALS__ = tauriWindow("main")
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel")
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Codeg test")
  listeners = new AbortController()
})

afterEach(() => {
  cleanup()
  listeners.abort()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  window.getSelection()?.removeAllRanges()
  delete window.__TAURI_INTERNALS__
})

describe("DesktopContextMenuInit window scope", () => {
  it.each([
    ["V01 main", "main"],
    ["V02 remote workspace", "remote-workspace-7"],
    ["V02 remote settings", "remote-settings-7"],
  ])("suppresses an unclaimed secondary click in %s", (_, label) => {
    window.__TAURI_INTERNALS__ = tauriWindow(label)
    const bubbled = vi.fn()
    mount(
      <>
        <input aria-label="Focused field" />
        <div data-testid="background" />
      </>
    )
    window.addEventListener("contextmenu", bubbled, {
      signal: listeners.signal,
    })
    const focused = screen.getByRole("textbox")
    focused.focus()
    const target = screen.getByTestId("background")

    expect(press(target).defaultPrevented).toBe(false)
    const menu = contextMenu(target, { clientX: 42, clientY: 59 })
    expect(menu.defaultPrevented).toBe(true)
    expect(bubbled).toHaveBeenCalledExactlyOnceWith(menu)
    expect(focused).toHaveFocus()
  })

  it("V03 leaves macOS web and server pages alone", () => {
    delete window.__TAURI_INTERNALS__
    mount()
    expect(
      secondaryClick(screen.getByTestId("background")).defaultPrevented
    ).toBe(false)
  })

  it.each(["Win32", "Linux x86_64"])("V04 is inactive on %s desktop", (os) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(os)
    mount()
    expect(
      secondaryClick(screen.getByTestId("background")).defaultPrevented
    ).toBe(false)
  })

  it.each(["browser-owned-1", "codeg-doc-1"])(
    "V05 is inactive in the %s window",
    (label) => {
      window.__TAURI_INTERNALS__ = tauriWindow(label)
      mount()
      expect(
        secondaryClick(screen.getByTestId("background")).defaultPrevented
      ).toBe(false)
    }
  )

  it("V05 is inactive inside a frame with desktop metadata", () => {
    render(<iframe title="Guest" />)
    const frame = (screen.getByTitle("Guest") as HTMLIFrameElement)
      .contentWindow!
    frame.__TAURI_INTERNALS__ = tauriWindow("main")
    vi.stubGlobal("window", frame)
    const add = vi.spyOn(frame, "addEventListener")
    render(<DesktopContextMenuInit />)

    expect(add.mock.calls.some(([name]) => name === "contextmenu")).toBe(false)
    expect(secondaryClick(frame.document.body).defaultPrevented).toBe(false)
  })
})

describe("DesktopContextMenuInit component ownership", () => {
  it.each([false, true])(
    "V06 opens real Radix once (portalled asChild=%s)",
    (asChild) => {
      const onOpenChange = vi.fn()
      const trigger = (
        <ContextMenuTrigger asChild={asChild}>
          <span>File row</span>
        </ContextMenuTrigger>
      )
      const { container } = mount(
        <ContextMenu onOpenChange={onOpenChange}>
          {asChild ? createPortal(trigger, document.body) : trigger}
          <ContextMenuContent>
            <ContextMenuItem>Rename file</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )
      const target = screen.getByText("File row")
      const context = mouseEvent("contextmenu")
      const cancel = vi.spyOn(context, "preventDefault")
      const atDocument = vi.fn((event: Event) => event.defaultPrevented)
      document.addEventListener("contextmenu", atDocument, {
        signal: listeners.signal,
      })

      press(target)
      dispatchTrusted(target, context)

      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true)
      expect(cancel).toHaveBeenCalledOnce()
      expect(atDocument).toHaveReturnedWith(true)
      const menu = screen.getByRole("menu")
      expect(menu).toContainElement(
        screen.getByRole("menuitem", { name: "Rename file" })
      )
      expect(container).not.toContainElement(menu)
    }
  )

  it("V07 preserves native editing in a disabled Radix trigger", () => {
    const onOpenChange = vi.fn()
    mount(
      <ContextMenu onOpenChange={onOpenChange}>
        <ContextMenuTrigger disabled>
          <div contentEditable suppressContentEditableWarning>
            <span>Editable fallback</span>
          </div>
        </ContextMenuTrigger>
      </ContextMenu>
    )

    expect(
      secondaryClick(screen.getByText("Editable fallback")).defaultPrevented
    ).toBe(false)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it("V08 respects cancellation by the target", () => {
    mount(<div>Custom menu</div>)
    const target = screen.getByText("Custom menu")
    target.addEventListener("contextmenu", (event) => event.preventDefault(), {
      once: true,
    })
    const context = mouseEvent("contextmenu")
    const cancel = vi.spyOn(context, "preventDefault")

    press(target)
    dispatchTrusted(target, context)
    expect(context.defaultPrevented).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
    expect(contextMenu(target).defaultPrevented).toBe(false)
  })

  it("V09 respects propagation stopped by the target", () => {
    mount(<div onContextMenu={(event) => event.stopPropagation()}>Owned</div>)
    const bubbled = vi.fn()
    window.addEventListener("contextmenu", bubbled, {
      signal: listeners.signal,
    })

    expect(secondaryClick(screen.getByText("Owned")).defaultPrevented).toBe(
      false
    )
    expect(bubbled).not.toHaveBeenCalled()
  })

  it("V10 leaves the document-level PetMenu in charge of its popup", () => {
    window.__TAURI_INTERNALS__ = tauriWindow("pet")
    mount(
      <>
        <PetMenu onScaleChange={vi.fn()} onOpenSettings={vi.fn()} />
        <div data-testid="pet" />
      </>
    )
    const target = screen.getByTestId("pet")
    const context = mouseEvent("contextmenu")
    const cancel = vi.spyOn(context, "preventDefault")
    const atWindow = vi.fn(() => showPetContextMenu.mock.calls.length)
    window.addEventListener("contextmenu", atWindow, {
      signal: listeners.signal,
    })

    press(target)
    dispatchTrusted(target, context)
    expect(showPetContextMenu).toHaveBeenCalledExactlyOnceWith(
      {
        scale: "menu.scale",
        openManager: "menu.openManager",
        close: "menu.close",
      },
      40,
      60
    )
    expect(atWindow).toHaveReturnedWith(1)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("V21 lets the real row-more button open its Radix menu synthetically", () => {
    const onOpenChange = vi.fn()
    const onRowClick = vi.fn()
    mount(
      <ContextMenu onOpenChange={onOpenChange}>
        <ContextMenuTrigger onClick={onRowClick}>
          <RowMoreButton />
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>File action</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    )
    const atDocument = vi.fn((event: Event) => event.isTrusted)
    document.addEventListener("contextmenu", atDocument, {
      signal: listeners.signal,
    })

    fireEvent.click(screen.getByRole("button", { name: "moreActions" }))
    expect(atDocument).toHaveReturnedWith(false)
    expect(onRowClick).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    expect(screen.getByRole("menuitem", { name: "File action" })).toBeVisible()
  })

  it("V25 leaves the selection-action toolbar and selected text usable", () => {
    const onQuote = vi.fn()
    function Transcript() {
      const ref = useRef<HTMLDivElement>(null)
      return (
        <div ref={ref}>
          <p>Selected message text</p>
          <SelectionActionBubble containerRef={ref} onQuote={onQuote} />
        </div>
      )
    }
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ y: 50, width: 100, height: 12 })
    )
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ width: 200, height: 200 })
    )
    mount(<Transcript />)
    const selection = selectText(screen.getByText("Selected message text"))
    fireEvent(document, new Event("selectionchange"))
    const quote = screen.getByRole("button", { name: "selectionQuote" })
    dispatchTrusted(quote, mouseEvent("pointerdown"))

    expect(secondaryClick(quote).defaultPrevented).toBe(false)
    expect(selection.toString()).toBe("Selected message text")
    expect(screen.getByRole("toolbar")).toContainElement(quote)
    fireEvent.click(quote)
    expect(onQuote).toHaveBeenCalledExactlyOnceWith("Selected message text")
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("V26 lets the canvas capture handler own a right-button pan", () => {
    const captureMenu = vi.fn()
    const nestedMenu = vi.fn()
    function CanvasSurface() {
      const ref = useRef<HTMLDivElement>(null)
      useCanvasRightDragPan(ref)
      return (
        <div
          ref={ref}
          data-testid="canvas"
          onContextMenuCapture={(event) => {
            captureMenu(event.defaultPrevented)
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          <div onContextMenu={nestedMenu}>Canvas card</div>
        </div>
      )
    }
    mount(<CanvasSurface />)
    const canvas = screen.getByTestId("canvas")
    const card = screen.getByText("Canvas card")

    press(card)
    expect(canvas).toHaveAttribute("data-canvas-panning")
    expect(contextMenu(card).defaultPrevented).toBe(true)
    dispatchTrusted(card, mouseEvent("mousemove", { buttons: 2, clientX: 80 }))
    expect(captureMenu).toHaveBeenCalledExactlyOnceWith(false)
    expect(nestedMenu).not.toHaveBeenCalled()
    expect(setViewport).toHaveBeenCalledExactlyOnceWith({
      x: 50,
      y: 20,
      zoom: 1,
    })
    fireEvent.mouseUp(card, { button: 2 })
    expect(canvas).not.toHaveAttribute("data-canvas-panning")
  })
})

describe("DesktopContextMenuInit native menus", () => {
  it.each([
    ["V11 input", "<input>"],
    ["V11 textarea", "<textarea></textarea>"],
    ["V11 select", "<select></select>"],
    [
      "V11 nested editable",
      "<div contenteditable><span data-target></span></div>",
    ],
    [
      "V11 plaintext-only",
      '<div contenteditable="plaintext-only"><span data-target></span></div>',
    ],
    [
      "V12 ProseMirror decoration",
      '<div class="ProseMirror"><span data-target></span></div>',
    ],
    [
      "V12 ProseMirror chip",
      '<div class="ProseMirror" contenteditable><span contenteditable="false" data-target></span></div>',
    ],
    [
      "V15 Monaco code",
      '<div class="monaco-editor"><span data-target></span></div>',
    ],
    [
      "V15 Monaco diff",
      '<div class="monaco-diff-editor"><span data-target></span></div>',
    ],
    [
      "V15 Monaco overlay",
      '<div class="monaco-menu-container"><span data-target></span></div>',
    ],
    ["V15 diff row", "<div data-diff-row><span data-target></span></div>"],
    ["V15 diff cell", "<div data-diff-cell><span data-target></span></div>"],
    ["V16 xterm row", '<div class="xterm"><span data-target></span></div>'],
    [
      "V16 xterm helper textarea",
      '<div class="xterm"><textarea data-target></textarea></div>',
    ],
    [
      "V16 terminal panel margin",
      '<div data-terminal-panel-region="true"><span data-target></span></div>',
    ],
    [
      "marked native surface",
      "<div data-native-context-menu><span data-target></span></div>",
    ],
    ["iframe", '<iframe title="Embedded preview"></iframe>'],
    ["object", "<object></object>"],
    ["embed", "<embed>"],
    ["link descendant", '<a href="#file"><span data-target>File</span></a>'],
    ["image", '<img alt="Attachment">'],
    ["video", "<video></video>"],
    ["audio", "<audio></audio>"],
  ])("preserves native handling for %s", (_, markup) => {
    const { container } = mount(null)
    container.innerHTML = markup
    const target =
      container.querySelector("[data-target]") ?? container.firstElementChild!
    expect(secondaryClick(target).defaultPrevented).toBe(false)
  })

  it("preserves an element that reports isContentEditable", () => {
    mount()
    const target = screen.getByTestId("background")
    Object.defineProperty(target, "isContentEditable", { value: true })
    expect(secondaryClick(target).defaultPrevented).toBe(false)
  })

  it.each(["selected message", "  \t"])(
    "V13 preserves Copy for selection %j",
    (text) => {
      mount(
        <>
          <p data-testid="message">{text}</p>
          <div data-testid="background" />
        </>
      )
      const selection = selectText(screen.getByTestId("message"))

      expect(selection.isCollapsed).toBe(false)
      expect(
        secondaryClick(screen.getByTestId("background")).defaultPrevented
      ).toBe(false)
      expect(selection.toString()).toBe(text)
    }
  )

  it("V14 suppresses the background with a collapsed selection", () => {
    mount(<div data-testid="background">Caret</div>)
    const target = screen.getByTestId("background")
    const selection = window.getSelection()!
    selection.collapse(target.firstChild, 1)

    expect(secondaryClick(target).defaultPrevented).toBe(true)
    expect(selection.isCollapsed).toBe(true)
    expect(selection.anchorNode).toBe(target.firstChild)
    expect(selection.anchorOffset).toBe(1)
  })

  it("suppresses the background when there is no selection object", () => {
    vi.spyOn(window, "getSelection").mockReturnValue(null)
    mount()
    expect(
      secondaryClick(screen.getByTestId("background")).defaultPrevented
    ).toBe(true)
  })

  it("suppresses the background for a non-collapsed selection with empty text", () => {
    mount(
      <div data-testid="background">
        <br />
      </div>
    )
    const target = screen.getByTestId("background")
    const selection = selectText(target)

    expect(selection.isCollapsed).toBe(false)
    expect(selection.toString()).toBe("")
    expect(secondaryClick(target).defaultPrevented).toBe(true)
  })

  it("V17 preserves PDF canvas, text layer and scroll margin", () => {
    mount(
      <PdfViewer
        tab={{
          id: "file:report.pdf",
          kind: "file",
          folderId: null,
          title: "report.pdf",
          description: "report.pdf",
          path: "/report.pdf",
          language: "pdf",
          content: "data:application/pdf;base64,JVBERi0xLg==",
          loading: false,
          readonly: true,
        }}
      />
    )
    const scrollArea = screen.getByRole("region", { name: "pdfDocument" })
    const canvas = document.createElement("canvas")
    const textLayer = document.createElement("div")
    textLayer.className = "textLayer"
    scrollArea.querySelector(".pdfViewer")!.append(canvas, textLayer)

    for (const target of [canvas, textLayer, scrollArea]) {
      expect(secondaryClick(target).defaultPrevented).toBe(false)
    }
  })

  it("V18 preserves an editable descendant of an open shadow root", () => {
    mount()
    const host = screen.getByTestId("background")
    const shadow = host.attachShadow({ mode: "open" })
    const editor = document.createElement("div")
    editor.setAttribute("contenteditable", "plaintext-only")
    const child = document.createElement("span")
    editor.append(child)
    shadow.append(editor)

    const context = secondaryClick(child)
    expect(context.target).toBe(host)
    expect(context.defaultPrevented).toBe(false)
  })

  it("preserves non-cancelable events and paths with no Element", () => {
    mount()
    const target = screen.getByTestId("background")
    press(target)
    const context = mouseEvent("contextmenu", { cancelable: false })
    const cancel = vi.spyOn(context, "preventDefault")

    dispatchTrusted(target, context)
    expect(cancel).not.toHaveBeenCalled()
    expect(secondaryClick(document).defaultPrevented).toBe(false)
  })
})

describe("DesktopContextMenuInit secondary press correlation", () => {
  it.each([
    [{ button: 0, ctrlKey: true }, { ctrlKey: true }],
    [{ button: 0, ctrlKey: true }, {}],
    [{ ctrlKey: true }, {}],
    [{}, { ctrlKey: true }],
  ])("V19 preserves Control-clicks (%j, %j)", (down, menu) => {
    mount()
    const target = screen.getByTestId("background")

    expect(press(target, down).defaultPrevented).toBe(false)
    expect(contextMenu(target, menu).defaultPrevented).toBe(false)
  })

  it("V20 preserves a trusted keyboard menu with right-button coordinates", () => {
    mount(<button type="button">Focusable</button>)
    const target = screen.getByRole("button", { name: "Focusable" })
    target.focus()
    fireEvent.keyDown(target, { key: "F10", shiftKey: true })

    expect(contextMenu(target).defaultPrevented).toBe(false)
  })

  it("preserves synthetic presses and synthetic context events", () => {
    mount()
    const target = screen.getByTestId("background")
    fireEvent(target, mouseEvent("mousedown"))
    expect(contextMenu(target).defaultPrevented).toBe(false)

    press(target)
    const synthetic = mouseEvent("contextmenu")
    fireEvent(target, synthetic)
    expect(synthetic.defaultPrevented).toBe(false)
    expect(contextMenu(target).defaultPrevented).toBe(false)
  })

  it("consumes a matched secondary press once", () => {
    mount()
    const target = screen.getByTestId("background")

    expect(secondaryClick(target).defaultPrevented).toBe(true)
    expect(contextMenu(target).defaultPrevented).toBe(false)
  })

  it("V22 clears a stopped right-click before a keyboard request", () => {
    let ownsMenu = true
    mount(
      <div
        data-testid="target"
        onContextMenu={(event) => {
          if (ownsMenu) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        onKeyDown={(event) => event.stopPropagation()}
      />
    )
    const target = screen.getByTestId("target")

    expect(secondaryClick(target).defaultPrevented).toBe(true)
    ownsMenu = false
    fireEvent.keyDown(target, { key: "ContextMenu" })
    expect(contextMenu(target).defaultPrevented).toBe(false)
  })

  it.each([
    ["blur", () => fireEvent.blur(window)],
    [
      "mouseup",
      (target: HTMLElement) => fireEvent.mouseUp(target, { button: 2 }),
    ],
    ["expiry", () => vi.advanceTimersByTime(251)],
    ["primary press", (target: HTMLElement) => press(target, { button: 0 })],
  ] as const)("V23 clears the press on %s", (_, clear) => {
    vi.useFakeTimers()
    mount()
    const target = screen.getByTestId("background")
    press(target)
    clear(target)

    expect(contextMenu(target).defaultPrevented).toBe(false)
  })

  it("V23 rejects a different target even on the same DOM path", () => {
    mount(
      <div data-testid="parent">
        <span data-testid="child" />
      </div>
    )
    const child = screen.getByTestId("child")
    press(child)

    expect(contextMenu(screen.getByTestId("parent")).defaultPrevented).toBe(
      false
    )
    expect(contextMenu(child).defaultPrevented).toBe(false)
  })

  it.each([{ clientX: 45 }, { clientY: 55 }])(
    "V23 rejects coordinates outside the press tolerance (%j)",
    (coords) => {
      mount()
      const target = screen.getByTestId("background")
      press(target)

      expect(contextMenu(target, coords).defaultPrevented).toBe(false)
    }
  )

  it("V24 cleans up listeners and pending presses across Strict Mode remounts", () => {
    vi.useFakeTimers()
    render(<div data-testid="background" />)
    const target = screen.getByTestId("background")
    const add = vi.spyOn(window, "addEventListener")
    const remove = vi.spyOn(window, "removeEventListener")
    const eventTypes = [
      "mousedown",
      "mouseup",
      "keydown",
      "blur",
      "contextmenu",
    ]
    const tree = (
      <StrictMode>
        <DesktopContextMenuInit />
      </StrictMode>
    )
    const first = render(tree)

    for (const type of eventTypes) {
      const calls = add.mock.calls.filter(([name]) => name === type)
      expect(calls).toHaveLength(2)
      expect(remove.mock.calls).toContainEqual(calls[0])
    }
    expect(secondaryClick(target).defaultPrevented).toBe(true)

    press(target)
    expect(vi.getTimerCount()).toBe(1)
    first.unmount()
    expect(vi.getTimerCount()).toBe(0)
    for (const call of add.mock.calls.filter(([name]) =>
      eventTypes.includes(name)
    )) {
      expect(remove.mock.calls).toContainEqual(call)
    }
    expect(secondaryClick(target).defaultPrevented).toBe(false)

    render(tree)
    expect(contextMenu(target).defaultPrevented).toBe(false)
    expect(secondaryClick(target).defaultPrevented).toBe(true)
  })
})

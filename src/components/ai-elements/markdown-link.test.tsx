import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LinkSafetyModalProps } from "streamdown"

const mocks = vi.hoisted(() => ({
  onLinkCheck: vi.fn<(url: string) => boolean | Promise<boolean>>(),
  renderModal: vi.fn((props: LinkSafetyModalProps) =>
    props.isOpen ? <div data-testid="link-modal">{props.url}</div> : null
  ),
}))

vi.mock("next-intl", () => {
  const t = (key: string) => key
  return { useTranslations: () => t }
})
vi.mock("@/hooks/use-open-url-target", () => ({
  useOpenUrlTarget: () => () => ({ kind: "system", url: "" }),
  isPrimaryModifier: () => false,
}))
vi.mock("./link-safety", async (importOriginal) => {
  // Only the streamdown hook is stubbed — `parseLocalFileTarget` stays real, so
  // the file badge's hover-actions anchor wraps it exactly as it would in the app.
  const actual = await importOriginal<typeof import("./link-safety")>()
  return {
    ...actual,
    useStreamdownLinkSafety: () => ({
      enabled: true,
      onLinkCheck: mocks.onLinkCheck,
      renderModal: mocks.renderModal,
    }),
  }
})

import { MarkdownLink } from "./markdown-link"
import { SessionLinkOpenerContext } from "./session-link-opener"

describe("MarkdownLink", () => {
  beforeEach(() => {
    mocks.onLinkCheck.mockReset()
    mocks.renderModal.mockClear()
    vi.spyOn(window, "open").mockReturnValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ["https://example.com", "web"],
    ["file:///repo/src/app.ts", "file"],
    ["/repo/src/app.ts", "file"],
    ["mailto:hi@example.com", "email"],
    ["tel:+15550100", "phone"],
  ])("tags %s with a %s type icon", (href, kind) => {
    render(<MarkdownLink href={href}>{href}</MarkdownLink>)

    const button = screen.getByRole("button")
    expect(button).toHaveAttribute("data-resource-kind", kind)
    // File links render Charmed Icons (`<img>`) by default; other kinds render
    // a lucide `<svg>`.
    if (kind === "file") {
      expect(button.querySelector("img")).not.toBeNull()
    } else {
      expect(button.querySelector("svg")).not.toBeNull()
    }
  })

  it.each([["#section"], ["src/main.rs"], ["vscode://file/repo/src/app.ts"]])(
    "renders %s without a type icon",
    (href) => {
      render(<MarkdownLink href={href}>{href}</MarkdownLink>)

      const button = screen.getByRole("button")
      expect(button).not.toHaveAttribute("data-resource-kind")
      expect(button.querySelector("svg")).toBeNull()
    }
  )

  it("opens an approved external link inside the click's own call stack", () => {
    mocks.onLinkCheck.mockReturnValue(true)

    render(<MarkdownLink href="https://example.com/docs">docs</MarkdownLink>)
    fireEvent.click(screen.getByRole("button"))

    // Asserted with NO await/waitFor, deliberately — this is the regression
    // test for #410. jsdom can't model browser user activation, but it can
    // model "same task as the click", which is the invariant WebKit's popup
    // blocker actually keys off. Awaiting the (synchronous) safety verdict put
    // window.open one microtask late, and Safari / WKWebView-backed webviews
    // silently swallowed the popup. Don't "fix" this by adding waitFor.
    expect(window.open).toHaveBeenCalledWith(
      "https://example.com/docs",
      "_blank",
      "noreferrer"
    )
    expect(screen.queryByTestId("link-modal")).not.toBeInTheDocument()
  })

  it("routes declined links through the link-safety modal hook, in the same task", () => {
    mocks.onLinkCheck.mockReturnValue(false)

    render(<MarkdownLink href="file:///repo/src/app.ts">app.ts</MarkdownLink>)
    fireEvent.click(screen.getByRole("button"))

    expect(screen.getByTestId("link-modal")).toBeInTheDocument()
    expect(window.open).not.toHaveBeenCalled()
  })

  // Streamdown's contract also allows an async check. codeg's own config never
  // returns a promise, but the fallback has to keep working — it just can't
  // preserve the user gesture (openLinkWithSafety documents why).
  it("still opens on a promise verdict, one microtask late", async () => {
    mocks.onLinkCheck.mockReturnValue(Promise.resolve(true))

    render(<MarkdownLink href="https://example.com/async">docs</MarkdownLink>)
    fireEvent.click(screen.getByRole("button"))

    expect(window.open).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(window.open).toHaveBeenCalledWith(
        "https://example.com/async",
        "_blank",
        "noreferrer"
      )
    })
  })

  // The promises are built lazily: an eagerly-rejected one in the table would
  // go unhandled during collection, long before the test attaches a handler.
  it.each([
    ["declining", () => Promise.resolve(false)],
    // A rejected check must still land somewhere — declining beats leaving the
    // click with no outcome and an unhandled rejection.
    ["rejected", () => Promise.reject(new Error("check failed"))],
  ])(
    "falls back to the modal hook on a %s promise verdict",
    async (_, make) => {
      mocks.onLinkCheck.mockReturnValue(make())

      render(<MarkdownLink href="file:///repo/src/app.ts">app.ts</MarkdownLink>)
      fireEvent.click(screen.getByRole("button"))

      await waitFor(() => {
        expect(screen.getByTestId("link-modal")).toBeInTheDocument()
      })
      expect(window.open).not.toHaveBeenCalled()
    }
  )

  describe("codeg:// reference badges", () => {
    it("renders a session link as a session badge (conversation glyph, no agent icon or status dot)", () => {
      render(
        <MarkdownLink href="codeg://session/codex_abc">My chat</MarkdownLink>
      )
      // It's a badge, not a clickable link.
      expect(screen.queryByRole("button")).toBeNull()
      const badge = screen.getByRole("img", { name: "session: My chat" })
      expect(badge).toHaveAttribute("data-reference-badge")
      expect(badge).toHaveAttribute("data-ref-type", "session")
      // Even though the codex agent type is recoverable from the uri, the inline
      // transcript badge shows the neutral conversation glyph — not the owning
      // agent's icon (an AgentIcon svg would carry <title>Codex</title>) — and no
      // trailing status dot. (User messages mirror the composer badge.)
      expect(badge.querySelector(".lucide-message-square")).not.toBeNull()
      expect(badge.querySelector("title")).toBeNull()
      expect(badge.querySelector(".rounded-full")).toBeNull()
    })

    it("renders a legacy numeric session link as a session badge", () => {
      render(<MarkdownLink href="codeg://session/123">Login</MarkdownLink>)
      const badge = screen.getByRole("img", { name: "session: Login" })
      expect(badge).toHaveAttribute("data-ref-type", "session")
    })

    it("renders a commit link as a commit badge", () => {
      render(
        <MarkdownLink href="codeg://commit/%2Frepo@abc1234def">
          abc1234
        </MarkdownLink>
      )
      const badge = screen.getByRole("img", { name: "commit: abc1234" })
      expect(badge).toHaveAttribute("data-ref-type", "commit")
    })

    it("renders an agent link as an agent badge", () => {
      render(<MarkdownLink href="codeg://agent/codex">@Codex</MarkdownLink>)
      const badge = screen.getByRole("img", { name: "agent: Codex" })
      expect(badge).toHaveAttribute("data-ref-type", "agent")
      expect(badge.querySelector("svg")).not.toBeNull()
    })

    it("opens a numeric session link where the page provides an opener, and nowhere else", () => {
      const open = vi.fn()
      const { unmount } = render(
        <SessionLinkOpenerContext.Provider value={open}>
          <MarkdownLink href="codeg://session/88">Refactor parser</MarkdownLink>
        </SessionLinkOpenerContext.Provider>
      )
      const button = screen.getByRole("button")
      expect(button).toHaveAttribute("data-session-link", "88")
      expect(button.querySelector("[data-ref-type='session']")).not.toBeNull()
      fireEvent.click(button)
      expect(open).toHaveBeenCalledWith(88)
      unmount()
      // A legacy id names no conversation of codeg's: the badge stays inert.
      render(
        <SessionLinkOpenerContext.Provider value={open}>
          <MarkdownLink href="codeg://session/codex_abc">Old</MarkdownLink>
        </SessionLinkOpenerContext.Provider>
      )
      expect(screen.queryByRole("button")).toBeNull()
    })

    it("leaves a non-reference codeg uri as a normal link", () => {
      render(<MarkdownLink href="codeg://unknown/x">x</MarkdownLink>)
      expect(screen.getByRole("button")).toBeInTheDocument()
    })
  })

  describe("file reference links", () => {
    it("renders a file link with subtle underline and leading Charmed icon", () => {
      render(<MarkdownLink href="file:///repo/app.ts">app.ts</MarkdownLink>)
      const button = screen.getByRole("button")
      expect(button).toHaveAttribute("data-resource-kind", "file")
      expect(button).toHaveAttribute("title", "/repo/app.ts")
      const underline = button.querySelector("[data-file-link]")
      expect(underline).not.toBeNull()
      expect(underline).toHaveClass("codeg-file-link")
      const icon = button.querySelector("img")
      expect(icon).not.toBeNull()
      expect(icon?.getAttribute("src")).toBe(
        "/file-icons/charmed/typescript.svg"
      )
      expect(button).toHaveTextContent("app.ts")
    })

    it("resolves the Charmed icon from the target path even with custom label text", () => {
      render(
        <MarkdownLink href="file:///repo/build-module.sh:12">
          构建脚本
        </MarkdownLink>
      )
      const button = screen.getByRole("button")
      const icon = button.querySelector("img")
      expect(icon?.getAttribute("src")).toBe("/file-icons/charmed/shell.svg")
      expect(button).toHaveTextContent("构建脚本")
    })

    it("falls back to lucide FileText when minimal icon theme is active", () => {
      localStorage.setItem("codeg-file-icon-theme", "minimal")
      try {
        render(<MarkdownLink href="file:///repo/app.ts">app.ts</MarkdownLink>)
        const button = screen.getByRole("button")
        expect(button.querySelector("img")).toBeNull()
        expect(button.querySelector(".lucide-file-text")).not.toBeNull()
      } finally {
        localStorage.removeItem("codeg-file-icon-theme")
      }
    })

    it("wraps the file link in the hover anchor that pops its file actions", () => {
      const { container } = render(
        <MarkdownLink href="file:///repo/app.ts">app.ts</MarkdownLink>
      )
      const hoverAnchor = container.querySelector("[data-file-actions]")
      expect(hoverAnchor).not.toBeNull()
      expect(hoverAnchor?.contains(screen.getByRole("button"))).toBe(true)
    })

    it("adds no hover anchor to a web link", () => {
      const { container } = render(
        <MarkdownLink href="https://example.com">docs</MarkdownLink>
      )
      expect(container.querySelector("[data-file-actions]")).toBeNull()
    })

    it("routes a file link click through the link-safety modal hook", () => {
      mocks.onLinkCheck.mockReturnValue(false)

      render(<MarkdownLink href="/repo/src/app.ts">app.ts</MarkdownLink>)
      fireEvent.click(screen.getByRole("button"))

      expect(screen.getByTestId("link-modal")).toBeInTheDocument()
      expect(window.open).not.toHaveBeenCalled()
    })
  })

  describe("embedded attachment badges", () => {
    it("renders a codeg://embedded link as an inert file badge", () => {
      // Path-less pasted bytes serialize to this inert display uri; the badge
      // name is the link text the composer wrote.
      render(
        <MarkdownLink href="codeg://embedded/abc-123">report.pdf</MarkdownLink>
      )
      // It's a badge, not a clickable link (nothing to open — bytes are
      // appended out of band as a resource block on send).
      expect(screen.queryByRole("button")).toBeNull()
      const badge = screen.getByRole("img", { name: "file: report.pdf" })
      expect(badge).toHaveAttribute("data-reference-badge")
      expect(badge).toHaveAttribute("data-ref-type", "file")
    })
  })
})

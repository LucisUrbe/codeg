import { render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { MessageTurn } from "@/lib/types"

const getConversationMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api", () => ({
  getConversation: getConversationMock,
}))
vi.mock("@/hooks/use-history-back-dismiss", () => ({
  useHistoryBackDismiss: () => {},
}))
vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => "page",
}))
vi.mock("@/components/message/content-parts-renderer", () => ({
  ContentPartsRenderer: ({ parts }: { parts: unknown[] }) => (
    <div data-testid="parts">{parts.length}</div>
  ),
}))
vi.mock("@/components/message/delegation-status-index-context", () => ({
  DelegationStatusIndexProvider: ({
    children,
  }: {
    children: React.ReactNode
  }) => <>{children}</>,
}))
vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => <span data-testid="agent-icon" />,
}))

import {
  AgentSessionTranscriptView,
  SubagentSessionDialog,
} from "./subagent-session-dialog"

const TURNS: MessageTurn[] = [
  {
    id: "u1",
    role: "user",
    blocks: [{ type: "text", text: "do the work" }],
    timestamp: "2026-06-10T10:00:00.000Z",
  },
  {
    id: "a1",
    role: "assistant",
    blocks: [{ type: "text", text: "done" }],
    timestamp: "2026-06-10T10:01:00.000Z",
  },
]

function renderView(
  props: Partial<React.ComponentProps<typeof AgentSessionTranscriptView>> = {}
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AgentSessionTranscriptView
        sessionId="sess-1"
        agentType="grok"
        live={false}
        active
        {...props}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  getConversationMock.mockReset()
})

describe("AgentSessionTranscriptView", () => {
  it("loads the native transcript with the chrome-free body", async () => {
    getConversationMock.mockResolvedValue({ turns: TURNS })
    renderView()
    await waitFor(() =>
      expect(screen.getAllByTestId("parts").length).toBeGreaterThan(0)
    )
    expect(getConversationMock).toHaveBeenCalledWith("grok", "sess-1")
  })

  it("shows the error on a failed first read and the empty state when there are no turns", async () => {
    getConversationMock.mockRejectedValueOnce(new Error("parse failed"))
    const view = renderView()
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("parse failed")
    )
    view.unmount()

    getConversationMock.mockResolvedValueOnce({ turns: [] })
    renderView({ sessionId: "sess-2" })
    await waitFor(() =>
      expect(
        screen.getByText("The sub-agent hasn't written anything yet.")
      ).toBeInTheDocument()
    )
  })

  it("does not fetch while inactive", () => {
    renderView({ active: false })
    expect(getConversationMock).not.toHaveBeenCalled()
  })

  it("keeps the Drawer wrapper around the same body when open", async () => {
    getConversationMock.mockResolvedValue({ turns: TURNS })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubagentSessionDialog
          open
          onOpenChange={() => {}}
          sessionId="sess-1"
          agentType="grok"
          description="Explore"
          live={false}
        />
      </NextIntlClientProvider>
    )
    await waitFor(() =>
      expect(screen.getAllByTestId("parts").length).toBeGreaterThan(0)
    )
    expect(screen.getAllByText("Sub-agent session").length).toBeGreaterThan(0)
  })
})

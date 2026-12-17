import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { resetChildTelemetryCache } from "@/lib/child-telemetry-cache"

const connCtl = vi.hoisted(() => {
  const connections = new Map<string, Record<string, unknown>>()
  const listeners = new Map<string, Set<() => void>>()
  const notify = (key: string) => {
    for (const cb of listeners.get(key) ?? []) cb()
  }
  return {
    connections,
    notify,
    store: {
      getConnection: (key: string) => connections.get(key),
      subscribeKey: (key: string, cb: () => void) => {
        let set = listeners.get(key)
        if (!set) {
          set = new Set()
          listeners.set(key, set)
        }
        set.add(cb)
        return () => set!.delete(cb)
      },
    },
  }
})

vi.mock("@/contexts/acp-connections-context", () => ({
  useOptionalConnectionStore: () => connCtl.store,
  useConnectionStore: () => connCtl.store,
  useAcpActions: () => ({
    attachDelegationChild: vi.fn(),
    detachDelegationChild: vi.fn(),
    respondPermission: vi.fn(),
    answerQuestion: vi.fn(),
  }),
  useAcpEvent: () => {},
}))

const acpCancelMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api", () => ({
  acpCancel: acpCancelMock,
  usageLimitsRefresh: vi.fn(async () => null),
  opencodeProviderCatalog: vi.fn(async () => []),
}))
vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}))
vi.mock("@/stores/conversation-runtime-store", () => ({
  useConversationRuntimeStore: (selector: (s: unknown) => unknown) =>
    selector({ byConversationId: new Map() }),
}))
vi.mock("@/hooks/use-history-back-dismiss", () => ({
  useHistoryBackDismiss: () => {},
}))
vi.mock("@/components/message/live-transcript-view", () => ({
  LiveTranscriptView: ({
    conversationId,
    connectionId,
  }: {
    conversationId: number
    connectionId: string | null
  }) => (
    <div
      data-testid="fallback-transcript"
      data-conversation-id={String(conversationId)}
      data-connection-id={connectionId ?? "null"}
    />
  ),
}))
vi.mock("@/components/message/delegation-identity", () => ({
  DelegationIdentityAvatar: () => <span data-testid="identity-avatar" />,
  DelegationIdentityName: ({
    identity,
  }: {
    identity: { agentType?: string | null }
  }) => (
    <span data-testid="identity-name">{identity.agentType ?? "agent"}</span>
  ),
}))

import { SubAgentSessionDialog } from "./sub-agent-session-dialog"

function setConnection(id: string, conn: Record<string, unknown>) {
  connCtl.connections.set(id, conn)
  connCtl.notify(id)
}

beforeEach(() => {
  resetChildTelemetryCache()
  connCtl.connections.clear()
  acpCancelMock.mockReset()
})

describe("SubAgentSessionDialog fallback header telemetry & stop", () => {
  it("shows the child's verified model/status/usage and stops only that child", async () => {
    setConnection("child-fallback", {
      connectionId: "child-fallback",
      status: "prompting",
      agentType: "codex",
      configOptions: [
        {
          id: "model",
          name: "Model",
          kind: {
            type: "select",
            current_value: "gpt-5",
            options: [{ value: "gpt-5", name: "GPT-5" }],
            groups: [],
          },
        },
      ],
      usage: { used: 50_000, size: 200_000 },
      liveMessage: null,
      pendingPermission: null,
    })
    acpCancelMock.mockReturnValue(new Promise(() => {}))

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubAgentSessionDialog
          open
          onOpenChange={() => {}}
          childConversationId={99}
          childConnectionId="child-fallback"
          identity={{
            agentType: "codex",
            assistantId: null,
            assistantName: null,
            botUid: null,
          }}
          status="running"
        />
      </NextIntlClientProvider>
    )

    expect(screen.getByText("GPT-5")).toBeInTheDocument()
    expect(screen.getByTitle(/25\.0%/)).toBeInTheDocument()
    const stop = screen.getByRole("button", { name: "Stop" })
    fireEvent.click(stop)
    await waitFor(() =>
      expect(acpCancelMock).toHaveBeenCalledWith("child-fallback")
    )
    expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled()
    expect(screen.getByTestId("fallback-transcript")).toBeInTheDocument()

    act(() => {
      setConnection("child-fallback", {
        ...connCtl.connections.get("child-fallback")!,
        status: "connected",
      })
    })
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled()
  })

  it("hides stop for read-only historical children", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubAgentSessionDialog
          open
          onOpenChange={() => {}}
          childConversationId={99}
          childConnectionId={null}
          identity={{
            agentType: "codex",
            assistantId: null,
            assistantName: null,
            botUid: null,
          }}
          status="ok"
        />
      </NextIntlClientProvider>
    )
    expect(
      screen.queryByRole("button", { name: /Stop/i })
    ).not.toBeInTheDocument()
  })
})

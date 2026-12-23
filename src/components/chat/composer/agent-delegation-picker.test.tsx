// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import type { AcpAgentInfo, AgentOptionsSnapshot } from "@/lib/types"

const mockDescribeAgentOptions = vi.fn()
const mockGetDelegationSettings = vi.fn()

vi.mock("@/lib/api", () => ({
  describeAgentOptions: (...args: unknown[]) =>
    mockDescribeAgentOptions(...args),
  getDelegationSettings: (...args: unknown[]) =>
    mockGetDelegationSettings(...args),
}))

const mockAgents: AcpAgentInfo[] = [
  {
    agent_type: "codex",
    name: "Codex",
    description: "Codex CLI",
    available: true,
    enabled: true,
    installed_version: "1.0.0",
    latest_version: null,
    sort_order: 0,
    is_custom: false,
  } as unknown as AcpAgentInfo,
  {
    agent_type: "claude_code",
    name: "Claude Code",
    description: "Claude CLI",
    available: true,
    enabled: true,
    installed_version: "1.0.0",
    latest_version: null,
    sort_order: 1,
    is_custom: false,
  } as unknown as AcpAgentInfo,
]

vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({ agents: mockAgents, loading: false, error: null }),
}))

import { clearDelegationProbeCache } from "./agent-delegation-config"
import { AgentDelegationPicker } from "./agent-delegation-picker"

const CODEX_SNAPSHOT: AgentOptionsSnapshot = {
  modes: null,
  available_commands: [],
  config_options: [
    {
      id: "model",
      name: "Model",
      description: null,
      category: "model",
      kind: {
        type: "select",
        current_value: "gpt-5.3",
        options: [
          { value: "gpt-5.3", name: "GPT-5.3", description: null },
          { value: "gpt-5.4", name: "GPT-5.4", description: null },
        ],
        groups: [],
      },
    },
    {
      id: "reasoning_effort",
      name: "Reasoning",
      description: null,
      category: "thought_level",
      kind: {
        type: "select",
        current_value: "medium",
        options: [
          { value: "low", name: "Low", description: null },
          { value: "medium", name: "Medium", description: null },
          { value: "high", name: "High", description: null },
        ],
        groups: [],
      },
    },
    {
      id: "mode",
      name: "Mode",
      description: null,
      category: "mode",
      kind: {
        type: "select",
        current_value: "auto",
        options: [
          { value: "plan", name: "Plan", description: null },
          { value: "auto", name: "Auto", description: null },
          { value: "full-access", name: "Full Access", description: null },
        ],
        groups: [],
      },
    },
  ],
  unapplied_config_ids: [],
}

function renderPicker(
  props: Partial<React.ComponentProps<typeof AgentDelegationPicker>> = {}
) {
  const onConfirm = props.onConfirm ?? vi.fn()
  const onCancel = props.onCancel ?? vi.fn()
  return {
    onConfirm,
    onCancel,
    ...render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <AgentDelegationPicker
          initialAgentType="codex"
          onConfirm={onConfirm}
          onCancel={onCancel}
          {...props}
        />
      </NextIntlClientProvider>
    ),
  }
}

describe("AgentDelegationPicker", () => {
  beforeEach(() => {
    clearDelegationProbeCache()
    mockDescribeAgentOptions.mockReset()
    mockGetDelegationSettings.mockReset()
    mockDescribeAgentOptions.mockResolvedValue(CODEX_SNAPSHOT)
    mockGetDelegationSettings.mockResolvedValue({
      enabled: true,
      agent_defaults: {},
    })
  })

  it("lets the user pick model, effort, and mode without closing until Confirm", async () => {
    const onConfirm = vi.fn()
    renderPicker({ onConfirm })

    // Wait for probe to settle and render models.
    const gpt54 = await screen.findByRole("button", { name: "GPT-5.4" })
    fireEvent.click(gpt54)
    expect(onConfirm).not.toHaveBeenCalled()

    // Wait for follow-up model-scoped probe to settle before opening flyouts.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Reasoning, Medium/ })
      ).not.toBeDisabled()
    })

    // Open Reasoning flyout and pick High (should not commit yet).
    fireEvent.click(screen.getByRole("button", { name: /Reasoning, Medium/ }))
    fireEvent.click(screen.getByRole("button", { name: "High" }))
    expect(onConfirm).not.toHaveBeenCalled()

    // Open Mode flyout and pick Full Access.
    fireEvent.click(screen.getByRole("button", { name: /Mode, Auto/ }))
    fireEvent.click(screen.getByRole("button", { name: "Full Access" }))
    expect(onConfirm).not.toHaveBeenCalled()

    // Explicitly click Confirm -> commits configured ReferenceAttrs.
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        refType: "agent",
        id: "codex",
        label: "Codex · GPT-5.4 · High · Full Access",
        uri: "codeg://agent/codex?cfg.mode=full-access&cfg.model=gpt-5.4&cfg.reasoning_effort=high",
      })
    )
  })

  it("cancels without confirming on Escape or Cancel click", async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    renderPicker({ onConfirm, onCancel })

    await screen.findByRole("button", { name: "GPT-5.4" })
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it("commits immediately on double-clicking a model option", async () => {
    const onConfirm = vi.fn()
    renderPicker({ onConfirm })

    const gpt54 = await screen.findByRole("button", { name: "GPT-5.4" })
    fireEvent.doubleClick(gpt54)

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        refType: "agent",
        id: "codex",
        uri: expect.stringContaining("cfg.model=gpt-5.4"),
      })
    )
  })

  it("pre-fills existing overrides and displays Update when editing", async () => {
    const onConfirm = vi.fn()
    renderPicker({
      editing: true,
      initialOverrides: {
        configValues: {
          model: "gpt-5.4",
          reasoning_effort: "high",
          mode: "plan",
        },
      },
      onConfirm,
    })

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Reasoning, High/ })
      ).not.toBeDisabled()
    })
    expect(
      screen.getByRole("button", { name: /Mode, Plan/ })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Update" }))
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "Codex · GPT-5.4 · High · Plan",
      })
    )
  })
})

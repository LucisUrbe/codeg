import { describe, expect, it } from "vitest"

import type { OptionRow } from "@/components/settings/agent-options-editor"
import {
  buildAgentDelegationLabel,
  buildAgentReferenceUri,
  deriveDelegationSummary,
  parseAgentReferenceUri,
  reconcileDelegationSelection,
  resolveInitialDelegationSelection,
  splitAgentDelegationLabel,
} from "./agent-delegation-config"
import { referenceToMarkdown } from "./reference-text"
import { parseCodegReferenceUri } from "./reference-uri"

describe("agent-delegation-config URI and label helpers", () => {
  it("keeps bare agent URIs unchanged when no overrides exist", () => {
    expect(buildAgentReferenceUri("codex", null)).toBe("codeg://agent/codex")
    expect(
      buildAgentReferenceUri("codex", { modeId: null, configValues: {} })
    ).toBe("codeg://agent/codex")
    expect(parseAgentReferenceUri("codeg://agent/codex")).toEqual({
      agentType: "codex",
      overrides: null,
    })
  })

  it("encodes and parses deterministic query parameters round-trip", () => {
    const uri = buildAgentReferenceUri("codex", {
      modeId: "full-access",
      configValues: {
        reasoning_effort: "high",
        model: "openai/gpt-5.4",
      },
    })
    expect(uri).toBe(
      "codeg://agent/codex?mode=full-access&cfg.model=openai%2Fgpt-5.4&cfg.reasoning_effort=high"
    )
    expect(parseAgentReferenceUri(uri)).toEqual({
      agentType: "codex",
      overrides: {
        modeId: "full-access",
        configValues: {
          model: "openai/gpt-5.4",
          reasoning_effort: "high",
        },
      },
    })
  })

  it("round-trips configured agent chips through referenceToMarkdown and parseCodegReferenceUri", () => {
    const label = buildAgentDelegationLabel("Codex", [
      "GPT-5.4",
      "High",
      "Full Access",
    ])
    const uri = buildAgentReferenceUri("codex", {
      modeId: "full-access",
      configValues: { model: "gpt-5.4", reasoning_effort: "high" },
    })
    const md = referenceToMarkdown({
      refType: "agent",
      id: "codex",
      label,
      uri,
      meta: {
        agentType: "codex",
        delegationOverrides: {
          modeId: "full-access",
          configValues: { model: "gpt-5.4", reasoning_effort: "high" },
        },
        delegationSummary: ["GPT-5.4", "High", "Full Access"],
      },
    })
    expect(md).toBe(
      "[@Codex · GPT-5.4 · High · Full Access](codeg://agent/codex?mode=full-access&cfg.model=gpt-5.4&cfg.reasoning_effort=high)"
    )

    const parsed = parseCodegReferenceUri(uri, `@${label}`)
    expect(parsed).toEqual({
      refType: "agent",
      id: "codex",
      label: "Codex · GPT-5.4 · High · Full Access",
      uri,
      meta: {
        agentType: "codex",
        delegationOverrides: {
          modeId: "full-access",
          configValues: { model: "gpt-5.4", reasoning_effort: "high" },
        },
        delegationSummary: ["GPT-5.4", "High", "Full Access"],
      },
    })
    expect(splitAgentDelegationLabel(`@${label}`, "codex")).toEqual({
      name: "Codex",
      summary: ["GPT-5.4", "High", "Full Access"],
    })
  })
})

describe("agent-delegation-config option selection", () => {
  const sampleRows: OptionRow[] = [
    {
      kind: "select",
      id: "model",
      empty: false,
      option: {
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
      groups: [
        {
          key: "default",
          name: null,
          options: [
            { value: "gpt-5.3", name: "GPT-5.3", description: null },
            { value: "gpt-5.4", name: "GPT-5.4", description: null },
          ],
        },
      ],
    },
    {
      kind: "select",
      id: "reasoning_effort",
      empty: false,
      option: {
        id: "reasoning_effort",
        name: "Thinking",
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
      groups: [
        {
          key: "default",
          name: null,
          options: [
            { value: "low", name: "Low", description: null },
            { value: "medium", name: "Medium", description: null },
            { value: "high", name: "High", description: null },
          ],
        },
      ],
    },
    {
      kind: "select",
      id: "mode",
      empty: false,
      option: {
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
      groups: [
        {
          key: "default",
          name: null,
          options: [
            { value: "plan", name: "Plan", description: null },
            { value: "auto", name: "Auto", description: null },
            { value: "full-access", name: "Full Access", description: null },
          ],
        },
      ],
    },
  ]

  it("pre-fills from existing overrides > agent defaults > probed defaults", () => {
    const fromDefaults = resolveInitialDelegationSelection(sampleRows, {
      config_values: { model: "gpt-5.4", mode: "full-access" },
    })
    expect(fromDefaults).toEqual({
      modeId: null,
      configValues: {
        model: "gpt-5.4",
        reasoning_effort: "medium",
        mode: "full-access",
      },
    })

    const fromExisting = resolveInitialDelegationSelection(
      sampleRows,
      { config_values: { model: "gpt-5.4", mode: "full-access" } },
      { configValues: { reasoning_effort: "high" } }
    )
    expect(fromExisting.configValues).toEqual({
      model: "gpt-5.4",
      reasoning_effort: "high",
      mode: "full-access",
    })
  })

  it("resets an option value that is no longer offered after model switch", () => {
    const effortRow = sampleRows[1] as Extract<OptionRow, { kind: "select" }>
    const narrowedRows: OptionRow[] = [
      sampleRows[0]!,
      {
        ...effortRow,
        kind: "select",
        empty: false,
        option: {
          ...effortRow.option,
          kind: {
            type: "select",
            current_value: "low",
            options: [{ value: "low", name: "Low", description: null }],
            groups: [],
          },
        },
        groups: [
          {
            key: "default",
            name: null,
            options: [{ value: "low", name: "Low", description: null }],
          },
        ],
      },
      sampleRows[2]!,
    ]
    const reconciled = reconcileDelegationSelection(narrowedRows, {
      modeId: null,
      configValues: {
        model: "gpt-5.4",
        reasoning_effort: "high",
        mode: "plan",
      },
    })
    expect(reconciled.configValues).toEqual({
      model: "gpt-5.4",
      reasoning_effort: "low",
      mode: "plan",
    })
  })

  it("derives compact summary segments in model-first order", () => {
    const summary = deriveDelegationSummary(
      sampleRows,
      {
        modeId: null,
        configValues: {
          model: "gpt-5.4",
          reasoning_effort: "high",
          mode: "full-access",
        },
      },
      { on: "On", off: "Off" }
    )
    expect(summary).toEqual(["GPT-5.4", "High", "Full Access"])
  })
})

import { describe, expect, it } from "vitest"

import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { extractAgentSessionRequest } from "./agent-session-source"

const UUID = "019f07aa-f57b-7c61-9a86-c93236cee0dc"

function part(over: Partial<AdaptedToolCallPart> = {}): AdaptedToolCallPart {
  return {
    type: "tool-call",
    toolCallId: "tu-1",
    toolName: "spawn_subagent",
    input: JSON.stringify({
      subagent_type: "explore",
      description: "Explore the repo",
    }),
    state: "input-available",
    ...over,
  }
}

describe("extractAgentSessionRequest", () => {
  it("reads Grok and Antigravity child session ids from meta", () => {
    expect(
      extractAgentSessionRequest(
        part({
          meta: { grokSubagentSession: { childSessionId: "grok-1" } },
        })
      )
    ).toMatchObject({
      kind: "agentSession",
      sessionId: "grok-1",
      agentType: "grok",
      subagentType: "explore",
      description: "Explore the repo",
      live: true,
    })
    expect(
      extractAgentSessionRequest(
        part({
          meta: { antigravitySubagent: { childSessionId: "anti-1" } },
        })
      )
    ).toMatchObject({ sessionId: "anti-1", agentType: "antigravity" })
  })

  it("does not invent a session id when the part carries none", () => {
    expect(extractAgentSessionRequest(part())).toBeNull()
  })

  it("only takes a single-instance codex collab thread with a UUID id", () => {
    const collab = (agents: Record<string, { status: string }>) =>
      part({
        toolName: "collab_agent",
        input: JSON.stringify({
          prompt: "Build it",
          senderThreadId: UUID,
          receiverThreadIds: Object.keys(agents),
          agentsStates: agents,
        }),
      })
    expect(
      extractAgentSessionRequest(collab({ [UUID]: { status: "running" } }))
    ).toMatchObject({
      kind: "agentSession",
      sessionId: UUID,
      agentType: "codex",
      description: "Build it",
      live: true,
    })
    expect(
      extractAgentSessionRequest(
        collab({
          [UUID]: { status: "running" },
          "019f07aa-f57b-7c61-9a86-c93236cee0dd": { status: "running" },
        })
      )
    ).toBeNull()
    expect(
      extractAgentSessionRequest(
        part({
          toolName: "collab_agent",
          input: JSON.stringify({
            agentsStates: { pnpm_build: { status: "completed" } },
          }),
        })
      )
    ).toBeNull()
  })
})

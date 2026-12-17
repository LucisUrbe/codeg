import type { AgentSessionRequest } from "@/components/message/session-viewer-host-context"
import type {
  AdaptedContentPart,
  AdaptedToolCallPart,
} from "@/lib/adapters/ai-elements-adapter"
import { extractJsonField, tryParseJson } from "@/lib/activity/json"
import {
  isAsyncLaunchAckText,
  parseBackgroundTaskMarker,
} from "@/lib/background-agent"
import {
  COLLAB_AGENT_TOOL_NAME,
  isCodexThreadId,
  parseCollabToolInput,
} from "@/lib/collab-tool"
import { normalizeToolName } from "@/lib/tool-call-normalization"
import type { AgentType } from "@/lib/types"

function asText(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null
}

function numericContextUsagePct(
  meta: Record<string, unknown> | null | undefined
): number | null {
  const progress = meta?.grokSubagentProgress
  if (!progress || typeof progress !== "object" || Array.isArray(progress)) {
    return null
  }
  const raw = (progress as Record<string, unknown>).contextUsagePct
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null
  return Math.max(0, Math.min(100, raw))
}

/**
 * The child's own session, when the sub-agent ran as a standalone session on
 * disk (Grok `spawn_subagent`, Antigravity `invoke_subagent`, Codex's native
 * launch). Shared by the activity card (`useAgentCallModel`) and the Session
 * Details sub-agent collection so the two never disagree on what counts as a
 * verified session id.
 */
export function parseChildSessionId(
  meta: Record<string, unknown> | null | undefined,
  statsChildSessionId: string | null | undefined,
  codexSubagentId: string | null
): { sessionId: string; agentType: AgentType } | null {
  const childOf = (key: string): string | null => {
    const raw = meta?.[key]
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    const id = (raw as Record<string, unknown>).childSessionId
    return typeof id === "string" && id.length > 0 ? id : null
  }
  const antigravity = childOf("antigravitySubagent")
  if (antigravity) return { sessionId: antigravity, agentType: "antigravity" }
  const grok = childOf("grokSubagentSession")
  if (grok) return { sessionId: grok, agentType: "grok" }
  if (statsChildSessionId && statsChildSessionId.length > 0) {
    return { sessionId: statsChildSessionId, agentType: "grok" }
  }
  return codexSubagentId
    ? { sessionId: codexSubagentId, agentType: "codex" }
    : null
}

function isUnsettledPartState(part: AdaptedToolCallPart): boolean {
  return part.state === "input-streaming" || part.state === "input-available"
}

/**
 * Extract a verified standalone native sub-agent session from one adapted tool
 * call. Only returns a request when the tool payload names a real native
 * session id (or a single codex collab thread UUID); never synthesizes one.
 */
export function extractAgentSessionRequest(
  part: AdaptedToolCallPart
): AgentSessionRequest | null {
  const name = normalizeToolName(part.toolName)
  if (name === COLLAB_AGENT_TOOL_NAME) {
    const info = parseCollabToolInput(part.input)
    if (!info || info.agents.length !== 1) return null
    const threadId = info.agents[0]!.threadId
    if (!isCodexThreadId(threadId)) return null
    const model = asText(info.model)
    return {
      kind: "agentSession",
      sessionId: threadId,
      agentType: "codex",
      subagentType: null,
      description: info.prompt?.trim() || null,
      ...(model ? { model } : {}),
      live: isUnsettledPartState(part),
    }
  }

  const parsed = part.input ? tryParseJson(part.input) : null
  const subagentType =
    asText(parsed?.subagent_type) ??
    asText(parsed?.agent_type) ??
    asText(parsed?.subagentType) ??
    asText((parsed?.subagentType as { case?: unknown } | undefined)?.case) ??
    (part.input ? extractJsonField(part.input, "subagent_type") : null) ??
    (part.input ? extractJsonField(part.input, "agent_type") : null)
  const description =
    asText(parsed?.description) ??
    (part.input ? extractJsonField(part.input, "description") : null)
  const isCodexSubagent = parsed?.__codegCodexSubagentLaunch === true
  const agentId =
    asText(parsed?.agent_id) ??
    (part.input ? extractJsonField(part.input, "agent_id") : null)
  const childSession = parseChildSessionId(
    part.meta,
    part.agentStats?.child_session_id,
    isCodexSubagent ? agentId : null
  )
  if (!childSession) return null
  const background = parseBackgroundTaskMarker(part.output)
  const live =
    isUnsettledPartState(part) ||
    (background !== null && background.status == null) ||
    (childSession.agentType === "grok" &&
      part.meta?.grokSubagentProgress != null) ||
    (isCodexSubagent && isAsyncLaunchAckText(part.output))
  // A Claude Code fork ignores `model` (it inherits the parent's), so that
  // argument must not be presented as the child's verified model.
  const isClaudeFork =
    (asText(parsed?.subagent_type) ??
      (part.input ? extractJsonField(part.input, "subagent_type") : null)) ===
    "fork"
  const model = isClaudeFork
    ? null
    : (asText(parsed?.model) ??
      (part.input ? extractJsonField(part.input, "model") : null))
  const contextUsagePct = numericContextUsagePct(part.meta)
  return {
    kind: "agentSession",
    sessionId: childSession.sessionId,
    agentType: childSession.agentType,
    subagentType,
    description,
    ...(model ? { model } : {}),
    ...(contextUsagePct != null ? { contextUsagePct } : {}),
    live,
  }
}

/** Verified native sub-agent sessions in a turn's adapted parts (recursing
 *  into goal runs, like the delegation collector). */
export function extractAgentSessionRequests(
  parts: AdaptedContentPart[]
): AgentSessionRequest[] {
  const out: AgentSessionRequest[] = []
  const visit = (list: AdaptedContentPart[]) => {
    for (const part of list) {
      if (part.type === "tool-call") {
        const request = extractAgentSessionRequest(part)
        if (request) out.push(request)
      } else if (part.type === "goal-run") {
        visit(part.items)
      }
    }
  }
  visit(parts)
  return out
}

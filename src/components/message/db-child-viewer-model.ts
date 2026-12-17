"use client"

import { useMemo } from "react"

import { useOptionalDelegation } from "@/contexts/delegation-context"
import type { DelegationIdentity } from "@/hooks/use-delegation-card-model"
import type { AgentType } from "@/lib/types"

export interface DbChildViewerInput {
  conversationId: number
  parentToolUseId?: string | null
  agentType: AgentType
  assistantId?: number | null
  assistantName?: string | null
  botUid?: string | null
}

/**
 * Resolve a persisted DB child's live delegation binding without ever
 * attaching or resuming anything: the binding is only read from
 * `DelegationProvider` when the parent already owns an active delegation.
 * Otherwise the caller renders the persisted transcript with
 * `connectionId = null`.
 */
export function useDbChildViewerModel(input: DbChildViewerInput) {
  const delegation = useOptionalDelegation()
  const {
    conversationId,
    parentToolUseId,
    agentType,
    assistantId,
    assistantName,
    botUid,
  } = input

  const binding = useMemo(() => {
    if (!delegation) return undefined
    if (parentToolUseId) {
      const direct = delegation.findByParentToolUseId(parentToolUseId)
      if (direct?.childConversationId === conversationId) return direct
    }
    return delegation.findByChildConversationId(conversationId)
  }, [delegation, parentToolUseId, conversationId])

  const identity = useMemo<DelegationIdentity>(
    () => ({
      agentType: binding?.agentType ?? agentType,
      assistantId: binding?.assistantId ?? assistantId ?? null,
      assistantName: binding?.assistantName ?? assistantName ?? null,
      botUid: binding?.botUid ?? botUid ?? null,
    }),
    [
      binding?.agentType,
      binding?.assistantId,
      binding?.assistantName,
      binding?.botUid,
      agentType,
      assistantId,
      assistantName,
      botUid,
    ]
  )

  return {
    binding,
    identity,
    childConnectionId: binding?.childConnectionId ?? null,
    kickoffTask: binding?.task ?? null,
  }
}

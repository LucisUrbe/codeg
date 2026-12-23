import { describeAgentOptions, getDelegationSettings } from "@/lib/api"
import {
  buildOptionRows,
  findModelRow,
  optionValueLabel,
  rowOffers,
  type OptionRow,
} from "@/components/settings/agent-options-editor"
import type {
  AgentDelegationDefaults,
  AgentOptionsSnapshot,
  AgentType,
} from "@/lib/types"
import type { DelegationOverrides } from "./types"

const MAX_QUERY_BYTES = 2048
const MAX_CONFIG_ENTRIES = 32
const MAX_KV_BYTES = 256
const SUMMARY_SEPARATOR = " · "

const SNAPSHOT_TTL_MS = 30_000
const MAX_CACHED_SNAPSHOTS = 32

interface CachedSnapshot {
  snapshot: AgentOptionsSnapshot
  ts: number
}

const snapshotCache = new Map<string, CachedSnapshot>()

function snapshotCacheKey(
  agent: AgentType,
  workingDir: string | null,
  model: string | null
): string {
  return JSON.stringify([agent, workingDir ?? "", model ?? ""])
}

export function readDelegationProbeCache(
  agent: AgentType,
  workingDir: string | null,
  model: string | null
): AgentOptionsSnapshot | null {
  const key = snapshotCacheKey(agent, workingDir, model)
  const entry = snapshotCache.get(key)
  if (!entry) return null
  if (Date.now() - entry.ts > SNAPSHOT_TTL_MS) {
    snapshotCache.delete(key)
    return null
  }
  snapshotCache.delete(key)
  snapshotCache.set(key, entry)
  return entry.snapshot
}

export function writeDelegationProbeCache(
  agent: AgentType,
  workingDir: string | null,
  model: string | null,
  snapshot: AgentOptionsSnapshot
): void {
  const key = snapshotCacheKey(agent, workingDir, model)
  snapshotCache.delete(key)
  snapshotCache.set(key, { snapshot, ts: Date.now() })
  const now = Date.now()
  for (const [k, v] of snapshotCache) {
    if (now - v.ts > SNAPSHOT_TTL_MS) snapshotCache.delete(k)
  }
  if (snapshotCache.size > MAX_CACHED_SNAPSHOTS) {
    const oldest = snapshotCache.keys().next()
    if (!oldest.done) snapshotCache.delete(oldest.value)
  }
}

export function clearDelegationProbeCache(): void {
  snapshotCache.clear()
}

export async function probeDelegationAgentOptions(
  agent: AgentType,
  workingDir: string | null,
  model: string | null,
  force = false
): Promise<AgentOptionsSnapshot> {
  if (!force) {
    const cached = readDelegationProbeCache(agent, workingDir, model)
    if (cached) return cached
  }
  const fresh = await describeAgentOptions(
    agent,
    workingDir,
    model ? { model } : null
  )
  writeDelegationProbeCache(agent, workingDir, model, fresh)
  return fresh
}

export async function loadDelegationAgentDefaults(): Promise<
  Partial<Record<AgentType, AgentDelegationDefaults>>
> {
  try {
    const settings = await getDelegationSettings()
    return settings.agent_defaults ?? {}
  } catch {
    return {}
  }
}

function validKv(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_KV_BYTES) return null
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return null
  }
  return trimmed
}

export function normalizeDelegationOverrides(
  raw: DelegationOverrides | null | undefined
): DelegationOverrides | null {
  if (!raw) return null
  const modeId = raw.modeId ? validKv(raw.modeId) : null
  const configValues: Record<string, string> = {}
  const keys = Object.keys(raw.configValues ?? {}).sort()
  let count = 0
  for (const key of keys) {
    if (count >= MAX_CONFIG_ENTRIES) break
    const cleanKey = validKv(key)
    const rawVal = raw.configValues?.[key]
    const cleanVal = typeof rawVal === "string" ? validKv(rawVal) : null
    if (!cleanKey || !cleanVal) continue
    configValues[cleanKey] = cleanVal
    count += 1
  }
  if (!modeId && count === 0) return null
  return {
    ...(modeId ? { modeId } : {}),
    ...(count > 0 ? { configValues } : {}),
  }
}

/**
 * Build a deterministic `codeg://agent/<type>` URI, encoding any per-mention
 * mode / ACP config overrides as sorted query parameters (`mode` first, then
 * `cfg.<id>` sorted lexicographically).
 */
export function buildAgentReferenceUri(
  agentType: AgentType,
  overrides?: DelegationOverrides | null
): string {
  const base = `codeg://agent/${agentType}`
  const normalized = normalizeDelegationOverrides(overrides)
  if (!normalized) return base

  const params: string[] = []
  if (normalized.modeId) {
    params.push(`mode=${encodeURIComponent(normalized.modeId)}`)
  }
  const configKeys = Object.keys(normalized.configValues ?? {}).sort()
  for (const key of configKeys) {
    const value = normalized.configValues?.[key]
    if (!value) continue
    params.push(`cfg.${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
  }
  if (params.length === 0) return base
  const query = params.join("&")
  if (query.length > MAX_QUERY_BYTES) return base
  return `${base}?${query}`
}

export interface ParsedAgentReferenceUri {
  agentType: AgentType
  overrides: DelegationOverrides | null
}

const AGENT_URI_PATTERN = /^codeg:\/\/agent\/([^?\s#]+)(?:\?([^\s#]+))?$/i

/** Parse `codeg://agent/<type>[?mode=...&cfg.<id>=...]` back into agent type + overrides. */
export function parseAgentReferenceUri(
  uri: string
): ParsedAgentReferenceUri | null {
  const match = uri.match(AGENT_URI_PATTERN)
  if (!match) return null
  const agentType = match[1] as AgentType
  const rawQuery = match[2]
  if (!rawQuery || rawQuery.length > MAX_QUERY_BYTES) {
    return { agentType, overrides: null }
  }

  let modeId: string | null = null
  const configValues: Record<string, string> = {}
  let count = 0
  for (const pair of rawQuery.split("&")) {
    if (!pair) continue
    const eq = pair.indexOf("=")
    if (eq <= 0) continue
    let key: string
    let val: string
    try {
      key = decodeURIComponent(pair.slice(0, eq).replace(/\+/g, " "))
      val = decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, " "))
    } catch {
      continue
    }
    const cleanVal = validKv(val)
    if (!cleanVal) continue
    const trimmedKey = key.trim()
    if (trimmedKey === "mode") {
      modeId = cleanVal
    } else if (trimmedKey.startsWith("cfg.")) {
      const cfgKey = validKv(trimmedKey.slice(4))
      if (cfgKey && (cfgKey in configValues || count < MAX_CONFIG_ENTRIES)) {
        if (!(cfgKey in configValues)) count += 1
        configValues[cfgKey] = cleanVal
      }
    }
  }

  return {
    agentType,
    overrides: normalizeDelegationOverrides({ modeId, configValues }),
  }
}

/** Combine agent display name and optional config summary segments for the link label. */
export function buildAgentDelegationLabel(
  agentName: string,
  summaryParts: readonly string[]
): string {
  const cleanSummary = summaryParts.map((s) => s.trim()).filter(Boolean)
  if (cleanSummary.length === 0) return agentName
  return `${agentName}${SUMMARY_SEPARATOR}${cleanSummary.join(SUMMARY_SEPARATOR)}`
}

/** Split a serialized `@Agent · Model · Effort · Mode` label into base name + summary chips. */
export function splitAgentDelegationLabel(
  rawLabel: string,
  fallbackName: string
): { name: string; summary: string[] } {
  const stripped = (rawLabel || fallbackName).replace(/^@/, "").trim()
  if (!stripped) return { name: fallbackName, summary: [] }
  const parts = stripped
    .split(SUMMARY_SEPARATOR)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length <= 1) {
    return { name: parts[0] ?? fallbackName, summary: [] }
  }
  return { name: parts[0]!, summary: parts.slice(1) }
}

export interface DelegationSelectionDraft {
  modeId: string | null
  configValues: Record<string, string>
}

/**
 * Resolve the initial draft selection when opening or switching to an agent:
 * 1. Existing chip overrides (when editing an existing chip of the same agent)
 * 2. Saved global `DelegationSettings.agent_defaults[agent]`
 * 3. The agent's probed current/default values from `snapshot`
 */
export function resolveInitialDelegationSelection(
  rows: readonly OptionRow[],
  agentDefaults?: AgentDelegationDefaults | null,
  existingOverrides?: DelegationOverrides | null
): DelegationSelectionDraft {
  let modeId: string | null = null
  const configValues: Record<string, string> = {}

  for (const row of rows) {
    if (row.kind === "mode") {
      const preferred =
        existingOverrides?.modeId ?? agentDefaults?.mode_id ?? row.currentId
      modeId = rowOffers(row, preferred) ? preferred : row.currentId
      continue
    }
    if (row.kind === "boolean") {
      const fallback = row.option.kind.current_value ? "true" : "false"
      const preferred =
        existingOverrides?.configValues?.[row.id] ??
        agentDefaults?.config_values?.[row.id] ??
        fallback
      configValues[row.id] = rowOffers(row, preferred) ? preferred : fallback
      continue
    }
    const fallback = row.option.kind.current_value
    const preferred =
      existingOverrides?.configValues?.[row.id] ??
      agentDefaults?.config_values?.[row.id] ??
      fallback
    configValues[row.id] = rowOffers(row, preferred) ? preferred : fallback
  }

  return { modeId, configValues }
}

/**
 * Reconcile an in-progress draft against freshly probed rows (e.g. after the
 * user switches models and the agent returns a new effort list for that model).
 * Keeps every still-valid user pick and falls back to the new row's default
 * only when a previously selected value is no longer offered.
 */
export function reconcileDelegationSelection(
  rows: readonly OptionRow[],
  draft: DelegationSelectionDraft,
  agentDefaults?: AgentDelegationDefaults | null
): DelegationSelectionDraft {
  return resolveInitialDelegationSelection(rows, agentDefaults, {
    modeId: draft.modeId,
    configValues: draft.configValues,
  })
}

/**
 * Derive compact human-readable summary segments (Model · Effort · Mode · …)
 * for the inline chip and picker footer.
 */
export function deriveDelegationSummary(
  rows: readonly OptionRow[],
  selection: DelegationSelectionDraft,
  booleanLabels: { on: string; off: string }
): string[] {
  const parts: string[] = []
  const modelRow = findModelRow(rows)
  const orderedRows: OptionRow[] = []
  if (modelRow) orderedRows.push(modelRow)
  for (const row of rows) {
    if (row !== modelRow) orderedRows.push(row)
  }

  for (const row of orderedRows) {
    if (row.kind === "mode") {
      const val = selection.modeId ?? row.currentId
      const label = optionValueLabel(row, val, booleanLabels)
      if (label) parts.push(label)
      continue
    }
    if (row.kind === "boolean") {
      const val =
        selection.configValues[row.id] ??
        (row.option.kind.current_value ? "true" : "false")
      // Only include boolean toggles when switched ON so default-off switches
      // don't clutter the chip.
      if (val === "true") {
        parts.push(row.option.name)
      }
      continue
    }
    const val = selection.configValues[row.id] ?? row.option.kind.current_value
    if (!val) continue
    const label = optionValueLabel(row, val, booleanLabels)
    if (label) parts.push(label)
  }

  return parts
}

export { buildOptionRows }

"use client"

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  CircleAlert,
  RotateCw,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { ModelOptionList } from "@/components/chat/model-option-list"
import { SettingsAgentRail } from "@/components/chat/settings-agent-rail"
import {
  findModelRow,
  MODE_ROW_ID,
  optionValueLabel,
  rowName,
  useOptionRows,
  type OptionRow,
} from "@/components/settings/agent-options-editor"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { useRovingFocus } from "@/hooks/use-roving-focus"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import { isImeCompositionKey } from "@/lib/ime-composition"
import { flattenModelGroups } from "@/lib/model-config-groups"
import type {
  AgentDelegationDefaults,
  AgentOptionsSnapshot,
  AgentType,
} from "@/lib/types"
import { cn } from "@/lib/utils"

import {
  buildAgentDelegationLabel,
  buildAgentReferenceUri,
  deriveDelegationSummary,
  loadDelegationAgentDefaults,
  normalizeDelegationOverrides,
  probeDelegationAgentOptions,
  reconcileDelegationSelection,
  resolveInitialDelegationSelection,
  type DelegationSelectionDraft,
} from "./agent-delegation-config"
import { placeAnchoredPopup, readViewport } from "./suggestion/popup-position"
import type { DelegationOverrides, ReferenceAttrs } from "./types"

const PROBE_DEBOUNCE_MS = 180
const SEARCHABLE_THRESHOLD = 7
const FLYOUT_MARGIN_PX = 8
const FLYOUT_GAP_PX = 4

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect

export interface AgentDelegationPickerProps {
  /** Initial CLI agent selected (from `@` list or existing chip). */
  initialAgentType: AgentType
  /** Existing overrides when editing an already-inserted chip. */
  initialOverrides?: DelegationOverrides | null
  /** True when editing an existing inline chip (footer reads "Update"). */
  editing?: boolean
  /** Workspace directory forwarded to `describeAgentOptions`. */
  workingDir?: string | null
  /** Composer container the panel anchors above. */
  anchorRef?: RefObject<HTMLElement | null>
  /** Optional "back to `@` list" handler (present when opened from `@`). */
  onBackToMention?: () => void
  /** Called only when the user explicitly confirms the delegation config. */
  onConfirm: (reference: ReferenceAttrs) => void
  /** Called on Cancel / Escape / outside click — no chip is inserted. */
  onCancel: () => void
}

type SelectOrModeRow = Extract<OptionRow, { kind: "select" | "mode" }>

function optionCountOf(row: SelectOrModeRow): number {
  if (row.kind === "mode") return row.modes.length
  return row.groups.reduce((sum, g) => sum + g.options.length, 0)
}

function groupsOf(row: SelectOrModeRow) {
  if (row.kind === "select") return row.groups
  return [
    {
      key: MODE_ROW_ID,
      name: null,
      options: row.modes.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description ?? null,
      })),
    },
  ]
}

export function AgentDelegationPicker({
  initialAgentType,
  initialOverrides = null,
  editing = false,
  workingDir = null,
  anchorRef,
  onBackToMention,
  onConfirm,
  onCancel,
}: AgentDelegationPickerProps) {
  const t = useTranslations("Folder.chat.mentionDelegation")
  const tInput = useTranslations("Folder.chat.messageInput")
  const tSettings = useTranslations("AcpAgentSettings.multiAgent")
  const { agents } = useAcpAgents()

  const [selectedAgent, setSelectedAgent] =
    useState<AgentType>(initialAgentType)
  const [agentDefaultsMap, setAgentDefaultsMap] = useState<
    Partial<Record<AgentType, AgentDelegationDefaults>>
  >({})
  const [defaultsLoaded, setDefaultsLoaded] = useState(false)

  // Latest probed snapshot, tagged with the (agent, model) it answers for.
  const [loaded, setLoaded] = useState<{
    agent: AgentType
    model: string | null
    snapshot: AgentOptionsSnapshot
  } | null>(null)
  const [probe, setProbe] = useState<{
    agent: AgentType
    model: string | null
    loading: boolean
    error: string | null
  }>({
    agent: initialAgentType,
    model: initialOverrides?.configValues?.model ?? null,
    loading: true,
    error: null,
  })
  // Per-agent draft choices kept while the picker is open so switching back and
  // forth on the left rail preserves edits.
  const [draftByAgent, setDraftByAgent] = useState<
    Partial<Record<AgentType, DelegationSelectionDraft>>
  >(() =>
    initialOverrides
      ? {
          [initialAgentType]: {
            modeId: initialOverrides.modeId ?? null,
            configValues: { ...(initialOverrides.configValues ?? {}) },
          },
        }
      : {}
  )
  // Which non-model row's side flyout is currently open (single-layer, WKWebView safe).
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)
  const [expandedByKeyboard, setExpandedByKeyboard] = useState(false)
  const [pos, setPos] = useState<{
    left: number
    top: number
    placement: "above" | "below"
  } | null>(null)

  const containerRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const reqIdRef = useRef(0)
  const defaultsRef = useRef(agentDefaultsMap)
  useEffect(() => {
    defaultsRef.current = agentDefaultsMap
  }, [agentDefaultsMap])

  // Load saved global delegation defaults once so initial values pre-fill from them.
  useEffect(() => {
    let active = true
    void loadDelegationAgentDefaults().then((defaults) => {
      if (!active) return
      setAgentDefaultsMap(defaults)
      setDefaultsLoaded(true)
    })
    return () => {
      active = false
    }
  }, [])

  const currentAgentDefaults = agentDefaultsMap[selectedAgent] ?? null
  const activeDraft = draftByAgent[selectedAgent] ?? null
  const probeModel =
    activeDraft?.configValues?.model ??
    (selectedAgent === initialAgentType
      ? (initialOverrides?.configValues?.model ?? null)
      : null) ??
    currentAgentDefaults?.config_values?.model ??
    null

  const runProbe = useCallback(
    async (agent: AgentType, model: string | null, force: boolean) => {
      const reqId = ++reqIdRef.current
      setProbe({ agent, model, loading: true, error: null })
      try {
        const snapshot = await probeDelegationAgentOptions(
          agent,
          workingDir,
          model,
          force
        )
        if (reqIdRef.current !== reqId) return
        setLoaded({ agent, model, snapshot })
        setProbe({ agent, model, loading: false, error: null })
      } catch (err) {
        if (reqIdRef.current !== reqId) return
        setProbe({
          agent,
          model,
          loading: false,
          error: toErrorMessage(err),
        })
      }
    },
    [workingDir]
  )

  useEffect(() => {
    if (!defaultsLoaded) return
    const timer = window.setTimeout(() => {
      void runProbe(selectedAgent, probeModel, false)
    }, PROBE_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [defaultsLoaded, selectedAgent, probeModel, runProbe])

  const agentLoaded = loaded && loaded.agent === selectedAgent ? loaded : null
  const rows = useOptionRows(
    agentLoaded?.agent ?? null,
    agentLoaded?.snapshot ?? null
  )
  const isProbeCurrent =
    probe.agent === selectedAgent && probe.model === probeModel
  const probing = !defaultsLoaded || (isProbeCurrent && probe.loading)
  const probeError = isProbeCurrent && !probe.loading ? probe.error : null
  const exactLoaded =
    agentLoaded !== null &&
    agentLoaded.model === probeModel &&
    !probing &&
    probeError === null

  // Reconcile the draft whenever a fresh snapshot arrives for the selected agent.
  const effectiveSelection = useMemo<DelegationSelectionDraft>(() => {
    if (!rows || rows.length === 0) {
      return (
        activeDraft ?? {
          modeId: currentAgentDefaults?.mode_id ?? null,
          configValues: { ...(currentAgentDefaults?.config_values ?? {}) },
        }
      )
    }
    if (activeDraft) {
      return reconcileDelegationSelection(
        rows,
        activeDraft,
        currentAgentDefaults
      )
    }
    return resolveInitialDelegationSelection(
      rows,
      currentAgentDefaults,
      selectedAgent === initialAgentType ? initialOverrides : null
    )
  }, [
    rows,
    activeDraft,
    currentAgentDefaults,
    selectedAgent,
    initialAgentType,
    initialOverrides,
  ])

  const modelRow = useMemo(() => (rows ? findModelRow(rows) : null), [rows])
  const otherRows = useMemo(
    () => (rows ? rows.filter((row) => row !== modelRow) : []),
    [rows, modelRow]
  )

  const booleanLabels = useMemo(
    () => ({ on: tInput("toggleOn"), off: tInput("toggleOff") }),
    [tInput]
  )
  const modeLabel = tSettings("modeLabel")

  const summaryParts = useMemo(
    () =>
      rows && rows.length > 0
        ? deriveDelegationSummary(rows, effectiveSelection, booleanLabels)
        : [],
    [rows, effectiveSelection, booleanLabels]
  )

  const selectedAgentInfo = useMemo(
    () => agents.find((a) => a.agent_type === selectedAgent) ?? null,
    [agents, selectedAgent]
  )
  const agentDisplayName =
    selectedAgentInfo?.name || getAgentLabel(selectedAgent)

  const updateRowValue = useCallback(
    (row: OptionRow, value: string) => {
      setDraftByAgent((prev) => {
        const base =
          prev[selectedAgent] ??
          (rows
            ? resolveInitialDelegationSelection(
                rows,
                defaultsRef.current[selectedAgent] ?? null,
                selectedAgent === initialAgentType ? initialOverrides : null
              )
            : { modeId: null, configValues: {} })
        if (row.kind === "mode") {
          return {
            ...prev,
            [selectedAgent]: { ...base, modeId: value },
          }
        }
        return {
          ...prev,
          [selectedAgent]: {
            ...base,
            configValues: { ...base.configValues, [row.id]: value },
          },
        }
      })
    },
    [selectedAgent, rows, initialAgentType, initialOverrides]
  )

  const buildConfirmedReference = useCallback(
    (overrideSelection?: DelegationSelectionDraft): ReferenceAttrs => {
      const sel = overrideSelection ?? effectiveSelection
      const overrides = normalizeDelegationOverrides({
        modeId: sel.modeId,
        configValues: sel.configValues,
      })
      const parts =
        rows && rows.length > 0
          ? deriveDelegationSummary(rows, sel, booleanLabels)
          : []
      const label = buildAgentDelegationLabel(agentDisplayName, parts)
      const uri = buildAgentReferenceUri(selectedAgent, overrides)
      return {
        refType: "agent",
        id: selectedAgent,
        label,
        uri,
        meta: {
          agentType: selectedAgent,
          available: selectedAgentInfo?.available ?? true,
          ...(overrides ? { delegationOverrides: overrides } : {}),
          ...(parts.length > 0 ? { delegationSummary: parts } : {}),
        },
      }
    },
    [
      effectiveSelection,
      rows,
      booleanLabels,
      agentDisplayName,
      selectedAgent,
      selectedAgentInfo?.available,
    ]
  )

  const handleConfirm = useCallback(() => {
    onConfirm(buildConfirmedReference())
  }, [onConfirm, buildConfirmedReference])

  const handleModelDoubleClick = useCallback(
    (value: string) => {
      if (!modelRow || modelRow.kind !== "select") return
      const nextSelection: DelegationSelectionDraft = {
        ...effectiveSelection,
        configValues: {
          ...effectiveSelection.configValues,
          [modelRow.id]: value,
        },
      }
      onConfirm(buildConfirmedReference(nextSelection))
    },
    [modelRow, effectiveSelection, onConfirm, buildConfirmedReference]
  )

  const expandedRow = useMemo<SelectOrModeRow | null>(() => {
    if (!expandedRowId || !rows) return null
    const found = rows.find((r) => r.id === expandedRowId)
    if (!found || found.kind === "boolean" || found === modelRow) return null
    return found
  }, [expandedRowId, rows, modelRow])

  const collapseFlyout = useCallback(() => {
    const prevId = expandedRowId
    setExpandedRowId(null)
    if (!prevId) return
    const rowEl = panelRef.current?.querySelector<HTMLElement>(
      `[data-setting-row="${CSS.escape(prevId)}"]`
    )
    rowEl?.focus({ preventScroll: true })
  }, [expandedRowId])

  // Position anchored above the composer box, clamping inside the visible viewport.
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined") return
    const reposition = () => {
      const box = containerRef.current
      if (!box) return
      const anchorEl = anchorRef?.current ?? null
      const anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : null
      const next = placeAnchoredPopup(
        anchorRect
          ? {
              left: anchorRect.left,
              top: anchorRect.top,
              bottom: anchorRect.bottom,
            }
          : null,
        { width: box.offsetWidth, height: box.offsetHeight },
        readViewport(),
        { prefer: "above", margin: 8, gap: 6 }
      )
      setPos((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.placement === next.placement
          ? prev
          : next
      )
    }
    reposition()
    window.addEventListener("resize", reposition)
    window.addEventListener("scroll", reposition, true)
    const vv = window.visualViewport
    vv?.addEventListener("resize", reposition)
    vv?.addEventListener("scroll", reposition)
    return () => {
      window.removeEventListener("resize", reposition)
      window.removeEventListener("scroll", reposition, true)
      vv?.removeEventListener("resize", reposition)
      vv?.removeEventListener("scroll", reposition)
    }
  }, [anchorRef, selectedAgent, probing, probeError, rows?.length])

  // Focus container on mount so Escape / Enter work right away without stealing IME.
  useEffect(() => {
    containerRef.current?.focus({ preventScroll: true })
  }, [])

  // Dismiss on pointerdown outside the popover (and its child flyout).
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (containerRef.current?.contains(target)) return
      onCancel()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    return () =>
      document.removeEventListener("pointerdown", onPointerDown, true)
  }, [onCancel])

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (isImeCompositionKey(event.nativeEvent)) return
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        if (expandedRow) {
          collapseFlyout()
        } else {
          onCancel()
        }
        return
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        event.stopPropagation()
        handleConfirm()
        return
      }
      if (
        event.key === "Enter" &&
        !expandedRow &&
        !(event.target instanceof HTMLInputElement) &&
        !(
          event.target instanceof HTMLButtonElement &&
          event.target.dataset.settingRow
        )
      ) {
        // Plain Enter on the popover itself confirms; clicking individual buttons
        // lets button click run unless it's the panel surface.
        if (event.target === containerRef.current) {
          event.preventDefault()
          event.stopPropagation()
          handleConfirm()
        }
      }
    },
    [expandedRow, collapseFlyout, onCancel, handleConfirm]
  )

  const handleSwitchAgent = useCallback((next: AgentType) => {
    setExpandedRowId(null)
    setSelectedAgent(next)
  }, [])

  const confirmDisabled = probing && !agentLoaded && !probeError

  const content = (
    <div
      ref={containerRef}
      role="dialog"
      aria-label={t("title")}
      data-slot="agent-delegation-picker"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      style={{
        position: "fixed",
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        visibility: pos ? "visible" : "hidden",
      }}
      className="z-50 flex max-h-[min(28rem,calc(100dvh-2rem))] w-[22rem] max-w-[calc(100vw-1rem)] flex-col rounded-xl bg-popover text-popover-foreground shadow-xl ring-1 ring-foreground/10 outline-none"
    >
      <div
        className="flex min-h-0 flex-1 overflow-hidden rounded-t-[inherit]"
        onPointerDownCapture={(event) => {
          if (!expandedRowId) return
          const target = event.target
          if (
            target instanceof Element &&
            (target.closest("[data-setting-row]") ||
              target.closest('[data-slot="delegation-options-flyout"]'))
          ) {
            return
          }
          setExpandedRowId(null)
        }}
      >
        <div className="flex shrink-0 flex-col border-e">
          {onBackToMention ? (
            <div className="flex justify-center border-b p-1.5">
              <button
                type="button"
                aria-label={t("backToMention")}
                title={t("backToMention")}
                onClick={onBackToMention}
                className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring outline-none"
              >
                <ArrowLeft className="size-4" />
              </button>
            </div>
          ) : null}
          <div className="relative flex min-h-0 flex-1">
            <SettingsAgentRail
              agentType={selectedAgent}
              locked={false}
              onSelect={handleSwitchAgent}
            />
          </div>
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">
                {agentDisplayName}
              </div>
              <div className="truncate text-2xs text-muted-foreground">
                {t("subtitle")}
              </div>
            </div>
            <button
              type="button"
              aria-label={t("refreshOptions")}
              title={t("refreshOptions")}
              disabled={probing}
              onClick={() => void runProbe(selectedAgent, probeModel, true)}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
            >
              <RotateCw className={cn("size-3.5", probing && "animate-spin")} />
            </button>
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div
              key={selectedAgent}
              ref={panelRef}
              className="flex flex-col gap-0.5 p-1.5"
            >
              {probeError ? (
                <div
                  role="alert"
                  className="mb-1 flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive"
                >
                  <div className="flex items-start gap-1.5">
                    <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                    <p className="min-w-0 flex-1 break-words">{probeError}</p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void runProbe(selectedAgent, probeModel, true)
                      }
                    >
                      {t("retryProbe")}
                    </Button>
                  </div>
                </div>
              ) : null}

              {probing && !rows ? (
                <div
                  role="status"
                  aria-label={t("loadingOptions")}
                  className="flex flex-col gap-2.5 px-2 py-2"
                >
                  {["w-1/2", "w-3/4", "w-2/3", "w-1/2"].map((width, idx) => (
                    <Skeleton
                      key={idx}
                      className={cn("h-3.5 rounded-sm bg-foreground/10", width)}
                    />
                  ))}
                </div>
              ) : null}

              {rows && rows.length === 0 && !probing && !probeError ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">
                  {t("noConfigurableOptions")}
                </p>
              ) : null}

              {modelRow && modelRow.kind === "select" ? (
                <DelegationModelSection
                  row={modelRow}
                  currentValue={
                    effectiveSelection.configValues[modelRow.id] ??
                    modelRow.option.kind.current_value
                  }
                  onSelect={(val) => updateRowValue(modelRow, val)}
                  onDoubleClickOption={handleModelDoubleClick}
                />
              ) : null}

              {modelRow && otherRows.length > 0 ? (
                <div
                  aria-hidden
                  className="mx-2 my-1 h-px shrink-0 bg-border"
                />
              ) : null}

              {otherRows.map((row) => {
                if (row.kind === "boolean") {
                  const checked =
                    (effectiveSelection.configValues[row.id] ??
                      (row.option.kind.current_value ? "true" : "false")) ===
                    "true"
                  return (
                    <DelegationBooleanRow
                      key={row.id}
                      title={row.option.name}
                      description={row.option.description ?? null}
                      checked={checked}
                      disabled={!exactLoaded}
                      onCheckedChange={(next) =>
                        updateRowValue(row, next ? "true" : "false")
                      }
                    />
                  )
                }
                const currentVal =
                  row.kind === "mode"
                    ? (effectiveSelection.modeId ?? row.currentId)
                    : (effectiveSelection.configValues[row.id] ??
                      row.option.kind.current_value)
                const currentLabel =
                  optionValueLabel(row, currentVal, booleanLabels) ?? currentVal
                const title = rowName(row, modeLabel)
                const expanded = expandedRowId === row.id
                return (
                  <button
                    key={row.id}
                    type="button"
                    data-setting-row={row.id}
                    aria-label={`${title}, ${currentLabel}`}
                    aria-expanded={expanded}
                    disabled={
                      !exactLoaded || (row.kind === "select" && row.empty)
                    }
                    onClick={(event) => {
                      setExpandedByKeyboard(event.detail === 0)
                      setExpandedRowId((cur) =>
                        cur === row.id ? null : row.id
                      )
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowRight" && !expanded) {
                        event.preventDefault()
                        setExpandedByKeyboard(true)
                        setExpandedRowId(row.id)
                      }
                    }}
                    className="flex h-8 w-full shrink-0 items-center gap-3 rounded-lg px-2 text-start text-sm transition-colors outline-none hover:bg-muted focus-visible:bg-muted aria-expanded:bg-muted disabled:opacity-50"
                  >
                    <span className="max-w-1/2 shrink-0 truncate">{title}</span>
                    <span className="flex min-w-0 flex-1 items-center justify-end gap-1 text-muted-foreground">
                      <span className="min-w-0 truncate">{currentLabel}</span>
                      <ChevronRight className="size-4 shrink-0 rtl:rotate-180" />
                    </span>
                  </button>
                )
              })}
            </div>
          </ScrollArea>
        </div>
      </div>

      {/* Footer: preview + explicit Cancel / Confirm */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/30 px-3 py-2 rounded-b-[inherit]">
        <div
          className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
          title={buildAgentDelegationLabel(agentDisplayName, summaryParts)}
        >
          <span className="font-medium text-foreground">
            {agentDisplayName}
          </span>
          {summaryParts.length > 0 ? (
            <span> · {summaryParts.join(" · ")}</span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            size="xs"
            data-slot="delegation-confirm"
            disabled={confirmDisabled}
            onClick={handleConfirm}
          >
            {editing ? t("update") : t("confirm")}
          </Button>
        </div>
      </div>

      {expandedRow ? (
        <DelegationOptionsFlyout
          key={expandedRow.id}
          row={expandedRow}
          title={rowName(expandedRow, modeLabel)}
          currentValue={
            expandedRow.kind === "mode"
              ? (effectiveSelection.modeId ?? expandedRow.currentId)
              : (effectiveSelection.configValues[expandedRow.id] ??
                expandedRow.option.kind.current_value)
          }
          panelRef={panelRef}
          focusSearch={expandedByKeyboard}
          onPick={(val) => {
            updateRowValue(expandedRow, val)
            collapseFlyout()
          }}
        />
      ) : null}
    </div>
  )

  if (typeof document === "undefined") return null
  return createPortal(content, document.body)
}

function DelegationModelSection({
  row,
  currentValue,
  onSelect,
  onDoubleClickOption,
}: {
  row: Extract<OptionRow, { kind: "select" }>
  currentValue: string
  onSelect: (value: string) => void
  onDoubleClickOption: (value: string) => void
}) {
  const tInput = useTranslations("Folder.chat.messageInput")
  const headerId = useId()
  const searchable = optionCountOf(row) > SEARCHABLE_THRESHOLD

  return (
    <div className="flex min-h-0 shrink-0 flex-col">
      <div className="flex h-6 shrink-0 items-center px-2 text-xs font-medium text-muted-foreground">
        <span id={headerId} className="truncate">
          {row.option.name}
        </span>
      </div>
      {searchable ? (
        <ModelOptionList
          groups={row.groups}
          currentValue={currentValue}
          recommendedValue={null}
          recommendedLabel={tInput("recommendedBadge")}
          onSelect={onSelect}
          searchPlaceholder={tInput("searchModel")}
          searchAriaLabel={tInput("searchModelAria")}
          listAriaLabel={row.option.name}
          emptyLabel={tInput("noModels")}
          autoFocus={false}
          maxHeightRem={11}
        />
      ) : (
        <ScrollArea className="max-h-44 shrink-0">
          <DelegationPlainList
            groups={row.groups}
            currentValue={currentValue}
            labelId={headerId}
            onPick={onSelect}
            onDoubleClickOption={onDoubleClickOption}
          />
        </ScrollArea>
      )}
    </div>
  )
}

function DelegationPlainList({
  groups,
  currentValue,
  labelId,
  onPick,
  onDoubleClickOption,
}: {
  groups: ReturnType<typeof groupsOf>
  currentValue: string
  labelId: string
  onPick: (value: string) => void
  onDoubleClickOption?: (value: string) => void
}) {
  const rows = flattenModelGroups(groups)
  const options = rows.flatMap((r) => (r.kind === "option" ? [r] : []))
  const roving = useRovingFocus(
    options.map((r) => r.key),
    options.find((r) => r.option.value === currentValue)?.key ?? null
  )

  return (
    <div
      role="group"
      aria-labelledby={labelId}
      {...roving.groupProps}
      className="flex flex-col gap-0.5"
    >
      {rows.map((item, idx) => {
        if (item.kind === "header") {
          return (
            <div
              key={item.key}
              role="presentation"
              className={cn(
                "shrink-0 truncate px-2 pb-0.5 text-xs font-medium text-muted-foreground",
                idx === 0 ? "pt-0.5" : "mt-1 border-t pt-2"
              )}
            >
              {item.name}
            </div>
          )
        }
        const { option } = item
        const selected = option.value === currentValue
        return (
          <button
            key={item.key}
            type="button"
            aria-current={selected ? "true" : undefined}
            title={
              option.description
                ? `${option.name} — ${option.description}`
                : option.name
            }
            {...roving.itemProps(item.key)}
            onClick={() => onPick(option.value)}
            onDoubleClick={
              onDoubleClickOption
                ? () => onDoubleClickOption(option.value)
                : undefined
            }
            className={cn(
              "flex w-full shrink-0 items-start gap-2 rounded-md px-2 py-1 text-start text-sm transition-colors outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground",
              selected && "bg-accent/60"
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                <span className="min-w-0 truncate">{option.name}</span>
              </span>
              {option.description ? (
                <span className="block truncate text-xs text-muted-foreground">
                  {option.description}
                </span>
              ) : null}
            </span>
            <span className="flex size-4 shrink-0 items-center justify-center pt-0.5">
              {selected ? <Check className="size-4" /> : null}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function DelegationBooleanRow({
  title,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  title: string
  description: string | null
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <label
      htmlFor={id}
      className={cn(
        "flex shrink-0 cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted",
        disabled && "pointer-events-none opacity-50"
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-sm">{title}</span>
        {description ? (
          <span className="block text-xs leading-snug text-muted-foreground">
            {description}
          </span>
        ) : null}
      </span>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </label>
  )
}

function DelegationOptionsFlyout({
  row,
  title,
  currentValue,
  panelRef,
  focusSearch,
  onPick,
}: {
  row: SelectOrModeRow
  title: string
  currentValue: string
  panelRef: RefObject<HTMLDivElement | null>
  focusSearch: boolean
  onPick: (value: string) => void
}) {
  const tInput = useTranslations("Folder.chat.messageInput")
  const headerId = useId()
  const flyoutRef = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null)
  const groups = useMemo(() => groupsOf(row), [row])
  const searchable = optionCountOf(row) > SEARCHABLE_THRESHOLD

  useIsomorphicLayoutEffect(() => {
    const flyout = flyoutRef.current
    const content = flyout?.parentElement
    if (!flyout || !content) return
    const measure = () => {
      const box = content.getBoundingClientRect()
      const rowEl = panelRef.current?.querySelector<HTMLElement>(
        `[data-setting-row="${CSS.escape(row.id)}"]`
      )
      const anchor = rowEl?.getBoundingClientRect() ?? box
      const width = flyout.offsetWidth
      const height = flyout.offsetHeight
      const minLeft = FLYOUT_MARGIN_PX
      const maxRight = window.innerWidth - FLYOUT_MARGIN_PX
      const minTop = FLYOUT_MARGIN_PX
      const maxBottom = window.innerHeight - FLYOUT_MARGIN_PX
      const roomRight = maxRight - box.right - FLYOUT_GAP_PX
      const roomLeft = box.left - FLYOUT_GAP_PX - minLeft
      let x: number
      let y: number
      if (roomRight >= width) {
        x = box.width + FLYOUT_GAP_PX
        y = anchor.top - box.top - 6
      } else if (roomLeft >= width) {
        x = -FLYOUT_GAP_PX - width
        y = anchor.top - box.top - 6
      } else {
        x = Math.min(
          Math.max(box.width - width, minLeft - box.left),
          maxRight - box.left - width
        )
        y = anchor.top - box.top
      }
      const bottom = box.top + y + height - maxBottom
      if (bottom > 0) y -= bottom
      if (box.top + y < minTop) y = minTop - box.top
      setPlace((prev) =>
        prev && prev.left === x && prev.top === y ? prev : { left: x, top: y }
      )
    }
    measure()
    window.addEventListener("resize", measure)
    const ro =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure)
    ro?.observe(content)
    ro?.observe(flyout)
    return () => {
      window.removeEventListener("resize", measure)
      ro?.disconnect()
    }
  }, [panelRef, row.id])

  return (
    <div
      ref={flyoutRef}
      data-slot="delegation-options-flyout"
      style={place ?? undefined}
      className={cn(
        "absolute z-10 flex max-h-[calc(100dvh-2rem)] w-60 max-w-[calc(100vw-1rem)] flex-col rounded-xl bg-popover p-1.5 text-popover-foreground shadow-xl ring-1 ring-foreground/10",
        place ? null : "invisible top-0 start-0"
      )}
    >
      <div className="flex h-6 shrink-0 items-center px-2 text-xs font-medium text-muted-foreground">
        <span id={headerId} className="truncate">
          {title}
        </span>
      </div>
      {searchable ? (
        <ModelOptionList
          groups={groups}
          currentValue={currentValue}
          recommendedLabel={tInput("recommendedBadge")}
          onSelect={onPick}
          searchPlaceholder={tInput("searchOptions")}
          searchAriaLabel={tInput("searchOptionsAria")}
          listAriaLabel={title}
          emptyLabel={tInput("noOptions")}
          autoFocus={focusSearch}
          maxHeightRem={13}
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <DelegationPlainList
            groups={groups}
            currentValue={currentValue}
            labelId={headerId}
            onPick={onPick}
          />
        </ScrollArea>
      )}
    </div>
  )
}

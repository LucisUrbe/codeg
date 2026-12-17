"use client"

/**
 * Web search provider settings panel, mounted on `/settings/collaboration`
 * beside the in-conversation tools.
 *
 * Mirrors the OpenChamber search-providers layout: a three-way mode selector,
 * a responsive grid of keyless providers (Exa, Firecrawl, Parallel, TinyFish,
 * Tavily) with inline key/test drawers, and a compact self-hosted SearXNG
 * row. Mode, default-provider and enable changes write immediately; API keys
 * and the SearXNG base URL are staged in the card and saved through their own
 * Save/Clear actions so the backend's preserve-on-null / clear-on-empty key
 * semantics are explicit.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  Check,
  ChevronDown,
  Globe,
  KeyRound,
  Loader2,
  Search,
  Server,
} from "lucide-react"
import { toast } from "sonner"

import {
  SettingsError,
  SettingsSection,
} from "@/components/shared/settings-section"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  getWebSearchSettings,
  saveWebSearchSettings,
  testWebSearchProvider,
  type SaveWebSearchSettingsInput,
  type WebSearchMode,
  type WebSearchOutcome,
  type WebSearchProviderId,
  type WebSearchProviderInput,
  type WebSearchProviderView,
  type WebSearchSettingsView,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { subscribe } from "@/lib/platform"
import { WEB_SEARCH_SETTINGS_CHANGED_EVENT } from "@/lib/types"
import { cn } from "@/lib/utils"

const PROVIDER_IDS: readonly WebSearchProviderId[] = [
  "exa",
  "firecrawl",
  "parallel",
  "tinyfish",
  "tavily",
  "searxng",
]

const KEYLESS_PROVIDER_IDS: readonly WebSearchProviderId[] = [
  "exa",
  "firecrawl",
  "parallel",
  "tinyfish",
  "tavily",
]

const PROVIDER_NAMES: Record<WebSearchProviderId, string> = {
  exa: "Exa",
  firecrawl: "Firecrawl",
  parallel: "Parallel",
  tinyfish: "TinyFish",
  tavily: "Tavily",
  searxng: "SearXNG",
}

const MODES: readonly WebSearchMode[] = ["default", "any", "off"]

// Literal message keys per id — next-intl only resolves literal keys.
const MODE_LABEL_KEYS = {
  default: "mode.default",
  any: "mode.any",
  off: "mode.off",
} as const satisfies Record<WebSearchMode, string>

const MODE_DESCRIPTION_KEYS = {
  default: "mode.defaultDescription",
  any: "mode.anyDescription",
  off: "mode.offDescription",
} as const satisfies Record<WebSearchMode, string>

type ProviderTestState =
  | { status: "running" }
  | { status: "ok"; outcome: WebSearchOutcome }
  | { status: "failed"; message: string }

function defaultSettings(): WebSearchSettingsView {
  const providers = {} as Record<WebSearchProviderId, WebSearchProviderView>
  for (const id of PROVIDER_IDS) {
    providers[id] = {
      id,
      name: PROVIDER_NAMES[id],
      enabled: id !== "searxng",
      has_api_key: false,
      base_url: null,
      keyless: id !== "searxng",
      requires_base_url: id === "searxng",
    }
  }
  return { mode: "any", default_provider: "exa", providers }
}

/** Fill in any provider the backend reply omitted so a partial fixture or an
 *  older server never blanks the grid. */
function normalizeSettings(view: WebSearchSettingsView): WebSearchSettingsView {
  const base = defaultSettings()
  const providers = { ...base.providers }
  for (const id of PROVIDER_IDS) {
    const incoming = view.providers?.[id]
    if (!incoming) continue
    providers[id] = {
      ...incoming,
      id,
      name: incoming.name || PROVIDER_NAMES[id],
    }
  }
  return {
    mode: view.mode ?? base.mode,
    default_provider: view.default_provider || base.default_provider,
    providers,
  }
}

/** Every provider's input with keys omitted (preserve) and stored values
 *  carried through, optionally replacing one provider's entry. */
function providerInputs(
  settings: WebSearchSettingsView,
  override?: { id: WebSearchProviderId; input: WebSearchProviderInput }
): Partial<Record<WebSearchProviderId, WebSearchProviderInput>> {
  const providers: Partial<
    Record<WebSearchProviderId, WebSearchProviderInput>
  > = {}
  for (const id of PROVIDER_IDS) {
    const provider = settings.providers[id]
    if (!provider) continue
    providers[id] = {
      enabled: provider.enabled,
      api_key: null,
      base_url: provider.base_url ?? null,
    }
  }
  if (override) providers[override.id] = override.input
  return providers
}

function withProviderInput(
  settings: WebSearchSettingsView,
  id: WebSearchProviderId,
  patch: Partial<WebSearchProviderInput>
): Partial<Record<WebSearchProviderId, WebSearchProviderInput>> {
  const provider = settings.providers[id]
  return providerInputs(settings, {
    id,
    input: {
      enabled: provider?.enabled ?? true,
      api_key: null,
      base_url: provider?.base_url ?? null,
      ...patch,
    },
  })
}

function TestFeedback({ state }: { state?: ProviderTestState }) {
  const t = useTranslations("WebSearchSettings")
  if (!state) return null
  if (state.status === "running") {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t("provider.testing")}
      </p>
    )
  }
  if (state.status === "failed") {
    return (
      <p role="alert" className="text-xs break-words text-destructive">
        {state.message}
      </p>
    )
  }
  const results = state.outcome.results ?? []
  const first = results[0]
  return (
    <div role="status" className="space-y-0.5 text-xs text-muted-foreground">
      <p>{t("provider.testOk", { count: results.length })}</p>
      {first ? (
        <p className="truncate">{first.title?.trim() || first.url}</p>
      ) : state.outcome.note ? (
        <p className="break-words">{state.outcome.note}</p>
      ) : null}
    </div>
  )
}

export function WebSearchSettings() {
  const t = useTranslations("WebSearchSettings")
  const [settings, setSettings] =
    useState<WebSearchSettingsView>(defaultSettings)
  const settingsRef = useRef(settings)
  const remoteGenRef = useRef(0)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<WebSearchProviderId | null>(null)
  const [apiKeys, setApiKeys] = useState<
    Partial<Record<WebSearchProviderId, string>>
  >({})
  const [baseUrls, setBaseUrls] = useState<
    Partial<Record<WebSearchProviderId, string>>
  >({})
  const [tests, setTests] = useState<
    Partial<Record<WebSearchProviderId, ProviderTestState>>
  >({})

  const applySettings = useCallback((next: WebSearchSettingsView) => {
    const normalized = normalizeSettings(next)
    settingsRef.current = normalized
    setSettings(normalized)
  }, [])

  useEffect(() => {
    let cancelled = false
    const gen = remoteGenRef.current
    void (async () => {
      try {
        const loaded = await getWebSearchSettings()
        if (cancelled) return
        if (remoteGenRef.current === gen) applySettings(loaded)
        setLoadError(null)
      } catch (e) {
        if (!cancelled) setLoadError(toErrorMessage(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [applySettings])

  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | undefined
    void subscribe<WebSearchSettingsView>(
      WEB_SEARCH_SETTINGS_CHANGED_EVENT,
      (remote) => {
        remoteGenRef.current += 1
        applySettings(remote)
        setLoading(false)
      }
    )
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [applySettings])

  const persist = useCallback(
    async (
      build: (current: WebSearchSettingsView) => SaveWebSearchSettingsInput,
      announce = false
    ): Promise<WebSearchSettingsView | null> => {
      setSaving(true)
      try {
        const saved = await saveWebSearchSettings(build(settingsRef.current))
        applySettings(saved)
        if (announce) toast.success(t("saved"))
        return normalizeSettings(saved)
      } catch (e) {
        toast.error(t("saveFailed"), { description: toErrorMessage(e) })
        return null
      } finally {
        setSaving(false)
      }
    },
    [applySettings, t]
  )

  const changeMode = (next: WebSearchMode) => {
    if (next === settings.mode || loading || saving) return
    void persist((current) => ({
      mode: next,
      default_provider: current.default_provider,
      providers: providerInputs(current),
    }))
  }

  const selectDefaultProvider = (id: WebSearchProviderId) => {
    if (id === settings.default_provider || loading || saving) return
    void persist((current) => ({
      mode: current.mode,
      default_provider: id,
      providers: providerInputs(current),
    }))
  }

  const toggleProvider = (id: WebSearchProviderId, enabled: boolean) => {
    if (loading || saving) return
    void persist((current) => ({
      mode: current.mode,
      default_provider: current.default_provider,
      providers: withProviderInput(current, id, { enabled }),
    }))
  }

  const saveApiKey = async (id: WebSearchProviderId) => {
    if (loading || saving) return
    const raw = (apiKeys[id] ?? "").trim()
    const apiKey = raw.length > 0 ? raw : null
    const saved = await persist((current) => ({
      mode: current.mode,
      default_provider: current.default_provider,
      providers: withProviderInput(current, id, { api_key: apiKey }),
    }))
    if (!saved) return
    setApiKeys((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
    toast.success(t("provider.saved"))
  }

  const clearApiKey = async (id: WebSearchProviderId) => {
    if (loading || saving) return
    const saved = await persist((current) => ({
      mode: current.mode,
      default_provider: current.default_provider,
      providers: withProviderInput(current, id, { api_key: "" }),
    }))
    if (!saved) return
    setApiKeys((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
    toast.success(t("provider.saved"))
  }

  const saveBaseUrl = async (id: WebSearchProviderId) => {
    if (loading || saving) return
    const stored = settings.providers[id]?.base_url ?? ""
    const raw = (baseUrls[id] ?? stored).trim()
    const saved = await persist((current) => ({
      mode: current.mode,
      default_provider: current.default_provider,
      providers: withProviderInput(current, id, {
        base_url: raw.length > 0 ? raw : null,
      }),
    }))
    if (!saved) return
    setBaseUrls((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
    toast.success(t("provider.saved"))
  }

  const runTest = async (id: WebSearchProviderId) => {
    setTests((prev) => ({ ...prev, [id]: { status: "running" } }))
    try {
      const outcome = await testWebSearchProvider(id)
      if (outcome.ok) {
        setTests((prev) => ({ ...prev, [id]: { status: "ok", outcome } }))
      } else {
        setTests((prev) => ({
          ...prev,
          [id]: {
            status: "failed",
            message: outcome.note?.trim() || t("provider.testFailed"),
          },
        }))
      }
    } catch (e) {
      setTests((prev) => ({
        ...prev,
        [id]: { status: "failed", message: toErrorMessage(e) },
      }))
    }
  }

  const disabled = loading || saving
  const searxng = settings.providers.searxng

  return (
    <SettingsSection
      icon={Search}
      title={t("title")}
      description={t("description")}
    >
      {loadError && (
        <SettingsError>{t("loadFailed", { detail: loadError })}</SettingsError>
      )}

      <div className="space-y-3">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium">{t("mode.label")}</p>
            <div
              role="group"
              aria-label={t("mode.label")}
              className="inline-flex rounded-lg border bg-muted/40 p-0.5"
            >
              {MODES.map((mode) => {
                const active = settings.mode === mode
                return (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={active}
                    disabled={disabled}
                    onClick={() => changeMode(mode)}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
                      active
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t(MODE_LABEL_KEYS[mode])}
                  </button>
                )
              })}
            </div>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            {t(MODE_DESCRIPTION_KEYS[settings.mode])}
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {KEYLESS_PROVIDER_IDS.map((id) => {
            const provider = settings.providers[id]
            if (!provider) return null
            const isDefault = settings.default_provider === provider.id
            const isExpanded = expanded === provider.id
            const testState = tests[provider.id]
            return (
              <article
                key={provider.id}
                role="group"
                aria-label={provider.name}
                className={cn(
                  "flex flex-col rounded-xl border bg-muted/30 p-3 transition-colors",
                  settings.mode === "off" && "opacity-70"
                )}
              >
                <div className="flex items-start gap-3">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Globe className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium">
                        {provider.name}
                      </span>
                      {provider.has_api_key && (
                        <Badge
                          variant="secondary"
                          className="h-4 px-1.5 text-3xs"
                        >
                          {t("provider.keySet")}
                        </Badge>
                      )}
                      {settings.mode === "default" && isDefault && (
                        <Badge className="h-4 px-1.5 text-3xs">
                          {t("provider.defaultBadge")}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("provider.keyless")}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {settings.mode === "any" && (
                      <Switch
                        aria-label={t("provider.enable", {
                          name: provider.name,
                        })}
                        checked={provider.enabled}
                        disabled={disabled}
                        onCheckedChange={(next) =>
                          toggleProvider(provider.id, next)
                        }
                      />
                    )}
                    {settings.mode === "default" && (
                      <Button
                        type="button"
                        variant={isDefault ? "default" : "outline"}
                        size="xs"
                        aria-label={t("provider.useAsDefault", {
                          name: provider.name,
                        })}
                        aria-pressed={isDefault}
                        disabled={disabled}
                        onClick={() => selectDefaultProvider(provider.id)}
                      >
                        {isDefault ? (
                          <Check className="size-3" aria-hidden="true" />
                        ) : null}
                        {isDefault
                          ? t("provider.defaultBadge")
                          : t("provider.makeDefault")}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("provider.configure", {
                        name: provider.name,
                      })}
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpanded(isExpanded ? null : provider.id)
                      }
                    >
                      <ChevronDown
                        className={cn(
                          "transition-transform",
                          isExpanded && "rotate-180"
                        )}
                        aria-hidden="true"
                      />
                    </Button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="mt-3 space-y-3 border-t pt-3">
                    <div className="space-y-1.5">
                      <Label
                        htmlFor={`web-search-${provider.id}-api-key`}
                        className="gap-1.5 text-xs"
                      >
                        <KeyRound
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                        {t("provider.apiKeyLabel")}
                      </Label>
                      <Input
                        id={`web-search-${provider.id}-api-key`}
                        type="password"
                        autoComplete="off"
                        value={apiKeys[provider.id] ?? ""}
                        placeholder={t("provider.apiKeyPlaceholder")}
                        disabled={disabled}
                        className="h-8 text-xs"
                        onChange={(event) =>
                          setApiKeys((prev) => ({
                            ...prev,
                            [provider.id]: event.target.value,
                          }))
                        }
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        disabled={disabled}
                        onClick={() => void saveApiKey(provider.id)}
                      >
                        {t("provider.save")}
                      </Button>
                      {provider.has_api_key && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={disabled}
                          onClick={() => void clearApiKey(provider.id)}
                        >
                          {t("provider.clearKey")}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={disabled || testState?.status === "running"}
                        onClick={() => void runTest(provider.id)}
                      >
                        {testState?.status === "running" ? (
                          <>
                            <Loader2
                              className="size-3 animate-spin"
                              aria-hidden="true"
                            />
                            {t("provider.testing")}
                          </>
                        ) : (
                          t("provider.test")
                        )}
                      </Button>
                    </div>
                    <TestFeedback state={testState} />
                  </div>
                )}
              </article>
            )
          })}
        </div>

        {searxng && (
          <article
            role="group"
            aria-label={searxng.name}
            className={cn(
              "rounded-xl border bg-muted/30 p-3 transition-colors",
              settings.mode === "off" && "opacity-70"
            )}
          >
            <div className="flex items-start gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Server className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <span className="text-sm font-medium">
                  {t("searxng.title")}
                </span>
                <p className="text-xs text-muted-foreground">
                  {t("searxng.description")}
                </p>
              </div>
              <Switch
                aria-label={t("searxng.enable")}
                checked={searxng.enabled}
                disabled={disabled}
                onCheckedChange={(next) => toggleProvider("searxng", next)}
              />
            </div>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label
                  htmlFor="web-search-searxng-base-url"
                  className="gap-1.5 text-xs"
                >
                  {t("searxng.baseUrlLabel")}
                </Label>
                <Input
                  id="web-search-searxng-base-url"
                  type="url"
                  value={baseUrls.searxng ?? searxng.base_url ?? ""}
                  placeholder={t("searxng.baseUrlPlaceholder")}
                  disabled={disabled}
                  className="h-8 text-xs"
                  onChange={(event) =>
                    setBaseUrls((prev) => ({
                      ...prev,
                      searxng: event.target.value,
                    }))
                  }
                />
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  disabled={disabled}
                  onClick={() => void saveBaseUrl("searxng")}
                >
                  {t("searxng.save")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled || tests.searxng?.status === "running"}
                  onClick={() => void runTest("searxng")}
                >
                  {tests.searxng?.status === "running" ? (
                    <>
                      <Loader2
                        className="size-3 animate-spin"
                        aria-hidden="true"
                      />
                      {t("searxng.testing")}
                    </>
                  ) : (
                    t("searxng.test")
                  )}
                </Button>
              </div>
            </div>
            <div className="mt-2">
              <TestFeedback state={tests.searxng} />
            </div>
          </article>
        )}
      </div>
    </SettingsSection>
  )
}

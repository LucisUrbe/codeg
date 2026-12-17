import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  getWebSearchSettings: vi.fn(),
  saveWebSearchSettings: vi.fn(),
  testWebSearchProvider: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const handlers = new Map<string, (payload: unknown) => void>()
const unsubscribeSpy = vi.fn()
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn((event: string, handler: (p: unknown) => void) => {
    handlers.set(event, handler)
    return Promise.resolve(unsubscribeSpy)
  }),
}))

import { WebSearchSettings } from "./web-search-settings"
import enMessages from "@/i18n/messages/en.json"
import {
  getWebSearchSettings,
  saveWebSearchSettings,
  testWebSearchProvider,
  type SaveWebSearchSettingsInput,
  type WebSearchProviderId,
  type WebSearchProviderView,
  type WebSearchSettingsView,
} from "@/lib/api"
import { WEB_SEARCH_SETTINGS_CHANGED_EVENT } from "@/lib/types"

const mockGet = vi.mocked(getWebSearchSettings)
const mockSave = vi.mocked(saveWebSearchSettings)
const mockTest = vi.mocked(testWebSearchProvider)

const PROVIDER_IDS: WebSearchProviderId[] = [
  "exa",
  "firecrawl",
  "parallel",
  "tinyfish",
  "tavily",
  "searxng",
]

const PROVIDER_NAMES: Record<WebSearchProviderId, string> = {
  exa: "Exa",
  firecrawl: "Firecrawl",
  parallel: "Parallel",
  tinyfish: "TinyFish",
  tavily: "Tavily",
  searxng: "SearXNG",
}

function makeView(
  overrides: Partial<
    Pick<WebSearchSettingsView, "mode" | "default_provider">
  > = {},
  providerOverrides: Partial<
    Record<WebSearchProviderId, Partial<WebSearchProviderView>>
  > = {}
): WebSearchSettingsView {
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
      ...providerOverrides[id],
    }
  }
  return {
    mode: overrides.mode ?? "any",
    default_provider: overrides.default_provider ?? "exa",
    providers,
  }
}

function applySave(
  current: WebSearchSettingsView,
  input: SaveWebSearchSettingsInput
): WebSearchSettingsView {
  const providers = { ...current.providers }
  for (const id of PROVIDER_IDS) {
    const patch = input.providers[id]
    if (!patch) continue
    const existing = providers[id]
    const rawKey = patch.api_key
    const hasKey =
      rawKey === ""
        ? false
        : rawKey && rawKey.trim().length > 0
          ? true
          : existing.has_api_key
    providers[id] = {
      ...existing,
      enabled: patch.enabled,
      base_url: patch.base_url ?? null,
      has_api_key: hasKey,
    }
  }
  return {
    mode: input.mode,
    default_provider: input.default_provider,
    providers,
  }
}

let currentView: WebSearchSettingsView

function prime(view: WebSearchSettingsView = makeView()) {
  currentView = view
  mockGet.mockImplementation(async () => currentView)
  mockSave.mockImplementation(async (input) => {
    currentView = applySave(currentView, input)
    return currentView
  })
}

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <WebSearchSettings />
    </NextIntlClientProvider>
  )
}

async function loaded() {
  await waitFor(() => expect(mockGet).toHaveBeenCalled())
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Any provider" })).toBeEnabled()
  )
}

function providerGroup(name: string) {
  return screen.getByRole("group", { name })
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  prime()
  mockTest.mockReset()
})

describe("WebSearchSettings", () => {
  it("renders the mode selector, five keyless providers and SearXNG", async () => {
    renderPanel()
    await loaded()

    for (const label of ["Default", "Any provider", "Off"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument()
    }
    expect(
      screen.getByRole("button", { name: "Any provider" })
    ).toHaveAttribute("aria-pressed", "true")
    expect(
      screen.getByText(
        "Switches to another provider when one hits a rate limit."
      )
    ).toBeInTheDocument()

    for (const name of [
      "Exa",
      "Firecrawl",
      "Parallel",
      "TinyFish",
      "Tavily",
      "SearXNG",
    ]) {
      expect(providerGroup(name)).toBeInTheDocument()
    }
    expect(screen.getAllByText("No key required")).toHaveLength(5)
    expect(screen.getByLabelText("Enable SearXNG")).toBeInTheDocument()
    expect(
      screen.getByPlaceholderText("https://searx.example.com")
    ).toBeInTheDocument()
  })

  it("saves when switching mode", async () => {
    renderPanel()
    await loaded()

    fireEvent.click(screen.getByRole("button", { name: "Default" }))

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "default",
          default_provider: "exa",
        })
      )
    )
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Default" })).toHaveAttribute(
        "aria-pressed",
        "true"
      )
    )
  })

  it("saves when selecting the default provider", async () => {
    prime(makeView({ mode: "default", default_provider: "exa" }))
    renderPanel()
    await loaded()

    expect(
      screen.getByRole("button", { name: "Use Exa as default" })
    ).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(
      screen.getByRole("button", { name: "Use Tavily as default" })
    )

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({ default_provider: "tavily" })
      )
    )
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Use Tavily as default" })
      ).toHaveAttribute("aria-pressed", "true")
    )
  })

  it("saves when toggling a provider's enabled switch", async () => {
    renderPanel()
    await loaded()

    const exa = providerGroup("Exa")
    const toggle = within(exa).getByRole("switch", { name: "Enable Exa" })
    expect(toggle).toBeChecked()

    fireEvent.click(toggle)

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          providers: expect.objectContaining({
            exa: expect.objectContaining({
              enabled: false,
              api_key: null,
            }),
          }),
        })
      )
    )
    await waitFor(() =>
      expect(
        within(exa).getByRole("switch", { name: "Enable Exa" })
      ).not.toBeChecked()
    )
  })

  it("preserves an existing key on save and clears it only on Clear key", async () => {
    prime(makeView({}, { exa: { has_api_key: true } }))
    renderPanel()
    await loaded()

    const exa = providerGroup("Exa")
    expect(within(exa).getByText("API key set")).toBeInTheDocument()
    fireEvent.click(within(exa).getByRole("button", { name: "Configure Exa" }))

    // Saving without touching the key sends api_key: null so the backend
    // preserves the stored secret.
    fireEvent.click(within(exa).getByRole("button", { name: "Save" }))
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    expect(mockSave.mock.calls[0][0].providers.exa?.api_key).toBeNull()

    // Clicking Clear key sends api_key: "" to remove it.
    const clearButton = within(exa).getByRole("button", { name: "Clear key" })
    await waitFor(() => expect(clearButton).toBeEnabled())
    fireEvent.click(clearButton)
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(2))
    expect(mockSave.mock.calls[1][0].providers.exa?.api_key).toBe("")
    await waitFor(() =>
      expect(within(exa).queryByText("API key set")).not.toBeInTheDocument()
    )

    // A typed key replaces the stored one.
    fireEvent.change(within(exa).getByLabelText("API key"), {
      target: { value: "new-key" },
    })
    fireEvent.click(within(exa).getByRole("button", { name: "Save" }))
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(3))
    expect(mockSave.mock.calls[2][0].providers.exa?.api_key).toBe("new-key")
  })

  it("tests a provider and renders success and error feedback", async () => {
    renderPanel()
    await loaded()

    const exa = providerGroup("Exa")
    fireEvent.click(within(exa).getByRole("button", { name: "Configure Exa" }))

    mockTest.mockResolvedValueOnce({
      ok: true,
      provider: "exa",
      query: "web search test",
      results: [{ title: "Example result", url: "https://example.com" }],
    })
    fireEvent.click(within(exa).getByRole("button", { name: "Test" }))

    await waitFor(() => expect(mockTest).toHaveBeenCalledWith("exa"))
    expect(
      await within(exa).findByText("Test passed: 1 results")
    ).toBeInTheDocument()
    expect(within(exa).getByText("Example result")).toBeInTheDocument()

    mockTest.mockResolvedValueOnce({
      ok: false,
      provider: "exa",
      query: "web search test",
      results: [],
      note: "rate limited",
    })
    fireEvent.click(within(exa).getByRole("button", { name: "Test" }))
    expect(await within(exa).findByText("rate limited")).toBeInTheDocument()
  })

  it("saves a SearXNG base URL and stays in sync with remote broadcasts", async () => {
    renderPanel()
    await loaded()

    fireEvent.change(screen.getByPlaceholderText("https://searx.example.com"), {
      target: { value: "https://searx.example.com" },
    })
    const searxng = providerGroup("SearXNG")
    fireEvent.click(within(searxng).getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          providers: expect.objectContaining({
            searxng: expect.objectContaining({
              base_url: "https://searx.example.com",
              api_key: null,
            }),
          }),
        })
      )
    )

    await waitFor(() =>
      expect(handlers.get(WEB_SEARCH_SETTINGS_CHANGED_EVENT)).toBeDefined()
    )
    act(() =>
      handlers.get(WEB_SEARCH_SETTINGS_CHANGED_EVENT)?.(
        makeView({ mode: "off", default_provider: "tavily" })
      )
    )
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Off" })).toHaveAttribute(
        "aria-pressed",
        "true"
      )
    )
  })
})

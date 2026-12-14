import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { LANGUAGE_SETTINGS_STORAGE_KEY } from "@/lib/i18n"
import type { SystemLanguageSettings } from "@/lib/types"

const api = vi.hoisted(() => ({
  getSystemLanguageSettings: vi.fn<() => Promise<SystemLanguageSettings>>(),
}))
vi.mock("@/lib/api", () => api)

const native = vi.hoisted(() => ({
  setTrayLocale: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/lib/tauri", () => native)

const transport = vi.hoisted(() => ({
  isRemoteDesktopMode: vi.fn(() => false),
}))
vi.mock("@/lib/transport", () => transport)

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AppI18nProvider, useAppI18n } from "./i18n-provider"

function renderTabs() {
  render(
    <AppI18nProvider>
      <Tabs defaultValue="one">
        <TabsList>
          <TabsTrigger value="one">One</TabsTrigger>
        </TabsList>
        <TabsContent value="one">Body</TabsContent>
      </Tabs>
    </AppI18nProvider>
  )
}

const tabsRoot = () => screen.getByText("Body").closest('[data-slot="tabs"]')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  native.setTrayLocale.mockClear()
  transport.isRemoteDesktopMode.mockReset()
  document.documentElement.dir = ""
  window.localStorage.clear()
})

describe("AppI18nProvider direction", () => {
  // Radix components read their direction from context, not from the page:
  // without a provider a Tabs root stamps `dir="ltr"` on itself, and
  // everything inside it — switches, rows, menus — stays left-to-right in an
  // Arabic window whose page is right-to-left.
  it("hands Radix components the page's right-to-left direction", async () => {
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "ar",
    })
    renderTabs()
    await waitFor(() => expect(tabsRoot()).toHaveAttribute("dir", "rtl"))
    expect(document.documentElement.dir).toBe("rtl")
  })

  it("keeps them left-to-right otherwise", async () => {
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "en",
    })
    renderTabs()
    await waitFor(() => expect(tabsRoot()).toHaveAttribute("dir", "ltr"))
    expect(document.documentElement.dir).toBe("ltr")
  })
})

describe("AppI18nProvider native locale synchronization", () => {
  it("waits for persisted Chinese before sending the first native locale", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {})
    let loadSettings!: (settings: SystemLanguageSettings) => void
    api.getSystemLanguageSettings.mockReturnValue(
      new Promise((resolve) => {
        loadSettings = resolve
      })
    )
    renderTabs()
    await act(async () => {
      await import("@/lib/tauri")
    })
    expect(native.setTrayLocale).not.toHaveBeenCalled()

    loadSettings({ mode: "manual", language: "zh_cn" })
    await screen.findByText("Body")
    expect(native.setTrayLocale.mock.calls).toEqual([["zh_cn"]])
  })

  it("lets the UI boot after a read failure without sending the placeholder locale", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {})
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    api.getSystemLanguageSettings.mockRejectedValue(new Error("Read failed"))
    renderTabs()
    await screen.findByText("Body")
    expect(error).toHaveBeenCalledWith(
      "[i18n] load language settings failed:",
      expect.any(Error)
    )
    expect(native.setTrayLocale).not.toHaveBeenCalled()
  })

  it("sends each manual locale from Simplified Chinese through English to Traditional Chinese", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {})
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "zh_cn",
    })

    function LanguageControls() {
      const { setLanguageSettings } = useAppI18n()
      return (
        <>
          <button
            onClick={() =>
              setLanguageSettings({ mode: "manual", language: "en" })
            }
          >
            English
          </button>
          <button
            onClick={() =>
              setLanguageSettings({ mode: "manual", language: "zh_tw" })
            }
          >
            Traditional Chinese
          </button>
        </>
      )
    }

    render(
      <AppI18nProvider>
        <LanguageControls />
      </AppI18nProvider>
    )
    fireEvent.click(await screen.findByRole("button", { name: "English" }))
    await waitFor(() =>
      expect(native.setTrayLocale).toHaveBeenLastCalledWith("en")
    )
    fireEvent.click(
      await screen.findByRole("button", { name: "Traditional Chinese" })
    )
    await waitFor(() =>
      expect(native.setTrayLocale.mock.calls).toEqual([
        ["zh_cn"],
        ["en"],
        ["zh_tw"],
      ])
    )
  })

  it("sends the effective system locale when the OS language changes", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {})
    const systemLanguages = vi
      .spyOn(navigator, "languages", "get")
      .mockReturnValue(["zh-Hant"])
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "system",
      language: "en",
    })
    renderTabs()
    await waitFor(() =>
      expect(native.setTrayLocale.mock.calls).toEqual([["zh_tw"]])
    )

    systemLanguages.mockReturnValue(["zh-Hans"])
    act(() => {
      window.dispatchEvent(new Event("languagechange"))
    })
    await screen.findByText("Body")
    expect(native.setTrayLocale.mock.calls).toEqual([["zh_tw"], ["zh_cn"]])
  })

  it("shares remote language settings through desktop storage", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {})
    transport.isRemoteDesktopMode.mockReturnValue(true)
    const localSettings = JSON.stringify({ mode: "manual", language: "en" })
    window.localStorage.setItem(LANGUAGE_SETTINGS_STORAGE_KEY, localSettings)
    const remoteSettings: SystemLanguageSettings = {
      mode: "manual",
      language: "zh_tw",
    }
    api.getSystemLanguageSettings.mockResolvedValue(remoteSettings)
    renderTabs()
    await screen.findByText("Body")
    expect(document.documentElement.lang).toBe("zh-TW")
    expect(window.localStorage.getItem(LANGUAGE_SETTINGS_STORAGE_KEY)).toBe(
      JSON.stringify(remoteSettings)
    )

    // A sibling window receives the shared setting through the storage event.
    fireEvent(
      window,
      new StorageEvent("storage", {
        key: LANGUAGE_SETTINGS_STORAGE_KEY,
        newValue: JSON.stringify({ mode: "manual", language: "zh_cn" }),
      })
    )
    await waitFor(() => expect(document.documentElement.lang).toBe("zh-CN"))
  })

  it("does not invoke the native locale command in web mode", async () => {
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "zh_cn",
    })
    renderTabs()
    await screen.findByText("Body")
    expect(document.documentElement.lang).toBe("zh-CN")
    expect(native.setTrayLocale).not.toHaveBeenCalled()
  })
})

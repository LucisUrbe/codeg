import { act, fireEvent, render } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import { AppearanceProvider } from "@/components/appearance-provider"
import { useFileIconTheme } from "@/hooks/use-appearance"
import { STORAGE_KEY_FILE_ICON_THEME } from "@/lib/appearance-script"
import { FileTypeIcon } from "./file-type-icon"

beforeEach(() => {
  localStorage.clear()
})

describe("FileTypeIcon", () => {
  it("renders the Charmed SVG by default", () => {
    const { container } = render(<FileTypeIcon filename="src/app/page.tsx" />)
    const img = container.querySelector("img")
    expect(img).not.toBeNull()
    expect(img).toHaveAttribute(
      "src",
      "/file-icons/charmed/react-typescript.svg"
    )
    expect(img).toHaveAttribute("alt", "")
    expect(img).toHaveAttribute("aria-hidden", "true")
    expect(img).toHaveAttribute("draggable", "false")
    expect(container.querySelector("svg")).toBeNull()
  })

  it("renders the lucide file icon in minimal mode", () => {
    localStorage.setItem(STORAGE_KEY_FILE_ICON_THEME, "minimal")
    const { container } = render(<FileTypeIcon filename="a.ts" />)
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector(".lucide-file")).not.toBeNull()
  })

  it("uses FileText in minimal mode when fallbackIcon is file-text", () => {
    localStorage.setItem(STORAGE_KEY_FILE_ICON_THEME, "minimal")
    const { container } = render(
      <FileTypeIcon filename="a.ts" fallbackIcon="file-text" />
    )
    expect(container.querySelector(".lucide-file-text")).not.toBeNull()
  })

  it("switches live when the provider updates the appearance preference", () => {
    function Controls() {
      const { fileIconTheme, setFileIconTheme } = useFileIconTheme()
      return (
        <button onClick={() => setFileIconTheme("minimal")}>
          {fileIconTheme}
        </button>
      )
    }
    const { container } = render(
      <AppearanceProvider>
        <FileTypeIcon filename="a.ts" />
        <Controls />
      </AppearanceProvider>
    )
    expect(container.querySelector("img")).not.toBeNull()

    fireEvent.click(container.querySelector("button")!)
    expect(localStorage.getItem(STORAGE_KEY_FILE_ICON_THEME)).toBe("minimal")
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector(".lucide-file")).not.toBeNull()
  })

  it("follows another window's theme change via the storage event", () => {
    const { container } = render(
      <AppearanceProvider>
        <FileTypeIcon filename="a.ts" />
      </AppearanceProvider>
    )
    localStorage.setItem(STORAGE_KEY_FILE_ICON_THEME, "minimal")
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: STORAGE_KEY_FILE_ICON_THEME,
          newValue: "minimal",
        })
      )
    })
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector(".lucide-file")).not.toBeNull()
  })
})

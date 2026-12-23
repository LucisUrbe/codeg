import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it } from "vitest"

import { AppearanceProvider } from "@/components/appearance-provider"
import enMessages from "@/i18n/messages/en.json"
import { InlineCodeStyleSection } from "./inline-code-style-section"

function renderSection() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AppearanceProvider>
        <InlineCodeStyleSection />
      </AppearanceProvider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute("style")
  document.documentElement.classList.remove("dark")
})

describe("InlineCodeStyleSection", () => {
  it("defaults to Kettu Fox Orange and lets users switch to OpenChamber Green and reset", () => {
    renderSection()

    const foxRadio = screen.getByRole("radio", { name: "Fox Orange (Kettu)" })
    const ocRadio = screen.getByRole("radio", { name: "OpenChamber Green" })
    expect(foxRadio).toHaveAttribute("aria-checked", "true")
    expect(ocRadio).toHaveAttribute("aria-checked", "false")
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull()

    fireEvent.click(ocRadio)
    expect(ocRadio).toHaveAttribute("aria-checked", "true")
    expect(
      document.documentElement.style.getPropertyValue("--code-inline")
    ).toBe("#32613c")
    expect(
      document.documentElement.style.getPropertyValue("--bg-code-inline")
    ).toBe("rgb(50 97 60 / 10%)")

    const resetBtn = screen.getByRole("button", { name: "Reset" })
    fireEvent.click(resetBtn)
    expect(foxRadio).toHaveAttribute("aria-checked", "true")
    expect(
      document.documentElement.style.getPropertyValue("--code-inline")
    ).toBe("")
  })

  it("supports independent custom colors per light and dark mode with contrast feedback", () => {
    renderSection()

    fireEvent.click(screen.getByRole("radio", { name: "Custom" }))
    const fgInput = screen.getByRole("textbox", { name: "Text color" })
    const bgInput = screen.getByRole("textbox", { name: "Background color" })

    fireEvent.change(fgInput, { target: { value: "#1d4ed8" } })
    fireEvent.change(bgInput, { target: { value: "rgb(29 78 216 / 10%)" } })

    expect(
      document.documentElement.style.getPropertyValue("--code-inline")
    ).toBe("#1d4ed8")
    expect(screen.getByRole("status").textContent).toContain("WCAG AA")

    // Switch custom editor to Dark tab — light custom color stays untouched.
    fireEvent.click(screen.getByRole("tab", { name: "Dark" }))
    expect((fgInput as HTMLInputElement).value).toBe("#f2a27c")
    fireEvent.change(fgInput, { target: { value: "#86efac" } })

    // Switching back to Light tab preserves the custom light color.
    fireEvent.click(screen.getByRole("tab", { name: "Light" }))
    expect((fgInput as HTMLInputElement).value).toBe("#1d4ed8")
  })
})

import { beforeEach, describe, expect, it } from "vitest"
import {
  DEFAULT_INLINE_CODE_PRESET,
  DEFAULT_INLINE_CODE_STYLE,
  INLINE_CODE_PRESETS,
  applyInlineCodeColors,
  computeInlineCodeContrast,
  inlineCodeColorToPickerHex,
  isDefaultInlineCodeStyle,
  parseCssColorToRgba,
  parseStoredInlineCodeStyle,
  resolveInlineCodeColors,
  sanitizeInlineCodeStyle,
} from "./inline-code-style"

describe("INLINE_CODE_PRESETS", () => {
  it("defaults to Kettu fox orange and includes OpenChamber green", () => {
    expect(DEFAULT_INLINE_CODE_PRESET).toBe("fox")
    const ids = INLINE_CODE_PRESETS.map((p) => p.id)
    expect(ids).toContain("fox")
    expect(ids).toContain("openchamber")
    expect(ids).toContain("neutral")
  })

  it("clears WCAG AA (4.5:1) contrast for every preset in both light and dark modes", () => {
    for (const preset of INLINE_CODE_PRESETS) {
      const light = computeInlineCodeContrast(
        preset.light.fg,
        preset.light.bg,
        "#ffffff"
      )
      const dark = computeInlineCodeContrast(
        preset.dark.fg,
        preset.dark.bg,
        "#18181b"
      )
      expect(light, `${preset.id} light`).not.toBeNull()
      expect(light!.meetsAA, `${preset.id} light ratio=${light!.ratio}`).toBe(
        true
      )
      expect(dark, `${preset.id} dark`).not.toBeNull()
      expect(dark!.meetsAA, `${preset.id} dark ratio=${dark!.ratio}`).toBe(true)
    }
  })
})

describe("sanitizeInlineCodeStyle & parseStoredInlineCodeStyle", () => {
  it("falls back to default fox preset on null, invalid JSON, or unknown preset", () => {
    expect(parseStoredInlineCodeStyle(null)).toEqual(DEFAULT_INLINE_CODE_STYLE)
    expect(parseStoredInlineCodeStyle("{bad")).toEqual(
      DEFAULT_INLINE_CODE_STYLE
    )
    expect(
      sanitizeInlineCodeStyle({
        light: { preset: "unknown" },
        dark: { preset: "openchamber" },
      })
    ).toEqual({
      light: { preset: "fox" },
      dark: { preset: "openchamber" },
    })
  })

  it("preserves valid custom colors and strips unsafe CSS injection values", () => {
    const clean = sanitizeInlineCodeStyle({
      light: {
        preset: "custom",
        fg: "#32613c",
        bg: "rgb(50 97 60 / 10%)",
      },
      dark: {
        preset: "custom",
        fg: "red; } body { display: none } .x {",
        bg: "#202020",
      },
    })
    expect(clean.light).toEqual({
      preset: "custom",
      fg: "#32613c",
      bg: "rgb(50 97 60 / 10%)",
    })
    // Malicious fg falls back to default dark fg while valid bg is kept.
    expect(clean.dark).toEqual({
      preset: "custom",
      fg: "#f2a27c",
      bg: "#202020",
    })
  })
})

describe("applyInlineCodeColors", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("style")
  })

  it("clears inline properties for the default fox preset so globals.css applies", () => {
    const root = document.documentElement
    root.style.setProperty("--code-inline", "#111111")
    root.style.setProperty("--bg-code-inline", "#eeeeee")

    applyInlineCodeColors(root, DEFAULT_INLINE_CODE_STYLE, false)

    expect(root.style.getPropertyValue("--code-inline")).toBe("")
    expect(root.style.getPropertyValue("--bg-code-inline")).toBe("")
    expect(isDefaultInlineCodeStyle(DEFAULT_INLINE_CODE_STYLE)).toBe(true)
  })

  it("sets mode-specific variables for presets and custom colors", () => {
    const root = document.documentElement
    const cfg = {
      light: { preset: "openchamber" as const },
      dark: { preset: "custom" as const, fg: "#aabbcc", bg: "#112233" },
    }

    applyInlineCodeColors(root, cfg, false)
    expect(root.style.getPropertyValue("--code-inline")).toBe("#32613c")
    expect(root.style.getPropertyValue("--bg-code-inline")).toBe(
      "rgb(50 97 60 / 10%)"
    )

    applyInlineCodeColors(root, cfg, true)
    expect(root.style.getPropertyValue("--code-inline")).toBe("#aabbcc")
    expect(root.style.getPropertyValue("--bg-code-inline")).toBe("#112233")

    // Escape hatch clears overrides.
    applyInlineCodeColors(root, cfg, true, true)
    expect(root.style.getPropertyValue("--code-inline")).toBe("")
    expect(root.style.getPropertyValue("--bg-code-inline")).toBe("")
  })

  it("resolves custom and preset colors cleanly", () => {
    expect(
      resolveInlineCodeColors(
        {
          light: { preset: "openchamber" },
          dark: { preset: "openchamber" },
        },
        "dark"
      )
    ).toEqual({ fg: "#99b985", bg: "rgb(153 185 133 / 14%)" })
  })
})

describe("color parsing helpers", () => {
  it("parses hex and modern/legacy rgb() alpha syntax", () => {
    expect(parseCssColorToRgba("#a8431c")).toEqual({
      r: 168,
      g: 67,
      b: 28,
      a: 1,
    })
    expect(parseCssColorToRgba("rgb(242 88 27 / 10%)")).toEqual({
      r: 242,
      g: 88,
      b: 27,
      a: 0.1,
    })
    expect(parseCssColorToRgba("rgba(50, 97, 60, 0.2)")).toEqual({
      r: 50,
      g: 97,
      b: 60,
      a: 0.2,
    })
  })

  it("composites translucent colors over surface for color picker hex", () => {
    expect(inlineCodeColorToPickerHex("rgb(0 0 0 / 10%)", "#ffffff")).toBe(
      "#e6e6e6"
    )
  })
})

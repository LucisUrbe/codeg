// src/lib/inline-code-style.ts
//
// 行内代码配色（`[data-streamdown="inline-code"]`）的纯逻辑层：
// 预设色板（Kettu 暖狐橙、OpenChamber 绿等）、配置解析与净化、DOM 应用、
// 以及用于自定义色板反馈的 WCAG AA 对比度计算。

import { isValidTokenValue, toHexColor } from "./custom-style"

export const INLINE_CODE_PRESET_IDS = [
  "fox",
  "openchamber",
  "blue",
  "mint",
  "violet",
  "neutral",
] as const

export type InlineCodePresetId = (typeof INLINE_CODE_PRESET_IDS)[number]

export const DEFAULT_INLINE_CODE_PRESET: InlineCodePresetId = "fox"

export interface InlineCodeColorPair {
  fg: string
  bg: string
}

export interface InlineCodePreset {
  id: InlineCodePresetId
  light: InlineCodeColorPair
  dark: InlineCodeColorPair
}

/**
 * 6 组内置高对比度行内代码配色预设（明暗双模式均满足 WCAG AA ≥ 4.5:1）。
 * - `fox`：Kettu 暖狐橙（默认）
 * - `openchamber`：OpenChamber 经典 Flexoki 绿
 * - `blue` / `mint` / `violet` / `neutral`：参考 Kettu 的辅助预设与原中性灰
 */
export const INLINE_CODE_PRESETS: readonly InlineCodePreset[] = [
  {
    id: "fox",
    light: { fg: "#a8431c", bg: "rgb(242 88 27 / 10%)" },
    dark: { fg: "#f2a27c", bg: "rgb(255 106 43 / 14%)" },
  },
  {
    id: "openchamber",
    light: { fg: "#32613c", bg: "rgb(50 97 60 / 10%)" },
    dark: { fg: "#99b985", bg: "rgb(153 185 133 / 14%)" },
  },
  {
    id: "blue",
    light: { fg: "#1557b0", bg: "rgb(21 87 176 / 10%)" },
    dark: { fg: "#8cb8ff", bg: "rgb(140 184 255 / 14%)" },
  },
  {
    id: "mint",
    light: { fg: "#116b5f", bg: "rgb(17 107 95 / 10%)" },
    dark: { fg: "#6ee0cc", bg: "rgb(110 224 204 / 14%)" },
  },
  {
    id: "violet",
    light: { fg: "#623fb0", bg: "rgb(98 63 176 / 10%)" },
    dark: { fg: "#c4a8ff", bg: "rgb(196 168 255 / 14%)" },
  },
  {
    id: "neutral",
    light: { fg: "#3f3f46", bg: "rgb(0 0 0 / 6%)" },
    dark: { fg: "#d4d4d8", bg: "rgb(255 255 255 / 10%)" },
  },
]

export const INLINE_CODE_PRESET_MAP: Readonly<
  Record<
    InlineCodePresetId,
    { light: InlineCodeColorPair; dark: InlineCodeColorPair }
  >
> = Object.fromEntries(
  INLINE_CODE_PRESETS.map((preset) => [
    preset.id,
    { light: preset.light, dark: preset.dark },
  ])
) as Record<
  InlineCodePresetId,
  { light: InlineCodeColorPair; dark: InlineCodeColorPair }
>

const PRESET_SET = new Set<string>(INLINE_CODE_PRESET_IDS)

export function isInlineCodePresetId(
  value: unknown
): value is InlineCodePresetId {
  return typeof value === "string" && PRESET_SET.has(value)
}

export type InlineCodeModeStyle =
  | { preset: InlineCodePresetId }
  | { preset: "custom"; fg: string; bg: string }

export interface InlineCodeStyleConfig {
  light: InlineCodeModeStyle
  dark: InlineCodeModeStyle
}

export const DEFAULT_INLINE_CODE_STYLE: InlineCodeStyleConfig = {
  light: { preset: DEFAULT_INLINE_CODE_PRESET },
  dark: { preset: DEFAULT_INLINE_CODE_PRESET },
}

export function isDefaultInlineCodeStyle(
  config: InlineCodeStyleConfig
): boolean {
  return (
    config.light.preset === DEFAULT_INLINE_CODE_PRESET &&
    config.dark.preset === DEFAULT_INLINE_CODE_PRESET
  )
}

export function isValidInlineCodeColor(value: unknown): value is string {
  return isValidTokenValue("code-inline", value)
}

function sanitizeModeStyle(
  input: unknown,
  mode: "light" | "dark"
): InlineCodeModeStyle {
  if (!input || typeof input !== "object") {
    return { preset: DEFAULT_INLINE_CODE_PRESET }
  }
  const record = input as Record<string, unknown>
  if (isInlineCodePresetId(record.preset)) {
    return { preset: record.preset }
  }
  if (record.preset === "custom") {
    const fallback = INLINE_CODE_PRESET_MAP[DEFAULT_INLINE_CODE_PRESET][mode]
    const fg = isValidInlineCodeColor(record.fg)
      ? record.fg.trim()
      : fallback.fg
    const bg = isValidInlineCodeColor(record.bg)
      ? record.bg.trim()
      : fallback.bg
    return { preset: "custom", fg, bg }
  }
  return { preset: DEFAULT_INLINE_CODE_PRESET }
}

/** 规约任意来源的行内代码配色配置；不抛出异常。 */
export function sanitizeInlineCodeStyle(input: unknown): InlineCodeStyleConfig {
  if (!input || typeof input !== "object") {
    return {
      light: { preset: DEFAULT_INLINE_CODE_PRESET },
      dark: { preset: DEFAULT_INLINE_CODE_PRESET },
    }
  }
  const record = input as Record<string, unknown>
  return {
    light: sanitizeModeStyle(record.light, "light"),
    dark: sanitizeModeStyle(record.dark, "dark"),
  }
}

export function parseStoredInlineCodeStyle(
  raw: string | null
): InlineCodeStyleConfig {
  if (!raw) return sanitizeInlineCodeStyle(null)
  try {
    return sanitizeInlineCodeStyle(JSON.parse(raw))
  } catch {
    return sanitizeInlineCodeStyle(null)
  }
}

export function resolveInlineCodeColors(
  config: InlineCodeStyleConfig,
  mode: "light" | "dark"
): InlineCodeColorPair {
  const entry = config[mode]
  if (entry.preset === "custom") {
    return { fg: entry.fg, bg: entry.bg }
  }
  return INLINE_CODE_PRESET_MAP[entry.preset][mode]
}

/**
 * 将当前明暗模式的行内代码变量落到 `<html>`。
 * 若该模式为默认预设（且未被停用），移除行内属性让 globals.css 默认值接管，
 * 避免无谓污染行内样式；若 `suppressed` 为真则同样清理回默认。
 */
export function applyInlineCodeColors(
  root: HTMLElement,
  config: InlineCodeStyleConfig,
  isDark: boolean,
  suppressed = false
): void {
  const mode = isDark ? "dark" : "light"
  const entry = config[mode]
  if (suppressed || entry.preset === DEFAULT_INLINE_CODE_PRESET) {
    root.style.removeProperty("--code-inline")
    root.style.removeProperty("--bg-code-inline")
    return
  }
  const colors = resolveInlineCodeColors(config, mode)
  root.style.setProperty("--code-inline", colors.fg)
  root.style.setProperty("--bg-code-inline", colors.bg)
}

// ─── 轻量 sRGB 解析与 WCAG AA 对比度计算 ───

interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

function parseRgbChannel(token: string): number | null {
  const trimmed = token.trim()
  if (trimmed.endsWith("%")) {
    const pct = parseFloat(trimmed.slice(0, -1))
    if (Number.isNaN(pct)) return null
    return Math.min(255, Math.max(0, (pct / 100) * 255))
  }
  const num = parseFloat(trimmed)
  if (Number.isNaN(num)) return null
  return Math.min(255, Math.max(0, num))
}

function parseAlpha(token: string): number | null {
  const trimmed = token.trim()
  if (trimmed.endsWith("%")) {
    const pct = parseFloat(trimmed.slice(0, -1))
    if (Number.isNaN(pct)) return null
    return Math.min(1, Math.max(0, pct / 100))
  }
  const num = parseFloat(trimmed)
  if (Number.isNaN(num)) return null
  return Math.min(1, Math.max(0, num))
}

/**
 * 解析常见 CSS sRGB 颜色写法（`#rgb` / `#rrggbb` / `#rrggbbaa` /
 * `rgb(r g b / a%)` / `rgba(r, g, b, a)`），解析不到时回退到 canvas `toHexColor`。
 */
export function parseCssColorToRgba(raw: string): Rgba | null {
  const v = raw.trim()
  if (!v) return null

  const hex3 = /^#([0-9a-f]{3})$/i.exec(v)
  if (hex3) {
    const [r, g, b] = hex3[1].split("").map((c) => parseInt(c + c, 16))
    return { r, g, b, a: 1 }
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(v)
  if (hex6) {
    const h = hex6[1]
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    }
  }
  const hex8 = /^#([0-9a-f]{8})$/i.exec(v)
  if (hex8) {
    const h = hex8[1]
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: parseInt(h.slice(6, 8), 16) / 255,
    }
  }

  const rgbMatch = /^rgba?\(([^)]+)\)$/i.exec(v)
  if (rgbMatch) {
    const body = rgbMatch[1].trim()
    let rgbPart = body
    let alphaPart: string | null = null
    if (body.includes("/")) {
      const parts = body.split("/")
      if (parts.length !== 2) return null
      rgbPart = parts[0].trim()
      alphaPart = parts[1].trim()
    }
    const channels = rgbPart.includes(",")
      ? rgbPart.split(",").map((s) => s.trim())
      : rgbPart.split(/\s+/).filter(Boolean)
    if (channels.length === 4 && alphaPart === null) {
      alphaPart = channels[3]
    } else if (channels.length !== 3) {
      return null
    }
    const r = parseRgbChannel(channels[0])
    const g = parseRgbChannel(channels[1])
    const b = parseRgbChannel(channels[2])
    const a = alphaPart !== null ? parseAlpha(alphaPart) : 1
    if (r === null || g === null || b === null || a === null) return null
    return { r, g, b, a }
  }

  const hex = toHexColor(v)
  if (hex) {
    return {
      r: parseInt(hex.slice(1, 3), 16),
      g: parseInt(hex.slice(3, 5), 16),
      b: parseInt(hex.slice(5, 7), 16),
      a: 1,
    }
  }
  return null
}

function compositeOver(top: Rgba, bottom: Rgba): Rgba {
  const a = top.a + bottom.a * (1 - top.a)
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 }
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
    a,
  }
}

function relativeLuminance(c: Rgba): number {
  const lin = (channel: number) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
}

/** 将任意支持的颜色合成到给定页面底色上，转成 `<input type="color">` 所需的 `#rrggbb`。 */
export function inlineCodeColorToPickerHex(
  value: string,
  surfaceHex: string
): string {
  const parsed = parseCssColorToRgba(value)
  const surface = parseCssColorToRgba(surfaceHex) ?? {
    r: 255,
    g: 255,
    b: 255,
    a: 1,
  }
  if (!parsed) return surfaceHex
  const solid = parsed.a < 1 ? compositeOver(parsed, surface) : parsed
  const toByte = (n: number) =>
    Math.round(Math.min(255, Math.max(0, n)))
      .toString(16)
      .padStart(2, "0")
  return `#${toByte(solid.r)}${toByte(solid.g)}${toByte(solid.b)}`
}

export interface InlineCodeContrastResult {
  ratio: number
  meetsAA: boolean
}

/** 计算行内代码前景色在（与页面底色合成后的）胶囊背景上的 WCAG 2.1 对比度。 */
export function computeInlineCodeContrast(
  fg: string,
  bg: string,
  surfaceHex: string
): InlineCodeContrastResult | null {
  const parsedFg = parseCssColorToRgba(fg)
  const parsedBg = parseCssColorToRgba(bg)
  const parsedSurface = parseCssColorToRgba(surfaceHex)
  if (!parsedFg || !parsedBg || !parsedSurface) return null

  const effectiveBg = compositeOver(parsedBg, parsedSurface)
  const effectiveFg = compositeOver(parsedFg, effectiveBg)
  const l1 = relativeLuminance(effectiveFg)
  const l2 = relativeLuminance(effectiveBg)
  const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  return { ratio, meetsAA: ratio >= 4.5 }
}

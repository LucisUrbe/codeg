"use client"

import { Code2, Moon, RotateCcw, Sun } from "lucide-react"
import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useAppearance, useInlineCodeStyle } from "@/hooks/use-appearance"
import {
  DEFAULT_INLINE_CODE_STYLE,
  INLINE_CODE_PRESETS,
  computeInlineCodeContrast,
  inlineCodeColorToPickerHex,
  isDefaultInlineCodeStyle,
  isValidInlineCodeColor,
  resolveInlineCodeColors,
  type InlineCodePresetId,
} from "@/lib/inline-code-style"
import { cn } from "@/lib/utils"

type ColorMode = "light" | "dark"

const SURFACE_HEX: Record<ColorMode, string> = {
  light: "#ffffff",
  dark: "#18181b",
}

export function InlineCodeStyleSection() {
  const t = useTranslations("AppearanceSettings")
  const { isDarkMode } = useAppearance()
  const { inlineCodeStyle, setInlineCodeStyle } = useInlineCodeStyle()

  // 自定义编辑区的目标明暗模式：用户未手动切换时自动跟随当前系统/应用明暗模式。
  const [manualEditMode, setManualEditMode] = useState<ColorMode | null>(null)
  const editMode: ColorMode = manualEditMode ?? (isDarkMode ? "dark" : "light")

  const currentModeConfig = inlineCodeStyle[editMode]
  const activeChoice: InlineCodePresetId | "custom" = currentModeConfig.preset
  const [customExpanded, setCustomExpanded] = useState(
    () => activeChoice === "custom"
  )
  const showCustomEditor = customExpanded || activeChoice === "custom"

  const resolvedColors = resolveInlineCodeColors(inlineCodeStyle, editMode)
  const [fgDraft, setFgDraft] = useState<string | null>(null)
  const [bgDraft, setBgDraft] = useState<string | null>(null)

  const shownFg = fgDraft ?? resolvedColors.fg
  const shownBg = bgDraft ?? resolvedColors.bg
  const fgValid = isValidInlineCodeColor(shownFg)
  const bgValid = isValidInlineCodeColor(shownBg)

  const surfaceHex = SURFACE_HEX[editMode]
  const fgPickerHex = useMemo(
    () =>
      inlineCodeColorToPickerHex(
        fgValid ? shownFg : resolvedColors.fg,
        surfaceHex
      ),
    [fgValid, shownFg, resolvedColors.fg, surfaceHex]
  )
  const bgPickerHex = useMemo(
    () =>
      inlineCodeColorToPickerHex(
        bgValid ? shownBg : resolvedColors.bg,
        surfaceHex
      ),
    [bgValid, shownBg, resolvedColors.bg, surfaceHex]
  )

  const contrast = useMemo(
    () =>
      fgValid && bgValid
        ? computeInlineCodeContrast(shownFg, shownBg, surfaceHex)
        : null,
    [fgValid, bgValid, shownFg, shownBg, surfaceHex]
  )

  const isDefault = isDefaultInlineCodeStyle(inlineCodeStyle)

  const handleSelectPreset = (presetId: InlineCodePresetId) => {
    setCustomExpanded(false)
    setFgDraft(null)
    setBgDraft(null)
    // 内置预设成对提供明暗配色：一次点击同时应用到浅色与深色，避免切换深浅模式时跳色。
    setInlineCodeStyle({
      light: { preset: presetId },
      dark: { preset: presetId },
    })
  }

  const handleOpenCustom = () => {
    setCustomExpanded(true)
    setFgDraft(null)
    setBgDraft(null)
  }

  const handleSwitchEditMode = (next: ColorMode) => {
    setManualEditMode(next)
    setFgDraft(null)
    setBgDraft(null)
  }

  const handleColorInput = (channel: "fg" | "bg", rawValue: string) => {
    if (channel === "fg") setFgDraft(rawValue)
    else setBgDraft(rawValue)

    const trimmed = rawValue.trim()
    if (!isValidInlineCodeColor(trimmed)) return

    const base = resolveInlineCodeColors(inlineCodeStyle, editMode)
    const nextCustom = {
      preset: "custom" as const,
      fg: channel === "fg" ? trimmed : base.fg,
      bg: channel === "bg" ? trimmed : base.bg,
    }
    setInlineCodeStyle({
      ...inlineCodeStyle,
      [editMode]: nextCustom,
    })
  }

  const handleColorPicker = (channel: "fg" | "bg", hex: string) => {
    if (channel === "fg") setFgDraft(null)
    else setBgDraft(null)

    const base = resolveInlineCodeColors(inlineCodeStyle, editMode)
    setInlineCodeStyle({
      ...inlineCodeStyle,
      [editMode]: {
        preset: "custom",
        fg: channel === "fg" ? hex : base.fg,
        bg: channel === "bg" ? hex : base.bg,
      },
    })
  }

  const handleReset = () => {
    setCustomExpanded(false)
    setFgDraft(null)
    setBgDraft(null)
    setInlineCodeStyle(DEFAULT_INLINE_CODE_STYLE)
  }

  return (
    <section className="rounded-xl border bg-card p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Code2 className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold">
            {t("inlineCodeStyle.sectionTitle")}
          </h2>
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
            --code-inline
          </code>
        </div>

        <div className="flex items-center gap-2">
          <span
            className="inline-flex items-center rounded-md border px-2 py-1 text-xs"
            style={{ backgroundColor: surfaceHex }}
            title={t("inlineCodeStyle.previewLabel")}
          >
            <code
              className="rounded-full px-2 py-0.5 font-mono text-xs"
              style={{
                color: fgValid ? shownFg : resolvedColors.fg,
                backgroundColor: bgValid ? shownBg : resolvedColors.bg,
              }}
            >
              const ok = true
            </code>
          </span>
          {!isDefault && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleReset}
              className="h-7 gap-1 px-2 text-xs"
            >
              <RotateCcw className="size-3" />
              {t("inlineCodeStyle.reset")}
            </Button>
          )}
        </div>
      </div>

      <p className="text-xs text-muted-foreground leading-5">
        {t("inlineCodeStyle.sectionDescription")}
      </p>

      <div
        role="radiogroup"
        aria-label={t("inlineCodeStyle.sectionTitle")}
        className="flex flex-wrap gap-2"
      >
        {INLINE_CODE_PRESETS.map((preset) => {
          const selected = !customExpanded && activeChoice === preset.id
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => handleSelectPreset(preset.id)}
              className={cn(
                "inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs transition-colors",
                "hover:bg-accent hover:text-accent-foreground",
                selected && "border-primary ring-2 ring-primary/30"
              )}
            >
              <span
                className="size-3.5 shrink-0 rounded-full border border-black/10 dark:border-white/15"
                style={{ backgroundColor: preset[editMode].fg }}
                aria-hidden
              />
              <span>{t(`inlineCodeStyle.presets.${preset.id}`)}</span>
            </button>
          )
        })}

        <button
          type="button"
          role="radio"
          aria-checked={showCustomEditor}
          onClick={handleOpenCustom}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs transition-colors",
            "hover:bg-accent hover:text-accent-foreground",
            showCustomEditor && "border-primary ring-2 ring-primary/30"
          )}
        >
          <span>{t("inlineCodeStyle.custom")}</span>
        </button>
      </div>

      {showCustomEditor && (
        <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-2xs text-muted-foreground">
              {t("inlineCodeStyle.perModeHint")}
            </span>
            <div
              className="inline-flex rounded-md border bg-background p-0.5"
              role="tablist"
              aria-label={t("inlineCodeStyle.perModeHint")}
            >
              <button
                type="button"
                role="tab"
                aria-selected={editMode === "light"}
                onClick={() => handleSwitchEditMode("light")}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-0.5 text-2xs transition-colors",
                  editMode === "light"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Sun className="size-3" />
                {t("light")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={editMode === "dark"}
                onClick={() => handleSwitchEditMode("dark")}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-0.5 text-2xs transition-colors",
                  editMode === "dark"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Moon className="size-3" />
                {t("dark")}
              </button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label
                htmlFor="inline-code-fg-input"
                className="text-2xs font-medium text-muted-foreground"
              >
                {t("inlineCodeStyle.textColor")}
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  aria-label={t("inlineCodeStyle.textColor")}
                  value={fgPickerHex}
                  onChange={(e) => handleColorPicker("fg", e.target.value)}
                  className="size-7 shrink-0 cursor-pointer rounded-md border bg-transparent p-0.5"
                />
                <Input
                  id="inline-code-fg-input"
                  value={shownFg}
                  spellCheck={false}
                  aria-invalid={!fgValid || undefined}
                  onChange={(e) => handleColorInput("fg", e.target.value)}
                  className={cn(
                    "h-7 font-mono text-2xs",
                    !fgValid &&
                      "border-destructive focus-visible:ring-destructive/30"
                  )}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="inline-code-bg-input"
                className="text-2xs font-medium text-muted-foreground"
              >
                {t("inlineCodeStyle.bgColor")}
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  aria-label={t("inlineCodeStyle.bgColor")}
                  value={bgPickerHex}
                  onChange={(e) => handleColorPicker("bg", e.target.value)}
                  className="size-7 shrink-0 cursor-pointer rounded-md border bg-transparent p-0.5"
                />
                <Input
                  id="inline-code-bg-input"
                  value={shownBg}
                  spellCheck={false}
                  aria-invalid={!bgValid || undefined}
                  onChange={(e) => handleColorInput("bg", e.target.value)}
                  className={cn(
                    "h-7 font-mono text-2xs",
                    !bgValid &&
                      "border-destructive focus-visible:ring-destructive/30"
                  )}
                />
              </div>
            </div>
          </div>

          <div className="text-2xs" role="status">
            {!fgValid || !bgValid ? (
              <span className="text-destructive">
                {t("inlineCodeStyle.invalidColor")}
              </span>
            ) : contrast ? (
              <span
                className={
                  contrast.meetsAA
                    ? "text-emerald-700 dark:text-emerald-400"
                    : "text-amber-700 dark:text-amber-400"
                }
              >
                {contrast.meetsAA
                  ? t("inlineCodeStyle.contrastOk", {
                      ratio: contrast.ratio.toFixed(1),
                    })
                  : t("inlineCodeStyle.contrastWarn", {
                      ratio: contrast.ratio.toFixed(1),
                    })}
              </span>
            ) : null}
          </div>
        </div>
      )}
    </section>
  )
}

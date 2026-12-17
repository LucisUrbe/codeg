import { STORAGE_KEY_FILE_ICON_THEME } from "@/lib/appearance-script"

export type FileIconTheme = "charmed" | "minimal"

export const DEFAULT_FILE_ICON_THEME: FileIconTheme = "charmed"

export function isValidFileIconTheme(value: unknown): value is FileIconTheme {
  return value === "charmed" || value === "minimal"
}

export function readFileIconTheme(): FileIconTheme {
  if (typeof window === "undefined") return DEFAULT_FILE_ICON_THEME
  try {
    const value = localStorage.getItem(STORAGE_KEY_FILE_ICON_THEME)
    return isValidFileIconTheme(value) ? value : DEFAULT_FILE_ICON_THEME
  } catch {
    return DEFAULT_FILE_ICON_THEME
  }
}

export function persistFileIconTheme(theme: FileIconTheme): void {
  try {
    localStorage.setItem(STORAGE_KEY_FILE_ICON_THEME, theme)
  } catch {
    // 隐私模式 / 禁用 storage 时静默忽略
  }
}

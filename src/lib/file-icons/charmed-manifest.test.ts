import { readdirSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

import {
  FALLBACK_FILE_ICON,
  FILE_EXT_TO_ICON,
  FILE_NAME_TO_ICON,
  charmedFileIconSrc,
  resolveCharmedFileIcon,
} from "./charmed-manifest"

const svgIds = new Set(
  readdirSync(resolve(process.cwd(), "public/file-icons/charmed"))
    .filter((file) => file.endsWith(".svg"))
    .map((file) => file.slice(0, -".svg".length))
)

describe("Charmed manifest assets", () => {
  it("has an SVG for every icon ID referenced by the lookup maps", () => {
    const referenced = new Set<string>([
      FALLBACK_FILE_ICON,
      ...Object.values(FILE_NAME_TO_ICON),
      ...Object.values(FILE_EXT_TO_ICON),
    ])
    const missing = [...referenced].filter((id) => !svgIds.has(id))
    expect(missing).toEqual([])
  })
})

describe("resolveCharmedFileIcon", () => {
  it.each([
    ["package.json", "node"],
    ["Cargo.toml", "package-config"],
    ["Dockerfile", "docker"],
    [".gitignore", "git"],
    ["README.md", "readme"],
  ])("matches the exact filename %s", (filename, icon) => {
    expect(resolveCharmedFileIcon(filename)).toBe(icon)
  })

  it.each([
    ["foo.d.ts", "typescript-def"],
    ["button.test.tsx", "test-blue"],
    ["app.spec.ts", "test-blue"],
    ["vite.config.ts", "vite"],
    ["archive.tar.gz", "zip"],
  ])("prefers the longest compound extension for %s", (filename, icon) => {
    expect(resolveCharmedFileIcon(filename)).toBe(icon)
  })

  it.each([
    ["file.ts", "typescript"],
    ["lib.rs", "rust"],
    ["main.py", "python"],
    ["notes.md", "markdown"],
    ["paper.pdf", "pdf"],
    ["bundle.zip", "zip"],
    ["icon.png", "image"],
    ["deck.pptx", "text"],
  ])("matches the simple extension for %s", (filename, icon) => {
    expect(resolveCharmedFileIcon(filename)).toBe(icon)
  })

  it("is case-insensitive", () => {
    expect(resolveCharmedFileIcon("PACKAGE.JSON")).toBe("node")
    expect(resolveCharmedFileIcon("APP.TSX")).toBe("react-typescript")
  })

  it("strips a directory prefix, POSIX or Windows", () => {
    expect(resolveCharmedFileIcon("src/app/page.tsx")).toBe("react-typescript")
    expect(resolveCharmedFileIcon("C:\\repo\\src\\index.ts")).toBe("typescript")
  })

  it("falls back to the generic file icon", () => {
    expect(FALLBACK_FILE_ICON).toBe("_file")
    expect(resolveCharmedFileIcon("unknown.zzzz")).toBe("_file")
    expect(resolveCharmedFileIcon("")).toBe("_file")
  })

  it("builds the public asset URL", () => {
    expect(charmedFileIconSrc("typescript")).toBe(
      "/file-icons/charmed/typescript.svg"
    )
  })
})

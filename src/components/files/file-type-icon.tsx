"use client"

import { FileIcon, FileText } from "lucide-react"
import { useFileIconTheme } from "@/hooks/use-appearance"
import {
  charmedFileIconSrc,
  resolveCharmedFileIcon,
} from "@/lib/file-icons/charmed-manifest"
import { cn } from "@/lib/utils"

export interface FileTypeIconProps {
  filename: string
  className?: string
  fallbackIcon?: "file" | "file-text"
}

export function FileTypeIcon({
  filename,
  className,
  fallbackIcon = "file",
}: FileTypeIconProps) {
  const { fileIconTheme } = useFileIconTheme()
  // tailwind-merge does not treat `size-*` as conflicting with `w-*`/`h-*`,
  // so drop the default size when the caller supplies its own dimensions.
  const sizeClass = /(?:^|\s)(?:size|w|h)-/.test(className ?? "")
    ? undefined
    : "size-4"

  if (fileIconTheme === "minimal") {
    const Icon = fallbackIcon === "file-text" ? FileText : FileIcon
    return (
      <Icon
        aria-hidden="true"
        className={cn(sizeClass, "shrink-0 text-muted-foreground", className)}
      />
    )
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element -- bundled local SVG icon
    <img
      src={charmedFileIconSrc(resolveCharmedFileIcon(filename))}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn(
        sizeClass,
        "shrink-0 select-none object-contain",
        className
      )}
    />
  )
}

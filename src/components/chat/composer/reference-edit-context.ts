import { createContext, useContext } from "react"

import type { ReferenceAttrs } from "./types"

export interface ComposerReferenceEditHandlers {
  onEditAgentReference?: (pos: number, attrs: ReferenceAttrs) => void
}

export const ComposerReferenceEditContext =
  createContext<ComposerReferenceEditHandlers>({})

export function useComposerReferenceEdit(): ComposerReferenceEditHandlers {
  return useContext(ComposerReferenceEditContext)
}

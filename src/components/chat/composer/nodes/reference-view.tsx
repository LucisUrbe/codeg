import { NodeViewWrapper, type ReactNodeViewProps } from "@tiptap/react"

import { ReferenceBadge } from "../badges/reference-badge"
import { useComposerReferenceEdit } from "../reference-edit-context"
import type { ReferenceAttrs } from "../types"

/**
 * React node view for the `reference` atom. Renders the inline badge and marks
 * the surface non-editable so the caret treats the whole reference as one unit.
 * When the host wires `onEditAgentReference`, clicking an `@agent` badge
 * reopens the delegation config picker to edit its model / effort / mode.
 */
export function ReferenceView({ node, getPos }: ReactNodeViewProps) {
  const attrs = node.attrs as ReferenceAttrs
  const { onEditAgentReference } = useComposerReferenceEdit()
  const editableAgent =
    attrs.refType === "agent" && typeof onEditAgentReference === "function"

  const handleEdit = editableAgent
    ? () => {
        const pos = typeof getPos === "function" ? getPos() : undefined
        if (typeof pos === "number") {
          onEditAgentReference(pos, attrs)
        }
      }
    : undefined

  return (
    <NodeViewWrapper
      as="span"
      className="codeg-reference"
      contentEditable={false}
      onMouseDown={
        handleEdit
          ? (event: React.MouseEvent) => {
              // Keep ProseMirror from selecting/dragging the atom on edit click.
              event.preventDefault()
            }
          : undefined
      }
    >
      <ReferenceBadge
        data={attrs}
        onActivate={handleEdit}
        className={handleEdit ? "cursor-pointer hover:underline" : undefined}
      />
    </NodeViewWrapper>
  )
}

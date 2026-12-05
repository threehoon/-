import type { Root } from 'mdast'
import { visit } from 'unist-util-visit'

// GFM consumes one backslash before an escaped table pipe, so an inline code
// span cannot represent an odd backslash run followed by a pipe. Use a single
// pipe-free token in the internal draft body and restore the literal code node.
export function encodePortableTableCode(value: string): string | null {
  return value.includes('\\|')
    ? `<uma-table-code value="${encodeURIComponent(JSON.stringify(value))}"/>`
    : null
}

export function restorePortableTableCode(root: Root): void {
  visit(root, 'tableCell', (cell) => {
    visit(cell, 'html', (node, index, parent) => {
      const token = /^<uma-table-code value="([^"]+)"\/>$/.exec(node.value)
      if (!token || index === undefined || !parent) return
      try {
        const value: unknown = JSON.parse(decodeURIComponent(token[1]))
        if (typeof value === 'string' && encodePortableTableCode(value) === node.value) {
          parent.children[index] = { type: 'inlineCode', value, position: node.position }
        }
      } catch {
        // Leave malformed tokens to the normal raw HTML handling.
      }
    })
  })
}

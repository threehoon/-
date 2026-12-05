import { visit } from 'unist-util-visit'
import { ARTICLE_SOURCE_ATTR, DOWNGRADED_TABLE_ATTR, readSourceMarker, type SourceMarker } from '../render/source-markers'
import { parseDocument } from './parse'
import { createEditSerializer, editableElement, escapeMarkdownText, TableDraftProjectionError } from './serialize-edit'

function fragment(html: string): DocumentFragment {
  const template = document.createElement('template')
  template.innerHTML = html
  return template.content
}

function bodyNodes(fragment: DocumentFragment): Node[] {
  return Array.from(fragment.childNodes).flatMap((node) => editableElement(node)?.hasAttribute(ARTICLE_SOURCE_ATTR)
    ? Array.from(node.childNodes) : [node])
}

interface MarkedBlock {
  readonly marker: SourceMarker
  readonly nodes: readonly Node[]
}

type Part = Node | MarkedBlock
const blockKey = ({ start, end }: SourceMarker) => `${start}:${end}`

function partsOf(content: DocumentFragment): Part[] {
  const parts: Part[] = []
  let open: { readonly marker: SourceMarker; readonly nodes: Node[] } | null = null
  for (const node of bodyNodes(content)) {
    const marker = readSourceMarker(node)
    if (!marker) {
      if (open) open.nodes.push(node)
      else parts.push(node)
      continue
    }
    if (marker.edge === 's') {
      if (open) parts.push(...open.nodes)
      open = { marker, nodes: [] }
    } else if (open && blockKey(open.marker) === blockKey(marker)) {
      parts.push(open)
      open = null
    }
  }
  if (open) parts.push(...open.nodes)
  return parts
}

interface TextRun {
  readonly value: string
  readonly start: number
  readonly end: number
}

/**
 * Tags and attributes of a block, ignoring text. A protected block is only
 * projected when its edited HTML keeps exactly the structure the platform
 * rendered, so a bold run or a line break can never be silently dropped.
 */
function structureSignature(nodes: readonly Node[]): string {
  const shape: string[] = []
  for (const node of nodes) {
    const element = editableElement(node)
    if (!element) continue
    const attributes = Array.from(element.attributes)
      .filter(({ name }) => !name.startsWith('data-'))
      .map(({ name, value }) => `${name}=${value}`)
      .sort()
    shape.push(`<${element.localName}${attributes.length ? ` ${attributes.join(' ')}` : ''}>`,
      structureSignature(Array.from(element.childNodes)), `</${element.localName}>`)
  }
  return shape.join('')
}

function plainTextOf(nodes: readonly Node[]): string {
  return nodes.map((node) => node.nodeType === 3 ? (node as CharacterData).data
    : editableElement(node) ? plainTextOf(Array.from(node.childNodes)) : '').join('')
}

/** Markdown text runs inside one source block, or null when escaping makes offsets ambiguous. */
function textRuns(markdown: string, bodyOnly: boolean, offset: number, block: { readonly start: number; readonly end: number }): readonly TextRun[] | null {
  const runs: TextRun[] = []
  let failed = false
  visit(parseDocument(markdown, bodyOnly).root, 'text', (node) => {
    const from = node.position?.start.offset
    const to = node.position?.end.offset
    if (from === undefined || to === undefined) return
    const start = from + offset
    const end = to + offset
    if (end <= block.start || start >= block.end) return
    if (start < block.start || end > block.end || markdown.slice(start, end) !== node.value) {
      failed = true
      return
    }
    runs.push({ value: node.value, start, end })
  })
  return failed ? null : runs
}

/**
 * Project a text-only edit back into a source block the platform had degraded.
 * The DOM structure must be unchanged and the edit must stay inside one Markdown
 * text run; anything else is reported instead of guessed.
 */
/** Longest common head and tail of one text edit. */
function editRange(before: string, after: string): { prefix: number; removed: string; inserted: string } {
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1
  return { prefix, removed: before.slice(prefix, before.length - suffix), inserted: after.slice(prefix, after.length - suffix) }
}

function projectProtectedBlock(markdown: string, block: { readonly start: number; readonly end: number },
  original: readonly Node[], edited: readonly Node[], bodyOnly: boolean, offset: number): string {
  if (structureSignature(original) !== structureSignature(edited)) throw new Error(FORMAT_DRAFT_PROJECTION)
  const after = plainTextOf(edited)
  if (after === '') return ''
  const runs = textRuns(markdown, bodyOnly, offset, block)
  if (!runs) throw new Error(UNSAFE_DRAFT_PROJECTION)
  let plain = 0
  const located = runs.map((run) => {
    const entry = { ...run, plain }
    plain += run.value.length
    return entry
  })
  const before = located.map(({ value }) => value).join('')
  // Degraded tables inject labels the Markdown text runs do not contain; only a
  // block whose rendered text equals its source text can be repaired safely.
  if (before !== plainTextOf(original)) throw new Error(UNSAFE_DRAFT_PROJECTION)
  const { prefix, removed, inserted } = editRange(before, after)
  if (removed === inserted) return markdown.slice(block.start, block.end)
  if (/[\r\n|`]/.test(inserted)) throw new Error(UNSAFE_DRAFT_PROJECTION)
  if (prefix === 0 && /^(?:#{1,6}\s|[-+*]\s|>\s?|\d+[.)]\s)/.test(inserted)) throw new Error(UNSAFE_DRAFT_PROJECTION)
  const target = located.find((run) => prefix >= run.plain && prefix + removed.length <= run.plain + run.value.length)
  if (!target) throw new Error(UNSAFE_DRAFT_PROJECTION)
  const local = prefix - target.plain
  const value = target.value.slice(0, local) + escapeMarkdownText(inserted) +
    target.value.slice(local + removed.length)
  return markdown.slice(block.start, target.start) + value + markdown.slice(target.end, block.end)
}

export const UNSAFE_DRAFT_PROJECTION = '当前版本里有已降级的表格、链接或其他结构，无法无损转换此处改动。请撤销这处改动，或从保留原结构的平台发起联动。'
export const FORMAT_DRAFT_PROJECTION = '当前改动包含已降级结构里的格式变化（如加粗、换行或字号），无法安全还原。请撤销这处改动，或从保留完整结构的平台编辑。'

export interface BlockedDraftTable {
  readonly markdown: string
  readonly label: string
}

export function draftTableMarkdown(markdown: string): readonly string[] {
  return parseDocument(markdown, true).root.children.flatMap(({ type, position }) =>
    type === 'table' && position?.start.offset !== undefined && position.end.offset !== undefined
      ? [markdown.slice(position.start.offset, position.end.offset)] : [])
}

function isIsolatedTable(original: MarkedBlock, edited: MarkedBlock): boolean {
  if (original.nodes.length !== edited.nodes.length) return false
  return original.nodes.every((node, index) => {
    const before = editableElement(node)
    const after = editableElement(edited.nodes[index])
    if (!before || !after || before.localName !== after.localName) return false
    if (before.localName === 'table') return original.nodes.length === 1
    const group = before.getAttribute(DOWNGRADED_TABLE_ATTR)
    return group !== null && group === after.getAttribute(DOWNGRADED_TABLE_ATTR)
  })
}

/** Rebuild a portable body without turning unedited, platform-degraded HTML into source. */
export function projectDraftBody({ markdown, bodyOnly, originalHtml, editedHtml, assets, onBlockedTable }: {
  readonly markdown: string
  readonly bodyOnly: boolean
  readonly originalHtml: string
  readonly editedHtml: string
  readonly assets: Readonly<Record<string, string>>
  readonly onBlockedTable?: (table: BlockedDraftTable) => void
}): string {
  if (bodyOnly && originalHtml === editedHtml) return markdown
  const parsed = parseDocument(markdown, bodyOnly)
  const markdownOf = ({ start, end }: { readonly start: number; readonly end: number }) => markdown.slice(start, end)
  const markdownOfNode = ({ position }: typeof parsed.root.children[number]) => {
    if (position?.start.offset === undefined || position.end.offset === undefined) return ''
    const offset = parsed.bodyOffset ?? 0
    return markdownOf({ start: position.start.offset + offset, end: position.end.offset + offset })
  }
  if (originalHtml === editedHtml) return parsed.root.children.map(markdownOfNode).filter(Boolean).join('\n\n')

  const baseline = fragment(originalHtml)
  const edited = fragment(editedHtml)
  const mapped = new Map(partsOf(baseline).flatMap((part) => 'marker' in part ? [[blockKey(part.marker), part] as const] : []))
  const parts = partsOf(edited)
  const intact = new Set(parts.flatMap((part) => 'marker' in part ? [blockKey(part.marker)] : []))
  const comments = document.createTreeWalker(edited, NodeFilter.SHOW_COMMENT)
  for (let node = comments.nextNode(); node; node = comments.nextNode()) {
    const marker = readSourceMarker(node)
    if (marker && mapped.get(blockKey(marker))?.marker.protected && !intact.has(blockKey(marker))) {
      throw new Error(UNSAFE_DRAFT_PROJECTION)
    }
  }

  const serializer = createEditSerializer(baseline, assets)
  const tables = parsed.root.children.filter(({ type }) => type === 'table').map(markdownOfNode)
  const blocks: string[] = []
  let pending: Node[] = []
  const flush = () => {
    if (pending.length) blocks.push(serializer.serialize(pending))
    pending = []
  }
  for (const part of parts) {
    if (!('marker' in part)) {
      pending.push(part)
      continue
    }
    const original = mapped.get(blockKey(part.marker))
    if (!original || part.nodes.length === 0) {
      pending.push(...part.nodes)
      continue
    }
    // The browser may insert a new block just before the previous block's end marker.
    const match = part.nodes.findIndex((_, index) => original.nodes.every((node, offset) => node.isEqualNode(part.nodes[index + offset] ?? null)))
    if (match === -1) {
      const table = markdownOf(original.marker)
      const isolated = onBlockedTable !== undefined && isIsolatedTable(original, part) &&
        tables.filter((candidate) => candidate === table).length === 1
      if (original.marker.protected || isolated) {
        flush()
        try {
          blocks.push(original.marker.protected
            ? projectProtectedBlock(markdown, original.marker, original.nodes, part.nodes, bodyOnly, parsed.bodyOffset ?? 0)
            : serializer.serialize(part.nodes))
        } catch (error) {
          if (!isolated || !(error instanceof TableDraftProjectionError ||
            error instanceof Error && [UNSAFE_DRAFT_PROJECTION, FORMAT_DRAFT_PROJECTION].includes(error.message))) throw error
          const header = table.split(/\r?\n/, 1)[0].replace(/^\|\s*|\s*\|$/g, '').trim()
          onBlockedTable({ markdown: table, label: Array.from(header).slice(0, 60).join('') })
          blocks.push(table)
        }
        continue
      }
      pending.push(...part.nodes)
      continue
    }
    pending.push(...part.nodes.slice(0, match))
    flush()
    blocks.push(markdownOf(original.marker))
    pending.push(...part.nodes.slice(match + original.nodes.length))
  }
  flush()
  // Reference definitions are not rendered but unchanged source blocks can still depend on them.
  blocks.push(...parsed.root.children.filter(({ type }) => type === 'definition').map(markdownOfNode))
  return blocks.filter(Boolean).join('\n\n')
}

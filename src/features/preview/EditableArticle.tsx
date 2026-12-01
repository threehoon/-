import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { RenderedDocument, WechatTemplateId } from '../../core/types'
import type { StudioApi } from '@/app/use-studio'
import { reasonOf } from '@/app/text'
import { Icon } from '@/components/Icon'
import { inspectUrl } from '@/core/security/policy'
import { EditorToolbar, type EditorCommand } from '@/features/editor/EditorToolbar'
import {
  commitPlainContinuation, continuationAtCaret, finishHighlightAtBreak, highlightEndingAtCaret, isContinuationAtCaret,
  type HighlightEnd, type PlainContinuation,
} from '@/features/editor/highlight-break'
import { activeTypography, applyFontSize, runNativeTextStyle, type ActiveTypography } from '@/features/editor/typography'
import { ArticleHistory, bookmarkArticle, restoreArticleBookmark, type HistoryAction } from './article-history'
import { clipboardImage, LOCAL_IMAGE_ACCEPT, readLocalImage } from './local-image'
import { editedArticleText } from './article-text'
import { ProofingToolsButton } from './ArticleCheck'
import { articleTitleElement } from './issue-locations'
import './editor-proofing.css'

const FORMATS = {
  paragraph: ['formatBlock', 'p'],
  h1: ['formatBlock', 'h1'],
  h2: ['formatBlock', 'h2'],
  h3: ['formatBlock', 'h3'],
  bold: ['bold'],
  italic: ['italic'],
  strike: ['strikeThrough'],
  underline: ['underline'],
  quote: ['formatBlock', 'blockquote'],
  bullets: ['insertUnorderedList'],
  numbers: ['insertOrderedList'],
  rule: ['insertHorizontalRule'],
} as const

const TABLE_HTML = '<table><thead><tr><th>列名一</th><th>列名二</th></tr></thead><tbody><tr><td>内容</td><td>内容</td></tr></tbody></table><p><br></p>'

export interface ArticleLayout {
  readonly action?: ReactNode
  readonly focusAction?: ReactNode
  readonly tools?: ReactNode
  readonly draftAction?: ReactNode
  readonly article?: ReactNode
  readonly editing?: boolean
  readonly templateBlockReason?: string | null
}

interface ArticleProps {
  readonly document: RenderedDocument
  readonly template: WechatTemplateId | undefined
  readonly onEdit?: StudioApi['editBody']
  readonly onImageError?: (src: string) => void
  readonly hasPlatformEdits: boolean
  readonly onDiscard?: () => void
  readonly focused: boolean
  readonly onFocusChange?: (enabled: boolean) => void
  readonly focusCanvasControl?: ReactNode
  readonly renderLayout: (parts: ArticleLayout) => ReactNode
}

interface LayoutPosition {
  readonly range: Range | null
  readonly backwards: boolean
  readonly readingAnchor: Range | null
  readonly block: { path: readonly number[]; lineOffset: number } | null
  readonly top: number
  readonly scrollTop: number
  readonly pageScroll: number
}

function rangeIn(article: HTMLElement): Range | null {
  const selection = article.ownerDocument.getSelection()
  if (!selection?.rangeCount) return null
  const range = selection.getRangeAt(0)
  return article.contains(range.commonAncestorContainer) ? range.cloneRange() : null
}

function dropRange(article: HTMLElement, x: number, y: number): Range | null {
  const owner = article.ownerDocument
  const position = owner.caretPositionFromPoint?.(x, y)
  if (position && article.contains(position.offsetNode)) {
    const range = owner.createRange()
    range.setStart(position.offsetNode, position.offset)
    range.collapse(true)
    return range
  }
  const range = owner.caretRangeFromPoint?.(x, y)
  return range && article.contains(range.commonAncestorContainer) ? range : null
}

function imageDropInCode(range: Range): boolean {
  const origin = range.startContainer
  const element = origin instanceof Element ? origin : origin.parentElement
  return Boolean(element?.closest('pre,code'))
}

function restoreRange(article: HTMLElement, saved: Range | null, collapse = false): Range {
  const owner = article.ownerDocument
  const range = saved && article.contains(saved.commonAncestorContainer) ? saved.cloneRange() : owner.createRange()
  if (!article.contains(range.commonAncestorContainer)) {
    range.selectNodeContents(article.firstElementChild?.matches('section') ? article.firstElementChild : article)
    range.collapse(false)
  }
  if (collapse) range.collapse(false)
  article.focus({ preventScroll: true })
  const selection = owner.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  return range
}

function previewScroll(article: HTMLElement): HTMLElement | null {
  return article.closest('.preview__scroll')
}

function readingViewport(scroller: HTMLElement) {
  const view = scroller.ownerDocument.defaultView
  const bounds = scroller.getBoundingClientRect()
  let top = Math.max(0, bounds.top)
  const bottom = Math.min(view?.innerHeight ?? bounds.bottom, bounds.bottom)
  const panel = scroller.closest('.panel--preview')
  for (const bar of panel?.querySelectorAll<HTMLElement>('.action-bar__delivery, .ai-locator-host, .publish-review') ?? []) {
    const box = bar.getBoundingClientRect()
    if (box.height && box.top <= top + 1 && box.bottom > top && view?.getComputedStyle(bar).position === 'sticky') top = box.bottom
  }
  return { top, bottom }
}

function revealInitialCaret(article: HTMLElement) {
  const view = article.ownerDocument.defaultView
  const scroller = previewScroll(article)
  const selection = rangeIn(article)
  if (!view || !scroller || !selection?.collapsed) return
  const caretRect = selection.getClientRects?.()[0]
  // An empty editor may not report a caret rectangle; reveal its first line, not the whole article.
  const caretTop = caretRect?.top ?? article.getBoundingClientRect().top
  const caretBottom = caretRect?.bottom ?? caretTop + parseFloat(view.getComputedStyle(article).fontSize)
  const { top, bottom } = readingViewport(scroller)
  const nested = scroller.scrollHeight > scroller.clientHeight
  const delta = caretTop < top ? Math.floor(caretTop - top) : caretBottom > bottom ? Math.ceil(caretBottom - bottom) : 0
  if (!delta) return
  if (nested) scroller.scrollTop += delta
  else view.scrollBy(0, delta)
}

function blockPosition(article: HTMLElement, range: Range, line: DOMRect): LayoutPosition['block'] {
  const element = range.startContainer.parentElement
  const block = element?.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, td, th, div') ?? element
  if (!block || block === article || !article.contains(block)) return null
  const path: number[] = []
  for (let current = block; current !== article;) {
    const parent = current.parentElement
    if (!parent) return null
    path.push(Array.from(parent.children).indexOf(current))
    current = parent
  }
  return { path: path.reverse(), lineOffset: line.top - block.getBoundingClientRect().top }
}

function capturePosition(article: HTMLElement, saved: Range | null): LayoutPosition {
  const scroller = previewScroll(article)
  const scrollBounds = scroller?.getBoundingClientRect()
  const selection = article.ownerDocument.getSelection()
  const current = rangeIn(article)
  const range = current ?? saved
  const backwards = Boolean(current && selection && !current.collapsed && (
    selection.anchorNode !== current.startContainer || selection.anchorOffset !== current.startOffset
  ))
  const fallback = { range, backwards, readingAnchor: null, block: null, top: 0, scrollTop: scroller?.scrollTop ?? 0,
    pageScroll: article.ownerDocument.defaultView?.scrollY ?? 0 }
  if (!scroller || !scrollBounds) return fallback

  const viewport = readingViewport(scroller)
  const canvasBounds = article.getBoundingClientRect()
  const visibleTop = Math.max(viewport.top, canvasBounds.top)
  const visibleBottom = Math.min(viewport.bottom, canvasBounds.bottom)
  if (visibleTop >= visibleBottom) return fallback

  function at(anchor: Range | null, y?: number) {
    const line = anchor?.getClientRects()[0]
    if (!anchor || !line?.height || line.top < visibleTop - 1 || line.bottom > visibleBottom + 1 ||
      (y !== undefined && (y < line.top || y > line.bottom))) return null
    return { ...fallback, readingAnchor: anchor, block: blockPosition(article, anchor, line), top: line.top - viewport.top }
  }

  const selectedLine = range?.cloneRange()
  selectedLine?.collapse(backwards)
  const selectedPosition = at(selectedLine ?? null)
  if (selectedPosition) return selectedPosition

  // A link, image, or paragraph gap may be at the top. Probe bounded visible lines,
  // never use a browser hit whose caret actually points off screen or into another row.
  const inset = Math.min(8, canvasBounds.width / 4)
  for (let y = visibleTop + 4; y < visibleBottom; y += 12) {
    for (const x of [canvasBounds.left + inset, canvasBounds.left + canvasBounds.width / 2]) {
      const position = at(dropRange(article, x, y), y)
      if (position) return position
    }
  }
  return fallback
}

function restoreReadingPosition(article: HTMLElement, position: LayoutPosition) {
  const scroller = previewScroll(article)
  if (!scroller) return
  if (!position.scrollTop && !position.pageScroll) {
    scroller.scrollTop = 0
    return
  }
  const anchor = position.readingAnchor
  let lineTop = anchor && anchor.startContainer !== article ? anchor.getClientRects()[0]?.top : undefined
  if (lineTop === undefined && position.block) {
    let block: Element | null = article
    for (const index of position.block.path) block = block?.children.item(index) ?? null
    if (block) lineTop = block.getBoundingClientRect().top + position.block.lineOffset
  }
  if (lineTop === undefined) {
    scroller.scrollTop = position.scrollTop
    return
  }
  const change = lineTop - readingViewport(scroller).top - position.top
  if (scroller.scrollHeight > scroller.clientHeight) scroller.scrollTop += change
  else if (change !== 0) article.ownerDocument.defaultView?.scrollBy(0, change)
}

export function EditableArticle({ document, template, onEdit, onImageError, hasPlatformEdits, onDiscard, focused, onFocusChange, focusCanvasControl, renderLayout }: ArticleProps) {
  const [editSession, setEditSession] = useState<{ html: string; template: ArticleProps['template'] } | null>(null)
  const [isComposing, setIsComposing] = useState(false)
  const [reading, setReading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [link, setLink] = useState<{ readonly range: Range; readonly url: string } | null>(null)
  const canvas = useRef<HTMLElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const caret = useRef<Range | null>(null)
  const typographySelection = useRef<Range | null>(null)
  const [history] = useState(() => new ArticleHistory())
  const [historyAvailability, setHistoryAvailability] = useState({ undo: false, redo: false })
  const beforeSelection = useRef<ReturnType<typeof bookmarkArticle>>(null)
  const beforeBreak = useRef<HighlightEnd | null>(null)
  const plainContinuation = useRef<PlainContinuation | null>(null)
  const [typography, setTypography] = useState<ActiveTypography>({ fontId: '', size: '' })
  const pickerRange = useRef<Range | null>(null)
  const layoutPosition = useRef<LayoutPosition | null>(null)
  const enteringEdit = useRef(false)
  const readingImage = useRef(false)
  const composing = useRef(false)
  const endComposition = useRef<(() => void) | null>(null)
  const commanding = useRef(false)
  const lastHtml = useRef('')
  // Freeze the initial markup while editing. Applying a different template is the
  // only in-session operation that replaces the markup and resets its history.
  if (editSession && editSession.template !== template) {
    setEditSession({ html: document.html, template })
    setTypography({ fontId: '', size: '' })
    setError(null)
  }
  const hasEditSession = editSession !== null
  const editing = hasEditSession && onEdit !== undefined
  const html = editSession?.html ?? document.html
  const markup = useMemo(() => ({ __html: html }), [html])
  const templateBlockReason = reading ? '图片正在读取，插入完成后再切换模板。'
    : link ? '请先完成或取消链接编辑，再切换模板。'
      : isComposing ? '请先结束正在输入的文字，再切换模板。' : null

  useLayoutEffect(() => {
    const article = canvas.current
    if (!article) return
    caret.current = null
    typographySelection.current = null
    pickerRange.current = null
    beforeSelection.current = null
    beforeBreak.current = null
    plainContinuation.current = null
    history.clear()
    setHistoryAvailability({ undo: false, redo: false })
    lastHtml.current = article.innerHTML
  }, [editing, template, history])

  useLayoutEffect(() => {
    const article = canvas.current
    if (!article) return
    const position = layoutPosition.current
    layoutPosition.current = null
    const entering = enteringEdit.current
    enteringEdit.current = false
    if (!hasEditSession) {
      if (position) {
        editButton.current?.focus({ preventScroll: true })
        restoreReadingPosition(article, position)
      }
      return
    }
    if (article.getAttribute('contenteditable') === 'true') {
      // The title input stays mounted across layout changes; leave its caret alone.
      const active = article.ownerDocument.activeElement
      if (active instanceof HTMLInputElement && article.parentElement && active === articleTitleElement(article.parentElement)) return
      const saved = entering ? position?.readingAnchor : position?.range
      const waitForClick = entering && !saved && Boolean(position?.scrollTop ||
        (position?.pageScroll && article.getBoundingClientRect().top < 0))
      if (waitForClick) previewScroll(article)?.focus({ preventScroll: true })
      else article.focus({ preventScroll: true })
      if (saved && !composing.current && article.contains(saved.commonAncestorContainer)) {
        const selection = article.ownerDocument.getSelection()
        const [base, baseOffset, extent, extentOffset] = !entering && position?.backwards
          ? [saved.endContainer, saved.endOffset, saved.startContainer, saved.startOffset] as const
          : [saved.startContainer, saved.startOffset, saved.endContainer, saved.endOffset] as const
        if (selection && (selection.anchorNode !== base || selection.anchorOffset !== baseOffset ||
          selection.focusNode !== extent || selection.focusOffset !== extentOffset)) {
          selection.setBaseAndExtent(base, baseOffset, extent, extentOffset)
        }
      }
    } else if (position) {
      previewScroll(article)?.focus({ preventScroll: true })
    }
    if (position) restoreReadingPosition(article, position)
    if (entering && article.ownerDocument.activeElement === article) revealInitialCaret(article)
  }, [hasEditSession, focused])

  const refreshTypography = useCallback((article: HTMLElement, range: Range | null) => {
    if (composing.current) return
    const next = activeTypography(article, range)
    setTypography((previous) => previous.fontId === next.fontId && previous.size === next.size ? previous : next)
  }, [])

  function bookmark(article: HTMLElement) {
    const next = plainContinuation.current
    if (next) plainContinuation.current = isContinuationAtCaret(article, next) ? continuationAtCaret(article) : null
    return bookmarkArticle(article, plainContinuation.current !== null)
  }

  function commitContinuation(article: HTMLElement) {
    const next = plainContinuation.current
    if (next) commitPlainContinuation(article, next)
  }

  function update(article: HTMLElement, kind = '', record = true) {
    if (!onEdit || composing.current) return
    const selection = beforeSelection.current
    beforeSelection.current = null
    const nextHtml = article.innerHTML
    if (nextHtml === lastHtml.current) return
    if (record) history.record({ html: lastHtml.current, selection }, bookmark(article), kind)
    lastHtml.current = nextHtml
    onEdit(nextHtml, editedArticleText(article))
    const undo = history.available('undo')
    const redo = history.available('redo')
    setHistoryAvailability((previous) => previous.undo === undo && previous.redo === redo ? previous : { undo, redo })
  }

  function restoreHistory(action: HistoryAction, nativeAlreadyRan = false) {
    const article = canvas.current
    if (!article || !editing) return
    const selection = nativeAlreadyRan ? beforeSelection.current : bookmark(article)
    const next = composing.current || readingImage.current || link
      ? undefined
      : history.restore(action, { html: lastHtml.current, selection })
    if (!next && !nativeAlreadyRan) return
    // Reconcile a non-cancelable native history input before publishing the edit.
    article.innerHTML = next?.html ?? lastHtml.current
    const target = next ? next.selection : selection
    if (!restoreArticleBookmark(article, target)) restoreRange(article, null)
    plainContinuation.current = target?.plainContinuation ? continuationAtCaret(article) : null
    caret.current = rangeIn(article)
    typographySelection.current = caret.current
    setError(null)
    update(article, '', false)
    refreshTypography(article, caret.current)
  }

  useLayoutEffect(() => {
    const article = canvas.current
    if (!editing || !article) return
    const beforeInput = (event: InputEvent) => {
      if (commanding.current || composing.current || event.isComposing) return
      beforeSelection.current = bookmark(article)
      beforeBreak.current = event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak'
        ? highlightEndingAtCaret(article) : null
      const action = event.inputType === 'historyUndo' ? 'undo' : event.inputType === 'historyRedo' ? 'redo' : null
      if (action && event.cancelable) {
        event.preventDefault()
        restoreHistory(action)
      }
    }
    article.addEventListener('beforeinput', beforeInput)
    return () => article.removeEventListener('beforeinput', beforeInput)
  })

  function rememberCaret() {
    const article = canvas.current
    const range = article ? rangeIn(article) : null
    if (range) caret.current = range
  }

  function commitEdit(article: HTMLElement, operation: () => boolean): boolean {
    if (composing.current) return false
    // execCommand may fire input before returning; commit here exactly once.
    beforeSelection.current = bookmark(article)
    commanding.current = true
    let applied: boolean
    try {
      applied = operation()
    } finally {
      commanding.current = false
    }
    update(article)
    rememberCaret()
    refreshTypography(article, rangeIn(article))
    return applied
  }

  function runEdit(article: HTMLElement, command: string, value?: string): boolean {
    return commitEdit(article, () => {
      const applied = article.ownerDocument.execCommand(command, false, value)
      if (applied && command === 'insertText') commitContinuation(article)
      return applied
    })
  }

  function formatTypography(change: { family: string } | { size: number }): boolean {
    const article = canvas.current
    if (!article || !editing || composing.current || readingImage.current || link) return false
    setError(null)
    const saved = article.ownerDocument.activeElement === article ? rangeIn(article) : typographySelection.current
    if (!saved || !article.contains(saved.commonAncestorContainer) || !saved.toString().trim()) {
      setError('请先选中要调整字体或字号的正文文字。')
      return false
    }
    restoreRange(article, saved)
    const applied = commitEdit(article, () => 'family' in change
      ? runNativeTextStyle(article, 'fontName', change.family)
      : applyFontSize(article, change.size))
    if (!applied) setError('未能应用格式。请重新选中文字后再试。')
    return applied
  }

  const changeFocus = useCallback((enabled: boolean) => {
    const article = canvas.current
    if (!article || !onFocusChange || (enabled && !onEdit)) return
    layoutPosition.current = capturePosition(article, caret.current)
    if (enabled && !hasEditSession) {
      enteringEdit.current = true
      lastHtml.current = article.innerHTML
      setEditSession({ html: document.html, template })
    }
    onFocusChange(enabled)
  }, [document.html, hasEditSession, onEdit, onFocusChange, template])

  const closeLink = useCallback(() => {
    if (canvas.current && link) restoreRange(canvas.current, link.range)
    setError(null)
    setLink(null)
  }, [link])

  useEffect(() => () => {
    endComposition.current?.()
    endComposition.current = null
  }, [])

  useEffect(() => {
    const article = canvas.current
    if (!editing || !article) return
    const owner = article.ownerDocument
    function trackTypography() {
      if (!article) return
      refreshTypography(article, owner.activeElement === article ? rangeIn(article) : typographySelection.current)
    }
    function clearOutsideSelection(event: Event) {
      const target = event.target
      if (target instanceof Element && !article?.contains(target) && !target.closest('.editor-tools')) {
        typographySelection.current = null
        trackTypography()
      }
    }
    owner.addEventListener('focusin', clearOutsideSelection)
    // A click on non-focusable chrome can remove the selection without emitting focusin.
    owner.addEventListener('pointerup', clearOutsideSelection)
    owner.addEventListener('selectionchange', trackTypography)
    trackTypography()
    return () => {
      owner.removeEventListener('focusin', clearOutsideSelection)
      owner.removeEventListener('pointerup', clearOutsideSelection)
      owner.removeEventListener('selectionchange', trackTypography)
    }
  }, [editing, refreshTypography, template])

  useEffect(() => {
    if (!focused && !(editing && link)) return
    function handleEscape(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || composing.current) return
      // Leave Escape to native overlays before exiting the editor.
      if (window.document.querySelector(':is([popover]:popover-open, dialog[open])')) return
      event.preventDefault()
      if (editing && link) closeLink()
      else changeFocus(false)
    }
    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
  }, [changeFocus, closeLink, editing, focused, link])

  async function insertImage(file: File, at: Range | null) {
    const article = canvas.current
    if (!article || !editing) return
    if (readingImage.current) {
      setError('正在读取上一张图片，请稍后再试。')
      return
    }
    readingImage.current = true
    setReading(true)
    setError(null)
    try {
      const src = await readLocalImage(file)
      if (article.isConnected && composing.current) {
        await new Promise<void>((resolve) => { endComposition.current = resolve })
      }
      if (!article.isConnected || article.getAttribute('contenteditable') !== 'true') return
      const owner = article.ownerDocument
      // Decoding may finish after the author has moved to another field.
      const previousFocus = owner.activeElement
      const previousCaret = rangeIn(article)
      const moved = previousFocus instanceof HTMLElement && previousFocus !== owner.body && !article.contains(previousFocus)
      const previousSelection = moved && (previousFocus instanceof HTMLTextAreaElement || previousFocus instanceof HTMLInputElement)
        ? { field: previousFocus, start: previousFocus.selectionStart, end: previousFocus.selectionEnd, direction: previousFocus.selectionDirection }
        : null
      try {
        restoreRange(article, at, true)
        const image = owner.createElement('img')
        image.src = src
        image.alt = file.name.replace(/\.[^.]+$/, '') || '粘贴图片'
        image.style.cssText = 'max-width:100%;height:auto;vertical-align:middle;'
        if (!runEdit(article, 'insertHTML', image.outerHTML)) {
          throw new Error('没有插入图片。请将光标放在正文后再试。')
        }
      } finally {
        if (moved && previousFocus.isConnected) {
          if (previousCaret) restoreRange(article, previousCaret)
          previousFocus.focus({ preventScroll: true })
          if (previousSelection?.start != null && previousSelection.end != null) {
            previousSelection.field.setSelectionRange(previousSelection.start, previousSelection.end, previousSelection.direction ?? undefined)
          }
        }
      }
    } catch (cause) {
      if (article.isConnected) setError(reasonOf(cause))
    } finally {
      readingImage.current = false
      if (article.isConnected) setReading(false)
    }
  }

  function format(command: EditorCommand) {
    const article = canvas.current
    if (!article || !editing || composing.current || readingImage.current) return
    setError(null)
    const selected = rangeIn(article) ?? caret.current
    if (command === 'image') {
      pickerRange.current = selected?.cloneRange() ?? null
      picker.current?.click()
      return
    }
    const range = restoreRange(article, selected, command === 'table' || command === 'rule')
    if (command === 'link') {
      const existing = range.startContainer.parentElement?.closest('a')
      if (range.collapsed && existing && article.contains(existing)) range.selectNodeContents(existing)
      setLink({ range: range.cloneRange(), url: existing?.getAttribute('href') ?? '' })
      return
    }
    if (command === 'highlight') {
      const color = article.ownerDocument.defaultView?.getComputedStyle(article).getPropertyValue('--warn-soft').trim()
      if (color) runEdit(article, 'hiliteColor', color)
      return
    }
    if (command === 'table') {
      runEdit(article, 'insertHTML', TABLE_HTML)
      return
    }
    if (command === 'code') {
      const element = article.ownerDocument.createElement('code')
      const text = range.toString() || '代码'
      element.textContent = text
      // Keep the typography when the output is pasted outside the app.
      element.style.fontFamily = 'monospace'
      runEdit(article, 'insertHTML', element.outerHTML)
      return
    }
    const [operation, value] = FORMATS[command]
    runEdit(article, operation, value)
  }

  function applyLink() {
    const article = canvas.current
    if (!article || !link) return
    const verdict = inspectUrl(link.url)
    if (!verdict.allowed) {
      setError(`链接不能插入：${verdict.reason}。请输入 HTTP、HTTPS 或邮箱链接。`)
      return
    }
    const range = restoreRange(article, link.range)
    if (range.collapsed) {
      const anchor = article.ownerDocument.createElement('a')
      anchor.href = verdict.url
      anchor.textContent = verdict.url
      runEdit(article, 'insertHTML', anchor.outerHTML)
    } else {
      runEdit(article, 'createLink', verdict.url)
    }
    setError(null)
    setLink(null)
  }

  const action = onEdit ? (
    <button
      ref={editButton}
      type="button"
      className={`btn ${editing ? 'btn--ghost' : 'btn--secondary'}`}
      aria-controls="platform-article"
      disabled={reading}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        setError(null)
        setLink(null)
        if (canvas.current) layoutPosition.current = capturePosition(canvas.current, caret.current)
        if (editing) {
          if (canvas.current) update(canvas.current)
          caret.current = null
          typographySelection.current = null
          pickerRange.current = null
          setEditSession(null)
        } else {
          enteringEdit.current = true
          lastHtml.current = canvas.current?.innerHTML ?? document.html
          setEditSession({ html: document.html, template })
        }
      }}
    >
      <Icon name={editing ? 'check' : 'edit'} />
      {editing ? '完成编辑' : '编辑正文'}
    </button>
  ) : null

  const focusAction = (onEdit || focused) && onFocusChange ? (
    <button
      type="button"
      className="btn btn--secondary"
      aria-controls="platform-article"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => changeFocus(!focused)}
    >
      {focused ? '退出专注' : '专注编辑'}
    </button>
  ) : null

  const discard = (editing || hasPlatformEdits) && (
    <button type="button" className="btn btn--ghost btn--small editor-proof-discard" disabled={!hasPlatformEdits || !onDiscard || reading}
      aria-hidden={!hasPlatformEdits || undefined} aria-describedby={hasPlatformEdits ? 'article-patch-status' : undefined}
      title="已修改成稿，左侧原稿不变。"
      onClick={onDiscard}>撤销右侧改动</button>
  )
  const editStatus = hasPlatformEdits ? (
    <span id="article-patch-status" className="visually-hidden" role="status">已修改成稿，左侧原稿不变。</span>
  ) : null

  const tools = editing ? (
    <div className="article-edit">
      <div className="article-edit__toolbar">
        <EditorToolbar
          label="成稿格式工具栏"
          disabled={reading || link !== null || isComposing}
          history={historyAvailability}
          onHistory={restoreHistory}
          onCommand={format}
          typography={typography}
          onFontFamily={(family) => formatTypography({ family })}
          onFontSize={(size) => formatTypography({ size })}
        />
        <div className="article-edit__utilities">
          {focusCanvasControl}
          <ProofingToolsButton />
          {discard}
        </div>
      </div>
      <p className="visually-hidden" id="article-edit-hint">未开启联动时，编辑仅影响当前平台。选中文字可改字体和字号，也可拖入单张图片。</p>
      {editStatus}
      {link ? (
        <form
          className="field"
          onSubmit={(event) => {
            event.preventDefault()
            applyLink()
          }}
        >
          <label className="field__label" htmlFor="article-link-url">链接地址</label>
          <input
            autoFocus
            className="field__input"
            id="article-link-url"
            value={link.url}
            onChange={(event) => setLink({ range: link.range, url: event.currentTarget.value })}
          />
          <div className="article-edit__actions">
            <button type="submit" className="btn btn--secondary">应用链接</button>
            <button type="button" className="btn btn--ghost" onClick={closeLink}>取消</button>
          </div>
        </form>
      ) : null}

      <input
        ref={picker}
        type="file"
        accept={LOCAL_IMAGE_ACCEPT}
        hidden
        aria-label="选择本地图片"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          const at = pickerRange.current
          event.currentTarget.value = ''
          pickerRange.current = null
          if (file) void insertImage(file, at)
        }}
      />
      {reading ? <p className="article-edit__hint" role="status">正在读取图片…</p> : null}
      {error ? <p className="article-edit__error" role="alert">{error}</p> : null}
    </div>
  ) : null

  // Keep native HTML drops out of the editable article.
  const article = (
    <article
      key={template}
      id="platform-article"
      className="article"
      ref={canvas}
      contentEditable={editing || undefined}
      tabIndex={editing ? 0 : undefined}
      suppressContentEditableWarning
      role={editing ? 'textbox' : undefined}
      aria-multiline={editing ? true : undefined}
      aria-label={editing ? '成稿正文' : undefined}
      aria-describedby={editing ? 'article-edit-hint' : undefined}
      onBlur={editing ? (event) => {
        rememberCaret()
        typographySelection.current = rangeIn(event.currentTarget)
      } : undefined}
      onKeyDown={editing ? (event) => {
        if (event.defaultPrevented || event.altKey || (!event.metaKey && !event.ctrlKey) ||
            event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return
        const key = event.key.toLowerCase()
        if (key !== 'z' && (key !== 'y' || !event.ctrlKey || event.shiftKey)) return
        event.preventDefault()
        restoreHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo')
      } : undefined}
      onCompositionStart={editing ? (event) => {
        beforeSelection.current = bookmark(event.currentTarget)
        composing.current = true
        setIsComposing(true)
      } : undefined}
      onCompositionEnd={(event) => {
        composing.current = false
        setIsComposing(false)
        if (editing) {
          commitContinuation(event.currentTarget)
          update(event.currentTarget)
        }
        endComposition.current?.()
        endComposition.current = null
      }}
      onInput={editing ? (event) => {
        if (!event.nativeEvent.isComposing && !commanding.current) {
          const article = event.currentTarget
          const kind = event.nativeEvent.inputType
          if (kind === 'historyUndo' || kind === 'historyRedo') {
            restoreHistory(kind === 'historyUndo' ? 'undo' : 'redo', true)
            return
          }
          if (!composing.current && (kind === 'insertParagraph' || kind === 'insertLineBreak')) {
            plainContinuation.current = finishHighlightAtBreak(
              article, kind === 'insertLineBreak', beforeBreak.current, beforeSelection.current?.plainContinuation === true,
            )
          } else if (!composing.current && kind === 'insertText') {
            commitContinuation(article)
          }
          beforeBreak.current = null
          update(article, kind)
          refreshTypography(article, rangeIn(article))
        }
      } : undefined}
      onPaste={editing ? (event) => {
        event.preventDefault()
        const image = clipboardImage(event.clipboardData)
        if (image) {
          void insertImage(image, rangeIn(event.currentTarget) ?? caret.current)
          return
        }
        const text = event.clipboardData.getData('text/plain')
        if (text) runEdit(event.currentTarget, 'insertText', text)
      } : undefined}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = editing ? 'copy' : 'none'
      }}
      onDrop={(event) => {
        if (editing || event.dataTransfer.types.includes('Files')) event.preventDefault()
        if (!editing || !event.dataTransfer.types.includes('Files')) return
        const files = event.dataTransfer.files
        if (files.length !== 1) {
          setError('一次只能拖入一张图片。')
          return
        }
        const at = dropRange(event.currentTarget, event.clientX, event.clientY)
        if (!at) {
          setError('无法定位图片的插入位置，请把图片拖到正文文字旁再试。')
          return
        }
        if (imageDropInCode(at)) {
          setError('不能在代码里插入图片，请拖到普通正文段落再试。')
          return
        }
        void insertImage(files[0], at)
      }}
      onClick={editing ? (event) => event.preventDefault() : undefined}
      onErrorCapture={(event) => {
        if (!(event.target instanceof HTMLImageElement)) return
        const src = event.target.getAttribute('src')
        if (src !== null) onImageError?.(src)
      }}
      dangerouslySetInnerHTML={markup}
    />
  )

  const draftAction = !editing && hasPlatformEdits ? <>{editStatus}{discard}</> : null
  return renderLayout({ action, focusAction, tools, draftAction, article, editing, templateBlockReason })
}

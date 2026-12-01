const INLINE_FORMAT = 'strong,b,mark,span,font,code,del,em,i,u,s,strike,small,sub,sup'
const COLORED_FORMAT = 'strong,b,mark,span,font'

export interface HighlightEnd {
  readonly mark: HTMLElement
  readonly breaks: number
}

export interface PlainContinuation {
  readonly mark: HTMLElement
  readonly text: Text
  readonly original: string
}

function articleCaret(article: HTMLElement): Range | null {
  const selection = article.ownerDocument.getSelection()
  if (!selection?.rangeCount || !selection.isCollapsed || !article.contains(selection.anchorNode)) return null
  return selection.getRangeAt(0)
}

function highlightAt(article: HTMLElement, node: Node): HTMLElement | null {
  let mark: HTMLElement | null = null
  for (let ancestor = node instanceof HTMLElement ? node : node.parentElement;
    ancestor && ancestor !== article && ancestor.matches(INLINE_FORMAT); ancestor = ancestor.parentElement) {
    if (ancestor.matches(COLORED_FORMAT) && (ancestor.localName === 'mark' ||
      ancestor.style.backgroundColor || ancestor.style.color || ancestor.getAttribute('color'))) mark = ancestor
  }
  return mark
}

function shellOnly(range: Range, allowBreaks = false): boolean {
  const fragment = range.cloneContents()
  return !fragment.textContent && !fragment.querySelector(`:not(${allowBreaks ? 'br,' : ''}${INLINE_FORMAT})`)
}

export function highlightEndingAtCaret(article: HTMLElement): HighlightEnd | null {
  const caret = articleCaret(article)
  const mark = caret && highlightAt(article, caret.startContainer)
  if (!caret || !mark) return null
  const rest = caret.cloneRange()
  rest.setEnd(mark, mark.childNodes.length)
  return shellOnly(rest, true) ? { mark, breaks: mark.querySelectorAll('br').length } : null
}

export function continuationAtCaret(article: HTMLElement): PlainContinuation | null {
  const caret = articleCaret(article)
  const text = caret?.startContainer
  if (!caret || !(text instanceof Text) || !text.length || caret.startOffset !== 0) return null
  const mark = highlightAt(article, text)
  if (!mark) return null
  const before = caret.cloneRange()
  before.setStart(mark, 0)
  return shellOnly(before) ? { mark, text, original: text.data } : null
}

export function isContinuationAtCaret(article: HTMLElement, continuation: PlainContinuation): boolean {
  const caret = articleCaret(article)
  return caret?.startContainer === continuation.text && caret.startOffset === 0
}

/** Native insertion can enter the next existing mark. Move only the committed prefix, never its original text. */
export function commitPlainContinuation(article: HTMLElement, continuation: PlainContinuation): void {
  const { mark, text, original } = continuation
  const caret = articleCaret(article)
  const length = text.length - original.length
  if (!caret || caret.startContainer !== text || caret.startOffset !== length || length <= 0 ||
    !mark.contains(text) || !text.data.endsWith(original)) return
  const plain = article.ownerDocument.createTextNode(text.data.slice(0, length))
  text.deleteData(0, length)
  mark.before(plain)
  article.ownerDocument.getSelection()?.collapse(plain, length)
}

function liftBreaks(mark: HTMLElement, first: HTMLBRElement, wholeMark: boolean): HTMLBRElement | null {
  const tail = mark.ownerDocument.createRange()
  tail.selectNodeContents(mark)
  if (!wholeMark) tail.setStartBefore(first)
  // At a split inside highlighted text, leave the authored formatting on both fragments.
  if (!shellOnly(tail, true)) return null
  const breaks = Array.from(mark.querySelectorAll('br'))
  const moved = breaks.slice(breaks.indexOf(first))
  tail.deleteContents()
  mark.after(...moved)
  if (wholeMark || !mark.hasChildNodes()) mark.remove()
  return first
}

/** Keep the native split and lift only the breaks that would extend a finished mark. */
export function finishHighlightAtBreak(
  article: HTMLElement, soft: boolean, previous: HighlightEnd | null, continuing: boolean,
): PlainContinuation | null {
  const caret = articleCaret(article)
  if (!caret) return null
  const current = highlightAt(article, caret.startContainer)
  if (soft && continuing && current && caret.startContainer instanceof Text && caret.startOffset === 0) {
    // Repeated Shift+Enter can insert the next break inside the untouched right mark.
    const text = caret.startContainer
    const head = caret.cloneRange()
    head.setStart(current, 0)
    const count = head.cloneContents().querySelectorAll('br').length
    if (count && shellOnly(head, true)) {
      const moved = Array.from(current.querySelectorAll('br')).slice(0, count)
      head.deleteContents()
      current.before(...moved)
      article.ownerDocument.getSelection()?.collapse(text, 0)
    }
  } else if (soft && previous && previous.mark !== current && article.contains(previous.mark)) {
    const inserted = previous.mark.querySelectorAll('br')[previous.breaks]
    const { startContainer, startOffset } = caret
    if (inserted && liftBreaks(previous.mark, inserted, false) && startContainer instanceof Text && article.contains(startContainer)) {
      article.ownerDocument.getSelection()?.collapse(startContainer, startOffset)
    }
  } else if (current) {
    const breaks = current.querySelectorAll('br')
    let first = breaks[0]
    if (soft) {
      const before = caret.cloneRange()
      before.setStart(current, 0)
      // Native Shift+Enter can leave the real break and a trailing placeholder inside the mark.
      first = breaks[before.cloneContents().querySelectorAll('br').length - 1]
    }
    const moved = first && liftBreaks(current, first, !soft)
    if (moved?.parentNode) {
      const index = Array.from(moved.parentNode.childNodes).indexOf(moved)
      article.ownerDocument.getSelection()?.collapse(moved.parentNode, index + Number(soft))
    }
  }
  const next = (previous || continuing) && continuationAtCaret(article)
  return next && next.mark !== previous?.mark ? next : null
}

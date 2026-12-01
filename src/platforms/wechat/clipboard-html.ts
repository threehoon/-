const PHRASING = 'a,b,br,code,del,em,font,i,img,ins,kbd,mark,s,samp,small,span,strike,strong,sub,sup,u,var,wbr'

/** Keep a decorated label and its explanation in one paragraph when WeChat imports the list. */
export function wechatBodyClipboardHtml(html: string): string {
  if (typeof document === 'undefined' || !/<(?:strong|b)\b/i.test(html)) return html
  const template = document.createElement('template')
  template.innerHTML = html
  const listItems = new Set<Element>()
  let changed = false

  for (const strong of template.content.querySelectorAll<HTMLElement>('strong[style], b[style]')) {
    const { backgroundColor, display } = strong.style
    if (!backgroundColor || backgroundColor === 'transparent' || (display && display !== 'inline')) continue

    // Use a text-style carrier rather than relying on the receiving editor's bold-tag layout.
    const span = template.content.ownerDocument.createElement('span')
    for (const { name, value } of strong.attributes) span.setAttribute(name, value)
    span.style.display = 'inline'
    if (!span.style.fontWeight) span.style.fontWeight = 'bold'
    span.append(...strong.childNodes)
    strong.replaceWith(span)
    changed = true

    const item = span.closest('li')
    if (item && Array.from(item.children).every((child) => child.matches(PHRASING))) listItems.add(item)
  }

  for (const item of listItems) {
    // Tight Markdown lists emit text directly under <li>; retain the list and all authored breaks.
    const paragraph = template.content.ownerDocument.createElement('p')
    paragraph.style.margin = '0'
    paragraph.append(...item.childNodes)
    item.append(paragraph)
  }
  return changed ? template.innerHTML : html
}

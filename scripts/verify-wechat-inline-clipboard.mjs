import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5192/')
const destination = new URL('/__verify-wechat-inline-clipboard-destination', target)
const defaultChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const labels = ['动作与产出', '交付结果']
const descriptions = ['：说明', '：先读这行']
const continuation = '这里有特意保留的换行。'
const markdown = [
  '# 剪贴板回归样稿', '',
  `1. **${labels[0]}**${descriptions[0]}`,
  `2. **${labels[1]}**：~~${descriptions[1].slice(1)}~~\\`,
  `   ${continuation}`,
].join('\n')
const expectedPlain = `1. ${labels[0]}${descriptions[0]}\n2. ${labels[1]}${descriptions[1]}\n${continuation}`
const fixture = { labels, descriptions, continuation }

// 此样式只模拟接收端确实会把带背景的 strong/b 变成块级的情形；不是微信的样式或清洗器。
const receivingPage = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-receiving-fixture'">
<style>
  #body, #model { width: 680px; min-height: 160px; font: 16px/2 sans-serif; }
  #model strong[style*="background-color"], #model b[style*="background-color"] {
    display: block !important;
  }
</style>
<div id="body" role="textbox" aria-label="正文" contenteditable="true"></div>
<div id="model"></div>
<script nonce="receiving-fixture">
  document.querySelector('#body').addEventListener('paste', (event) => {
    window.pastePayload = {
      isTrusted: event.isTrusted,
      html: event.clipboardData.getData('text/html'),
      plain: event.clipboardData.getData('text/plain'),
    }
  });
</script>`

function measureList(root, { labels, descriptions, continuation }) {
  const items = [...root.querySelectorAll('ol > li')]
  function rect(item, needle) {
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT)
    for (let node; (node = walker.nextNode());) {
      const at = node.textContent.indexOf(needle)
      if (at === -1) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + needle.length)
      const rects = [...range.getClientRects()].filter(({ width, height }) => width > 0 && height > 0)
      if (rects.length !== 1) throw new Error(`预期 ${needle} 在一行内，实际有 ${rects.length} 个文字矩形`)
      const { left, right, top, height } = rects[0]
      return { left, right, y: top + height / 2 }
    }
    throw new Error(`列表项找不到文字: ${needle}`)
  }
  return {
    items: items.map((item, i) => ({
      label: rect(item, labels[i]),
      colon: rect(item, '：'),
      description: rect(item, descriptions[i].slice(1)),
    })),
    continuation: rect(items[1], continuation),
  }
}

function assertInline({ label, colon, description }, message) {
  const lineDelta = (a, b) => Math.abs(a.y - b.y)
  assert(lineDelta(label, colon) <= 2 && lineDelta(colon, description) <= 2 &&
    label.right <= colon.left + 1 && colon.right <= description.left + 1,
  `${message}：高亮、冒号、说明应从左到右同一行（y=${label.y}/${colon.y}/${description.y}）`)
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? (existsSync(defaultChrome) ? defaultChrome : chromium.executablePath()),
})
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: target.origin })
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.href === destination.href) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: receivingPage })
    return url.origin === target.origin ? route.continue() : route.abort()
  })

  const page = await context.newPage()
  page.setDefaultTimeout(5_000)
  await page.goto(target.href)
  const source = page.locator('#source-markdown')
  await source.fill(markdown)
  await page.getByRole('button', { name: '一键排版', exact: true }).click()
  await page.getByRole('tab', { name: /^公众号/u }).click()
  const preview = page.locator('.article')
  const previewStrong = preview.locator('ol > li strong[style*="background-color"]')
  assert.deepEqual(await previewStrong.allTextContents(), labels, '预览确实使用带背景色的 strong')
  const previewBackgrounds = await previewStrong.evaluateAll((nodes) => nodes.map((el) => el.style.backgroundColor))
  const previewMarkup = await preview.innerHTML()
  const previewLines = await preview.evaluate(measureList, fixture)
  previewLines.items.forEach((item, i) => assertInline(item, `预览第 ${i + 1} 项`))

  await page.getByRole('button', { name: '复制正文', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '正文已复制' }).first().waitFor()
  assert.equal(await source.inputValue(), markdown, '复制不应改写 Markdown')
  assert.equal(await preview.innerHTML(), previewMarkup, '兼容处理不应改写预览')

  const receiver = await context.newPage()
  receiver.setDefaultTimeout(5_000)
  await receiver.goto(destination.href)
  const body = receiver.getByRole('textbox', { name: '正文' })
  await body.press(process.platform === 'darwin' ? 'Meta+v' : 'Control+v')
  const clipboard = await receiver.evaluate(() => window.pastePayload)
  assert(clipboard?.isTrusted && clipboard.html, '键盘粘贴事件应携带真实的 text/html')
  assert.equal(clipboard.plain.replace(/\r\n/g, '\n'), expectedPlain, 'text/plain 保留列表、冒号和有意换行')
  if (process.env.OUT_DIR) {
    await mkdir(process.env.OUT_DIR, { recursive: true })
    await writeFile(join(process.env.OUT_DIR, 'wechat-clipboard.html'), clipboard.html)
  }

  const clipboardList = await receiver.evaluate(({ html, labels }) => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    return [...doc.querySelectorAll('ol > li')].map((item, i) => {
      const mark = [...item.querySelectorAll('[style]')].find((el) => el.textContent === labels[i] && el.style.backgroundColor)
      return {
        text: item.textContent,
        breaks: item.querySelectorAll('br').length,
        oneParagraph: item.children.length === 1 && item.firstElementChild.localName === 'p' && mark?.parentElement === item.firstElementChild,
        strike: item.querySelector('del')?.textContent,
        mark: mark && { tag: mark.localName, display: mark.style.display, weight: mark.style.fontWeight, background: mark.style.backgroundColor },
      }
    })
  }, { html: clipboard.html, labels })
  assert.deepEqual(clipboardList.map(({ text, breaks, oneParagraph, strike }) => ({ text, breaks, oneParagraph, strike })), [
    { text: labels[0] + descriptions[0], breaks: 0, oneParagraph: true, strike: undefined },
    { text: labels[1] + descriptions[1] + continuation, breaks: 1, oneParagraph: true, strike: descriptions[1].slice(1) },
  ], '富文本保留列表和段内样式；有删除线和显式换行的第二项仍是一段')
  assert.deepEqual(clipboardList.map(({ mark }) => mark?.background), previewBackgrounds, '富文本不丢高亮颜色')

  const pastedLines = await body.evaluate(measureList, fixture)
  assert(pastedLines.continuation.y > pastedLines.items[1].description.y + 2, '第二项有意换行在真实粘贴结果中仍另起一行')

  // 保留上面的 Chrome 默认富文本粘贴结果；模拟端单独消费同一真实 paste 事件提供的 HTML。
  // 不把 Chrome 默认插入后可能已重写的标签与样式，当成第三方收到的剪贴板内容。
  const model = receiver.locator('#model')
  await model.evaluate((el, html) => {
    const clipboardDoc = new DOMParser().parseFromString(html, 'text/html')
    el.replaceChildren(...clipboardDoc.body.childNodes)
  }, clipboard.html)
  const modeledLines = await model.evaluate(measureList, fixture)
  assert(modeledLines.continuation.y > modeledLines.items[1].description.y + 2, '模拟接收端也保留第二项有意换行')
  const rows = ({ items, continuation }) => ({ items: items.map(({ label, colon, description }) => [label.y, colon.y, description.y]), continuation: continuation.y })
  console.log(JSON.stringify({ clipboardMarks: clipboardList.map(({ mark }) => mark), preview: rows(previewLines), nativePaste: rows(pastedLines), model: rows(modeledLines) }))
  modeledLines.items.forEach((item, i) => assertInline(item, `模拟接收端第 ${i + 1} 项`))
  for (const { mark } of clipboardList) {
    assert.equal(mark.tag, 'span', '高亮只在公众号复制的 HTML 中改用 span')
    assert.equal(mark.display, 'inline', '剪贴板显式声明行内布局')
    assert(mark.weight === 'bold' || Number(mark.weight) >= 600, '剪贴板显式保留粗体')
  }
  console.log('通过：公众号正文富文本在模拟接收端可行内粘贴，同时保留第二项有意换行。')
} finally {
  await browser.close()
}

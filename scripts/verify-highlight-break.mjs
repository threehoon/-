import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5183/')
const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const commandKey = process.platform === 'darwin' ? 'Meta' : 'Control'
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? (existsSync(systemChrome) ? systemChrome : chromium.executablePath()),
})

const markdown = [
  '# 换行样稿', '',
  '1. **做错了，能不能当场看见？**',
  '2. **要不要负责人签字审批？**',
  '3. **出了后果，谁来承担？**', '',
  '选中这段做手动高亮', '',
  '这里是 **行尾重点**', '',
  '相邻高亮 **左重点**==右高亮==', '',
  '**内含 `x`**', '',
  '这是 **带色重点**：说明留在后面。',
].join('\n')
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
const page = await context.newPage()
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
await context.route('**/*', (route) => new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort())
const button = (name) => page.getByRole('button', { name, exact: true })
const article = page.locator('#platform-article')
const endOf = (locator) => locator.evaluate((el) => {
  el.closest('article').focus({ preventScroll: true })
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  getSelection().removeAllRanges()
  getSelection().addRange(range)
})
const measure = (locator, value) => locator.evaluate((el, text) => {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    if (!walker.currentNode.data.includes(text)) continue
    const parent = walker.currentNode.parentElement
    const block = parent.closest('li,p,div')
    const foreground = getComputedStyle(parent).color
    const weight = getComputedStyle(parent).fontWeight
    let highlighted = false
    for (let node = parent; node && node !== block; node = node.parentElement) {
      if (getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)') highlighted = true
    }
    return { highlighted, foreground, weight, block: block?.tagName, html: block?.innerHTML }
  }
  return null
}, value)

try {
  await page.goto(target.href)
  await page.locator('.workspace[aria-busy="false"]').waitFor()
  await page.locator('#source-markdown').fill(markdown)
  await button('一键排版').click()
  await page.locator('.status-chip[data-state="typeset"]').waitFor()
  await button('编辑正文').click()
  const list = article.locator('ol > li')
  const first = list.first().locator('strong')
  assert.equal((await measure(list.first(), '做错了')).highlighted, true)
  await endOf(first)
  await page.keyboard.press('Enter')
  assert.equal(await list.count(), 4, '回车仍新增一个编号条目')
  await page.keyboard.type('New plain item')
  if (process.env.OUT_DIR) await list.first().locator('..').screenshot({ path: join(process.env.OUT_DIR, 'highlight-break.png') })
  const newItem = await measure(list.nth(1), 'New plain item')
  const regular = await measure(article, '说明留在后面')
  console.log('Enter:', newItem)
  assert(newItem, '光标和文字留在新增的编号条目')
  assert.deepEqual([newItem.highlighted, newItem.foreground, newItem.weight], [false, regular.foreground, regular.weight], '新条目应恢复正文底色、文字颜色和字重')
  assert.equal((await measure(list.first(), '做错了')).highlighted, true, '前一个条目的蓝底保留')
  assert.equal((await measure(list.nth(2), '要不要负责人')).highlighted, true, '原来的下一条蓝底保留')

  const softTail = article.locator('p').filter({ hasText: '行尾重点' })
  await endOf(softTail.locator('strong'))
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('After soft break')
  const afterSoft = await measure(softTail, 'After soft break')
  assert(afterSoft && !afterSoft.highlighted && afterSoft.foreground === regular.foreground && afterSoft.weight === regular.weight)
  assert.equal(await softTail.locator('strong br').count(), 0, '软换行本身也不应被高亮包裹')

  const boldInParagraph = article.locator('p strong').last()
  await endOf(boldInParagraph)
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('New plain line')
  const newLine = await measure(article, 'New plain line')
  console.log('Shift+Enter:', newLine)
  assert(newLine && !newLine.highlighted && newLine.foreground === regular.foreground && newLine.weight === regular.weight)
  assert.match(newLine.html, /New plain line：说明留在后面。/, '软换行不丢掉后面的说明')
  assert.equal((await measure(article, '带色重点')).highlighted, true)
  await page.keyboard.press(`${commandKey}+z`)
  assert.equal(await measure(article, 'New plain line'), null, '撤销输入')
  await page.keyboard.press(`${commandKey}+z`)
  assert.equal(await article.locator('p').last().locator('br').count(), 0, '继续撤销恢复换行前的文本')
  await page.keyboard.press(`${commandKey}+Shift+z`)
  assert.equal(await article.locator('p').last().locator('br').count(), 1, '重做恢复换行')

  const manual = article.locator('p').filter({ hasText: '选中这段做手动高亮' })
  await manual.evaluate((el) => getSelection().selectAllChildren(el))
  await button('高亮').click()
  assert.equal((await measure(manual, '选中这段')).highlighted, true)
  await endOf(manual.locator('[style*="background-color"]').last())
  await page.keyboard.press('Enter')
  await page.keyboard.type('After manual highlight')
  const afterManual = await measure(article, 'After manual highlight')
  console.log('Manual highlight:', afterManual)
  assert(afterManual && !afterManual.highlighted && afterManual.foreground === regular.foreground && afterManual.weight === regular.weight)
  assert.equal((await measure(manual, '选中这段')).highlighted, true, '手动高亮原文不被清除')

  const edgeFailures = []
  for (const { end, key, token } of [
    { end: article.locator('p strong').filter({ hasText: '左重点' }), key: 'Shift+Enter', token: 'Before right mark' },
    { end: article.locator('p strong code'), key: 'Enter', token: 'After nested code' },
    { end: article.locator('p strong code'), key: 'Shift+Enter', token: 'Soft after nested code' },
  ]) {
    await endOf(end)
    await page.keyboard.press(key)
    await page.keyboard.type(token)
    const typed = await measure(article, token)
    if (!typed || typed.highlighted || typed.foreground !== regular.foreground || typed.weight !== regular.weight) {
      edgeFailures.push({ key, token, typed })
    }
    await page.keyboard.press(`${commandKey}+z`)
    await page.keyboard.press(`${commandKey}+z`)
  }
  assert.deepEqual(edgeFailures, [], '相邻或嵌套的高亮不会影响换行后新输入的文字')
  const left = article.locator('p strong').filter({ hasText: '左重点' })
  const right = article.locator('mark').filter({ hasText: '右高亮' })
  await endOf(left)
  await page.keyboard.press('Enter')
  await page.keyboard.press(`${commandKey}+z`)
  await page.keyboard.press(`${commandKey}+Shift+z`)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
  await cdp.send('Input.insertText', { text: '中文' })
  const composed = await measure(article, '中文')
  assert(composed && !composed.highlighted && composed.weight === regular.weight, '重做后在两个高亮之间组字，确认的文字仍为正文样式')
  assert.equal(await right.textContent(), '右高亮')
  assert.equal((await measure(right.locator('..'), '右高亮')).highlighted, true)
  assert.equal(await article.locator('p strong code').textContent(), 'x')
  await page.keyboard.press(`${commandKey}+z`)
  await page.keyboard.press(`${commandKey}+z`)

  await endOf(left)
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('After two breaks')
  const repeated = await measure(article, 'After two breaks')
  assert(repeated && !repeated.highlighted, '连续软换行后仍使用普通正文样式')
  assert.equal(await right.textContent(), '右高亮')
  assert.equal(await right.locator('..').locator(':scope > br').count(), 2)
  for (let index = 0; index < 3; index++) await page.keyboard.press(`${commandKey}+z`)

  for (const redo of [false, true]) {
    await endOf(left)
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.press('Delete')
    if (redo) {
      await page.keyboard.press(`${commandKey}+z`)
      await page.keyboard.press(`${commandKey}+Shift+z`)
    }
    const shortened = article.locator('mark').filter({ hasText: '高亮' })
    await page.keyboard.type('After delete')
    const typed = await measure(article, 'After delete')
    assert(typed && !typed.highlighted, `删除右侧高亮首字后，${redo ? '重做' : '直接'}输入均使用正文样式`)
    assert.equal(await shortened.textContent(), '高亮', '只删除指定文字，保留右侧高亮范围')
    for (let index = 0; index < 3; index++) await page.keyboard.press(`${commandKey}+z`)
  }
  assert.equal(await page.locator('#source-markdown').inputValue(), markdown, '源稿不变')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}

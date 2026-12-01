import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { resetWorkbench } from './reset-workbench.mjs'

const commandKey = process.platform === 'darwin' ? 'Meta' : 'Control'
const CJK_DRAFT = '# 性能样稿\n\n' + ('字'.repeat(100) + '\n\n').repeat(100)
const EDIT_LIMIT_MS = 300
const DEFAULT_PAPER_WIDTH = 677

export async function verifyEditorExperience({ page, context, source, trigger, copyBody, shot, png }) {
  const openEditor = page.getByRole('button', { name: '编辑正文', exact: true })
  const openFocus = page.getByRole('button', { name: '专注编辑', exact: true })
  const exitFocus = page.getByRole('button', { name: '退出专注', exact: true })
  const tools = page.getByRole('group', { name: '成稿格式工具栏' })
  const editor = page.getByRole('textbox', { name: '成稿正文' })
  const article = page.locator('.article')
  const canvas = page.locator('.preview-canvas')
  const scroll = page.locator('.preview__scroll')
  const divider = page.getByRole('separator', { name: '调整源稿与成稿宽度' })
  const tabs = page.getByRole('tab')
  const currentTab = (name) => page.getByRole('tab', { name, selected: true })
  const layout = { width: 1440, height: 900 }
  const scenarios = []
  const failures = []
  const evidence = {}
  const typeset = () => page.locator('.status-chip[data-state="typeset"]').waitFor()
  const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

  async function scenario(id, run) {
    try {
      await page.setViewportSize(layout)
      await resetWorkbench(page)
      await source.waitFor()
      await run()
      scenarios.push(id)
      console.log(`${id} passed`)
    } catch (cause) {
      console.error(`${id} failed:`, cause)
      await shot(`${id}-failure`).catch(() => undefined)
      failures.push(new Error(`${id}: ${cause.message}`, { cause }))
    }
  }

  async function render(markdown) {
    if (await source.evaluate((el) => el.readOnly)) await resetWorkbench(page)
    await source.fill(markdown)
    await trigger.click()
    await typeset()
  }

  // 手动保存：需要跨刷新保留稿件时显式保存，第一次保存会先问草稿名。
  async function saveDraft() {
    await page.getByRole('button', { name: '保存草稿', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '保存草稿' })
    if (await dialog.isVisible().catch(() => false)) {
      await dialog.getByRole('textbox', { name: '草稿名' }).fill('编辑体验验收稿')
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
    }
    await page.locator('.draft-status[data-state="saved"]').waitFor()
  }

  async function selectIn(locator, start, end = start) {
    await locator.evaluate((el, [from, to]) => {
      el.closest('[contenteditable]').focus({ preventScroll: true })
      const node = el.firstChild
      if (node?.nodeType !== Node.TEXT_NODE) throw new Error('验收段落不是以文字开始')
      window.getSelection().setBaseAndExtent(node, from, node, to)
    }, [start, end])
  }

  async function selectRenderedWord(locator, word) {
    await locator.evaluate((el, value) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const node = walker.currentNode
        const start = node.textContent.indexOf(value)
        if (start < 0) continue
        window.getSelection().setBaseAndExtent(node, start, node, start + value.length)
        return
      }
      throw new Error(`未找到正文选区：${value}`)
    }, word)
  }

  async function selection() {
    return editor.evaluate((el) => {
      const current = window.getSelection()
      return {
        inside: el.contains(current.anchorNode) && el.contains(current.focusNode),
        focused: document.activeElement === el,
        collapsed: current.isCollapsed,
        offset: current.anchorOffset,
        text: current.toString(),
      }
    })
  }

  async function expectSource(expected) {
    await page.waitForFunction((value) => document.querySelector('#source-markdown').value === value, expected)
    assert.equal(await source.inputValue(), expected)
  }

  async function visibleOutline(locator) {
    return locator.evaluate((el) => {
      const css = getComputedStyle(el)
      return document.activeElement === el && css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) >= 2
    })
  }

  async function hasEditorFocusGuide() {
    return editor.evaluate((el) => {
      const paper = getComputedStyle(el.closest('.preview-canvas'))
      return document.activeElement === el && getComputedStyle(el).outlineStyle === 'none' &&
        paper.borderInlineStartStyle === 'solid' && paper.borderInlineStartColor !== paper.borderInlineEndColor
    })
  }

  async function clipboardHtml() {
    return page.evaluate(async () => {
      const [item] = await navigator.clipboard.read()
      return (await item.getType('text/html')).text()
    })
  }

  async function copyCurrentBody() {
    await copyBody.click()
    await page.getByText(/正文已复制为富文本/).waitFor()
    return clipboardHtml()
  }

  async function pasteImage() {
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 80
      canvas.height = 48
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#1b365d'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })])
    })
    await page.keyboard.press(`${commandKey}+V`)
  }

  async function chooseImage(button, name, buffer) {
    const chooser = page.waitForEvent('filechooser')
    await button.click()
    await (await chooser).setFiles({ name, mimeType: 'image/png', buffer })
  }

  async function measuredEdit(expected, eventName, action) {
    const hasEdits = expected !== '字'.repeat(100)
    await page.evaluate(({ expected, eventName, hasEdits }) => {
      const article = document.getElementById('platform-article')
      window.qaEdit = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 3000)
        article.addEventListener(eventName, () => {
          const started = performance.now()
          requestAnimationFrame(() => {
            clearTimeout(timer)
            const observed = article.querySelector('p').textContent === expected
            const committed = Boolean(document.querySelector('#article-patch-status'))
            resolve(observed && committed === hasEdits ? performance.now() - started : null)
          })
        }, { capture: true, once: true })
      })
    }, { expected, eventName, hasEdits })
    await action()
    const elapsed = await page.evaluate(() => window.qaEdit)
    assert(elapsed !== null && elapsed <= EDIT_LIMIT_MS,
      `${eventName} 后约 10,000 字成稿未在 ${EDIT_LIMIT_MS}ms 内显示已提交编辑（实测 ${elapsed ?? '无匹配'}）`)
    await expectSource(CJK_DRAFT)
    return Math.round(elapsed * 10) / 10
  }

  await scenario('A01', async () => {
    await source.fill(CJK_DRAFT)
    const start = performance.now()
    await trigger.click()
    await typeset()
    const typesetMs = Math.round(performance.now() - start)
    assert(typesetMs > 0 && typesetMs < 2000, `10,000 字从点击到显示已排版耗时异常：${typesetMs} 毫秒`)
    assert.equal(await page.locator('.preview-banner').count(), 0, '顶栏已显示排版成功，成稿不应重复提示')
    await openEditor.press('Enter')
    assert(await hasEditorFocusGuide(), '键盘进入右侧编辑后应有单侧焦点提示，而非整圈描边')
    assert(await tools.evaluate((el) => !el.closest('.preview__scroll')))
    const toolTop = (await tools.boundingBox())?.y
    assert(await scroll.evaluate((el) => {
      el.scrollTop = el.scrollHeight
      return el.scrollTop > 0
    }), '长文没有独立滚动区域')
    assert.equal((await tools.boundingBox())?.y, toolTop, '滚动正文时工具栏一起滚动')
    await scroll.evaluate((el) => { el.scrollTop = 0 })

    const first = editor.locator('p').first()
    const firstChars = (value) => '字字' + value + '字'.repeat(98)
    await selectIn(first, 2)
    const committedInputMs = await measuredEdit(firstChars('中'), 'input', () => page.keyboard.insertText('中'))
    assert.deepEqual(await selection(), { inside: true, focused: true, collapsed: true, offset: 3, text: '' })
    await page.keyboard.press('Backspace')
    await expectSource(CJK_DRAFT)

    const cdp = await context.newCDPSession(page)
    let chromiumCompositionMs
    try {
      // This uses Chromium's composition pipeline, not macOS input source/candidate UI.
      await cdp.send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 })
      assert.match(await first.innerText(), /zhongwen/, '合成中的候选文本没有进入右侧暂态')
      await frame()
      assert.equal(await source.inputValue(), CJK_DRAFT, '候选文字尚未提交就写回源稿')
      chromiumCompositionMs = await measuredEdit(firstChars('中文'), 'compositionend', () =>
        cdp.send('Input.insertText', { text: '中文' }))
    } finally {
      await cdp.detach()
    }
    assert.deepEqual(await selection(), { inside: true, focused: true, collapsed: true, offset: 4, text: '' })
    await page.keyboard.press('Backspace')
    const deleteMs = await measuredEdit(firstChars(''), 'input', () => page.keyboard.press('Backspace'))
    await selectIn(first, 2, 4)
    assert.equal((await selection()).text, '字字')
    await page.evaluate(() => navigator.clipboard.writeText('粘贴'))
    const pasteMs = await measuredEdit('字字粘贴' + '字'.repeat(96), 'input', () => page.keyboard.press(`${commandKey}+V`))
    assert((await selection()).collapsed && (await selection()).focused, '粘贴后没有保留编辑焦点和折叠光标')
    await page.keyboard.press(`${commandKey}+Z`)
    assert.equal(await first.innerText(), firstChars(''))
    await page.keyboard.press(`${commandKey}+Shift+Z`)
    assert.match(await first.innerText(), /^字字粘贴/u)
    await expectSource(CJK_DRAFT)
    assert.match(await copyCurrentBody(), /字字粘贴/)
    evidence.performanceMs = { typesetMs, committedInputMs, chromiumCompositionMs, deleteMs, pasteMs, limit: EDIT_LIMIT_MS }
    evidence.inputMethod = 'Chromium CDP composition simulation and committed input; native macOS IME not exercised'
    await shot('11-chinese-committed-1440')
  })

  await scenario('A02', async () => {
    const draft = [
      '---', 'title: 元信息标题', 'custom: "  原样  "', '---', '', '# 独立首标题', '', '只改这一段。', '',
      '留住 [外链原字](https://example.test/reference "原样标题") 与 *斜体*。', '',
      '| 项目 | 说明 |', '| :--- | ---: |', '| 降级单元 | 单元乙 |', '', '![配对原图](./images/local.png)', '', '原样收尾。', '',
    ].join('\n')
    await source.fill(draft)
    await chooseImage(page.getByRole('button', { name: '选择文件' }), 'local.png', png)
    await trigger.click()
    await typeset()
    await tabs.filter({ hasText: '百家' }).click()
    assert.equal(await article.locator('table').count(), 0, '验收平台未降级表格')
    assert.equal(await article.locator('a[href="https://example.test/reference"]').count(), 0, '验收平台未降级外链')
    await page.waitForFunction(() => [...document.images].some((img) => img.alt === '配对原图' && img.naturalWidth > 0))
    assert.equal(await page.locator('.article-title').innerText(), '元信息标题')
    await openEditor.click()
    await page.getByRole('button', { name: '完成编辑', exact: true }).click()
    assert.equal(await source.inputValue(), draft, '只进出编辑态改写了源稿')
    await openEditor.click()
    await selectIn(editor.getByText('只改这一段。', { exact: true }), 0, 2)
    await page.keyboard.insertText('更新')
    const title = page.getByLabel('当前平台标题')
    await title.fill('验收手填标题')
    await expectSource(draft)
    assert.equal(await title.inputValue(), '验收手填标题')
    await selectRenderedWord(editor.getByText(/降级单元/).last(), '降级单元')
    await page.keyboard.insertText('右侧表格改动')
    await page.locator('#article-patch-status').filter({ hasText: /已修改成稿/ }).waitFor()
    assert.match(await editor.innerText(), /右侧表格改动/)
    assert.equal(await source.inputValue(), draft, '降级表格的修改破坏了公共源稿')
    assert(!(await copyBody.isDisabled()), '保留的右侧修改应仍可复制')
    assert((await page.locator('.compat__message').allTextContents()).some((message) => /表格.*样式不再保留/u.test(message)))
    const pending = page.waitForEvent('dialog')
    const copying = copyCurrentBody()
    const confirmation = await pending
    await confirmation.accept()
    assert.match(confirmation.message(), /兼容性提示（1 项）.*只保留链接文字/su, '只为确实丢失的外链地址确认')
    assert.doesNotMatch(await copying, /https:\/\/example\.test\/reference/u)
    await selectRenderedWord(editor.locator('p').filter({ hasText: '外链原字' }), '外链原字')
    await page.keyboard.insertText('资料已归档')
    const dialogs = []
    const observeDialog = async (dialog) => { dialogs.push(dialog.message()); await dialog.dismiss() }
    page.on('dialog', observeDialog)
    try {
      assert.match(await copyCurrentBody(), /右侧表格改动/)
      assert.deepEqual(dialogs, [], '没有实际发布风险的表格样式降级不应拦截复制')
      assert.equal(await source.inputValue(), draft, '移除成稿的链接文字不会影响源稿')
    } finally {
      page.off('dialog', observeDialog)
    }
    await shot('12-degraded-table-warning-1440')
  })

  await scenario('A03', async () => {
    const draft = '# 编辑验收\n\n加粗字、标记字。\n\n本地图片位置。'
    await render(draft)
    await openEditor.click()
    const first = editor.locator('p').first()
    await selectIn(first, 4, 7)
    await tools.getByRole('button', { name: '高亮', exact: true }).click()
    assert.match(await first.innerHTML(), /background-color:[^>]+>标记字/)
    assert.equal(await source.inputValue(), draft, '高亮不能写入 Markdown')
    await tabs.nth(1).click()
    assert(!(await copyBody.isDisabled()), '只加高亮不能让其他平台过期')
    await tabs.first().click()
    await openEditor.click()
    await selectIn(first, 0, 3)
    await tools.getByRole('button', { name: '加粗', exact: true }).click()
    await expectSource(draft)
    assert.match(await first.innerHTML(), /<(?:b|strong)>加粗字/)
    const imageButton = tools.getByRole('button', { name: '插入图片', exact: true })
    const last = editor.locator('p').last()
    await selectIn(last, 4)
    await chooseImage(imageButton, '损坏.png', Buffer.from('invalid PNG fixture'))
    await page.getByText(/浏览器无法打开这张图片/).waitFor()
    assert.equal(await source.inputValue(), draft)
    assert.equal(await editor.locator('img').count(), 0)
    await selectIn(last, 4)
    await pasteImage()
    await page.waitForFunction(() => [...document.querySelectorAll('.article img')].some((img) => img.naturalWidth === 80))
    assert.match(await last.innerHTML(), /本地图片<img[^>]+>位置。/)
    await expectSource(draft)
    await tabs.nth(1).click()
    assert.equal(await article.locator('img').count(), 0, '右侧插入的图片不应影响其它平台')
    await tabs.first().click()
    assert.equal(await article.locator('img').count(), 1)
    const copied = await copyCurrentBody()
    assert.match(copied, /data:image\/png;base64,/)
    assert.match(copied, /background-color:[^>]+>标记字/)
    await shot('13-inline-edit-image-1440')

    let rerenderPrompt = null
    const observePrompt = async (dialog) => { rerenderPrompt = dialog.message(); await dialog.dismiss() }
    page.on('dialog', observePrompt)
    try {
      await trigger.click()
      await typeset()
    } finally {
      page.off('dialog', observePrompt)
    }
    assert.equal(rerenderPrompt, null, '相同基线重新排版不应该询问是否覆盖')
    await page.waitForFunction(() => [...document.querySelectorAll('.article img')].some((img) => img.naturalWidth === 80))
    assert.equal(await source.inputValue(), draft, '重新排版不能改动原稿')
    assert.match(await article.innerHTML(), /<(?:b|strong)\b[^>]*>加粗字/)
    assert.match(await article.innerHTML(), /background-color:[^>]+>标记字/)
  })

  await scenario('A04', async () => {
    const draft = '# 平台状态验收\n\n甲乙丙丁。'
    await render(draft)
    await openEditor.click()
    const first = editor.locator('p').first()
    await selectIn(first, 2)
    await editor.evaluate(() => {
      document.execCommand('insertText', false, '最新')
      Array.from(document.querySelectorAll('button')).find((button) => button.textContent.trim() === '复制正文').click()
    })
    await page.getByText(/正文已复制为富文本/).waitFor()
    const copied = await clipboardHtml()
    assert.match(copied, /甲乙最新丙丁/)
    assert.doesNotMatch(copied, /data-uma-source|<!--uma-source:/, '复制输出泄漏了内部映射标记')
    await selectIn(first, 4)
    await editor.evaluate(() => {
      document.execCommand('insertText', false, '切换')
      document.querySelectorAll('[role=tab]')[1].click()
    })
    await currentTab(/头条/).waitFor()
    assert.match(await article.innerText(), /甲乙丙丁/)
    assert.doesNotMatch(await article.innerText(), /最新|切换/)
    assert(!(await copyBody.isDisabled()), '其他平台不因右侧修改而过期')
    assert(await openFocus.isVisible())
    await expectSource(draft)
    await tabs.first().click()
    assert.match(await article.innerText(), /甲乙最新切换丙丁/)
    assert.equal(await source.evaluate((el) => el.readOnly), true)
    const imageButton = tools.getByRole('button', { name: '插入图片', exact: true })
    await openEditor.click()
    await selectIn(first, 0)
    await chooseImage(imageButton, '公众号独立图片.png', png)
    await article.getByRole('img', { name: '公众号独立图片' }).waitFor()
    assert.match(await copyCurrentBody(), /公众号独立图片/u)
    await tabs.nth(1).click()
    await openEditor.click()
    await page.getByLabel('当前平台标题').fill('头条独立标题')
    await selectIn(first, 2)
    await page.keyboard.insertText('头条稿')
    await selectIn(first, 0)
    await chooseImage(imageButton, '头条独立图片.png', png)
    await article.getByRole('img', { name: '头条独立图片' }).waitFor()
    assert.doesNotMatch(await copyCurrentBody(), /公众号独立图片/u)
    await tabs.first().click()
    assert.equal(await article.getByRole('img', { name: '头条独立图片' }).count(), 0)
    assert.match(await article.innerText(), /甲乙最新切换丙丁/)
    assert.equal(await page.locator('.article-title').innerText(), '平台状态验收')
    await shot('14-other-platform-independent-1440')
    await openEditor.click()
    await selectRenderedWord(first, '最新')
    await editor.evaluate(() => {
      document.execCommand('insertText', false, '紧接重排最新')
      Array.from(document.querySelectorAll('button')).find((button) => button.textContent.trim() === '一键排版').click()
    })
    await typeset()
    assert.match(await article.innerText(), /甲乙紧接重排最新切换丙丁/)
    await expectSource(draft)
    await tabs.nth(1).click()
    assert.equal(await page.locator('.article-title').innerText(), '头条独立标题')
    assert.match(await article.innerText(), /甲乙头条稿丙丁/)
    await article.getByRole('img', { name: '头条独立图片' }).waitFor()
    assert.match(await copyCurrentBody(), /头条独立图片/u)
    assert.equal(await article.getByRole('img', { name: '公众号独立图片' }).count(), 0)
  })

  async function measureSplit() {
    const [left, right, paper, handle] = await Promise.all([
      page.locator('.panel--source').boundingBox(), page.locator('.panel--preview').boundingBox(),
      canvas.boundingBox(), divider.boundingBox(),
    ])
    assert(left && right && paper && handle)
    return { left: left.width, right: right.width, paper: paper.width, handle: handle.width }
  }

  async function dragDivider(x) {
    const handle = await divider.boundingBox()
    assert(handle)
    const y = handle.y + Math.min(110, handle.height / 2)
    await page.mouse.move(handle.x + handle.width / 2, y)
    await page.mouse.down()
    await page.mouse.move(x, y, { steps: 8 })
    await page.mouse.up()
    await frame()
  }

  function near(actual, expected, message) {
    assert(Math.abs(actual - expected) <= 1, `${message}: ${actual}px（预期 ${expected}px）`)
  }

  async function noOverflow() {
    return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
  }

  await scenario('A05', async () => {
    const draft = '# 分栏验收\n\n甲乙丙丁。'
    await render(draft)
    const previewWidth = (await canvas.boundingBox()).width
    await openEditor.click()
    await selectIn(editor.locator('p').first(), 1, 3)
    const widths = []
    for (const [width, height, leftMin, rightMin] of [[1440, 900, 380, 520], [1024, 768, 320, 480]]) {
      await page.setViewportSize({ width, height })
      await divider.press('Enter')
      await frame()
      const normal = await measureSplit()
      assert(normal.handle >= 12, `分隔线命中不足 12px: ${normal.handle}`)
      assert(await divider.getAttribute('aria-valuenow'), '手柄未公布宽度值')
      assert(await divider.evaluate((el) => getComputedStyle(el).cursor === 'col-resize'))
      await selectIn(editor.locator('p').first(), 1, 3)
      await dragDivider(1)
      const leftEdge = await measureSplit()
      near(leftEdge.left, leftMin, `${width}px 左栏下限`)
      assert(leftEdge.right > normal.right && leftEdge.paper >= normal.paper, `${width}px 向左拖未拓宽成稿栏，或意外缩窄了画布`)
      assert.equal((await selection()).text, '乙丙', `${width}px 拖动丢失选区`)
      assert(await tools.evaluate((el) => [...el.querySelectorAll('button')].every((button) => {
        if (!button.getClientRects().length) return true
        const area = el.getBoundingClientRect()
        const box = button.getBoundingClientRect()
        return box.left >= area.left - 1 && box.right <= area.right + 1
      })), '编辑工具栏横向被裁切')
      await shot(`15-divider-left-${width}`)
      await dragDivider(width - 1)
      const rightEdge = await measureSplit()
      near(rightEdge.right, rightMin, `${width}px 右栏下限`)
      assert(rightEdge.paper < normal.paper, `${width}px 右栏变窄后画布仍未适应`)
      const beforeMove = rightEdge.left
      await page.mouse.move(40, 100, { steps: 4 })
      near((await measureSplit()).left, beforeMove, '释放鼠标后仍在拖动')
      await shot(`16-divider-right-${width}`)
      await divider.dblclick()
      await frame()
      near((await measureSplit()).left, normal.left, '双击未恢复默认')
      await divider.press('ArrowLeft')
      await frame()
      const keyboardLeft = await measureSplit()
      near(keyboardLeft.left, normal.left - 24, '方向键左移未调整 24px')
      await divider.press('ArrowRight')
      await frame()
      near((await measureSplit()).left, normal.left, '方向键右移未调整 24px')
      assert(await visibleOutline(divider), '键盘分隔线焦点不可见')
      await divider.press('ArrowLeft')
      await divider.press('Enter')
      await frame()
      near((await measureSplit()).left, normal.left, 'Enter 未恢复默认')
      assert(await noOverflow(), `${width}px 页面级横向溢出`)
      widths.push({ width, default: normal, leftEdge, rightEdge })
    }
    await page.setViewportSize(layout)
    await dragDivider(1)
    await page.getByRole('button', { name: '完成编辑', exact: true }).click()
    near((await canvas.boundingBox()).width, previewWidth, '分栏改变了现有平台预览宽度')
    assert.equal(await source.inputValue(), draft)
    await openEditor.click()
    await page.setViewportSize({ width: 820, height: 860 })
    assert(!(await divider.isVisible()), '820px 不应显示分栏把手')
    assert(await noOverflow(), '820px 页面级横向溢出')
    await tools.scrollIntoViewIfNeeded()
    await shot('17-editor-stack-820')
    evidence.splitWidths = widths

    // Regression: long warnings scroll in their own panel, without taking room from the editor.
    await page.setViewportSize({ width: 1024, height: 768 })
    await divider.press('Enter')
    const tables = Array.from({ length: 8 }, (_, i) => `| 第一列 | ${i} |\n| --- | --- |\n| 单元 | ABC |`)
    await render('# 警告布局验收\n\n普通正文。\n\n' + tables.join('\n\n'))
    await tabs.filter({ hasText: '百家' }).click()
    await openEditor.click()
    await selectRenderedWord(editor.getByText(/单元/).first(), '单元')
    await page.keyboard.insertText('改动')
    await page.locator('#article-patch-status').filter({ hasText: /已修改成稿/ }).waitFor()
    const compatibility = page.getByRole('button', { name: '发布前总览', exact: true })
    await compatibility.press('Enter')
    const crowdedLayout = await scroll.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const list = document.querySelector('#publish-review-details .inspection-popover__body')
      return {
        visibleBodyPx: Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0),
        listScrolls: list.scrollHeight > list.clientHeight,
        articleScrolls: el.scrollHeight > el.clientHeight,
      }
    })
    assert(crowdedLayout.visibleBodyPx >= 140 && crowdedLayout.listScrolls && crowdedLayout.articleScrolls,
      `1024px 警告清单遮住了正文或没有独立滚动：${JSON.stringify(crowdedLayout)}`)
    evidence.crowdedLayout = crowdedLayout
    await shot('22-compact-warning-list-1024')
    await page.keyboard.press('Escape')
  })

  await scenario('A06', async () => {
    const paragraphs = Array.from({ length: 52 }, (_, index) => `段落${index + 1}：本段有明确的定位文本。`)
    const longWord = 'w'.repeat(180)
    const wideTable = ['短字列', '---', '内容'].map((cell) => '|' + (` ${cell} |`).repeat(60)).join('\n')
    const wideCode = '```txt\n' + longWord + '\n```'
    const draft = ['# 专注验收', ...paragraphs, wideTable, wideCode].join('\n\n')
    await render(draft)
    await openFocus.click()
    await editor.waitFor()
    assert(await hasEditorFocusGuide(), '点击进入专注编辑后应有单侧焦点提示，而非整圈描边')
    assert(!(await source.isVisible()) && !(await divider.isVisible()) && !(await tabs.first().isVisible()))
    assert.match(await page.locator('#platform-panel').getAttribute('aria-labelledby'), /platform/)
    assert(!(await copyBody.isDisabled()))
    assert(await noOverflow())
    const wideBlocks = {}
    for (const tag of ['table', 'pre']) {
      const dimensions = await editor.locator(tag).evaluate((el) => {
        el.scrollLeft = el.scrollWidth
        const measured = {
          viewportPx: el.clientWidth, contentPx: el.scrollWidth,
          articlePx: el.closest('article').clientWidth, scrollLeft: el.scrollLeft,
        }
        el.scrollLeft = 0
        return measured
      })
      assert(dimensions.viewportPx <= dimensions.articlePx && dimensions.scrollLeft > 0,
        `专注模式中的超宽 ${tag} 没有块内滚动：${JSON.stringify(dimensions)}`)
      wideBlocks[tag] = dimensions
    }
    evidence.focusWideBlocks = wideBlocks
    await exitFocus.click()
    await divider.waitFor()
    assert(await editor.isVisible(), '退出专注错误地完成了编辑')
    await dragDivider(510)
    const split = await measureSplit()
    const anchor = editor.locator('p').nth(30)
    await anchor.scrollIntoViewIfNeeded()
    await selectIn(anchor, 0, 4)
    const selectionBefore = await selection()
    const scrollBefore = await scroll.evaluate((el) => el.scrollTop)
    assert(scrollBefore > 0, '没有建立长文阅读位置')
    await editor.evaluate((el) => { window.qaOriginalEditor = el })
    await openFocus.click()
    assert(await editor.evaluate((el) => window.qaOriginalEditor === el), '专注模式重新挂载了编辑器')
    assert.deepEqual(await selection(), selectionBefore, '进入专注丢失光标选区或焦点')
    near((await canvas.boundingBox()).width, DEFAULT_PAPER_WIDTH, '专注模式没有使用默认画布宽度')
    assert(await tools.evaluate((el) => !el.closest('.preview__scroll')))
    await page.keyboard.insertText('已在专注修改')
    const modified = paragraphs[30].replace(/^.{4}/u, '已在专注修改')
    assert.equal(await anchor.innerText(), modified)
    assert.match(await copyCurrentBody(), /已在专注修改/)
    await shot('18-focus-long-1440')
    await exitFocus.click()
    assert(await editor.evaluate((el) => window.qaOriginalEditor === el), '退出专注重新挂载了编辑器')
    await currentTab(/公众号/).waitFor()
    near((await measureSplit()).left, split.left, '退出未恢复调整后的分栏')
    assert((await selection()).inside && (await selection()).focused, '退出后正文光标和焦点未恢复')
    assert(await anchor.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const scrolling = el.closest('.preview__scroll').getBoundingClientRect()
      return r.top >= scrolling.top - 1 && r.bottom <= scrolling.bottom + 1
    }), '退出未保留当前阅读位置')
    await expectSource(draft)
    await page.keyboard.press(`${commandKey}+Z`)
    assert.equal(await anchor.innerText(), paragraphs[30])
    await expectSource(draft)

    // Hold exactly one real FileReader call. The image still arrives via the browser clipboard.
    await page.evaluate(() => {
      const read = FileReader.prototype.readAsDataURL
      FileReader.prototype.readAsDataURL = function (blob) {
        FileReader.prototype.readAsDataURL = read
        window.qaFinishImage = () => read.call(this, blob)
      }
    })
    await openFocus.click()
    await selectIn(anchor, 0, 4)
    await page.keyboard.insertText('第31段')
    await selectIn(anchor, 4)
    await pasteImage()
    await page.getByText(/正在读取图片/).waitFor()
    assert(await page.getByRole('button', { name: '撤销右侧改动' }).isDisabled(), '图片读取时应防止误撤销')
    await exitFocus.click()
    assert(await editor.isVisible(), '图片读取过程中无法退出专注')
    await page.evaluate(() => window.qaFinishImage())
    await anchor.locator('img').waitFor()
    assert.match(await anchor.innerHTML(), /第31段<img[^>]+>：本段有明确的定位文本。/)
    await expectSource(draft)
    await shot('19-returned-from-focus-1440')
  })

  async function paperGeometry() {
    return article.evaluate((el) => {
      const frame = el.closest('.preview-canvas').getBoundingClientRect()
      const scroller = el.closest('.preview__scroll')
      const left = scroller.getBoundingClientRect().left + scroller.clientLeft
      const body = el.getBoundingClientRect()
      return {
        frameX: frame.left, frameWidth: frame.width,
        bodyX: body.left, bodyWidth: body.width,
        centerOffset: (frame.left + frame.width / 2) - (left + scroller.clientWidth / 2),
      }
    })
  }

  function assertSamePaper(reading, editing) {
    for (const { frameWidth, centerOffset } of [reading, editing]) {
      assert(frameWidth <= DEFAULT_PAPER_WIDTH + 1, `画布超过 ${DEFAULT_PAPER_WIDTH}px 上限：${frameWidth}px`)
      near(centerOffset, 0, '画布未在滚动区内居中')
    }
    near(editing.frameX, reading.frameX, '预览和普通编辑的画布横向跳动')
    near(editing.frameWidth, reading.frameWidth, '预览和普通编辑的画布宽度不一致')
    near(editing.bodyX, reading.bodyX, '预览和普通编辑的正文版心横向跳动')
    near(editing.bodyWidth, reading.bodyWidth, '预览和普通编辑的正文版心宽度不一致')
  }

  for (const [width, entry] of [[1440, 'mouse'], [1200, 'keyboard'], [390, 'mouse']]) await scenario(`edit-in-place-${width}-${entry}`, async () => {
    await page.setViewportSize({ width, height: 800 })
    const title = '同宽原位编辑验收'
    const draft = `# ${title}\n\n` + Array.from({ length: 36 }, (_, i) =>
      `第 ${i + 1} 段：排版确认后先核对工作交接记录，再按照负责人标注检查验收时间。现场如有变化，请补充检查结果与处理说明，并在当天归档。`,
    ).join('\n\n')
    const titleField = page.getByRole('textbox', { name: '当前平台标题', exact: true })
    const heading = canvas.getByRole('heading', { name: title, level: 2, exact: true })
    const finish = page.getByRole('button', { name: '完成编辑', exact: true })
    const anchorIndex = 13
    const activate = (button) => entry === 'keyboard' ? button.press('Enter') : button.click()
    const inViewport = (button) => button.evaluate((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })
    await render(draft)
    await heading.waitFor()
    assert.equal(await titleField.count(), 0)
    const original = await article.locator('p').allTextContents()
    const reading = await paperGeometry()
    // Put focus on the keyboard entry before scrolling, as with Tab then a wheel scroll.
    if (entry === 'keyboard') await openEditor.focus()
    await article.locator('p').nth(anchorIndex).evaluate((el) => {
      const scroller = el.closest('.preview__scroll')
      const target = el.getBoundingClientRect()
      const viewport = scroller.getBoundingClientRect()
      const nested = scroller.scrollHeight > scroller.clientHeight
      const middle = nested ? (Math.max(0, viewport.top) + Math.min(innerHeight, viewport.bottom)) / 2 : innerHeight / 2
      const delta = target.top + target.height / 2 - middle
      if (nested) scroller.scrollTop += delta
      else window.scrollBy(0, delta)
    })
    await frame()

    const position = () => article.evaluate((el, index) => {
      const scroller = el.closest('.preview__scroll')
      const viewport = scroller.getBoundingClientRect()
      const delivery = scroller.closest('.panel--preview').querySelector('.action-bar__delivery')
      const review = scroller.querySelector('.publish-review')
      const stickyBottom = (el) => getComputedStyle(el).position === 'sticky' ? el.getBoundingClientRect().bottom : 0
      const top = Math.max(0, viewport.top, stickyBottom(delivery), stickyBottom(review))
      const bottom = Math.min(innerHeight, viewport.top + scroller.clientHeight)
      const paragraphs = [...el.querySelectorAll('p')]
      const anchor = paragraphs[index].getBoundingClientRect()
      const visible = paragraphs.flatMap((p, i) => {
        const rect = p.getBoundingClientRect()
        return rect.top < bottom && rect.bottom > top ? [i] : []
      })
      const current = getSelection()
      const node = current.anchorNode
      const paragraph = (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest('p')
      const caretIndex = paragraphs.indexOf(paragraph)
      const caret = current.rangeCount && current.getRangeAt(0).getClientRects()[0]
      let offset = -1
      if (caretIndex >= 0) {
        const prefix = document.createRange()
        prefix.selectNodeContents(paragraph)
        prefix.setEnd(node, current.anchorOffset)
        offset = prefix.toString().length
      }
      return {
        visible, anchorTop: anchor.top - top, anchorHeight: anchor.height, scrollTop: scroller.scrollTop || window.scrollY,
        focused: document.activeElement === el, collapsed: current.isCollapsed, caretIndex, offset,
        caretVisible: Boolean(caret?.height && caret.top >= top - 1 && caret.bottom <= bottom + 1),
      }
    }, anchorIndex)

    const before = await position()
    assert(before.scrollTop > 0 && before.visible.includes(anchorIndex) && !before.visible.includes(0),
      `测试没有先滚到长稿中段：${JSON.stringify(before)}`)
    if (width < 900) assert(await inViewport(openEditor), '窄屏读到长稿中段时，「编辑正文」仍须可按，不能先滚回篇首')
    await activate(openEditor)
    await editor.waitFor()
    await frame()
    const entered = await position()
    assert(entered.focused && entered.collapsed && entered.caretVisible && before.visible.includes(entered.caretIndex),
      `开启编辑未把光标放在此前可见正文：${JSON.stringify({ before, entered })}`)
    const marker = '【现场补记】'
    const expected = [...original]
    const paragraph = expected[entered.caretIndex]
    expected[entered.caretIndex] = paragraph.slice(0, entered.offset) + marker + paragraph.slice(entered.offset)
    await page.keyboard.insertText(marker)
    await frame()
    assert.deepEqual(await editor.locator('p').allTextContents(), expected, '键盘输入未落在之前看到的正文位置')
    const typing = await position()
    assert(typing.caretVisible && typing.visible.includes(anchorIndex), `输入后丢失中段位置：${JSON.stringify(typing)}`)
    const editing = await paperGeometry()
    assert(await titleField.evaluate((el) => Boolean(el.closest('.preview-canvas'))), '编辑标题应在画布内')
    assert.equal(await titleField.inputValue(), title)
    assert.equal(await heading.count(), 0, '编辑标题不应与只读 h2 重叠')
    await shot(`edit-in-place-${width}-${entry}`)

    if (width < 900) assert(await inViewport(finish), '窄屏长稿中段须能直接完成编辑')
    await activate(finish)
    await heading.waitFor()
    await frame()
    const finished = await position()
    assert(finished.visible.includes(anchorIndex) && !finished.visible.includes(0) &&
      Math.abs(finished.anchorTop - typing.anchorTop) <= typing.anchorHeight,
      `完成编辑后未保留正文阅读位置：${JSON.stringify({ typing, finished })}`)
    assert.equal(await titleField.count(), 0)
    assert.deepEqual(await article.locator('p').allTextContents(), expected, '完成编辑后未保留正文修改')
    assertSamePaper(reading, editing)
    if (width >= 900) near(reading.frameWidth, DEFAULT_PAPER_WIDTH, `${width}px 宽屏画布上限`)
    else assert(await noOverflow(), '窄屏固定编辑按钮不得造成页面横向溢出')
    await expectSource(draft)
    evidence[`editInPlace${width}`] = { entry, reading, editing, before, entered, typing, finished }
  })

  for (const mode of ['split', 'focus']) await scenario(`first-letter-${mode}`, async () => {
    await page.setViewportSize({ width: 1440, height: 722 })
    const draft = '# 首字回归\n\n' + Array.from({ length: 36 }, (_, i) => `第 ${i + 1} 段：测试第一次输入时的光标。`).join('\n\n')
    await render(draft)
    await (mode === 'focus' ? openFocus : openEditor).click()
    const paragraph = editor.locator('p').nth(20)
    await selectIn(paragraph, 6)
    await editor.evaluate((el) => {
      const scroller = el.closest('.preview__scroll')
      const caret = getSelection().getRangeAt(0).getBoundingClientRect()
      scroller.scrollTop += caret.bottom - Math.min(innerHeight, scroller.getBoundingClientRect().bottom) + 8
    })
    const geometry = () => editor.evaluate((el) => {
      const scroller = el.closest('.preview__scroll')
      const rect = scroller.getBoundingClientRect()
      const caret = getSelection().getRangeAt(0).getBoundingClientRect()
      return { top: rect.top, bottom: Math.min(rect.bottom, innerHeight), caretBottom: caret.bottom, scroll: scroller.scrollTop }
    })
    const before = await geometry()
    assert(before.bottom - before.caretBottom >= 4 && before.bottom - before.caretBottom <= 10, `未把光标放到可视区底部：${JSON.stringify(before)}`)
    await page.keyboard.insertText('新')
    await frame()
    const after = await geometry()
    assert(after.caretBottom <= after.bottom, `首字把光标推出可视区：${JSON.stringify({ before, after })}`)
    near(after.top, before.top, '已修改提示不应挤压正文')
    near(after.scroll, before.scroll, '已可见的光标不应触发滚动')
    assert.match(await paragraph.textContent(), /新/u)
    if (mode === 'focus') await exitFocus.click()
    await expectSource(draft)
    const discard = page.getByRole('button', { name: '撤销右侧改动', exact: true })
    await discard.click()
    assert.doesNotMatch(await article.locator('p').nth(20).textContent(), /新/u)
  })

  await scenario('editor-entry-narrow', async () => {
    await page.setViewportSize({ width: 390, height: 640 })
    await render('# 窄屏编辑\n\n' + '这是可输入的成稿段落。\n\n'.repeat(30))
    const reading = await paperGeometry()
    await openEditor.press('Enter')
    await frame()
    const actual = await editor.evaluate((el) => {
      const selection = getSelection()
      const caret = selection.rangeCount && selection.getRangeAt(0).getClientRects()[0]
      const delivery = document.querySelector('.action-bar__delivery')
      const bar = delivery?.getBoundingClientRect()
      const clear = !bar?.height || !caret || caret.top >= bar.bottom || caret.bottom <= bar.top
      return { focused: document.activeElement === el, collapsed: selection.isCollapsed, top: caret?.top, bottom: caret?.bottom, height: innerHeight, clear }
    })
    assert(actual.focused && actual.collapsed && actual.top >= 0 && actual.bottom <= actual.height && actual.clear, `窄屏初始光标不可见：${JSON.stringify(actual)}`)
    await page.keyboard.insertText('新')
    assert.match(await editor.textContent(), /新/u)
    const editing = await paperGeometry()
    assertSamePaper(reading, editing)
    assert(await noOverflow(), '390px 普通编辑造成页面横向溢出')
    evidence.narrowEditorPaper = { reading, editing }
  })

  await scenario('article-first-screen', async () => {
    await page.setViewportSize({ width: 1470, height: 726 })
    const title = '实体企业如何选择陪跑服务：大机构和小团队的四个区别'
    const draft = [
      `# ${title}`,
      '> 选择陪跑服务时，企业最难看清的不是报价，而是项目启动之后谁会长期跟进。方案写得再完整，也要回到车间去检验：**发现问题之后，第二天谁去现场跟进，谁负责把调整记录下来。**',
      '---',
      '第一段正文：先约定每周到现场的时间，再确认谁负责验收。',
      ...Array.from({ length: 20 }, (_, i) => `第 ${i + 2} 段正文：核对交接记录，确认跟进人和完成时间。`),
      '转发后领取资料。',
    ].join('\n\n')
    const proofing = page.getByRole('button', { name: '校对工具', exact: true })
    const review = page.getByRole('region', { name: '发布前总览', exact: true })
    const firstParagraph = article.getByText(/^第一段正文：/u)
    const measure = () => firstParagraph.evaluate((element) => {
      const viewport = element.closest('.preview__scroll').getBoundingClientRect()
      const paragraph = element.getBoundingClientRect()
      const preview = element.closest('.preview-canvas').getBoundingClientRect()
      return { paragraphBottom: paragraph.bottom, viewportBottom: viewport.bottom, canvasTop: preview.top }
    })
    await render(draft)
    await openEditor.click()
    await page.getByRole('textbox', { name: '当前平台标题' }).fill(`交接记录｜${title}`)
    await scroll.evaluate((el) => { el.scrollTop = 0 })
    const editing = await measure()
    await shot('first-screen-edit-1470x726')
    await page.getByRole('button', { name: '完成编辑', exact: true }).click()
    await scroll.evaluate((el) => { el.scrollTop = 0 })
    const reading = await measure()
    await shot('first-screen-read-1470x726')
    console.log('article-first-screen geometry:', { reading, editing })

    assert(reading.viewportBottom - reading.paragraphBottom >= 120, '只读预览应完整显示导语后的第一段，并给后续正文留出空间')
    assert(editing.viewportBottom - editing.paragraphBottom >= 180, '分栏编辑应在导语后的第一段以下保留足够的正文空间')
    assert(await review.locator('.publish-review__status').isVisible(), '预检风险摘要仍需可见')
    assert.equal(await review.locator('.publish-review__status').textContent(), '发现 1 项疑似风险')
    assert.equal(await review.getByRole('button', { name: '校对工具', exact: true }).count(), 1, '读稿时预检和校对不再分占两行')
    await proofing.click()
    const details = page.getByRole('region', { name: '内容检查详情' })
    await details.waitFor()
    assert.deepEqual(await measure(), reading, '展开校对工具不应移动正文')
    await page.keyboard.press('Escape')
    await details.waitFor({ state: 'hidden' })

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 })
      await frame()
      assert(await noOverflow(), `${width}px 工具行不得引起页面横向溢出`)
      await review.scrollIntoViewIfNeeded()
      const controlsFit = await review.evaluate((el) => {
        const bar = el.getBoundingClientRect()
        const buttons = [...el.querySelectorAll('.publish-review__header button')]
          .map((button) => button.getBoundingClientRect())
        return buttons.length === 4 && buttons.every((button, index) => (
          button.left >= bar.left && button.right <= bar.right && button.width > 0 &&
          buttons.slice(0, index).every((other) => (
            button.left >= other.right || button.right <= other.left || button.top >= other.bottom || button.bottom <= other.top
          ))
        ))
      })
      assert(controlsFit, `${width}px 预检、检测、校对及撤销按钮不应重叠或越出工具行`)
    }
    evidence.firstScreen = { reading, editing }
  })

  await scenario('editor-space', async () => {
    const draft = [
      '# 视频号短视频 · AI 三秒给你一份方案，为什么你还是落不下去',
      '- **标题**：AI 三秒给你一份方案，为什么你还是落不下去？\n- **配文**：方案正在贬值，判断和落地正在变贵。AI 越强，能陪你把事做成的人越值钱。\n- **时长**：约 55 秒（203 字，按 4 字/秒，含两处停顿）\n- **画幅**：竖屏 9:16，1080×1920\n- **视觉主轴**：纸 vs 人。前半段全是纸（方案），后半段全是人（现场）',
      '---',
      '## 一、口播定稿',
      ...Array(30).fill('你有没有试过，把公司的问题发给 AI？它三秒钟给你一份方案。结构完整，逻辑通顺，还带实施步骤和风险提示。可你知道——落实不下去。'),
    ].join('\n\n')
    const compatibility = page.locator('.compat__list')
    const topbar = page.locator('.topbar')
    const note = page.locator('.capability-note')
    const measureEditor = () => editor.evaluate((el) => {
      const body = el.getBoundingClientRect()
      const viewport = el.closest('.preview__scroll').getBoundingClientRect()
      const paper = el.closest('.preview-canvas').getBoundingClientRect()
      return {
        width: body.width,
        paperWidth: paper.width,
        gutterDifference: Math.abs((paper.left - viewport.left) - (viewport.right - paper.right)),
        visibleHeight: Math.min(innerHeight, viewport.bottom, body.bottom) - Math.max(0, viewport.top, body.top),
      }
    })

    await page.setViewportSize({ width: 1440, height: 722 })
    await render(draft)
    assert.equal(await compatibility.count(), 0, '无警告的清单不应占用预览区')
    await openEditor.click()
    assert.equal(await compatibility.count(), 0, '无警告的清单不应占用编辑区')
    assert(await note.evaluate((el) => Boolean(el.closest('.preview__scroll'))), '编辑时平台说明应随正文滚动')
    const split = await measureEditor()
    const sourceHeight = (await source.boundingBox()).height
    await shot('after-split-1440x722')
    const splitClipboard = await copyCurrentBody()

    await openFocus.click()
    assert(!(await topbar.isVisible()), '专注模式仍显示全局顶栏')
    const focus = await measureEditor()
    await shot('after-focus-1440x722')
    assert.equal(await copyCurrentBody(), splitClipboard, '画布宽度不应改变剪贴板富文本')

    await page.setViewportSize({ width: 390, height: 844 })
    await frame()
    assert(await noOverflow())
    const mobile = await measureEditor()
    await shot('after-focus-390x844')
    await exitFocus.click()
    assert(await topbar.isVisible())
    await page.getByRole('button', { name: '完成编辑', exact: true }).click()
    assert.equal(await compatibility.count(), 0, '完成编辑后不应恢复无警告的清单')
    evidence.editorSpace = { split, focus, mobile }
    console.log('editor-space geometry:', evidence.editorSpace)
    near(split.paperWidth, DEFAULT_PAPER_WIDTH, '分栏正文不应横铺整栏')
    // The in-canvas title takes some of the first screen; still reserve most of it for the body.
    assert(split.gutterDifference <= 1 && split.visibleHeight >= 420, `分栏画布没有居中或损失了可见高度：${JSON.stringify(split)}`)
    assert(sourceHeight >= 320, 'Markdown 原稿框高度不足')
    near(focus.paperWidth, DEFAULT_PAPER_WIDTH, '专注画布默认阅读宽度')
    assert(focus.gutterDifference <= 1 && focus.visibleHeight >= 500, `专注画布没有居中或损失了可见高度：${JSON.stringify(focus)}`)
    assert(mobile.visibleHeight >= 500, `窄屏专注正文不足：${JSON.stringify(mobile)}`)
  })

  await scenario('focus-canvas-size', async () => {
    const view = page.getByRole('button', { name: '画布大小' })
    const controls = page.getByRole('region', { name: '调整画布' })
    const width = controls.getByRole('slider', { name: '画布宽度' })
    const height = controls.getByRole('slider', { name: '画布高度' })
    const zoom = controls.getByRole('slider', { name: '正文显示比例' })
    const reset = controls.getByRole('button', { name: '恢复默认' })
    const summary = page.getByRole('button', { name: '发布前总览', exact: true })
    const prefsKey = 'typeset-studio:focus-canvas'
    const canvasDimensions = async () => ({
      width: (await canvas.boundingBox()).width,
      height: (await scroll.boundingBox()).height,
      zoom: await editor.evaluate((el) => Number(getComputedStyle(el).zoom)),
    })
    await page.setViewportSize({ width: 1440, height: 722 })
    await render('# 工厂如何把 AI 用到日常管理\n\n> 一家工厂最先改变的不是分工，而是发现问题的速度。\n\n' +
      '工厂管理需要解决交接不及时的问题。班组长先核对产线进度，再根据记录调整当天的安排。\n\n'.repeat(23))
    assert.equal(await view.count(), 0)
    await openFocus.click()
    await scroll.evaluate((el) => { el.scrollTop = 0 })
    const defaults = await canvasDimensions()
    near(defaults.width, DEFAULT_PAPER_WIDTH, '桌面默认画布宽度')
    await shot('focus-canvas-default-1440')
    const original = await copyCurrentBody()
    await view.press('Enter')
    await controls.waitFor()
    await shot('focus-canvas-controls-1440')
    await page.keyboard.press('Tab')
    assert(await visibleOutline(width), 'Tab 没有进入宽度滑块或焦点不可见')
    await width.press('Home')
    near((await canvasDimensions()).width, 320, '宽度滑块最小值')
    await width.press('End')
    near((await canvasDimensions()).width, 1200, '宽度滑块最大值')
    const track = await width.boundingBox()
    await page.mouse.move(track.x + track.width - 7, track.y + track.height / 2)
    await page.mouse.down()
    await page.mouse.move(track.x + track.width * 0.38, track.y + track.height / 2, { steps: 6 })
    await page.mouse.up()
    const selectedWidth = Number(await width.inputValue())
    assert(selectedWidth > 320 && selectedWidth < DEFAULT_PAPER_WIDTH, '拖动滑块没有缩窄画布')
    near((await canvasDimensions()).width, selectedWidth, '拖动后实际宽度')
    await height.press('Home')
    assert((await canvasDimensions()).height < defaults.height * 0.65, '高度滑块没有减少滚动区占用')
    await zoom.press('Home')
    assert.equal((await canvasDimensions()).zoom, 0.75)
    await page.keyboard.press('Escape')
    await controls.waitFor({ state: 'hidden' })
    assert(await exitFocus.isVisible(), '关闭设置浮层时不应退出专注')
    assert.equal(await copyCurrentBody(), original, '界面缩放不应改变剪贴板 HTML')
    await exitFocus.click()
    assert.equal(await view.count(), 0)
    assert.equal(await editor.evaluate((el) => Number(getComputedStyle(el).zoom)), 1)
    await saveDraft()
    await page.reload()
    await openFocus.click()
    near((await canvasDimensions()).width, selectedWidth, '刷新后恢复宽度设置')
    assert.equal((await canvasDimensions()).zoom, 0.75)

    await page.setViewportSize({ width: 1024, height: 768 })
    await view.click()
    await controls.waitFor()
    assert.equal(await height.inputValue(), '50')
    await reset.click()
    assert.equal(await height.inputValue(), '100')
    near((await canvasDimensions()).width, DEFAULT_PAPER_WIDTH, '恢复默认应回到舒适阅读宽度')
    assert.equal((await canvasDimensions()).zoom, 1)
    await shot('focus-canvas-controls-1024')
    await page.setViewportSize({ width: 390, height: 640 })
    assert(await noOverflow(), '画布调节浮层造成页面横向溢出')
    const mobile = await controls.boundingBox()
    assert(mobile.x >= 0 && mobile.y >= 0 && mobile.x + mobile.width <= 390 && mobile.y + mobile.height <= 640)
    await shot('focus-canvas-controls-390')
    await width.press('Home')
    near((await canvasDimensions()).width, 320, '窄屏可实际缩窄画布')
    await reset.click()
    await page.keyboard.press('Escape')
    await controls.waitFor({ state: 'hidden' })
    await shot('focus-canvas-default-390')

    await resetWorkbench(page)
    await render('# 工厂交接记录\n\n正文先核对交接记录。\n\n转发后领取资料。')
    await openFocus.click()
    await scroll.evaluate((el) => { el.scrollTop = 0 })
    const preflight = page.getByRole('region', { name: '发布前总览详情' })
    assert.equal(await preflight.isVisible(), false)
    assert.match(await page.locator('.publish-review__status').innerText(), /发现 1 项疑似风险/u)
    const before = await canvasDimensions()
    await summary.click()
    await preflight.waitFor()
    assert.deepEqual(await canvasDimensions(), before, '检查详情不应挤压专注画布')
    assert.match(await page.locator('.publish-review__findings').innerText(), /转发后领取资料/u)
    await page.keyboard.press('Escape')
    await preflight.waitFor({ state: 'hidden' })
    assert(await exitFocus.isVisible(), 'Esc 应先关闭预检，而不是退出专注编辑')

    await exitFocus.click()
    await saveDraft()
    await page.evaluate((key) => localStorage.setItem(key, '800,50,75'), prefsKey)
    await page.reload()
    await page.setViewportSize({ width: 1440, height: 722 })
    await openFocus.click()
    const saved = await canvasDimensions()
    near(saved.width, 800, '改用新默认宽度不应覆盖已保存的旧版手动设置')
    assert(saved.height < defaults.height * 0.65, '旧版手动高度设置未保留')
    assert.equal(saved.zoom, 0.75)

    await page.evaluate((key) => localStorage.setItem(key, '9999,50,75'), prefsKey)
    await page.reload()
    await page.setViewportSize({ width: 1440, height: 722 })
    await openFocus.click()
    near((await canvasDimensions()).width, DEFAULT_PAPER_WIDTH, '非法本地尺寸应回退到默认值')
    assert.equal((await canvasDimensions()).zoom, 1)
    await page.evaluate((key) => localStorage.removeItem(key), prefsKey)
  })

  await scenario('A07', async () => {
    await page.getByRole('heading', { name: '左侧还没有源稿' }).waitFor()
    assert.equal(await openFocus.count(), 0)
    await render('# 只有标题')
    assert(await openFocus.isEnabled(), '只有标题时仍可在成稿编辑中补充正文')
    assert(await copyBody.isDisabled())
    await resetWorkbench(page)
    await source.fill('# 键盘验收\n\n链接位置。')
    assert.equal(await openFocus.count(), 0)
    await page.evaluate(() => {
      const schedule = window.setTimeout
      window.setTimeout = (callback, delay, ...args) => {
        if (delay !== 0) return schedule(callback, delay, ...args)
        window.setTimeout = schedule
        window.qaFinishTypeset = () => schedule(callback, delay, ...args)
        return 0
      }
    })
    await trigger.click()
    await page.locator('.status-chip[data-state="typesetting"]').waitFor()
    assert.equal(await openFocus.count(), 0, '正在排版时仍可以开启专注')
    await shot('20-typesetting-1440')
    await page.evaluate(() => window.qaFinishTypeset())
    await typeset()
    await openEditor.focus()
    await page.keyboard.press('Tab')
    assert(await visibleOutline(openFocus), '专注入口未在普通编辑旁提供可见 Tab 焦点')
    await page.keyboard.press('Enter')
    assert(await hasEditorFocusGuide(), '键盘进入专注后缺少单侧焦点提示')
    await shot('23-keyboard-focus-1440')
    await selectIn(editor.locator('p').first(), 0, 2)
    const linkCommand = tools.getByRole('button', { name: /链接/ })
    await linkCommand.focus()
    await page.keyboard.press('Enter')
    const link = page.getByRole('textbox', { name: '链接地址' })
    await link.waitFor()
    await link.press('Escape')
    assert(!(await link.isVisible()) && await exitFocus.isVisible(), '第一次 Escape 应只关闭链接表单')
    assert.equal((await selection()).text, '链接')
    assert(await hasEditorFocusGuide(), '关闭链接表单后应恢复正文焦点提示')
    // CDP cancellation removes its temporary composition span rather than restoring selected text.
    await selectIn(editor.locator('p').first(), 2)
    const cdp = await context.newCDPSession(page)
    try {
      await cdp.send('Input.imeSetComposition', { text: 'xuan', selectionStart: 4, selectionEnd: 4 })
      await page.keyboard.press('Escape')
      assert(await exitFocus.isVisible(), '组字过程中 Escape 不应退出专注')
      await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    } finally {
      await cdp.detach()
    }
    assert.equal(await editor.innerText(), '链接位置。')
    for (let count = 0; count < 12; count += 1) {
      await page.keyboard.press('Tab')
      assert(await page.evaluate(() => !document.activeElement.closest('[hidden]')), '焦点进入了隐藏工作区')
    }
    await editor.focus()
    await page.keyboard.press('Escape')
    await divider.waitFor()
    assert(await editor.isVisible(), '正文 Escape 应退出专注但保持编辑')
    assert.equal(await source.evaluate((el) => el.readOnly), true)

    // Confirm the app honors the media preference, rather than always disabling motion.
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    try {
      assert.equal(await canvas.evaluate((el) => getComputedStyle(el).transitionDuration), '0.12s')
      await shot('24-normal-motion-1440')
    } finally {
      await page.emulateMedia({ reducedMotion: 'reduce' })
    }

    // A real browser renders this state with one test-injected dev adapter failure.
    const modulePath = '/src/platforms/registry.ts'
    const support = await context.request.get(new URL(modulePath, page.url()).href)
    try {
      if (support.ok() && /javascript/.test(support.headers()['content-type'] ?? '')) {
        await page.evaluate(async (path) => {
          // Vite may append a version query after edits; patch the module instance the page loaded.
          const loaded = performance.getEntriesByType('resource').findLast(({ name }) => new URL(name).pathname === path)
          const { PLATFORMS } = await import(loaded?.name ?? path)
          const target = PLATFORMS.find((candidate) => candidate.id === 'wechat')
          target.render = () => { throw new Error('浏览器验收模拟平台适配器失败') }
        }, modulePath)
        await trigger.click()
        await page.getByText(/公众号.*本次没有生成成功/).waitFor()
        assert.equal(await openFocus.count(), 0, '平台失败时仍提供专注入口')
        assert(await copyBody.isDisabled())
        assert.match(await article.innerText(), /链接位置。/, '单平台重排失败不应删除先前成稿')
        assert.equal(await source.inputValue(), '# 键盘验收\n\n链接位置。')
        await shot('21-platform-failure-1440')
        await tabs.nth(1).click()
        assert(await openFocus.isEnabled(), '其他平台异常被连带禁用')
        evidence.platformFailure = 'injected in Vite development browser; isolated to one adapter'
      } else {
        evidence.platformFailure = 'not injected: target did not expose Vite development modules'
      }
    } finally {
      await support.dispose()
    }
  })

  await scenario('A08-typography', async () => {
    const draft = '# 公众号排版试稿\n\n在一篇文章里，正文、**重点句**和引用可以用不同的字体。\n\n发布前，请核对预览。'
    const font = tools.getByRole('combobox', { name: '字体', exact: true })
    const size = tools.getByRole('combobox', { name: '字号', exact: true })
    await render(draft)
    assert.equal(await font.count(), 0, '字体控件不应显示在只读成稿')
    for (const tab of await tabs.all()) {
      await tab.click()
      assert.match(await article.locator('p').first().evaluate((el) => getComputedStyle(el).fontFamily), /^["']?Microsoft YaHei\b/)
      assert.match(await page.locator('.article-title').evaluate((el) => getComputedStyle(el).fontFamily), /^["']?Microsoft YaHei\b/)
    }
    await tabs.first().click()
    await openEditor.click()
    const expectControl = (label, value) => page.waitForFunction(([name, expected]) => (
      document.querySelector(`select[aria-label="${name}"]`)?.value === expected
    ), [label, value])
    await expectControl('字体', 'yahei')
    await expectControl('字号', '16')
    assert.deepEqual(await font.locator('option').allTextContents(), ['字体', '微软雅黑', '黑体', '宋体', '楷体'])
    const p = editor.locator('p').first()
    const wordSize = (locator, word) => locator.evaluate((el, value) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        if (walker.currentNode.textContent.includes(value)) return getComputedStyle(walker.currentNode.parentElement).fontSize
      }
      throw new Error(`未找到要核对字号的文字：${value}`)
    }, word)
    const originalSize = await wordSize(p, '在一篇')
    const original = await editor.innerHTML()
    await selectIn(p, 0)
    await font.selectOption('heiti')
    await page.getByRole('alert').filter({ hasText: '请先选中' }).waitFor()
    assert.equal(await editor.innerHTML(), original)
    await selectRenderedWord(p, '重点句')
    await source.click()
    await source.press('ArrowRight')
    await font.selectOption('kaiti')
    assert.equal(await editor.innerHTML(), original, '离开正文后不得修改旧选区')

    await editor.focus()
    await selectRenderedWord(p, '重点句')
    await tools.getByRole('combobox', { name: '段落与标题级别' }).focus()
    await page.keyboard.press('Tab')
    assert(await visibleOutline(font), '键盘进入字体控件时缺少可见焦点环')
    await font.selectOption('songti')
    await expectControl('字体', 'songti')
    assert.match(await p.innerHTML(), /SimSun/)
    await expectSource(draft)
    assert.equal((await selection()).text, '重点句')
    await font.focus()
    await page.keyboard.press('Tab')
    assert(await visibleOutline(size), '键盘进入字号控件时缺少可见焦点环')
    await size.selectOption('23')
    await expectControl('字号', '23')
    await expectControl('字体', 'songti')
    const styled = p.locator('[style*="font-size: 23px"]')
    assert.equal(await styled.evaluate((el) => getComputedStyle(el).fontSize), '23px')
    assert.equal(await styled.innerText(), '重点句')
    assert.equal((await selection()).text, '重点句')
    assert.equal(await wordSize(p, '在一篇'), originalSize, '未选中的正文应保留原字号')
    await expectSource(draft)
    await page.keyboard.press(`${commandKey}+Z`)
    assert.equal(await styled.count(), 0)
    await expectControl('字号', '16')
    assert.match(await p.innerHTML(), /SimSun/)
    await page.keyboard.press(`${commandKey}+Z`)
    await expectControl('字体', 'yahei')
    assert.doesNotMatch(await p.innerHTML(), /SimSun/)
    await page.keyboard.press(`${commandKey}+Shift+Z`)
    await expectControl('字体', 'songti')
    assert.match(await p.innerHTML(), /SimSun/)
    await page.keyboard.press(`${commandKey}+Shift+Z`)
    await expectControl('字号', '23')
    assert.equal(await styled.evaluate((el) => getComputedStyle(el).fontSize), '23px')
    await expectSource(draft)

    await p.evaluate((el) => {
      const before = el.firstChild
      getSelection().setBaseAndExtent(before, 1, before, 1)
    })
    await expectControl('字体', 'yahei')
    await expectControl('字号', '16')
    await selectRenderedWord(p, '在一篇')
    await page.getByText('一份 Markdown，六个平台的正文').click()
    await size.selectOption('72')
    assert.doesNotMatch(await editor.innerHTML(), /72px/, '点外部非焦点区域后不得修改原选区')
    await editor.focus()
    await selectRenderedWord(p, '在一篇')
    await size.selectOption('72')
    assert.equal(await p.locator('[style*="font-size: 72px"]').innerText(), '在一篇')
    assert.equal(await p.locator('strong').innerText(), '重点句', '未选中的加粗保持原状')
    await expectSource(draft)
    await page.keyboard.press(`${commandKey}+Z`)
    await editor.evaluate((el) => window.getSelection().selectAllChildren(el))
    await expectControl('字体', '')
    await expectControl('字号', '')
    await size.selectOption('24')
    await expectControl('字号', '24')
    assert.equal(await wordSize(p, '重点句'), '24px')
    assert.equal(await wordSize(editor.locator('p').last(), '核对预览'), '24px')
    await expectSource(draft)
    await page.keyboard.press(`${commandKey}+Z`)
    await selectRenderedWord(p, '重点句')
    await shot('25-typography-1440')

    await page.getByRole('button', { name: '完成编辑', exact: true }).click()
    const copied = await copyCurrentBody()
    assert.match(copied, /font-size:\s*23px/)
    assert.match(copied, /Microsoft YaHei/)
    assert.match(copied, /SimSun/)
    assert.doesNotMatch(copied, /data-studio|公众号排版试稿/)
    await tabs.nth(1).click()
    assert.doesNotMatch(await article.innerHTML(), /SimSun|font-size:\s*23px/)
    assert.match(await copyCurrentBody(), /Microsoft YaHei/)
    await tabs.nth(0).click()
    assert.match(await article.innerHTML(), /font-size:\s*23px/)

    await page.setViewportSize({ width: 390, height: 844 })
    await openFocus.click()
    await selectRenderedWord(editor.locator('p').last(), '核对预览')
    await size.selectOption('19')
    assert.equal(await wordSize(editor.locator('p').last(), '核对预览'), '19px')
    assert(await tools.evaluate((el) => el.scrollWidth <= el.clientWidth))
    assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth))
    await shot('26-typography-focus-390')
  })

  if (failures.length) throw new AggregateError(failures, 'Editor experience browser scenarios failed')
  return { scenarios, ...evidence }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runner = fileURLToPath(new URL('./verify-ui.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [runner, '--editor-only'], { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

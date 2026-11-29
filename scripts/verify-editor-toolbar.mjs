import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5183/')
const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? (existsSync(systemChrome) ? systemChrome : chromium.executablePath()),
})
const markdown = '# 格式栏样稿\n\n甲乙丙丁。\n\n另一个正文段落。'
const failures = []

async function selectFirst(editor, anchor, focus = anchor) {
  await editor.locator('p').first().evaluate((paragraph, [start, end]) => {
    paragraph.closest('article').focus({ preventScroll: true })
    const text = paragraph.firstChild
    getSelection().setBaseAndExtent(text, start, text, end)
  }, [anchor, focus])
}

const selection = (editor) => editor.evaluate((el) => {
  const selected = getSelection()
  return [document.activeElement === el, selected.toString(), selected.anchorOffset, selected.focusOffset]
})
const focused = (locator) => locator.evaluate((el) => el === document.activeElement)

async function scenario(name, { width, height = 768, focus = false, touch = false }, verify) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, locale: 'zh-CN' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.setDefaultTimeout(3500)
  await context.route('**/*', (route) => new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort())
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  try {
    await page.goto(target.href)
    await page.locator('.workspace[aria-busy="false"]').waitFor()
    const source = page.locator('#source-markdown')
    await source.fill(markdown)
    await button('一键排版').click()
    await page.locator('.status-chip[data-state="typeset"]').waitFor()
    await button(focus ? '专注编辑' : '编辑正文').click()
    const toolbar = page.getByRole('group', { name: '成稿格式工具栏', exact: true })
    const editor = page.getByRole('textbox', { name: '成稿正文', exact: true })
    const more = button('更多', toolbar)
    const menu = toolbar.getByRole('group', { name: '更多格式', exact: true })
    const measure = () => toolbar.evaluate((el) => {
      const toolbar = el.closest('.article-edit__toolbar')
      const utility = toolbar.querySelector('.article-edit__utilities')
      const rows = (elements) => [...new Set(elements.map((item) => Math.round(item.getBoundingClientRect().top)))].sort((a, b) => a - b)
      const controls = [...el.querySelectorAll('button,select')].filter((item) => item.getClientRects().length && !item.closest('[popover]'))
      const utilityControls = [...utility.querySelectorAll('button')].filter((item) => item.getClientRects().length && !item.closest('[popover]'))
      const [left, right] = [toolbar.getBoundingClientRect().left, toolbar.getBoundingClientRect().right]
      return {
        available: Math.round(right - left),
        formatWidth: Math.round(Math.max(...controls.map((item) => item.getBoundingClientRect().right)) - left),
        utilityWidth: Math.round(utility.getBoundingClientRect().width),
        formats: rows(controls),
        utilities: rows(utilityControls),
        fits: controls.every((item) => item.getBoundingClientRect().left >= left - 1 && item.getBoundingClientRect().right <= right + 1),
        pageWidth: document.documentElement.scrollWidth,
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
      }
    })
    await verify({ page, context, button, source, toolbar, editor, more, menu, measure })
    assert.deepEqual(errors, [], '不应产生页面异常')
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}: ${error.message}`)
    failures.push(new Error(name, { cause: error }))
  } finally {
    await context.close()
  }
}

try {
  await scenario('1024px 分栏：常用格式一行，低频命令从主栏移出', { width: 1024 }, async ({ page, toolbar, button, more, measure }) => {
    const before = await measure()
    console.log('1024px 编辑栏:', JSON.stringify(before))
    for (const name of ['字体', '字号', '段落与标题级别']) {
      assert(await toolbar.getByRole('combobox', { name, exact: true }).isVisible(), `${name} 应保留在主栏`)
    }
    for (const name of ['加粗', '斜体', '下划线', '高亮', '插入链接', '插入图片', '无序列表', '有序列表']) {
      assert(await button(name, toolbar).isVisible(), `${name} 应保留在主栏`)
    }
    assert.equal(await button('插入表格', toolbar).count(), 0, '关闭更多时不应在主栏展示插入表格')
    assert.equal(await button('分隔线', toolbar).count(), 0, '关闭更多时不应在主栏展示分隔线')
    assert.equal(await button('行内代码', toolbar).count(), 0, '关闭更多时不应在主栏展示行内代码')
    assert(await more.isVisible(), '主栏缺少更多入口')
    assert(before.fits && !before.horizontalOverflow && before.formats.length === 1, '1024px 常用格式应完整显示在同一行')
    assert(before.utilities.length === 1, '校对工具和撤销修改不应各占一行')
    const divider = page.getByRole('separator', { name: '调整源稿与成稿宽度', exact: true })
    for (let step = 0; step < 12; step++) await divider.press('ArrowRight')
    const narrow = await measure()
    console.log('1024px 分隔线移至右端:', JSON.stringify(narrow))
    assert(narrow.available < before.available && narrow.fits && !narrow.horizontalOverflow, '手动压窄后格式可以换行，但不能裁切')
  })

  await scenario('1440px 专注：键盘返回焦点及反向选区；应用的是行内代码', { width: 1440, height: 900, focus: true }, async ({ page, button, source, editor, more, menu, measure }) => {
    const before = await measure()
    await selectFirst(editor, 3, 1)
    const saved = await selection(editor)
    assert.deepEqual(saved, [true, '乙丙', 3, 1])
    await more.press('Enter')
    await menu.waitFor()
    assert.deepEqual(await measure(), before, '浮层不应使编辑栏换行或挤正文')
    const options = await menu.getByRole('button').allTextContents()
    assert.deepEqual(options, ['删除线', '引用', '行内代码', '插入表格', '分隔线'])
    await page.keyboard.press('Tab')
    assert(await focused(button('删除线', menu)), 'Tab 应能到达第一项')
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    assert(await button('退出专注').isVisible(), '第一次 Escape 不应退出专注')
    assert(await focused(more), '键盘关闭应回到更多入口')
    assert.deepEqual((await selection(editor)).slice(1), saved.slice(1), '取消不应折叠或反转选区')

    await page.keyboard.press('Space')
    await menu.waitFor()
    for (let step = 0; step < 3; step++) await page.keyboard.press('Tab')
    assert(await focused(button('行内代码', menu)), 'Tab 应能找到行内代码')
    await page.keyboard.press('Enter')
    await menu.waitFor({ state: 'hidden' })
    assert(await focused(editor), '应用正文格式后应回到正文')
    const code = editor.locator('p code')
    assert.equal(await code.textContent(), '乙丙')
    assert.equal(await code.evaluate((el) => el.style.fontFamily), 'monospace')
    assert.equal(await editor.locator('pre').count(), 0, '该命令不是代码块')
    assert.equal(await editor.locator('p').first().textContent(), '甲乙丙丁。')
    assert.equal(await source.inputValue(), markdown, '未联动时不应改源稿')
    await page.keyboard.press('Escape')
    await button('专注编辑').waitFor()
    assert(await editor.isVisible(), '退出专注不应完成编辑')
  })

  await scenario('1024px 分栏：点击开关、点外部和校对浮层不打断编辑', { width: 1024 }, async ({ page, button, toolbar, editor, more, menu, measure }) => {
    await selectFirst(editor, 1, 3)
    const saved = await selection(editor)
    await more.click()
    await menu.waitFor()
    assert.deepEqual(await selection(editor), saved, '点击更多不应移动正文焦点和选区')
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    assert.deepEqual(await selection(editor), saved, '鼠标打开后，Escape 应保留正文焦点和选区')
    await toolbar.getByRole('combobox', { name: '字号', exact: true }).selectOption('23')
    assert.equal(await editor.locator('[style*="font-size: 23px"]').textContent(), '乙丙')
    const changed = await measure()
    assert.equal(changed.formats.length, 1, '已有修改/撤销按钮启用后，1024px 常用格式仍应一行')
    await more.click()
    await button('校对工具').click()
    await menu.waitFor({ state: 'hidden' })
    const proofing = page.getByRole('region', { name: '内容检查详情', exact: true })
    await proofing.waitFor()
    assert.deepEqual(await measure(), changed, '校对浮层不应挤占正文高度')
    await page.keyboard.press('Escape')
    await proofing.waitFor({ state: 'hidden' })
    await more.click()
    const title = page.getByRole('textbox', { name: '当前平台标题', exact: true })
    await title.click()
    await menu.waitFor({ state: 'hidden' })
    await title.evaluate((el) => el.setSelectionRange(1, 3, 'backward'))
    const titleState = () => title.evaluate((el) => [document.activeElement === el, el.value, el.selectionStart, el.selectionEnd, el.selectionDirection])
    const titleBefore = await titleState()
    await more.click()
    await menu.waitFor()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    assert.deepEqual(await titleState(), titleBefore, '查看菜单不应改变标题的焦点和选区')
  })

  await scenario('专注：Chromium 合成期间禁用格式，Escape 不退出', { width: 1024, focus: true }, async ({ page, context, button, editor, more, menu }) => {
    await selectFirst(editor, 2)
    await more.click()
    await menu.waitFor()
    const cdp = await context.newCDPSession(page)
    try {
      await cdp.send('Input.imeSetComposition', { text: 'xuan', selectionStart: 4, selectionEnd: 4 })
      assert(await more.isDisabled(), '输入法组合期间不可调用格式')
      assert.match(await editor.locator('p').first().textContent(), /xuan/)
      await page.keyboard.press('Escape')
      assert(await button('退出专注').isVisible(), '组字时 Escape 不应退出专注')
      await cdp.send('Input.insertText', { text: '选' })
      assert.equal(await editor.locator('p').first().textContent(), '甲乙选丙丁。')
      assert(await more.isEnabled())
      await menu.waitFor({ state: 'hidden' })
    } finally {
      await cdp.detach()
    }
  })

  for (const width of [390, 320]) await scenario(`${width}px 触屏：浮层可达且不横溢，表格与分隔线保留既有插入行为`, { width, height: 640, focus: width === 390, touch: true }, async ({ page, button, editor, more, menu, measure }) => {
    await selectFirst(editor, 1, 3)
    const closed = await measure()
    await more.tap()
    await menu.waitFor()
    const geometry = await menu.evaluate((el) => {
      const { top, right, bottom, left } = el.getBoundingClientRect()
      return { top, right, bottom, left, width: innerWidth, height: innerHeight }
    })
    console.log(`${width}px 浮层:`, JSON.stringify(geometry))
    assert(geometry.left >= 4 && geometry.right <= geometry.width - 4 && geometry.top >= 0 && geometry.bottom <= geometry.height, '窄屏浮层应完整在视口内，并和左右边缘留有间距')
    const bar = await measure()
    assert(bar.fits && bar.pageWidth === closed.pageWidth && !bar.horizontalOverflow,
      `窄屏菜单不应引起横向溢出: ${JSON.stringify({ closed, bar })}`)
    const table = button('插入表格', menu)
    assert((await table.boundingBox()).height >= 44, '触屏菜单操作行高度不足 44px')
    await table.tap()
    await menu.waitFor({ state: 'hidden' })
    assert.equal(await editor.locator('table').count(), 1)
    assert.match(await editor.textContent(), /甲乙丙.*丁。/u, '表格应插在选区末尾，不应替换选中文字')
    await selectFirst(editor, 0)
    await more.tap()
    await button('分隔线', menu).tap()
    assert.equal(await editor.locator('hr').count(), 1)
    await menu.waitFor({ state: 'hidden' })
    assert(await page.getByRole('textbox', { name: '成稿正文', exact: true }).isVisible())
  })
} finally {
  await browser.close()
}

if (failures.length) throw new AggregateError(failures, '成稿格式栏浏览器验收失败')

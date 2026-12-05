import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5183/')
const installed = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? (existsSync(installed) ? installed : chromium.executablePath()),
  headless: true,
})
const title = '山径试排验收稿'
const heading = '沿碎石路登山'
const paragraph = '临近山脊时，石阶旁长着一丛杜鹃。'
const markdown = `# ${title}\n\n## ${heading}\n\n${paragraph}`

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: target.origin })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' })
  const picker = button(/^排版模板：/u)
  const choice = (name) => page.locator('.wechat-templates__popover').getByRole('button', { name, exact: true })
  const trial = page.locator('[data-template-trial-preview]')
  const trialHeading = trial.getByRole('heading', { name: heading, exact: true, level: 2 })
  const cancel = button('取消试排')
  const apply = button(/^应用到/u)
  const source = page.getByRole('textbox', { name: 'Markdown 源稿' })
  const article = page.locator('#platform-article')
  const wechat = page.getByRole('tab', { name: /^公众号/u })
  const toutiao = page.getByRole('tab', { name: /^头条/u })
  const layout = async () => {
    await button('一键排版').click()
    await page.locator('.status-chip[data-state="typeset"]').waitFor()
  }
  const copiedBody = async () => {
    // Clear the previous result so a copy that does nothing cannot pass.
    await page.evaluate(() => navigator.clipboard.writeText('试排验收：等待正文复制'))
    await button('复制正文').click()
    await page.waitForFunction(async () => (await navigator.clipboard.read()).some((item) => item.types.includes('text/html')))
    return page.evaluate(async () => {
      const item = (await navigator.clipboard.read()).find((value) => value.types.includes('text/html'))
      return { html: await (await item.getType('text/html')).text(), text: await (await item.getType('text/plain')).text() }
    })
  }
  const startTrial = async () => {
    await picker.click()
    await choice('杂志长文').click()
    assert.equal(await picker.getAttribute('aria-label'), '排版模板：观点蓝调', '仅选模板不能改变已应用模板名')
    await trial.waitFor()
    await cancel.waitFor()
    await apply.waitFor()
    assert.equal(await trialHeading.innerText(), heading)
    const trialParagraph = trial.locator('p').filter({ hasText: paragraph })
    assert.equal(await trialParagraph.innerText(), paragraph)
    assert.equal(await trialParagraph.evaluate((node) => node.style.textIndent), '2em', '当前稿需要实际渲染为杂志长文')
  }
  const assertNoTrial = async () => {
    await trial.waitFor({ state: 'hidden' })
    assert.equal(await cancel.count(), 0)
    assert.equal(await apply.count(), 0)
  }
  const assertOriginalWechat = async (original) => {
    await article.waitFor()
    await assertNoTrial()
    assert.equal(await picker.getAttribute('aria-label'), '排版模板：观点蓝调')
    assert.equal(await article.locator('h2').getAttribute('style'), original.headingStyle)
    assert.equal(await article.innerText(), original.body)
  }
  // 手动保存：第一次保存要先命名，之后的保存直接覆盖当前草稿。
  const saveDraft = async (name) => {
    await button('保存草稿').click()
    const dialog = page.getByRole('dialog', { name: '保存草稿' })
    if (await dialog.isVisible().catch(() => false)) {
      await dialog.getByRole('textbox', { name: '草稿名' }).fill(name)
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
    }
    await page.locator('.draft-status[data-state="saved"]').waitFor()
  }

  await page.goto(target.href)
  await page.locator('.workspace[aria-busy="false"]').waitFor()
  await source.fill(markdown)
  await layout()
  const originalWechat = {
    headingStyle: await article.locator('h2').getAttribute('style'),
    body: await article.innerText(),
    copied: await copiedBody(),
  }
  assert.match(originalWechat.copied.html, /linear-gradient/u)
  assert(originalWechat.copied.text.includes(paragraph))
  await toutiao.click()
  const originalToutiao = await copiedBody()
  await wechat.click()

  await startTrial()
  assert.match(await picker.innerText(), /试排版/u)
  assert.deepEqual(await copiedBody(), originalWechat.copied, '试排期间复制仍用原已应用正文的富文本及纯文本')
  await cancel.click()
  await assertOriginalWechat(originalWechat)
  assert.deepEqual(await copiedBody(), originalWechat.copied, '取消后的复制正文需与原稿一致')

  await startTrial()
  await page.evaluate(() => navigator.clipboard.writeText('试排验收：等待手动复制'))
  await page.evaluate(() => {
    document.execCommand = () => false
    navigator.clipboard.write = async () => { throw new DOMException('test: denied', 'NotAllowedError') }
  })
  await button('复制正文').click()
  const manual = page.getByRole('group', { name: /手动复制正文/u })
  await manual.waitFor()
  assert.doesNotMatch(await manual.innerText(), /下方成稿预览/u, '不能指引用户从可见的未应用试排里复制富文本')
  assert.equal(await trial.evaluate((node) => getComputedStyle(node).userSelect), 'none')
  assert.match(await manual.getByRole('textbox').inputValue(), new RegExp(paragraph, 'u'))
  await button('退出试排，查看已应用成稿').click()
  await assertOriginalWechat(originalWechat)
  assert.match(await manual.innerText(), /下方成稿预览/u)
  const manualRichText = await article.evaluate((node) => {
    const range = document.createRange()
    range.selectNodeContents(node)
    const selection = getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return range.toString()
  })
  assert.match(manualRichText, new RegExp(paragraph, 'u'))
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+C' : 'Control+C')
  await page.waitForFunction(async () => (await navigator.clipboard.read()).some((item) => item.types.includes('text/html')))
  const manualHtml = await page.evaluate(async () => {
    const item = (await navigator.clipboard.read()).find((value) => value.types.includes('text/html'))
    return (await item.getType('text/html')).text()
  })
  assert.match(manualHtml, new RegExp(paragraph, 'u'))
  assert.doesNotMatch(manualHtml, /text-indent:\s*2em/u)
  await page.evaluate(() => {
    delete document.execCommand
    delete navigator.clipboard.write
    getSelection().removeAllRanges()
  })
  await button('关闭手动复制').click()

  await button('专注编辑').click()
  await startTrial()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  assert(await page.locator('.preview__scroll').evaluate((node) => document.activeElement === node), '先从试排动作进入画布')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.workspace[data-focus="true"]').count(), 1, '第一次 Escape 只取消试排，不退出专注')
  await assertOriginalWechat(originalWechat)
  assert(await picker.evaluate((node) => document.activeElement === node), '取消后焦点回试排入口')
  await page.keyboard.press('Escape')
  await button('完成编辑').click()

  await startTrial()
  await toutiao.click()
  await assertNoTrial()
  assert.deepEqual(await copiedBody(), originalToutiao, '其他平台保持原稿')
  await wechat.click()
  await assertOriginalWechat(originalWechat)

  await startTrial()
  await layout()
  await assertOriginalWechat(originalWechat)

  await saveDraft(title)
  await startTrial()
  const library = page.locator('.topbar').getByRole('button', { name: '草稿箱', exact: true })
  await library.click()
  await button('新建草稿').click()
  await page.waitForFunction(() => document.querySelector('#source-markdown')?.value === '')
  await assertNoTrial()
  assert.equal(await picker.count(), 0, '换稿不能沿用上一稿的试排')
  await button('新建草稿').waitFor({ state: 'hidden' })
  await library.click()
  await button(title).click()
  await page.waitForFunction((value) => document.querySelector('#source-markdown')?.value === value, markdown)
  await assertOriginalWechat(originalWechat)

  await startTrial()
  const trialHeadingStyle = await trialHeading.getAttribute('style')
  assert.notEqual(trialHeadingStyle, originalWechat.headingStyle)
  await apply.click()
  await assertNoTrial()
  assert.equal(await picker.getAttribute('aria-label'), '排版模板：杂志长文')
  assert.equal(await article.locator('h2').getAttribute('style'), trialHeadingStyle, '应用后正式正文需与试排样式一致')
  assert.equal(await article.innerText(), originalWechat.body)
  assert.equal(await source.inputValue(), markdown)
  const applied = await copiedBody()
  assert.match(applied.html, /text-indent:\s*2em/u)
  assert.doesNotMatch(applied.html, /linear-gradient/u)
  assert.equal(applied.text, originalWechat.copied.text)
  await toutiao.click()
  assert.equal(await picker.getAttribute('aria-label'), '排版模板：观点蓝调')
  assert.deepEqual(await copiedBody(), originalToutiao, '应用不能改动其他平台的富文本或纯文本')
  await wechat.click()
  assert.deepEqual(await copiedBody(), applied, '切回后保持正式应用的结果')

  await button('编辑正文').click()
  await article.locator('p').evaluate((node) => {
    node.closest('[contenteditable]').focus()
    getSelection().collapse(node, node.childNodes.length)
  })
  await page.keyboard.insertText('仅保留在公众号的手改正文。')
  await button('完成编辑').click()
  await picker.click()
  assert(!(await choice('观点蓝调').isDisabled()), '手改正文仍可进入试排')
  await choice('观点蓝调').click()
  await page.locator('.template-trial__warning').filter({ hasText: '手动正文改动' }).waitFor()
  await page.getByRole('button', { name: '取消试排' }).click()
  await assertNoTrial()
  assert.equal(await picker.getAttribute('aria-label'), '排版模板：杂志长文')
  await page.keyboard.press('Escape')
  assert.match((await copiedBody()).text, /仅保留在公众号的手改正文/u)
  assert.equal(await picker.getAttribute('aria-label'), '排版模板：杂志长文')
  assert.deepEqual(errors, [])
  console.log(`当前稿试排：真实源稿样式、富文本/纯文本复制、取消、应用、平台切换、重新排版、换稿及手改试排通过（Chromium ${browser.version()}）`)

  const imageTitle = '图片兼容边界'
  const imageMarkdown = `# ${imageTitle}\n\n手改之前。\n\n![本地配图](cover.png)\n\n稿尾。`
  const replacementParagraph = '右侧手改保留。'
  const bindCover = async (label, width, color) => {
    const buffer = Buffer.from(await page.evaluate(({ width, color }) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = 60
      const drawing = canvas.getContext('2d')
      drawing.fillStyle = color
      drawing.fillRect(0, 0, width, 60)
      return canvas.toDataURL('image/png').split(',')[1]
    }, { width, color }), 'base64')
    const choosing = page.waitForEvent('filechooser')
    await button(label).click()
    await (await choosing).setFiles({ name: 'cover.png', mimeType: 'image/png', buffer })
    await page.locator('.assets__notice').filter({ hasText: '已配对 cover.png' }).waitFor()
  }
  const coverSize = (scope) => scope.getByAltText('本地配图').evaluate(async (image) => {
    await image.decode()
    return [image.naturalWidth, image.naturalHeight]
  })
  const checkKeptCover = async (scope) => {
    assert.deepEqual(await coverSize(scope), [120, 60])
    assert.deepEqual(await scope.locator('p, img').evaluateAll((elements) => elements.map((element) =>
      element.tagName === 'IMG' ? element.getAttribute('alt') : element.textContent)),
    [replacementParagraph, '本地配图', '稿尾。'])
  }
  const checkCopiedCover = async () => {
    const copy = await copiedBody()
    assert(copy.text.includes(replacementParagraph) && copy.text.includes('稿尾。'))
    const copiedImage = await page.evaluate(async (html) => {
      const src = new DOMParser().parseFromString(html, 'text/html').querySelector('img[alt="本地配图"]')?.getAttribute('src')
      if (!src?.startsWith('data:image/png;')) return null
      const image = new Image()
      image.src = src
      await image.decode()
      const canvas = document.createElement('canvas')
      const drawing = canvas.getContext('2d')
      drawing.drawImage(image, 0, 0)
      return [image.naturalWidth, image.naturalHeight, ...drawing.getImageData(0, 0, 1, 1).data]
    }, copy.html)
    assert.deepEqual(copiedImage, [120, 60, 57, 123, 174, 255])
  }

  await saveDraft(title)
  for (const change of ['取消配对', '更换文件']) {
    await library.click()
    await button('新建草稿').click()
    await page.waitForFunction(() => document.querySelector('#source-markdown')?.value === '')
    await source.fill(imageMarkdown)
    await bindCover('选择文件', 120, '#397bae')
    await layout()
    await wechat.click()
    await button('编辑正文').click()
    await article.locator('p').first().evaluate((node) => {
      node.closest('[contenteditable]').focus()
      const range = document.createRange()
      range.selectNodeContents(node)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    })
    await page.keyboard.insertText(replacementParagraph)
    await button('完成编辑').click()
    if (change === '取消配对') await button('取消配对').click()
    else await bindCover('更换文件', 240, '#167d72')
    await layout()
    await checkKeptCover(article)
    if (change === '更换文件') {
      await toutiao.click()
      assert.deepEqual(await coverSize(article), [240, 60])
      await wechat.click()
    }

    await picker.click()
    await choice('暖纸手记').click()
    await checkKeptCover(trial.locator('.article'))
    await checkCopiedCover()
    await cancel.click()
    await checkKeptCover(article)
    await picker.click()
    await choice('暖纸手记').click()
    await apply.click()
    assert.equal(await picker.getAttribute('aria-label'), '排版模板：暖纸手记')
    await checkKeptCover(article)
    await checkCopiedCover()
    await saveDraft(`${imageTitle}（${change}）`)
    await page.reload()
    await page.locator('.draft-status[data-state="saved"]').waitFor()
    assert.equal(await picker.getAttribute('aria-label'), '排版模板：暖纸手记')
    await checkKeptCover(article)
    await checkCopiedCover()
    console.log(`图片兼容边界：${change}后试排、取消、应用及保存重开，手改文字、稿尾和剪贴板中的 120×60 原图均保留。`)
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}

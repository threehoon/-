import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5183/')
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? (existsSync(chrome) ? chrome : chromium.executablePath()) })
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n3sAAAAASUVORK5CYII=', 'base64')
const markdown = '# 备份样稿 Café\n\n备份正文第一段。原文符号 `~typeset-image-0:0~`。\n\n![原稿配图](images/checkpoint.png)'
const aiStorageKey = 'typeset-studio:deepseek-config:v1'
const originSettings = JSON.stringify({ key: 'fixture-origin-never-sent', model: 'deepseek-flash' })
const destinationSettings = JSON.stringify({ key: 'fixture-destination-never-sent', model: 'deepseek-pro' })
const pages = []
const requests = []
async function open(context) {
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  page.on('pageerror', (error) => pages.push(error.message))
  await page.goto(target.href)
  await page.locator('.workspace[aria-busy="false"]').waitFor()
  const button = (name) => page.getByRole('button', { name, exact: true })
  const source = page.getByRole('textbox', { name: 'Markdown 源稿' })
  const title = page.getByRole('textbox', { name: '当前平台标题' })
  const article = page.locator('#platform-article')
  const headline = () => page.locator('.preview-canvas .article-title')
  const backup = async () => {
    if (!(await page.locator('.draft-backup-popover:popover-open').count())) await button('草稿备份').click()
  }
  const upload = async (content, response) => {
    await backup()
    let asked = false
    const confirm = async (dialog) => { asked = true; assert.match(dialog.message(), /备份/); await dialog[response]() }
    if (response) page.once('dialog', confirm)
    await page.locator('input[data-draft-backup]').setInputFiles({ name: 'sample.typeset.json', mimeType: 'application/json', buffer: Buffer.from(content) })
    return () => asked
  }
  const download = async () => {
    await backup()
    const downloading = page.waitForEvent('download')
    await button('导出整稿').click()
    return Promise.race([downloading, page.getByText(/未导出：/u).waitFor().then(async () => {
      throw new Error(await page.locator('.draft-backup-popover__status').innerText())
    })])
  }
  return { page, button, source, title, article, headline, backup, upload, download }
}

try {
  const origin = await browser.newContext()
  const destination = await browser.newContext()
  for (const context of [origin, destination]) {
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === target.origin) return route.continue()
      requests.push(route.request().url())
      return route.abort()
    })
  }
  const a = await open(origin)
  await a.source.fill(markdown)
  const picker = a.page.waitForEvent('filechooser')
  await a.button('选择文件').click()
  await (await picker).setFiles({ name: 'checkpoint.png', mimeType: 'image/png', buffer: png })
  await a.button('一键排版').click()
  await a.article.getByAltText('原稿配图').evaluate((image) => image.decode())
  const oldUrl = await a.article.getByAltText('原稿配图').getAttribute('src')
  await a.page.locator('.wechat-templates > button').click()
  await a.button('暖纸手记').click()
  await a.page.getByRole('button', { name: /^应用到/u }).click()
  await a.button('编辑正文').click()
  await a.title.fill('公众号手稿版')
  await a.article.locator('p').first().click()
  await a.page.keyboard.insertText('即时修改')
  const inserted = a.page.waitForEvent('filechooser')
  await a.button('插入图片').click()
  await (await inserted).setFiles({ name: 'inserted.png', mimeType: 'image/png', buffer: png })
  await a.article.locator('img[src^="data:"]').evaluate((image) => image.decode())
  const inlinePhoto = await a.article.locator('img[src^="data:"]').getAttribute('src')
  const identical = a.page.waitForEvent('filechooser')
  await a.button('插入图片').click()
  await (await identical).setFiles({ name: 'inserted-again.png', mimeType: 'image/png', buffer: png })
  await a.article.getByAltText('inserted-again').evaluate((image) => image.decode())
  const expected = new Map()
  expected.set('公众号', await a.article.innerText())
  await a.button('完成编辑').click()
  for (const name of ['头条', '搜狐', '百家', '知乎', '腾讯']) {
    await a.page.getByRole('tab', { name: new RegExp(name) }).click()
    await a.button('编辑正文').click()
    await a.title.fill(`${name}手稿版`)
    await a.article.locator('p').first().click()
    await a.page.keyboard.insertText(`${name}即时修改`)
    expected.set(name, await a.article.innerText())
    if (name !== '腾讯') await a.button('完成编辑').click()
  }
  await a.page.evaluate(([key, value]) => localStorage.setItem(key, value), [aiStorageKey, originSettings])
  // 手动保存：第一次保存时命名，之后的导出带着这个名字。
  await a.button('保存草稿').click()
  const naming = a.page.getByRole('dialog', { name: '保存草稿' })
  await naming.waitFor()
  await naming.getByRole('textbox', { name: '草稿名' }).fill('备份命名稿')
  await naming.getByRole('button', { name: '保存', exact: true }).click()
  await a.page.locator('.draft-status[data-state="saved"]').waitFor()
  const file = await a.download()
  assert.match(file.suggestedFilename(), /\.typeset\.json$/u)
  const exported = await readFile(await file.path(), 'utf8')
  assert.equal(JSON.parse(exported).snapshot.name, '备份命名稿')
  assert(!exported.includes(aiStorageKey) && !exported.includes('fixture-origin-never-sent'))
  assert(exported.includes('腾讯即时修改') && exported.includes('公众号手稿版'))

  const namingRace = await browser.newContext()
  await namingRace.route('**/*', (route) => new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort())
  try {
    const race = await open(namingRace)
    const localText = '# 正要首次命名的原稿\n\n恢复备份不能抢走这条保存。'
    await race.source.fill(localText)
    await race.page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer
      Blob.prototype.arrayBuffer = function () {
        if (!(this instanceof File) || this.name !== 'sample.typeset.json') return read.call(this)
        Blob.prototype.arrayBuffer = read
        return new Promise((resolve, reject) => {
          window.finishBackupRead = () => read.call(this).then(resolve, reject)
        })
      }
    })
    let confirmed = false
    race.page.on('dialog', async (dialog) => { confirmed = true; await dialog.accept() })
    await race.upload(exported)
    await race.page.waitForFunction(() => typeof window.finishBackupRead === 'function')
    await race.button('保存草稿').click()
    const pendingName = race.page.getByRole('dialog', { name: '保存草稿' })
    await pendingName.getByRole('textbox', { name: '草稿名' }).fill('保留这份原稿')
    await race.page.evaluate(() => window.finishBackupRead())
    const result = race.page.locator('.draft-backup-popover__status').filter({ hasText: /已恢复整稿|未恢复：/u })
    await result.waitFor({ state: 'attached' })
    assert.equal(confirmed, false, '首次命名尚未完成时不得开始恢复确认或落盘')
    assert.match(await result.textContent(), /未恢复：.*正在保存或等待命名/u)
    await pendingName.getByRole('button', { name: '保存', exact: true }).click()
    await race.page.locator('.draft-status[data-state="saved"]').waitFor()
    await race.page.reload()
    await race.page.locator('.workspace[aria-busy="false"]').waitFor()
    assert.equal(await race.source.inputValue(), localText, '重新打开的内容必须是用户主动命名保存的原稿')
    await race.button('草稿箱').click()
    assert.equal(await race.button('保留这份原稿').getAttribute('aria-current'), 'true')
    assert.equal(await race.page.getByRole('list', { name: '已保存的草稿' }).getByRole('listitem').count(), 1,
      '抢占失败的恢复不得偷偷新增备份记录')
  } finally {
    await namingRace.close()
  }

  const b = await open(destination)
  await b.page.evaluate(([key, value]) => localStorage.setItem(key, value), [aiStorageKey, destinationSettings])
  await b.source.fill('# 不得误覆盖\n\n这是原有草稿。')
  await b.button('保存草稿').click()
  const destinationNaming = b.page.getByRole('dialog', { name: '保存草稿' })
  await destinationNaming.waitFor()
  await destinationNaming.getByRole('textbox', { name: '草稿名' }).fill('还原目标稿')
  await destinationNaming.getByRole('button', { name: '保存', exact: true }).click()
  await b.page.locator('.draft-status[data-state="saved"]').waitFor()
  await b.upload('{"version":999}')
  await b.page.getByText(/未恢复：/u).waitFor()
  assert.match(await b.source.inputValue(), /不得误覆盖/u)
  const incomplete = inlinePhoto.replace(/,(.{8}).*/u, ',$1')
  assert(exported.includes(inlinePhoto), '包中须真正带着内嵌图片')
  const { snapshot: { prefix, inlineImages, state: packed, ...oldSnapshot }, format } = JSON.parse(exported)
  const v1 = (images) => JSON.stringify({ format, version: 1, snapshot: {
    ...oldSnapshot,
    state: JSON.parse(JSON.stringify(packed).replace(new RegExp(`${prefix}(\\d+)~`, 'gu'), (_, id) => images[Number(id)])),
  } })
  for (const [bytes, error] of [
    [Buffer.concat(exported.split('Café').flatMap((text, index) => index === 0 ? [Buffer.from(text)] : [Buffer.from('Café', 'latin1'), Buffer.from(text)])), /未恢复：.*UTF-8/u],
    [exported.replaceAll(inlinePhoto, incomplete), /未恢复：.*无法解码/u],
    [v1([incomplete]), /未恢复：.*无法解码/u],
    [exported.replace(`${prefix}0~`, `${prefix}511~`), /未恢复：.*引用不存在/u],
  ]) {
    const dialogs = []
    const unexpected = async (dialog) => { dialogs.push(dialog.message()); await dialog.dismiss() }
    b.page.on('dialog', unexpected)
    try {
      await b.upload(bytes)
      await b.page.getByText(error).waitFor()
      assert.deepEqual(dialogs, [], '坏包必须在覆盖确认前被拒绝')
      assert.match(await b.source.inputValue(), /不得误覆盖/u)
    } finally {
      b.page.off('dialog', unexpected)
    }
  }
  const cancelled = await b.upload(exported, 'dismiss')
  await b.page.getByText('已取消恢复，当前草稿未改动。').waitFor()
  assert(cancelled())
  assert.match(await b.source.inputValue(), /不得误覆盖/u)

  await b.page.evaluate(() => {
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = function () {
      if (this.name !== 'later.md') return read.call(this)
      File.prototype.arrayBuffer = read
      return new Promise((resolve) => { window.releaseMarkdown = () => { resolve(read.call(this)) } })
    }
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name !== 'drafts') return put.apply(this, args)
      IDBObjectStore.prototype.put = put
      const transaction = this.transaction
      const onabort = transaction.onabort
      transaction.onabort = (event) => { window.releaseBackupFailure = () => { onabort.call(transaction, event) } }
      throw new DOMException('模拟本机配额不足', 'QuotaExceededError')
    }
  })
  await b.page.keyboard.press('Escape')
  const choosingMarkdown = b.page.waitForEvent('filechooser')
  await b.button('导入 .md').click()
  await (await choosingMarkdown).setFiles({ name: 'later.md', mimeType: 'text/markdown', buffer: Buffer.from('# 不应无声丢掉的导入') })
  await b.page.waitForFunction(() => Boolean(window.releaseMarkdown))
  const failed = await b.upload(exported, 'accept')
  await b.page.waitForFunction(() => Boolean(window.releaseBackupFailure))
  const overlappingDialogs = []
  const rejectOverlap = async (dialog) => { overlappingDialogs.push(dialog.message()); await dialog.dismiss() }
  b.page.on('dialog', rejectOverlap)
  await b.page.evaluate(async () => { window.releaseMarkdown(); await new Promise((resolve) => window.setTimeout(resolve, 80)) })
  await b.page.evaluate(() => window.releaseBackupFailure())
  await b.page.getByText(/未恢复：未能写入本机，原草稿已保留/u).waitFor()
  await b.page.getByText(/未导入「later\.md」：正在切换或恢复草稿/u).waitFor()
  assert.deepEqual(overlappingDialogs, [], '恢复写盘期间不可另建或替换稿件')
  b.page.off('dialog', rejectOverlap)
  assert(failed())
  assert.match(await b.source.inputValue(), /不得误覆盖/u)
  await b.page.reload()
  await b.page.locator('.draft-status[data-state="saved"]').waitFor()
  assert.match(await b.source.inputValue(), /不得误覆盖/u, '失败恢复不得改变已保存快照')

  const approved = await b.upload(v1(inlineImages), 'accept')
  await b.page.getByText('已恢复整稿，并保存到本机。').waitFor()
  assert(approved())
  assert.equal(await b.page.evaluate((key) => localStorage.getItem(key), aiStorageKey), destinationSettings)
  assert.equal(await b.source.inputValue(), markdown)
  await b.button('草稿箱').click()
  const restoredName = b.page.getByRole('button', { name: '备份命名稿', exact: true })
  await restoredName.waitFor()
  assert.equal(await restoredName.getAttribute('aria-current'), 'true', '备份中的草稿名应随恢复生效')
  await b.page.keyboard.press('Escape')
  for (const [name, value] of expected) {
    await b.page.getByRole('tab', { name: new RegExp(name) }).click()
    assert.equal(await b.headline().innerText(), `${name}手稿版`)
    assert.equal(await b.article.innerText(), value)
  }
  await b.page.getByRole('tab', { name: /公众号/u }).click()
  assert.match(await b.page.locator('.wechat-templates > button').getAttribute('aria-label'), /暖纸手记/u)
  const restoredImage = b.article.getByAltText('原稿配图')
  await restoredImage.evaluate((image) => image.decode())
  assert.notEqual(await restoredImage.getAttribute('src'), oldUrl)
  assert.equal(await b.article.locator('img[src^="data:"]').count(), 2)
  await b.article.locator('img[src^="data:"]').first().evaluate((image) => image.decode())
  assert.equal(exported.split(inlinePhoto).length - 1, 1, '同图在备份中只保存一份')
  await b.button('保存草稿').click()
  await b.page.locator('.draft-status[data-state="saved"]').waitFor()
  await b.page.reload()
  await b.page.locator('.draft-status[data-state="saved"]').waitFor()
  assert.equal(await b.headline().innerText(), '公众号手稿版')

  const newer = await open(destination)
  await newer.page.getByRole('tab', { name: /知乎/u }).click()
  await newer.button('编辑正文').click()
  await newer.title.fill('另一标签先保存的标题')
  await newer.button('保存草稿').click()
  await newer.page.locator('.draft-status[data-state="saved"]').waitFor()
  const conflict = await b.upload(exported, 'accept')
  await b.page.getByText(/未恢复：另一标签页已更新草稿/u).waitFor()
  assert(conflict())
  assert.equal(await b.headline().innerText(), '公众号手稿版', '冲突标签仍保留本页稿件')
  await b.page.reload()
  await b.page.getByRole('tab', { name: /知乎/u, selected: true }).waitFor()
  assert.equal(await b.headline().innerText(), '另一标签先保存的标题', '不得覆盖另一标签写入的草稿')
  await b.upload(exported, 'accept')
  await b.page.getByText('已恢复整稿，并保存到本机。').waitFor()
  await b.page.getByRole('tab', { name: /公众号/u }).click()
  assert.equal(await b.article.locator('img[src^="data:"]').count(), 2, 'v2 引用应恢复成完整图片')
  await b.article.locator('img[src^="data:"]').last().evaluate((image) => image.decode())

  await b.page.evaluate(() => Object.defineProperty(navigator.clipboard, 'write', { configurable: true, value: async () => {} }))
  await b.page.keyboard.press('Escape')
  await b.button('复制正文').click()
  const copied = b.page.getByText(/已复制为富文本/u)
  await copied.waitFor()
  await b.page.evaluate(() => {
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = function () {
      if (this.name !== 'sample.typeset.json') return read.call(this)
      File.prototype.arrayBuffer = read
      return new Promise((resolve) => { window.releaseBackupRead = () => { resolve(read.call(this)) } })
    }
  })
  await b.upload(exported, 'accept')
  await b.page.waitForFunction(() => Boolean(window.releaseBackupRead))
  await copied.waitFor({ state: 'hidden' })
  await b.page.evaluate(() => window.releaseBackupRead())
  await b.page.getByText('已恢复整稿，并保存到本机。').waitFor()

  const svgContext = await browser.newContext()
  await svgContext.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === target.origin) return route.continue()
    requests.push(route.request().url())
    return route.abort()
  })
  const vector = await open(svgContext)
  await vector.source.fill('# SVG 配图\n\n![示意图](illustration.svg)')
  const choosingSvg = vector.page.waitForEvent('filechooser')
  await vector.button('选择文件').click()
  await (await choosingSvg).setFiles({ name: 'illustration.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="green"/><image href="https://fixture.invalid/not-loaded.png" width="4" height="4"/></svg>') })
  await vector.button('一键排版').click()
  await vector.article.getByAltText('示意图').evaluate((image) => image.decode())
  const vectorBundle = await readFile(await (await vector.download()).path(), 'utf8')
  assert.equal(JSON.parse(vectorBundle).snapshot.images[0]?.type, 'image/png', 'SVG 配图应迁移成安全的 PNG')
  await vector.upload(vectorBundle, 'accept')
  await vector.page.getByText('已恢复整稿，并保存到本机。').waitFor()
  const vectorSize = await vector.article.getByAltText('示意图').evaluate(async (image) => { await image.decode(); return [image.naturalWidth, image.naturalHeight] })
  assert.deepEqual(vectorSize, [24, 16])

  await origin.close()
  await destination.close()
  await svgContext.close()
  const linkedContext = await browser.newContext()
  const linked = await open(linkedContext)
  await linked.source.fill('# 联动配图备份\n\n合成测试正文。')
  await linked.button('一键排版').click()
  await linked.button('编辑正文').click()
  const generated = await linked.page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 660
    const context = canvas.getContext('2d')
    const pixels = context.createImageData(canvas.width, canvas.height)
    let seed = 10011
    const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed & 255 }
    return [0, 1].map(() => {
      for (let i = 0; i < pixels.data.length; i += 4) {
        pixels.data[i] = next(); pixels.data[i + 1] = next(); pixels.data[i + 2] = next(); pixels.data[i + 3] = 255
      }
      context.putImageData(pixels, 0, 0)
      return canvas.toDataURL('image/png')
    })
  })
  for (const [index, data] of generated.entries()) {
    const name = `linked-${index}`
    const choosing = linked.page.waitForEvent('filechooser')
    await linked.button('插入图片').click()
    await (await choosing).setFiles({ name: `${name}.png`, mimeType: 'image/png', buffer: Buffer.from(data.split(',')[1], 'base64') })
    await linked.article.getByAltText(name).evaluate((image) => image.decode())
  }
  await linked.button('完成编辑').click()
  await linked.button('实时联动').click()
  const dialog = linked.page.getByRole('dialog', { name: '实时联动' })
  const targets = await dialog.getByRole('group', { name: '选择跟随的平台' }).getByRole('checkbox').all()
  assert.equal(targets.length, 5)
  for (const checkbox of targets) await checkbox.check()
  await dialog.getByRole('checkbox', { name: '跟随来源模板', exact: true }).check()
  await dialog.getByRole('button', { name: '开始联动', exact: true }).click()
  await linked.button('联动中 · 5 个平台').waitFor()
  await linked.button('保存草稿').click()
  const linkedNaming = linked.page.getByRole('dialog', { name: '保存草稿' })
  if (await linkedNaming.isVisible().catch(() => false)) {
    await linkedNaming.getByRole('textbox', { name: '草稿名' }).fill('联动备份稿')
    await linkedNaming.getByRole('button', { name: '保存', exact: true }).click()
  }
  await linked.page.locator('.draft-status[data-state="saved"]').waitFor({ timeout: 20000 })
  const large = await readFile(await (await linked.download()).path(), 'utf8')
  for (const data of generated) assert.equal(large.split(data).length - 1, 1)
  const largeSnapshot = JSON.parse(large).snapshot
  assert.equal(largeSnapshot.state.liveLink, null, '便携备份排除实时联动')
  assert.equal(Object.keys(largeSnapshot.state.bodyPatches).length, 6)
  assert(Buffer.byteLength(large) < 6 * 1024 * 1024, '六平台联动备份保留两张图各一份')
  const largeDestination = await open(await browser.newContext())
  const diagnostics = await largeDestination.page.evaluateHandle(() => {
    const failures = []
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      try {
        const request = put.apply(this, args)
        request.addEventListener('error', () => failures.push(`${request.error?.name}: ${request.error?.message}`))
        return request
      } catch (error) {
        failures.push(`${error.name}: ${error.message}`)
        throw error
      }
    }
    return failures
  })
  await largeDestination.upload(large)
  const result = largeDestination.page.locator('.draft-backup-popover__status').filter({ hasText: /已恢复整稿|未恢复：/u })
  await result.waitFor({ timeout: 20000 })
  assert.equal(await result.innerText(), '已恢复整稿，并保存到本机。', JSON.stringify(await diagnostics.jsonValue()))
  assert.equal(await largeDestination.button('联动中 · 5 个平台').count(), 0)
  await largeDestination.page.reload()
  await largeDestination.page.locator('.draft-status[data-state="saved"]').waitFor({ timeout: 20000 })
  await largeDestination.page.getByRole('tab', { name: /知乎/u }).click()
  await largeDestination.article.getByAltText('linked-1').evaluate((image) => image.decode())
  console.log(`六平台联动双图备份：${Buffer.byteLength(large)} 字节，恢复后图片可解码`)
  assert.deepEqual(requests, [])
  assert.deepEqual(pages, [])
  console.log('整稿备份：六平台手改、模板、跨浏览器恢复、草稿名、图片去重、SVG 转换、v1/v2、AI 隔离、坏包拒绝、取消、写盘失败和双标签冲突通过')
} finally { await browser.close() }

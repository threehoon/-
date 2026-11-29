import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5183/')
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath = process.env.CHROME_BIN ?? (existsSync(chrome) ? chrome : chromium.executablePath())
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n3sAAAAASUVORK5CYII='
const sourceA = '# 旧稿甲\n\n旧稿原有段落。\n\n![甲稿本地图](images/a.png)'
const sourceB = '# 新稿乙\n\n乙稿独立段落。'
const draftA = /旧稿甲|手改甲/u
const draftB = /新稿乙/u
const editedTitle = '手改甲'
const editedBody = '旧稿原有段落。手改只留在甲稿。'
const errors = []

async function writeLegacy(page) {
  await page.evaluate(async ({ markdown, png }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('typeset-studio', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('drafts')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    try {
      const image = new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' })
      const url = URL.createObjectURL(image)
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('drafts', 'readwrite')
        transaction.onabort = () => reject(transaction.error)
        transaction.oncomplete = resolve
        transaction.objectStore('drafts').add({
          revision: 1,
          snapshot: {
            version: 1,
            state: {
              markdown, sourceLocked: false, platform: 'wechat', revision: 1, report: null,
              platformTemplates: {}, typesetBaselines: {}, retainedDocuments: {}, titleOverrides: {},
              bodyPatches: {}, boundAssets: { 'images/a.png': url },
            },
            images: new Map([[url, image]]),
          },
        }, 'current')
      })
    } finally { db.close() }
  }, { markdown: sourceA, png })
}

async function seedLegacy(context) {
  const page = await context.newPage()
  // Run at the real origin without starting the new app or creating library metadata.
  await page.route(target.href, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Legacy fixture</title>' }), { times: 1 })
  await page.goto(target.href)
  await writeLegacy(page)
  await page.close()
}

async function open(context, { recover = false } = {}) {
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(target.href)
  if (recover) await page.locator('.draft-status[data-state]:not([data-state="loading"])').waitFor()
  else await page.locator('.workspace[aria-busy="false"]').waitFor()
  const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' })
  const status = (state) => page.locator(`.draft-status[data-state="${state}"]`)
  const library = page.locator('.topbar').getByRole('button', { name: '草稿箱', exact: true })
  const newDraft = button('新建草稿')
  return {
    page, button, status, newDraft,
    source: page.getByRole('textbox', { name: 'Markdown 源稿' }),
    title: page.getByRole('textbox', { name: '当前平台标题' }),
    article: page.locator('#platform-article'),
    headline: page.locator('.preview-canvas .article-title'),
    showLibrary: async () => {
      if (!(await newDraft.isVisible())) await library.click()
      await newDraft.waitFor()
    },
    closeLibrary: async () => {
      if (await newDraft.isVisible()) await page.keyboard.press('Escape')
      if (await newDraft.isVisible()) await library.click()
      await newDraft.waitFor({ state: 'hidden' })
    },
  }
}

async function expectSource(ui, expected, closeLibrary = false) {
  await ui.page.waitForFunction((text) => document.querySelector('#source-markdown')?.value === text, expected, { timeout: 5000 })
  if (closeLibrary) await ui.closeLibrary()
  assert.equal(await ui.source.inputValue(), expected)
}

async function selectDraft(ui, name, markdown) {
  const alreadyActive = (await ui.source.inputValue()) === markdown
  await ui.showLibrary()
  const draft = ui.button(name)
  await draft.waitFor()
  if (!alreadyActive) await draft.click()
  await expectSource(ui, markdown, true)
}

async function checkA(ui, title = editedTitle) {
  await expectSource(ui, sourceA)
  await ui.headline.filter({ hasText: title }).waitFor()
  assert.equal(await ui.headline.innerText(), title)
  assert.equal(await ui.article.locator('p').first().innerText(), editedBody)
  await ui.button('排版模板：暖纸手记').waitFor()
  const photo = ui.article.getByAltText('甲稿本地图')
  assert.equal(await photo.evaluate(async (img) => { await img.decode(); return img.naturalWidth }), 1)
  const url = await photo.getAttribute('src')
  assert.match(url, /^blob:/u)
  return url
}

async function checkB(ui) {
  await expectSource(ui, sourceB)
  await ui.headline.filter({ hasText: '新稿乙' }).waitFor()
  assert.equal(await ui.headline.innerText(), '新稿乙')
  assert.equal(await ui.article.innerText(), '乙稿独立段落。')
  assert.equal(await ui.article.locator('img').count(), 0, '甲稿本地图不能串到乙稿')
  await ui.button('排版模板：观点蓝调').waitFor()
}

const browser = await chromium.launch({ executablePath, headless: true })
async function newContext() {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url())
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
    if (url.origin === target.origin) socket.connectToServer()
    else void socket.close()
  })
  return context
}

async function withContext(run) {
  const context = await newContext()
  try { await run(context) } finally { await context.close() }
}

async function lateLegacy(context) {
  const ui = await open(context)
  await ui.showLibrary()
  await ui.newDraft.click()
  await ui.closeLibrary()
  await writeLegacy(ui.page)
  await ui.showLibrary()
  await ui.button(draftA).waitFor({ timeout: 2500 })
  await ui.page.close()
  const reopened = await open(context)
  await expectSource(reopened, '')
  await selectDraft(reopened, draftA, sourceA)
}

async function recoverUnreadable(context) {
  await seedLegacy(context)
  const ui = await open(context)
  await ui.showLibrary()
  await ui.newDraft.click()
  await expectSource(ui, '', true)
  const corrupt = async (page, id) => page.evaluate(async (knownId) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('typeset-studio')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction('drafts', knownId ? 'readonly' : 'readwrite')
        const store = transaction.objectStore('drafts')
        const request = store.get(knownId ?? 'library:active')
        let result
        request.onsuccess = () => {
          result = request.result
          if (!knownId) store.put({ revision: 1, snapshot: null }, result)
        }
        transaction.oncomplete = () => resolve(result)
        transaction.onabort = () => reject(transaction.error)
      })
    } finally { db.close() }
  }, id)
  const corruptId = await corrupt(ui.page, null)
  await ui.page.close()
  const recovering = await open(context, { recover: true })
  assert(await recovering.button('草稿箱').isEnabled(), '单稿损坏时仍可打开草稿箱')
  await recovering.status('draft-unreadable').waitFor()
  assert(await recovering.page.locator('.workspace').evaluate((node) => node.inert))
  await recovering.showLibrary()
  await recovering.button('未命名草稿').click()
  await recovering.page.locator('.draft-library-popover__status').filter({ hasText: '未能打开所选草稿' }).waitFor()
  await recovering.button(draftA).click()
  await expectSource(recovering, sourceA, true)
  assert.deepEqual(await corrupt(recovering.page, corruptId), { revision: 1, snapshot: null }, '恢复其他草稿不能覆盖损坏的记录')
  await recovering.page.reload()
  await expectSource(recovering, sourceA)
}

async function conflictingEmptyImport(context) {
  const first = await open(context)
  const stale = await open(context)
  await first.source.fill(sourceA)
  await first.status('saved').waitFor()
  await stale.page.locator('.panel--source input[accept^=".md,"]').setInputFiles({
    name: 'draft-b.md', mimeType: 'text/markdown', buffer: Buffer.from(sourceB),
  })
  await stale.status('conflict').waitFor()
  assert.equal(await stale.source.inputValue(), '', 'CAS 失败不能把新稿装进编辑区')
  assert.match(await stale.page.locator('.import-notice[data-tone="failure"]').innerText(), /另一标签页/u)
  const reopened = await open(context)
  await expectSource(reopened, sourceA)
}

async function longDraftTitlesFit(context) {
  const ui = await open(context)
  const titles = [
    '从社区读书会到周末工作坊：活动记录、志愿者分工、场地安排以及下一阶段需要一起确认的事项',
    'W'.repeat(80),
  ]
  for (const [index, title] of titles.entries()) {
    if (index > 0) {
      await ui.showLibrary()
      await ui.newDraft.click()
      await expectSource(ui, '', true)
    }
    await ui.source.fill(`# ${title}\n\n本地布局验收样稿。`)
    await ui.status('saved').waitFor()
  }

  const panel = ui.page.getByRole('region', { name: '本地草稿箱' })
  for (const width of [1440, 390, 320]) {
    await ui.page.setViewportSize({ width, height: 700 })
    await ui.showLibrary()
    const list = panel.getByRole('list', { name: '已保存的草稿' })
    for (const title of titles) await list.getByRole('button', { name: title, exact: true }).waitFor()
    const layout = await list.evaluate((element) => {
      const box = (node) => node.getBoundingClientRect()
      const viewportRight = box(element).left + element.clientLeft + element.clientWidth
      const rows = [...element.querySelectorAll('li button')].map((row) => {
        const [title, meta] = row.children
        const visibleText = (node) => node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1
        return {
          rowInside: box(row).left >= box(element).left && box(row).right <= viewportRight + 1,
          titleVisible: visibleText(title),
          metaVisible: Boolean(meta) && visibleText(meta) && box(meta).right <= box(row).right && box(title).right <= box(meta).left,
        }
      })
      const popover = box(element.closest('section'))
      return { panelInside: popover.left >= 0 && popover.right <= innerWidth, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, rows }
    })
    assert(layout.panelInside, `${width}px: 草稿箱必须位于窗口内`)
    assert.equal(layout.scrollWidth, layout.clientWidth, `${width}px: 列表不得横向溢出`)
    assert.equal(layout.rows.length, titles.length)
    for (const row of layout.rows) assert.deepEqual(row, { rowInside: true, titleVisible: true, metaVisible: true }, `${width}px: 标题、边框和右侧状态必须显示完整`)
    const current = list.getByRole('button', { name: titles[1], exact: true })
    const currentBadge = current.locator('.draft-library-popover__meta')
    assert.equal(await current.getAttribute('aria-current'), 'true')
    assert(await currentBadge.isVisible(), `${width}px: 「当前」标记可见`)
    assert.equal(await currentBadge.innerText(), '当前')
    const updated = list.getByRole('button', { name: titles[0], exact: true }).locator('.draft-library-popover__meta')
    assert(await updated.isVisible(), `${width}px: 更新时间可见`)
    assert.match(await updated.innerText(), /\d{2}:\d{2}/u)
    await ui.closeLibrary()
  }
  await selectDraft(ui, titles[0], `# ${titles[0]}\n\n本地布局验收样稿。`)
}

try {
  const failures = []
  for (const run of [lateLegacy, recoverUnreadable, conflictingEmptyImport, longDraftTitlesFit]) {
    try {
      await withContext(run)
      console.log(`PASS: ${run.name}`)
    } catch (error) {
      failures.push(error)
      console.error(`FAIL: ${run.name}: ${error.message}`)
    }
  }
  assert.equal(failures.length, 0, '草稿箱回归用例失败')
  const context = await newContext()
  await seedLegacy(context)

  let ui = await open(context)
  await expectSource(ui, sourceA)
  // Open a second draft before the legacy draft has ever been written by the library.
  await ui.showLibrary()
  await ui.button(draftA).waitFor()
  await ui.newDraft.click()
  await expectSource(ui, '', true)
  assert(await ui.source.isEditable(), '新建应打开可编辑空白稿')
  assert.equal(await ui.article.count(), 0, '新建不能沿用甲稿成稿')
  await ui.page.close()
  ui = await open(context)
  await expectSource(ui, '')
  await selectDraft(ui, draftA, sourceA)

  await ui.button('一键排版').click()
  await ui.article.getByAltText('甲稿本地图').evaluate((img) => img.decode())
  await ui.page.getByRole('button', { name: /^排版模板：/u }).click()
  await ui.button('暖纸手记').click()
  await ui.button('编辑正文').click()
  await ui.title.fill(editedTitle)
  await ui.article.locator('p').first().evaluate((paragraph) => {
    paragraph.closest('[contenteditable]').focus()
    getSelection().collapse(paragraph, paragraph.childNodes.length)
  })
  await ui.page.keyboard.insertText('手改只留在甲稿。')
  await ui.button('完成编辑').click()
  await ui.status('saved').waitFor()
  const oldUrl = await checkA(ui)

  await selectDraft(ui, '未命名草稿', '')
  const [chooser] = await Promise.all([ui.page.waitForEvent('filechooser'), ui.button('导入 .md').click()])
  await chooser.setFiles({ name: 'draft-b.md', mimeType: 'text/markdown', buffer: Buffer.from(sourceB) })
  await expectSource(ui, sourceB)
  await ui.button('一键排版').click()
  await checkB(ui)
  await ui.status('saved').waitFor()

  await selectDraft(ui, draftA, sourceA)
  await checkA(ui)
  await selectDraft(ui, draftB, sourceB)
  await checkB(ui)
  await ui.page.close()
  ui = await open(context)
  await checkB(ui)
  await ui.showLibrary()
  assert.equal(await ui.page.getByRole('list', { name: '已保存的草稿' }).getByRole('listitem').count(), 2, '导入空白稿不能额外生成第三个草稿')
  await ui.closeLibrary()
  await selectDraft(ui, draftA, sourceA)
  assert.notEqual(await checkA(ui), oldUrl, '关页后必须重新建立可用的 Blob URL')
  await selectDraft(ui, draftB, sourceB)
  await checkB(ui)

  // Two tabs start from the same saved revision of A; a stale write must not replace it.
  await selectDraft(ui, draftA, sourceA)
  const stale = await open(context)
  await selectDraft(stale, draftA, sourceA)
  await checkA(stale)
  const winner = '先保存的甲稿标题'
  await ui.button('编辑正文').click()
  await ui.title.fill(winner)
  await ui.status('saved').waitFor()
  await stale.button('编辑正文').click()
  const rejected = '旧标签未保存标题'
  await stale.title.fill(rejected)
  await stale.status('conflict').waitFor()
  assert.equal(await stale.title.inputValue(), rejected, '冲突不能抹掉当前标签的手改')
  await stale.showLibrary()
  await stale.button(draftB).click()
  await stale.page.locator('.draft-library-popover').getByRole('status').filter({ hasText: '另一标签页已更新这篇稿件' }).waitFor()
  await expectSource(stale, sourceA, true)
  assert.equal(await stale.title.inputValue(), rejected, '已有未保存冲突时不可切走')
  await stale.page.close()
  await ui.page.close()

  ui = await open(context)
  await selectDraft(ui, /旧稿甲|先保存的甲稿标题/u, sourceA)
  await checkA(ui, winner)
  const legacyState = await ui.page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('typeset-studio')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('drafts').objectStore('drafts').get('current')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const state = request.result?.snapshot?.state
          resolve({ markdown: state?.markdown, title: state?.titleOverrides?.wechat })
        }
      })
    } finally { db.close() }
  })
  assert.deepEqual(legacyState, { markdown: sourceA, title: winner }, '旧 current 仍是可写的甲稿，不应被乙稿覆盖或成为原稿副本')
  await selectDraft(ui, draftB, sourceB)
  await checkB(ui)
  assert.deepEqual(errors, [])
  console.log('草稿箱：旧 current 迁移、甲乙隔离、切换及关页重开、Blob 图片和手改标题/正文/模板、同稿双标签冲突均通过')
} finally { await browser.close() }

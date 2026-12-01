import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5183/')
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath = process.env.CHROME_BIN ?? (existsSync(chrome) ? chrome : chromium.executablePath())
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n3sAAAAASUVORK5CYII='
const sourceA = '# 旧稿甲\n\n旧稿原有段落。\n\n![甲稿本地图](images/a.png)'
const sourceB = '# 新稿乙\n\n乙稿独立段落。'
const draftA = /^(?:旧稿甲|手改甲)$/u
const draftB = '新稿乙'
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

async function openLegacyFixture(context) {
  const page = await context.newPage()
  // Share the app's IndexedDB without starting its autosave or refresh logic.
  await page.route(target.href, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Legacy fixture</title>' }), { times: 1 })
  await page.goto(target.href)
  return page
}

async function seedLegacy(context) {
  const page = await openLegacyFixture(context)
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
  // 手动保存：第一次保存可填写草稿名，否则沿用预填名。
  const saveDraft = async (name) => {
    await page.getByRole('button', { name: '保存草稿', exact: true }).click()
    const naming = page.getByRole('dialog', { name: '保存草稿' })
    if (name !== undefined) await naming.getByRole('textbox', { name: '草稿名' }).fill(name)
    if (name !== undefined || await naming.isVisible().catch(() => false)) {
      await naming.getByRole('button', { name: '保存', exact: true }).click()
    }
    await page.locator('.draft-status[data-state="saved"]').waitFor()
  }
  return {
    page, button, status, newDraft, saveDraft,
    source: page.getByRole('textbox', { name: 'Markdown 源稿' }),
    title: page.getByRole('textbox', { name: '当前平台标题' }),
    article: page.locator('#platform-article'),
    headline: page.locator('.preview-canvas .article-title'),
    showLibrary: async () => {
      const isOpen = () => page.evaluate(() => document.querySelector('.draft-library-popover')?.matches(':popover-open') ?? false)
      for (let attempt = 0; attempt < 4 && !(await isOpen()); ++attempt) {
        await library.click()
        await page.waitForTimeout(60)
      }
      await page.waitForFunction(() => document.querySelector('.draft-library-popover')?.matches(':popover-open'))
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
  // 手动保存模式下新稿要先保存成记录，才有点开着的「当前稿」。
  await ui.saveDraft()
  await ui.closeLibrary()
  await writeLegacy(ui.page)
  await ui.showLibrary()
  await ui.button(draftA).waitFor({ timeout: 2500 })
  await ui.page.close()
  const reopened = await open(context)
  await expectSource(reopened, '')
  await selectDraft(reopened, draftA, sourceA)
}

async function inspectDraftStore(page, keys, { corruptActive = false } = {}) {
  return page.evaluate(async ({ keys, corruptActive }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('typeset-studio')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction('drafts', corruptActive ? 'readwrite' : 'readonly')
        const store = transaction.objectStore('drafts')
        const records = keys.map((key) => ({ key, found: store.getKey(key), value: store.get(key) }))
        if (corruptActive) {
          const active = store.get('library:active')
          active.onsuccess = () => store.put({ revision: 1, snapshot: null }, active.result)
        }
        transaction.oncomplete = () => resolve(Object.fromEntries(records
          .filter(({ found }) => found.result !== undefined)
          .map(({ key, value }) => [key, value.result])))
        transaction.onabort = () => reject(transaction.error)
      })
    } finally { db.close() }
  }, { keys, corruptActive })
}

async function recoverUnreadable(context) {
  await seedLegacy(context)
  const ui = await open(context)
  await ui.showLibrary()
  await ui.newDraft.click()
  await expectSource(ui, '', true)
  // 手动保存模式下，空白新稿要先保存成一条记录，才能验证「这条记录损坏」。
  await ui.saveDraft()
  const { 'library:active': corruptId } = await inspectDraftStore(ui.page, ['library:active'], { corruptActive: true })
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
  const quarantined = await inspectDraftStore(recovering.page, [corruptId])
  assert.deepEqual(quarantined[corruptId], { revision: 1, snapshot: null }, '恢复其他草稿不能覆盖损坏的记录')
  await recovering.page.reload()
  await expectSource(recovering, sourceA)
}

// 手动保存：导入只把内容放进编辑器，不写草稿箱；保存时另建一条草稿，不覆盖已有稿件。
async function staleImportStaysUnsaved(context) {
  const first = await open(context)
  const stale = await open(context)
  await first.source.fill(sourceA)
  await first.button('保存草稿').click()
  const naming = first.page.getByRole('dialog', { name: '保存草稿' })
  await naming.getByRole('textbox', { name: '草稿名' }).fill('甲稿')
  await naming.getByRole('button', { name: '保存', exact: true }).click()
  await first.status('saved').waitFor()

  await stale.page.locator('.panel--source input[accept^=".md,"]').setInputFiles({
    name: 'draft-b.md', mimeType: 'text/markdown', buffer: Buffer.from(sourceB),
  })
  await expectSource(stale, sourceB)
  assert.equal(await stale.page.locator('.draft-status[data-state="saved"]').count(), 0, '导入的新稿在保存前不写入草稿箱')

  await stale.button('保存草稿').click()
  const staleNaming = stale.page.getByRole('dialog', { name: '保存草稿' })
  await staleNaming.waitFor()
  await staleNaming.getByRole('button', { name: '保存', exact: true }).click()
  await stale.status('saved').waitFor()

  await stale.showLibrary()
  const names = await stale.page.locator('.draft-library-popover__title').allInnerTexts()
  assert.deepEqual([...names].sort(), ['新稿乙', '甲稿'].sort(), '导入后保存应另建草稿，不覆盖甲稿')
  await stale.button('甲稿').click()
  await expectSource(stale, sourceA, true)
}

async function deleteViaDialog(ui, title, { accept = true, beforeConfirm } = {}) {
  await ui.showLibrary()
  const draft = ui.button(title)
  await draft.waitFor()
  const remove = ui.button(`删除草稿：${title}`)
  assert.equal(await remove.count(), 1, `「${title}」必须有且只有一个独立的删除按钮`)
  const row = ui.page.getByRole('listitem').filter({ has: draft })
  assert.equal(await row.getByRole('button', { name: `删除草稿：${title}`, exact: true }).count(), 1)
  assert(await remove.isVisible())
  assert.equal((await remove.innerText()).trim(), '删除')
  await Promise.all([
    ui.page.waitForEvent('dialog').then(async (dialog) => {
      try {
        assert.equal(dialog.type(), 'confirm')
        assert(dialog.message().includes(title), '删除确认必须指明草稿名')
        assert.match(dialog.message(), /(?:不(?:可|能)|无法)(?:恢复|撤销|找回)/u, '删除确认必须说明无法恢复')
        if (beforeConfirm) await beforeConfirm()
      } catch (error) {
        await dialog.dismiss()
        throw error
      }
      if (accept) await dialog.accept()
      else await dialog.dismiss()
    }),
    remove.click(),
  ])
}

async function cancelDraftDeletion(context) {
  await seedLegacy(context)
  const ui = await open(context)
  await expectSource(ui, sourceA)
  const keys = ['current', 'summary:current', 'library:active']
  const before = await inspectDraftStore(ui.page, keys)
  await deleteViaDialog(ui, '旧稿甲', { accept: false })
  assert(await ui.newDraft.isVisible(), '取消删除不应关闭草稿箱')
  assert.equal(await ui.button('旧稿甲').getAttribute('aria-current'), 'true')
  await expectSource(ui, sourceA)
  assert.deepEqual(await inspectDraftStore(ui.page, keys), before, '取消删除不能修改正文、摘要或当前稿指针')
  await ui.page.reload()
  await expectSource(ui, sourceA)
  await ui.showLibrary()
  await ui.button('旧稿甲').waitFor()
}

async function createSavedDraft(ui, markdown) {
  await ui.showLibrary()
  await ui.newDraft.click()
  await expectSource(ui, '', true)
  await ui.source.fill(markdown)
  await ui.saveDraft()
  const { 'library:active': id } = await inspectDraftStore(ui.page, ['library:active'])
  assert.match(id, /^draft:[a-f0-9]{32}$/u, '测试样稿必须由草稿箱新建并保存')
  return id
}

async function expectRemovedDraft(ui, title, id) {
  await ui.button(title).waitFor({ state: 'hidden' })
  assert(await ui.newDraft.isVisible(), '删除后草稿箱必须留开，以便核对行确实已移除')
  const summary = `summary:${id}`
  const records = await inspectDraftStore(ui.page, [id, summary])
  assert(!Object.hasOwn(records, summary), '删除必须移除 IndexedDB 中的摘要记录')
  if (id === 'current' && Object.hasOwn(records, id)) {
    assert(records[id] && records[id].snapshot == null, '旧 current 仅可保留无草稿快照的墓碑记录')
    assert(!('state' in records[id]) && !('images' in records[id]), '旧 current 墓碑不能保留正文或图片')
  } else {
    assert(!Object.hasOwn(records, id), '删除必须移除 IndexedDB 中的草稿记录')
  }
}

async function deleteNonCurrentDraft(context) {
  const ui = await open(context)
  const removedId = await createSavedDraft(ui, sourceA)
  const stale = await open(context)
  await expectSource(stale, sourceA)
  const retainedId = await createSavedDraft(ui, sourceB)
  await ui.button('一键排版').click()
  await checkB(ui)
  await ui.saveDraft()
  const retainedKeys = ['library:active', retainedId, `summary:${retainedId}`]
  const retained = await inspectDraftStore(ui.page, retainedKeys)

  await deleteViaDialog(ui, '旧稿甲')
  await expectRemovedDraft(ui, '旧稿甲', removedId)
  await checkB(ui)
  assert.equal(await ui.button('新稿乙').getAttribute('aria-current'), 'true')
  assert.deepEqual(await inspectDraftStore(ui.page, retainedKeys), retained, '删除非当前稿不能改写当前记录、摘要或指针')

  const staleEdit = '# 旧标签尝试写回\n\n本地尚未保存的段落。'
  await stale.source.fill(staleEdit)
  await stale.button('保存草稿').click()
  await stale.status('conflict').waitFor()
  await expectSource(stale, staleEdit)
  await expectRemovedDraft(ui, '旧稿甲', removedId)
  await ui.page.reload()
  await checkB(ui)
  await ui.showLibrary()
  await expectRemovedDraft(ui, '旧稿甲', removedId)
}

async function deleteOtherTabsDefaultKeepsStartupDraft(context) {
  const ui = await open(context)
  const retainedId = await createSavedDraft(ui, sourceA)
  const defaultId = await createSavedDraft(ui, sourceB)
  await selectDraft(ui, '旧稿甲', sourceA)
  const other = await open(context)
  await selectDraft(other, '新稿乙', sourceB)
  assert.equal((await inspectDraftStore(ui.page, ['library:active']))['library:active'], defaultId)

  const unsaved = `${sourceA}\n\n当前窗口独有且未保存的段落。`
  await ui.source.fill(unsaved)
  await deleteViaDialog(ui, '新稿乙')
  await expectRemovedDraft(ui, '新稿乙', defaultId)
  await expectSource(ui, unsaved)
  assert.equal((await inspectDraftStore(ui.page, ['library:active']))['library:active'], retainedId,
    '删除另一标签打开的默认稿后，新窗口应恢复仍可读的甲稿')
  await expectSource(await open(context), sourceA)
}

async function deleteLastUnreadableDraftUnlocksEditor(context) {
  const ui = await open(context)
  const id = await createSavedDraft(ui, sourceA)
  await inspectDraftStore(ui.page, ['library:active'], { corruptActive: true })
  await ui.page.close()
  const broken = await open(context, { recover: true })
  await broken.status('draft-unreadable').waitFor()
  await deleteViaDialog(broken, '旧稿甲')
  await expectRemovedDraft(broken, '旧稿甲', id)
  assert(!Object.hasOwn(await inspectDraftStore(broken.page, ['library:active']), 'library:active'))
  await expectSource(broken, '', true)
  assert(await broken.source.isEditable(), '删除最后一个坏稿后应直接进入空白编辑器')
  await broken.source.fill(sourceB)
  await broken.saveDraft('删除坏稿后保存的新稿')
}

async function deleteLastSavedDraftKeepsUnsavedDraft(context) {
  const ui = await open(context)
  const retainedTitle = '保留丙稿'
  const retainedSource = `# ${retainedTitle}\n\n丙稿原有正文。`
  const retainedId = await createSavedDraft(ui, retainedSource)
  const removedId = await createSavedDraft(ui, sourceA)
  const retainedKeys = [retainedId, `summary:${retainedId}`]
  const retained = await inspectDraftStore(ui.page, retainedKeys)

  await ui.showLibrary()
  await ui.newDraft.click()
  await expectSource(ui, '', true)
  await ui.source.fill(sourceB)
  await ui.status('unsaved').waitFor()
  assert.equal((await inspectDraftStore(ui.page, ['library:active']))['library:active'], removedId,
    '未保存的乙稿不能改动上次保存的甲稿指针')

  await deleteViaDialog(ui, '旧稿甲')
  await expectStatusText(ui, '已删除「旧稿甲」。')
  await expectRemovedDraft(ui, '旧稿甲', removedId)
  assert.equal(await ui.source.inputValue(), sourceB, '删除上次保存的甲稿不能用丙稿替换未保存的乙稿')
  assert(await ui.status('unsaved').isVisible(), '删除甲稿后乙稿仍应提示未保存')
  await expectRows(ui, 1, '只删除甲稿，乙稿尚未进入草稿箱')
  assert.equal(await ui.button(retainedTitle).getAttribute('aria-current'), null, '丙稿不能成为编辑器的当前稿')
  assert.deepEqual(await inspectDraftStore(ui.page, retainedKeys), retained, '删除甲稿不能改写丙稿正文及摘要')
  await ui.closeLibrary()

  const savedName = '手动命名的乙稿'
  await ui.saveDraft(savedName)
  await ui.page.close()
  const reopened = await open(context)
  await expectSource(reopened, sourceB)
  await reopened.showLibrary()
  await expectRows(reopened, 2, '重开后仅有原丙稿和手动保存的乙稿')
  assert.equal(await reopened.button(savedName).getAttribute('aria-current'), 'true')
  await expectRemovedDraft(reopened, '旧稿甲', removedId)
  await selectDraft(reopened, retainedTitle, retainedSource)
}

async function deleteCurrentDraft(context) {
  const ui = await open(context)
  const olderId = await createSavedDraft(ui, sourceA)
  const recentId = await createSavedDraft(ui, sourceB)
  const corruptTitle = '最近但打不开'
  const corruptId = await createSavedDraft(ui, `# ${corruptTitle}\n\n这份样稿将损坏。`)
  await inspectDraftStore(ui.page, [], { corruptActive: true })
  const deletedTitle = '待删除的当前稿'
  const deletedId = await createSavedDraft(ui, `# ${deletedTitle}\n\n删除后应该打开最近可读稿。`)
  const entries = await inspectDraftStore(ui.page, [olderId, recentId, corruptId].map((id) => `summary:${id}`))
  assert(entries[`summary:${corruptId}`].updatedAt > entries[`summary:${recentId}`].updatedAt)
  assert(entries[`summary:${recentId}`].updatedAt > entries[`summary:${olderId}`].updatedAt)

  await deleteViaDialog(ui, deletedTitle)
  await expectSource(ui, sourceB)
  await expectRemovedDraft(ui, deletedTitle, deletedId)
  assert.equal(await ui.button('新稿乙').getAttribute('aria-current'), 'true')
  await ui.button('旧稿甲').waitFor()
  await ui.button(corruptTitle).waitFor()
  const remaining = await inspectDraftStore(ui.page, ['library:active', corruptId])
  assert.equal(remaining['library:active'], recentId, '当前指针必须切换到时间最近的可读稿')
  assert.deepEqual(remaining[corruptId], { revision: 1, snapshot: null }, '跳过坏稿时须保留原坏稿供后续处理')
  await ui.page.reload()
  await expectSource(ui, sourceB)
  await ui.showLibrary()
  await expectRemovedDraft(ui, deletedTitle, deletedId)
}

async function deleteLastLegacyDraft(context) {
  await seedLegacy(context)
  const ui = await open(context)
  const stale = await open(context)
  await expectSource(stale, sourceA)
  await deleteViaDialog(ui, '旧稿甲')
  await expectSource(ui, '')
  assert(await ui.source.isEditable(), '删除最后一稿后应打开可编辑空白稿')
  assert.equal(await ui.article.count(), 0, '空白稿应清除旧稿预览')
  await expectRemovedDraft(ui, '旧稿甲', 'current')

  const staleEdit = '# 旧单稿标签尝试写回\n\n此内容不得恢复已删除的旧稿。'
  await stale.source.fill(staleEdit)
  await stale.button('保存草稿').click()
  await stale.status('conflict').waitFor()
  await expectSource(stale, staleEdit)
  await expectRemovedDraft(ui, '旧稿甲', 'current')

  await ui.page.reload()
  await ui.page.locator('.workspace[aria-busy="false"]').waitFor()
  await expectSource(ui, '')
  await ui.showLibrary()
  await expectRemovedDraft(ui, '旧稿甲', 'current')
  await ui.closeLibrary()
  await ui.source.fill(sourceB)
  await ui.saveDraft()
  await ui.page.reload()
  await expectSource(ui, sourceB)
}

async function renameLegacyDraft(context) {
  await seedLegacy(context)
  const ui = await open(context)
  await startRename(ui, '旧稿甲').then(async ({ form, input }) => {
    await input.fill('旧稿甲改名')
    await form.getByRole('button', { name: '保存', exact: true }).click()
  })
  await ui.page.locator('.draft-library-popover__status').filter({ hasText: '已重命名为「旧稿甲改名」。' }).waitFor()
  const stored = await inspectDraftStore(ui.page, ['current', 'summary:current'])
  assert.equal(stored.current.snapshot.name, '旧稿甲改名')
  assert.equal(stored['summary:current'].title, '旧稿甲改名')
  assert.equal(stored['summary:current'].revision, stored.current.revision)

  await ui.page.reload()
  await ui.page.locator('.workspace[aria-busy="false"]').waitFor()
  await ui.showLibrary()
  await ui.button('旧稿甲改名').waitFor()
  assert.equal(await ui.button('旧稿甲').count(), 0, '旧稿名不应在刷新后重新出现')
  await expectSource(ui, sourceA, true)
}

async function conflictingDeleteAfterConfirmationOpens(context) {
  const writer = await open(context)
  const id = await createSavedDraft(writer, sourceA)
  const deleting = await open(context)
  await createSavedDraft(deleting, sourceB)
  await expectSource(writer, sourceA)
  const winner = `${sourceA}\n\n另一标签页在确认期间已成功保存。`
  const keys = [id, `summary:${id}`, 'library:active']
  let savedDuringConfirm

  await deleteViaDialog(deleting, '旧稿甲', { beforeConfirm: async () => {
    await writer.source.fill(winner)
    await writer.button('保存草稿').click()
    await writer.status('saved').waitFor()
    savedDuringConfirm = await inspectDraftStore(writer.page, keys)
    assert.equal(savedDuringConfirm[id].snapshot.state.markdown, winner)
  } })
  await deleting.page.getByRole('region', { name: '本地草稿箱' }).getByRole('status')
    .filter({ hasText: /\S/u }).waitFor()
  await expectSource(deleting, sourceB)
  assert(await deleting.button('旧稿甲').isVisible(), '其它标签已保存新版时必须保留草稿行')
  assert.deepEqual(await inspectDraftStore(deleting.page, keys), savedDuringConfirm, '旧删除确认不能覆盖另一标签已保存的新版本')

  await deleting.page.reload()
  await expectSource(deleting, sourceB)
  await selectDraft(deleting, '旧稿甲', winner)
}

async function writeHistoricVersion(page, { id, revision, markdown, summary, makeActive = false }) {
  await page.evaluate(async ({ id, revision, markdown, summary, makeActive }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('typeset-studio', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('drafts')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    try {
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('drafts', 'readwrite', { durability: 'strict' })
        const store = transaction.objectStore('drafts')
        transaction.onabort = () => reject(transaction.error)
        transaction.oncomplete = resolve
        store.put({
          revision,
          snapshot: {
            version: 1,
            state: {
              markdown, sourceLocked: false, platform: 'wechat', revision, report: null,
              platformTemplates: {}, typesetBaselines: {}, retainedDocuments: {}, titleOverrides: {},
              bodyPatches: {}, boundAssets: {},
            },
            images: new Map(),
          },
        }, id)
        if (summary) store.put(summary, `summary:${id}`)
        if (makeActive) store.put(id, 'library:active')
      })
    } finally { db.close() }
  }, { id, revision, markdown, summary, makeActive })
}

async function expectRejectedHistoricDeletion(ui, writer, keys, saved) {
  const status = ui.page.getByRole('region', { name: '本地草稿箱' }).getByRole('status')
    .filter({ hasText: /\S/u })
  await status.waitFor()
  assert.deepEqual(await inspectDraftStore(writer, keys), saved, '旧删除确认必须保留新版原始记录、摘要和当前稿指针')
  assert.equal(await status.getAttribute('data-failed'), 'true', '旧删除确认必须显示失败提示')
  await expectSource(ui, sourceB)
  await ui.closeLibrary()
  await ui.showLibrary()
}

async function conflictingDeleteWithRevisionlessSummary(context) {
  const writer = await openLegacyFixture(context)
  const id = 'draft:ffffffffffffffffffffffffffffffff'
  const title = '同毫秒旧版草稿'
  const summary = { id, title, updatedAt: 1750000000000 }
  const summaryKey = `summary:${id}`
  const keys = [id, summaryKey, 'library:active']
  await writeHistoricVersion(writer, { id, revision: 1, markdown: `# ${title}\n\n旧正文。`, summary, makeActive: true })
  const ui = await open(context)
  await createSavedDraft(ui, sourceB)
  const before = await inspectDraftStore(writer, keys)
  assert.equal(before[id].revision, 1)
  assert.deepEqual(before[summaryKey], summary)

  const markdown = `# ${title}\n\n同毫秒保存的新版正文。`
  let saved
  await deleteViaDialog(ui, title, { beforeConfirm: async () => {
    // a5d24f6 wrote the same summary when two saves shared a title and timestamp.
    await writeHistoricVersion(writer, { id, revision: 2, markdown, summary })
    saved = await inspectDraftStore(writer, keys)
    assert.equal(saved[id].revision, before[id].revision + 1)
    assert.equal(saved[id].snapshot.state.markdown, markdown)
    assert.deepEqual(saved[summaryKey], before[summaryKey])
  } })
  await expectRejectedHistoricDeletion(ui, writer, keys, saved)
  await deleteViaDialog(ui, title)
  await expectRemovedDraft(ui, title, id)
}

async function conflictingDeleteAfterSingleDraftWrite(context) {
  const writer = await openLegacyFixture(context)
  const id = 'current'
  const title = '旧单稿标题'
  const latestTitle = '旧单稿标签更新后的标题'
  const summary = { id, title, updatedAt: 1750000000000, revision: 1 }
  const keys = [id, 'summary:current', 'library:active']
  await writeHistoricVersion(writer, { id, revision: 1, markdown: `# ${title}\n\n旧正文。`, summary })
  const ui = await open(context)
  await createSavedDraft(ui, sourceB)
  const before = await inspectDraftStore(writer, keys)
  assert.equal(before.current.revision, 1)
  assert.deepEqual(before['summary:current'], summary)

  const markdown = `# ${latestTitle}\n\n旧单稿标签保存的新版正文。`
  let saved
  await deleteViaDialog(ui, title, { beforeConfirm: async () => {
    // The single-draft app only wrote current, leaving the existing summary untouched.
    await writeHistoricVersion(writer, { id, revision: 2, markdown })
    saved = await inspectDraftStore(writer, keys)
    assert.equal(saved.current.revision, before.current.revision + 1)
    assert.equal(saved.current.snapshot.state.markdown, markdown)
    assert.deepEqual(saved['summary:current'], before['summary:current'])
  } })
  await expectRejectedHistoricDeletion(ui, writer, keys, saved)
  await ui.button(latestTitle).waitFor()
  await ui.button(title).waitFor({ state: 'hidden' })
  await deleteViaDialog(ui, latestTitle)
  await expectRemovedDraft(ui, latestTitle, id)
}

// 长标题不再撑高草稿行：单行省略，行高一致，动作仍完整在面板内。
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
    await ui.saveDraft()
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
      const rows = [...element.querySelectorAll('li.draft-library-popover__row')].map((row) => {
        const open = row.querySelector('.draft-library-popover__open')
        const title = row.querySelector('.draft-library-popover__title')
        const meta = row.querySelector('.draft-library-popover__meta')
        const actions = row.querySelector('.draft-library-popover__actions')
        const style = getComputedStyle(title)
        return {
          rowInside: box(row).left >= box(element).left && box(row).right <= viewportRight + 1,
          singleLine: style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis' && box(title).height <= 24,
          titleInside: box(title).right <= box(open).right + 1,
          metaVisible: Boolean(meta) && box(meta).right <= box(open).right + 1,
          actionsInside: box(actions).right <= box(row).right + 1,
          rowHeight: Math.round(box(row).height),
        }
      })
      const popover = box(element.closest('section'))
      return {
        panelInside: popover.left >= 0 && popover.right <= innerWidth,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        rows,
      }
    })
    assert(layout.panelInside, `${width}px: 草稿箱必须位于窗口内`)
    assert.equal(layout.scrollWidth, layout.clientWidth, `${width}px: 列表不得横向溢出`)
    assert.equal(layout.rows.length, titles.length)
    assert.equal(new Set(layout.rows.map(({ rowHeight }) => rowHeight)).size, 1, `${width}px: 长标题不能撑高草稿行`)
    for (const row of layout.rows) {
      assert(row.rowInside, `${width}px: 草稿行必须完整在列表内`)
      assert(row.singleLine, `${width}px: 长标题必须单行省略`)
      assert(row.titleInside && row.metaVisible, `${width}px: 标题与状态不能溢出按钮`)
      assert(row.actionsInside, `${width}px: 操作按钮不能溢出`)
      assert(row.rowHeight <= 64, `${width}px: 单行省略后行高应保持紧凑`)
    }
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

async function draftRows(ui) {
  return ui.page.getByRole('list', { name: '已保存的草稿' }).getByRole('listitem')
}

/** 过滤是重渲染后的结果：等行数稳定再断言，不在 fill 之后立刻计数。 */
async function expectRows(ui, count, message) {
  await ui.page.waitForFunction((expected) =>
    document.querySelectorAll('[aria-label="已保存的草稿"] li').length === expected, count, { timeout: 5000 })
  const rows = await draftRows(ui)
  assert.equal(await rows.count(), count, message)
  return rows
}

async function searchDrafts(ui, query) {
  const box = ui.page.getByRole('searchbox', { name: '搜索草稿名或正文' })
  await box.fill(query)
  return box
}

async function clearSearch(ui, expectedRow) {
  const clear = ui.page.getByRole('button', { name: '清除', exact: true })
  await clear.focus()
  await ui.page.keyboard.press('Enter')
  const search = ui.page.getByRole('searchbox', { name: '搜索草稿名或正文' })
  assert.equal(await search.inputValue(), '')
  assert(await search.evaluate((node) => node === document.activeElement), '键盘清除后焦点回到搜索框')
  if (expectedRow) await ui.button(expectedRow).waitFor()
}

async function startRename(ui, title) {
  await ui.showLibrary()
  await ui.button(`重命名草稿：${title}`).click()
  const form = ui.page.getByRole('form', { name: `重命名草稿：${title}` })
  await form.waitFor()
  return { form, input: form.getByRole('textbox', { name: '草稿名' }) }
}

async function searchAndRenameDrafts(context) {
  const ui = await open(context)
  const names = ['苹果选题', '香蕉选题', '苹果备用']
  const marks = names.map((name) => `# ${name}\n\n${name}的正文。`)
  const ids = [await createSavedDraft(ui, marks[0])]
  for (const mark of marks.slice(1)) ids.push(await createSavedDraft(ui, mark))

  await ui.showLibrary()
  const rows = await draftRows(ui)
  const total = await rows.count()
  assert(total >= 3)
  await searchDrafts(ui, '苹果')
  await expectRows(ui, 2, '搜索必须按草稿名过滤')
  await ui.button('香蕉选题').waitFor({ state: 'hidden' })
  await searchDrafts(ui, '香蕉')
  await expectRows(ui, 1)
  await searchDrafts(ui, '不存在')
  await ui.page.locator('.draft-library-popover__empty').filter({ hasText: '草稿名或正文摘录未找到「不存在」。' }).waitFor()
  await expectRows(ui, 0)
  await clearSearch(ui, '香蕉选题')
  await expectRows(ui, total, '清除搜索后必须恢复完整列表')
  await searchDrafts(ui, '苹果')
  await clearSearch(ui, '香蕉选题')

  const before = (await inspectDraftStore(ui.page, [ids[0], `summary:${ids[0]}`, 'library:active']))[ids[0]]
  await startRename(ui, '苹果选题').then(async ({ form, input }) => {
    assert.equal(await input.inputValue(), '苹果选题')
    assert(await input.evaluate((node) => node === document.activeElement), '打开改名后焦点进入输入框')
    await input.fill('苹果 改名')
    await form.getByRole('button', { name: '保存', exact: true }).click()
  })
  await ui.page.locator('.draft-library-popover__status').filter({ hasText: '已重命名为「苹果 改名」。' }).waitFor()
  assert.equal(await ui.button('苹果 改名').count(), 1)
  assert.equal(await ui.button('苹果 改名').getAttribute('aria-current'), null, '改名不能切换当前稿')
  assert.equal(await ui.button('香蕉选题').count(), 1)
  await expectSource(ui, marks[2])
  const after = await inspectDraftStore(ui.page, [ids[0], `summary:${ids[0]}`, 'library:active'])
  assert.equal(after[ids[0]].revision, before.revision + 1)
  assert.equal(after[ids[0]].snapshot.name, '苹果 改名')
  assert.equal(after[`summary:${ids[0]}`].title, '苹果 改名')
  assert.equal(after['library:active'], ids[2], '改名非当前稿不能移动当前指针')

  await ui.page.reload()
  await ui.page.locator('.workspace[aria-busy="false"]').waitFor()
  await ui.showLibrary()
  await ui.button('苹果 改名').waitFor()
  await searchDrafts(ui, '改名')
  assert.equal(await rows.count(), 1, '改名后搜索使用新名字')
  await selectDraft(ui, '苹果 改名', marks[0])
  await ui.showLibrary()
  await searchDrafts(ui, '苹果 改名')
  await clearSearch(ui, '香蕉选题')

  // 空名失败后仍留在编辑态，取消后标题不变。
  await startRename(ui, '香蕉选题').then(async ({ form, input }) => {
    await input.fill('   ')
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await ui.page.locator('.draft-library-popover__status').filter({ hasText: '草稿名不能为空。' }).waitFor()
    assert(await input.evaluate((node) => node === document.activeElement), '空名失败后焦点回到输入框')
    await input.fill('')
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await ui.page.locator('.draft-library-popover__status').filter({ hasText: '草稿名不能为空。' }).waitFor()
    await ui.page.getByRole('button', { name: '取消', exact: true }).click()
  })
  assert.equal(await ui.page.locator('.draft-library-popover__status').innerText(), '', '取消应清除空名错误')
  await ui.button('香蕉选题').waitFor()
  assert(await ui.page.getByRole('heading', { name: '本地草稿箱' }).evaluate((node) => node === document.activeElement), '取消改名后焦点回到标题')
  assert(await ui.newDraft.isVisible(), '取消改名不应关闭草稿箱')

  // Esc 放弃编辑，名单不变。
  await startRename(ui, '香蕉选题').then(async ({ form, input }) => {
    await input.fill('不该保存的名字')
    const save = form.getByRole('button', { name: '保存', exact: true })
    await save.focus()
    await ui.page.keyboard.press('Escape')
  })
  await ui.button('香蕉选题').waitFor()
  assert(await ui.newDraft.isVisible(), 'Esc 放弃改名不应关闭草稿箱')
  assert(await ui.page.getByRole('heading', { name: '本地草稿箱' }).evaluate((node) => node === document.activeElement), 'Esc 放弃改名后焦点回到标题')
  await ui.showLibrary()
  await ui.button('香蕉选题').waitFor()
  assert.equal(await ui.button('不该保存的名字').count(), 0)

  // 100 字草稿名与 320px 窄屏。
  const long = 'W'.repeat(100)
  await startRename(ui, '香蕉选题').then(async ({ form, input }) => {
    await input.fill(long)
    await form.getByRole('button', { name: '保存', exact: true }).click()
  })
  await ui.page.locator('.draft-library-popover__status').filter({ hasText: `已重命名为「${long}」。` }).waitFor()
  await ui.button(long).waitFor()
  const stored = await inspectDraftStore(ui.page, [`summary:${ids[1]}`])
  assert.equal(stored[`summary:${ids[1]}`].title, long)
  assert.equal(Array.from(stored[`summary:${ids[1]}`].title).length, 100)

  await ui.page.setViewportSize({ width: 320, height: 700 })
  await ui.showLibrary()
  const search = ui.page.getByRole('searchbox', { name: '搜索草稿名' })
  await ui.button(long).waitFor()
  const narrow = await ui.page.locator('.draft-library-popover').evaluate((panel, text) => {
    const box = (node) => node.getBoundingClientRect()
    const list = panel.querySelector('[aria-label="已保存的草稿"]')
    const row = [...list.querySelectorAll('li')].find((item) => item.querySelector('.draft-library-popover__title')?.textContent === text)
    const input = panel.querySelector('input[type="search"]')
    return {
      panelInside: box(panel).left >= 0 && box(panel).right <= innerWidth + 1,
      panelFits: panel.scrollWidth <= panel.clientWidth + 1,
      listFits: list.scrollWidth <= list.clientWidth + 1,
      inputInside: box(input).left >= box(panel).left && box(input).right <= box(panel).right,
      rowInside: box(row).left >= box(list).left && box(row).right <= box(list).right + 1,
      actionsInside: (() => {
        const actions = row.querySelector('.draft-library-popover__actions')
        return box(actions).right <= box(row).right + 1
      })(),
    }
  }, long)
  assert.deepEqual(narrow, { panelInside: true, panelFits: true, listFits: true, inputInside: true, rowInside: true, actionsInside: true }, '320px: 搜索框、改名反馈与操作按钮不得溢出')
  await search.fill('W'.repeat(20))
  await ui.page.waitForFunction(() => document.querySelectorAll('[aria-label="已保存的草稿"] li').length === 1)
  await clearSearch(ui)
  await search.fill('Q'.repeat(100))
  await ui.page.getByText(/^草稿名或正文摘录未找到/u).waitFor()
  assert(await ui.page.locator('.draft-library-popover').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), '320px: 无匹配的长搜索词不得溢出')
  await ui.closeLibrary()
}

// 按正文搜索 + 复制为新草稿：用得上的都是「记得内容、记不住标题」的场景。
async function contentSearchAndDuplicate(context) {
  const ui = await open(context)
  const firstTitle = '会议纪要'
  const firstBody = '# 会议纪要\n\n第二段提到「香蕉案例」和具体数据，但标题里没有这个词。'
  const secondBody = '# 季度复盘\n\n完全不同的正文。'

  const assets = ui.page.locator('.assets[data-empty="true"]')
  assert.equal(await assets.innerText(), '源稿没有需要配对的本地图片。', '没有本地图片时，配对区只显示一行说明')
  assert.equal(await assets.locator('.assets__header, .assets__intro').count(), 0, '没有本地图片时不重复显示标题、数量和配对说明')

  const firstId = await createSavedDraft(ui, firstBody)
  await createSavedDraft(ui, secondBody)

  await ui.showLibrary()
  const rows = await draftRows(ui)
  const total = await rows.count()
  const stored = await inspectDraftStore(ui.page, [`summary:${firstId}`])
  assert.match(stored[`summary:${firstId}`].excerpt, /香蕉案例/u, '摘要必须保存正文摘录供搜索')

  await searchDrafts(ui, '香蕉案例')
  await expectRows(ui, 1, '按正文关键词必须能找到草稿')
  await ui.button(firstTitle).waitFor()
  await clearSearch(ui, firstTitle)
  await expectRows(ui, total, '清除搜索后恢复完整列表')
  await searchDrafts(ui, '完全不存在的关键词')
  await expectRows(ui, 0, '正文里不存在的词不能命中')

  // 复制为新草稿：新记录、名字加「副本」、内容一致、成为当前稿，原稿不受影响。
  await clearSearch(ui, firstTitle)
  await ui.button(`复制草稿：${firstTitle}`).click()
  await ui.newDraft.waitFor({ state: 'hidden' })
  await expectSource(ui, firstBody)
  const { 'library:active': copyId } = await inspectDraftStore(ui.page, ['library:active'])
  assert.notEqual(copyId, firstId, '复制必须生成新的草稿记录')
  await ui.showLibrary()
  await ui.button(`${firstTitle} 副本`).waitFor()
  const copied = await inspectDraftStore(ui.page, [copyId, `summary:${copyId}`, firstId])
  assert.equal(copied[copyId].snapshot.state.markdown, firstBody, '副本必须保留原稿正文')
  assert.equal(copied[copyId].snapshot.name, `${firstTitle} 副本`)
  assert.equal(copied[`summary:${copyId}`].pinned, false, '副本不应继承特别保存标记')
  await expectRows(ui, total + 1, '复制只新增一篇草稿')
  assert.equal(await ui.button(`${firstTitle} 副本`).getAttribute('aria-current'), 'true')
  assert.equal(copied[firstId].snapshot.state.markdown, firstBody, '复制不能改动原稿')
}

async function frontmatterExcerptKeepsThematicBreakText(context) {
  const ui = await open(context)
  const markdown = '---\ntitle: 内部标题\n---\n---\n\n只有正文出现的对照关键词。\n\n---\n\n结尾。'
  const id = await createSavedDraft(ui, markdown)
  const key = `summary:${id}`
  const stored = await inspectDraftStore(ui.page, [key])
  assert.match(stored[key].excerpt, /对照关键词/u, '合法 frontmatter 后的正文分隔线不能再被当成 frontmatter')
  assert.doesNotMatch(stored[key].excerpt, /内部标题/u)
  await ui.page.reload()
  await ui.page.locator('.workspace[aria-busy="false"]').waitFor()
  await ui.showLibrary()
  await searchDrafts(ui, '对照关键词')
  const rows = await expectRows(ui, 1, '持久化的摘录要能搜到分隔线之间的正文')
  assert.equal(await rows.first().getAttribute('data-draft-id'), id)
}

async function duplicateEditedDraft(context) {
  await seedLegacy(context)
  const ui = await open(context)
  await expectSource(ui, sourceA)
  await ui.button('一键排版').click()
  await ui.article.getByAltText('甲稿本地图').evaluate((img) => img.decode())
  await ui.page.getByRole('button', { name: /^排版模板：/u }).click()
  await ui.button('暖纸手记').click()
  await ui.page.getByRole('button', { name: /^应用到/u }).click()
  await ui.button('编辑正文').click()
  await ui.title.fill(editedTitle)
  await ui.article.locator('p').first().evaluate((paragraph) => {
    paragraph.closest('[contenteditable]').focus()
    getSelection().collapse(paragraph, paragraph.childNodes.length)
  })
  await ui.page.keyboard.insertText('手改只留在甲稿。')
  await ui.button('完成编辑').click()
  await ui.button('标记已发（当前平台）').click()
  await ui.saveDraft()

  const longName = '长'.repeat(100)
  const copyName = `${'长'.repeat(97)} 副本`
  await ui.showLibrary()
  await startRename(ui, '旧稿甲').then(async ({ form, input }) => {
    await input.fill(longName)
    await form.getByRole('button', { name: '保存', exact: true }).click()
  })
  await ui.button(longName).waitFor()
  await ui.button(`特别保存：${longName}`).click()
  await expectStatusText(ui, '已标记为特别保存。')
  await createSavedDraft(ui, sourceB)
  const originalKeys = ['current', 'summary:current']
  const original = await inspectDraftStore(ui.page, originalKeys)
  assert.equal(original.current.snapshot.publishProgress.wechat, 'sent')
  assert.equal(original['summary:current'].pinned, true)

  await ui.showLibrary()
  await ui.button(`复制草稿：${longName}`).click()
  await ui.newDraft.waitFor({ state: 'hidden' })
  const urlBeforeReload = await checkA(ui)
  const { 'library:active': copyId } = await inspectDraftStore(ui.page, ['library:active'])
  assert.match(copyId, /^draft:[a-f0-9]{32}$/u)
  const records = await inspectDraftStore(ui.page, [copyId, `summary:${copyId}`])
  assert.deepEqual(records[copyId].snapshot.publishProgress ?? {}, {}, '副本不能继承已发状态')
  assert.equal(records[`summary:${copyId}`].title, copyName, '长稿名应截短主名并保留副本后缀')
  assert.equal(records[`summary:${copyId}`].pinned, false)
  assert.equal(await ui.source.isEditable(), true, '副本原稿要能直接用于写新稿')

  await ui.page.reload()
  await ui.page.locator('.workspace[aria-busy="false"]').waitFor()
  assert.notEqual(await checkA(ui), urlBeforeReload, '副本刷新后须重新生成可用的配图地址')
  await ui.button('标记已发（当前平台）').waitFor()
  const copySource = `${sourceA}\n\n仅副本新增一段。`
  await ui.source.fill(copySource)
  await ui.saveDraft()
  await selectDraft(ui, longName, sourceA)
  await checkA(ui)
  assert.equal(await ui.source.isEditable(), false, '原稿仍保持只读')
  assert.deepEqual(await inspectDraftStore(ui.page, originalKeys), original, '复制和编辑副本不能改写原稿快照或摘要')
  await selectDraft(ui, copyName, copySource)
}

// 副本取草稿箱里已保存的快照；编辑器里没保存的改动不能混进副本。
async function duplicateUsesTitleFromSavedSnapshot(context) {
  const ui = await open(context)
  const id = await createSavedDraft(ui, '# 旧标题\n\n旧正文。')
  await ui.source.fill('# 新标题\n\n刚输入的新正文。')
  await ui.showLibrary()
  await ui.button('复制草稿：旧标题').waitFor()
  await ui.button('复制草稿：旧标题').click()
  const unsaved = ui.page.getByRole('dialog', { name: '当前草稿还没保存' })
  await unsaved.waitFor()
  await unsaved.getByRole('button', { name: '不保存', exact: true }).click()
  // 复制完成后编辑器换成副本内容，再读当前稿指针。
  await expectSource(ui, '# 旧标题\n\n旧正文。')
  const { 'library:active': copyId } = await inspectDraftStore(ui.page, ['library:active'])
  const records = await inspectDraftStore(ui.page, [id, copyId])
  assert.notEqual(copyId, id)
  assert.equal(records[copyId].snapshot.state.markdown, '# 旧标题\n\n旧正文。', '副本必须取已保存的快照，不能带入未保存的编辑')
  assert.equal(records[copyId].snapshot.name, '旧标题 副本', '副本名和正文必须来自同一份已保存的快照')
  await expectSource(ui, '# 旧标题\n\n旧正文。')
}

async function duplicateFromStaleList(context) {
  const reader = await open(context)
  await createSavedDraft(reader, sourceB)
  const writer = await open(context)
  const firstId = await createSavedDraft(writer, sourceA)
  await reader.showLibrary()
  const duplicate = reader.button('复制草稿：旧稿甲')
  // 甲稿在另一个标签页新建；等列表刷新把它读进来后才再次修改甲稿。
  await duplicate.waitFor()
  const beforeCopy = await inspectDraftStore(reader.page, ['library:active'])

  const newest = `${sourceA}\n\n另一标签追加的正文。`
  await writer.source.fill(newest)
  await writer.button('保存草稿').click()
  await writer.status('saved').waitFor()
  await duplicate.click()
  await expectStatusText(reader, '这份草稿刚被另一标签页更新，复制未执行。请刷新后重试。')
  await expectSource(reader, sourceB)
  await expectRows(reader, 2, '复制失败不能添加记录')
  const stored = await inspectDraftStore(reader.page, [firstId, 'library:active'])
  assert.equal(stored[firstId].snapshot.state.markdown, newest)
  assert.equal(stored['library:active'], beforeCopy['library:active'], '复制失败不能改动存储中的当前稿指针')
}

async function conflictingRenameAcrossTabs(context) {
  const writer = await open(context)
  const id = await createSavedDraft(writer, sourceA)
  const stale = await open(context)
  await expectSource(stale, sourceA)
  await stale.showLibrary()
  const { input } = await startRename(stale, '旧稿甲')
  await input.waitFor()

  await writer.showLibrary()
  await startRename(writer, '旧稿甲').then(async ({ form, input: writerInput }) => {
    await writerInput.fill('甲稿新名')
    await form.getByRole('button', { name: '保存', exact: true }).click()
  })
  await writer.button('甲稿新名').waitFor()
  await writer.closeLibrary()
  const baseline = (await inspectDraftStore(writer.page, [id, `summary:${id}`]))[id].revision

  await input.fill('乙标签改名')
  await stale.page.getByRole('region', { name: '本地草稿箱' }).getByRole('button', { name: '保存', exact: true }).click()
  const status = stale.page.locator('.draft-library-popover__status')
  await status.filter({ hasText: '重命名未执行' }).waitFor()
  assert.equal(await status.getAttribute('data-failed'), 'true')
  const records = await inspectDraftStore(stale.page, [id, `summary:${id}`])
  assert.equal(records[id].snapshot.name, '甲稿新名')
  assert.equal(records[`summary:${id}`].title, '甲稿新名')
  assert.equal(records[id].revision, baseline, '旧标签改名不得写入')

  await stale.page.getByRole('button', { name: '取消', exact: true }).click()
  await stale.closeLibrary()
  await stale.showLibrary()
  await stale.button('甲稿新名').waitFor()
  await stale.page.reload()
  await stale.page.locator('.workspace[aria-busy="false"]').waitFor()
  await stale.showLibrary()
  await stale.button('甲稿新名').waitFor()
  await stale.button('重命名草稿：甲稿新名').waitFor()
}

async function refreshedListCannotRenameStaleActiveDraft(context) {
  const stale = await open(context)
  const id = await createSavedDraft(stale, sourceA)
  const writer = await open(context)
  const latest = `${sourceA}\n\n另一标签已保存的新正文。`
  await writer.source.fill(latest)
  await writer.button('保存草稿').click()
  await writer.status('saved').waitFor()
  const keys = [id, `summary:${id}`]
  const baseline = await inspectDraftStore(writer.page, keys)
  assert.equal(baseline[id].snapshot.state.markdown, latest)
  await expectSource(stale, sourceA)

  await stale.showLibrary()
  const { form, input } = await startRename(stale, '旧稿甲')
  await input.fill('陈旧标签改名')
  await form.getByRole('button', { name: '保存', exact: true }).click()
  await stale.page.locator('.draft-library-popover__status').filter({ hasText: '重命名未执行' }).waitFor()
  await stale.closeLibrary()
  await stale.source.fill(`${sourceA}\n\n陈旧标签继续编辑。`)
  await stale.button('保存草稿').click()
  await stale.status('conflict').waitFor()
  assert.deepEqual(await inspectDraftStore(writer.page, keys), baseline, '刷新列表不能让旧编辑器覆盖新正文')
}

function deferNextDraftSave(page) {
  return page.evaluate(() => {
    const proto = IDBTransaction.prototype
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'oncomplete')
    Object.defineProperty(proto, 'oncomplete', { ...descriptor, set(handler) {
      if (this.mode !== 'readwrite' || !this.objectStoreNames.contains('drafts')) {
        descriptor.set.call(this, handler)
        return
      }
      Object.defineProperty(proto, 'oncomplete', descriptor)
      descriptor.set.call(this, (event) => {
        window.finishDraftSave = () => handler.call(this, event)
      })
    } })
  })
}

async function newDraftWaitsForPendingSave(context) {
  const ui = await open(context)
  const oldId = await createSavedDraft(ui, sourceA)
  await deferNextDraftSave(ui.page)

  const alreadyWriting = `${sourceA}\n\n正在保存的内容。`
  await ui.source.fill(alreadyWriting)
  await ui.button('保存草稿').click()
  await ui.page.waitForFunction(() => typeof window.finishDraftSave === 'function')
  await ui.source.fill(`${alreadyWriting}\n\n保存开始后又改了一段。`)
  await ui.showLibrary()
  await ui.newDraft.click()
  const warning = ui.page.getByRole('dialog', { name: '当前草稿还没保存' })
  assert(!await warning.isVisible(), '在途保存结算之前不能切离原稿')
  await ui.page.evaluate(() => window.finishDraftSave())
  await warning.getByRole('button', { name: '不保存', exact: true }).click()
  await expectSource(ui, '', true)
  await ui.source.fill(sourceB)
  await ui.saveDraft('等待旧稿保存后新建的乙稿')

  const { [oldId]: original, 'library:active': newId } = await inspectDraftStore(ui.page, [oldId, 'library:active'])
  assert.equal(original.snapshot.state.markdown, alreadyWriting, '显式写入原稿的快照不应被新稿覆盖')
  assert.notEqual(newId, oldId, '乙稿须写入新的持久化记录')
  await ui.page.reload()
  await expectSource(ui, sourceB)
}

async function editingDuringLeaveSaveRequiresConfirmation(context) {
  const ui = await open(context)
  const id = await createSavedDraft(ui, sourceA)
  const first = `${sourceA}\n\n在离开确认里选择保存的正文。`
  const latest = `${first}\n\n保存期间继续输入的正文。`
  await ui.source.fill(first)
  await ui.showLibrary()
  await ui.newDraft.click()
  const warning = ui.page.getByRole('dialog', { name: '当前草稿还没保存' })
  await deferNextDraftSave(ui.page)
  await warning.getByRole('button', { name: '保存', exact: true }).click()
  await ui.page.waitForFunction(() => typeof window.finishDraftSave === 'function')
  await ui.source.fill(latest)
  await ui.page.evaluate(() => window.finishDraftSave())
  await warning.getByRole('button', { name: '取消', exact: true }).click()
  await expectSource(ui, latest, true)
  await ui.status('unsaved').waitFor()
  assert.equal((await inspectDraftStore(ui.page, [id]))[id].snapshot.state.markdown, first)
  await ui.saveDraft()
  await ui.page.reload()
  await expectSource(ui, latest)
}

async function staleSaveConflictDoesNotBlockNewDraft(context) {
  const writer = await open(context)
  const id = await createSavedDraft(writer, sourceA)
  const stale = await open(context)
  await expectSource(stale, sourceA)

  const latest = `${sourceA}\n\n另一标签先保存的新版正文。`
  await writer.source.fill(latest)
  await writer.saveDraft()
  const keys = [id, `summary:${id}`]
  const winner = await inspectDraftStore(writer.page, keys)
  assert.equal(winner[id].snapshot.state.markdown, latest)

  const rejected = `${sourceA}\n\n旧标签未保存的修改。`
  await stale.source.fill(rejected)
  await stale.button('保存草稿').click()
  await stale.status('conflict').waitFor()
  await expectSource(stale, rejected)
  assert.deepEqual(await inspectDraftStore(stale.page, keys), winner, '旧标签仍不能写入同一稿件')

  await stale.showLibrary()
  await stale.newDraft.click()
  const unsaved = stale.page.getByRole('dialog', { name: '当前草稿还没保存' })
  await unsaved.getByRole('button', { name: '不保存', exact: true }).click()
  await expectSource(stale, '', true)
  await stale.source.fill(sourceB)
  await stale.status('unsaved').waitFor()
  const savedName = '放弃冲突后手动命名的乙稿'
  await stale.saveDraft(savedName)
  assert.deepEqual(await inspectDraftStore(stale.page, keys), winner, '另存新稿不能改写甲稿新版或摘要')

  await stale.page.close()
  await writer.page.close()
  const reopened = await open(context)
  await expectSource(reopened, sourceB)
  await reopened.showLibrary()
  await expectRows(reopened, 2, '重开后应同时保留甲稿新版和手动保存的乙稿')
  assert.equal(await reopened.button(savedName).getAttribute('aria-current'), 'true')
  await selectDraft(reopened, '旧稿甲', latest)
}

async function staleRenameCannotUnlockPendingImport(context) {
  const stale = await open(context)
  await expectSource(stale, '')
  await stale.page.evaluate(() => {
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = async function () {
      await new Promise((resolve) => { window.finishDraftTestRead = resolve })
      return read.call(this)
    }
  })
  await stale.page.locator('.panel--source input[accept^=".md,"]').setInputFiles({
    name: 'pending.md', mimeType: 'text/markdown', buffer: Buffer.from(sourceB),
  })
  await stale.page.waitForFunction(() => typeof window.finishDraftTestRead === 'function')
  const writer = await openLegacyFixture(context)
  await writeLegacy(writer)
  const keys = ['current', 'summary:current', 'library:active']
  const saved = await inspectDraftStore(writer, keys)
  assert.equal(saved.current.snapshot.state.markdown, sourceA)
  assert.match(saved.current.snapshot.state.boundAssets['images/a.png'], /^blob:/u)

  await stale.showLibrary()
  const { form, input } = await startRename(stale, '旧稿甲')
  await input.fill('陈旧导入前改名')
  await form.getByRole('button', { name: '保存', exact: true }).click()
  await expectStatusText(stale, '已重命名为「陈旧导入前改名」。')
  await stale.closeLibrary()
  await stale.page.evaluate(() => window.finishDraftTestRead())
  // 导入只改编辑器：别的标签改过草稿也不影响这次导入，更不会写回草稿箱。
  await expectSource(stale, sourceB)
  assert.equal(await stale.page.locator('.draft-status[data-state="saved"]').count(), 0, '导入内容在保存前不写盘')
  const after = await inspectDraftStore(writer, keys)
  assert.equal(after.current.snapshot.name, '陈旧导入前改名', '旧标签改名照常写入')
  assert.equal(after.current.snapshot.state.markdown, sourceA, '改名与异步导入都不能覆盖别处写入的正文')
  assert.match(after.current.snapshot.state.boundAssets['images/a.png'], /^blob:/u)
  const reopened = await open(context)
  await expectSource(reopened, sourceA)
  await reopened.button('一键排版').click()
  assert.equal(await reopened.article.getByAltText('甲稿本地图').evaluate(async (image) => {
    await image.decode()
    return image.naturalWidth
  }), 1)
}

async function renameWithComposition(context) {
  const ui = await open(context)
  const id = await createSavedDraft(ui, sourceB)
  const keys = [id, `summary:${id}`]
  const baseline = await inspectDraftStore(ui.page, keys)
  const { form, input } = await startRename(ui, '新稿乙')
  const cdp = await context.newCDPSession(ui.page)
  try {
    await cdp.send('Input.imeSetComposition', { text: 'xin', selectionStart: 3, selectionEnd: 3 })
    await ui.page.keyboard.press('Enter')
    assert(await form.isVisible(), '组字中的 Enter 不能提交改名')
    assert.deepEqual(await inspectDraftStore(ui.page, keys), baseline)
    await ui.page.keyboard.press('Escape')
    assert(await input.isVisible(), '组字中的 Escape 不能取消改名')
    await cdp.send('Input.insertText', { text: '新名字' })
    assert.equal(await input.inputValue(), '新名字')
    assert.deepEqual(await inspectDraftStore(ui.page, keys), baseline, '确认候选字不能写入')
    await input.press('Enter')
    await ui.button('新名字').waitFor()
    const updated = await inspectDraftStore(ui.page, keys)
    assert.equal(updated[id].revision, baseline[id].revision + 1)
    assert.equal(updated[id].snapshot.name, '新名字')
    assert.equal(updated[id].snapshot.state.markdown, sourceB)
  } finally { await cdp.detach() }
}

const draftList = (ui) => ui.page.locator('[aria-label="已保存的草稿"]')
const draftRow = (ui, id) => ui.page.locator(`li.draft-library-popover__row[data-draft-id="${id}"]`)
const draftOrder = (ui) => draftList(ui).locator('li.draft-library-popover__row')
  .evaluateAll((rows) => rows.map((row) => row.dataset.draftId ?? ''))
const onlyThese = (order, ids) => order.filter((id) => ids.includes(id))

async function pollUntil(predicate, timeout = 5000, interval = 50) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await predicate()) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

async function expectPin(ui, { id, title, pinned }) {
  const row = draftRow(ui, id)
  await row.waitFor()
  const pin = row.locator('button.draft-library-popover__pin')
  await pin.waitFor()
  assert.equal(await pin.getAttribute('aria-pressed'), pinned ? 'true' : 'false', `「${title}」星标按钮 aria-pressed 必须为 ${pinned}`)
  const on = `特别保存：${title}`
  assert.equal(await row.getByRole('button', { name: on, exact: true }).count(), 1,
    `星标按钮的可访问名必须固定为「${on}」，状态由 aria-pressed 表达`)
  const flag = await row.getAttribute('data-pinned')
  if (pinned) assert.equal(flag, 'true', `置顶行「${title}」必须带 data-pinned="true"`)
  else assert.notEqual(flag, 'true', `取消置顶后「${title}」不能保留 data-pinned="true"`)
}

async function expectPinnedSection(ui, visible) {
  const section = ui.page.locator('h3.draft-library-popover__section')
  if (!visible) {
    assert.equal(await section.count() === 1 && await section.isVisible(), false, '没有置顶草稿时不应出现可见的「特别保存」分组标题')
    return
  }
  await section.waitFor()
  assert.equal((await section.innerText()).trim(), '特别保存', '分组标题文案必须是「特别保存」')
  const [heading, list] = [await section.boundingBox(), await draftList(ui).boundingBox()]
  assert(heading && list && heading.y + heading.height <= list.y + 1, '「特别保存」分组标题必须位于草稿列表上方')
}

async function expectStatusText(ui, text) {
  await ui.page.waitForFunction((expected) => document.querySelector('.draft-library-popover__status')?.textContent === expected, text)
  assert.equal((await ui.page.locator('.draft-library-popover__status').innerText()).trim(), text)
}

async function expectTriggerPinned(ui, pinned) {
  const trigger = ui.page.locator('.topbar').getByRole('button', { name: '草稿箱', exact: true })
  assert.equal(await trigger.count(), 1, '顶栏必须只有一个草稿箱触发按钮')
  const flag = await trigger.getAttribute('data-pinned')
  if (pinned) assert.equal(flag, 'true', '当前打开的稿被标记时，草稿箱触发按钮必须带 data-pinned="true"')
  else assert.notEqual(flag, 'true', '当前打开的稿未标记时，草稿箱触发按钮不能带 data-pinned="true"')
}

// 「特别保存」入口：只在有标记稿时出现，点开只显示标记过的草稿。
async function expectPinnedEntry(ui, count) {
  const entry = ui.page.locator('.topbar').getByRole('button', { name: `特别保存的草稿：${count} 篇`, exact: true })
  if (count === 0) {
    assert.equal(await entry.count(), 0, '没有特别保存的草稿时不应显示入口')
    return null
  }
  await entry.waitFor()
  return entry
}

async function deleteWithConfirms(ui, { id, title, answers, expected }) {
  const { page } = ui
  const dialogs = []
  const onDialog = (dialog) => {
    const index = dialogs.length
    dialogs.push({ type: dialog.type(), message: dialog.message() })
    const settle = answers[index] === true ? dialog.accept() : dialog.dismiss()
    settle.catch(() => {})
  }
  page.on('dialog', onDialog)
  try {
    await ui.showLibrary()
    await draftRow(ui, id).getByRole('button', { name: `删除草稿：${title}`, exact: true }).click()
    await pollUntil(() => dialogs.length >= expected)
    // 多等一会儿，确认不会冒出第 expected+1 次确认
    await page.waitForTimeout(300)
  } finally { page.off('dialog', onDialog) }
  for (const dialog of dialogs) assert.equal(dialog.type, 'confirm', `删除「${title}」只能弹出 confirm 对话框`)
  return dialogs
}

async function pinnedDraftLifecycle(ui) {
  const pinnedTitle = '置顶样稿'
  const renamedTitle = '置顶样稿改名'
  const plainTwo = '普通样稿二'
  const plainThree = '普通样稿三'
  const pinnedOriginal = `# ${pinnedTitle}\n\n置顶样稿的正文。`
  const pinnedEdited = `${pinnedOriginal}\n\n手动保存追加的段落。`
  const twoOriginal = `# ${plainTwo}\n\n普通样稿二的正文。`
  const threeOriginal = `# ${plainThree}\n\n普通样稿三的正文。`

  const pinnedId = await createSavedDraft(ui, pinnedOriginal)
  const twoId = await createSavedDraft(ui, twoOriginal)
  const threeId = await createSavedDraft(ui, threeOriginal)
  const mine = [pinnedId, twoId, threeId]

  // 标记前：当前稿（最新保存）在最前，其余按保存时间倒序，且没有分组标题。
  await ui.showLibrary()
  assert.deepEqual(onlyThese(await draftOrder(ui), mine), [threeId, twoId, pinnedId], '标记前必须按保存时间倒序排列')
  await expectPinnedSection(ui, false)
  await expectPin(ui, { id: pinnedId, title: pinnedTitle, pinned: false })
  await expectPinnedEntry(ui, 0)

  // 标记：星标按钮状态、状态行文案、分组标题与置顶排序。
  await draftRow(ui, pinnedId).locator('button.draft-library-popover__pin').click()
  await expectStatusText(ui, '已标记为特别保存。')
  await expectPin(ui, { id: pinnedId, title: pinnedTitle, pinned: true })
  await expectPinnedSection(ui, true)
  await expectPinnedEntry(ui, 1)
  assert.equal((await draftOrder(ui))[0], pinnedId, '置顶草稿必须排在「已保存的草稿」最前面')
  assert.deepEqual(onlyThese(await draftOrder(ui), mine), [pinnedId, threeId, twoId], '置顶之后其余草稿仍按保存时间倒序')
  await expectTriggerPinned(ui, false) // 当前打开的是最新建的普通稿，尚未打开置顶稿

  // 打开置顶稿：顶栏触发按钮带置顶状态。
  await ui.button(pinnedTitle).click()
  await expectSource(ui, pinnedOriginal, true)
  await expectTriggerPinned(ui, true)

  // 刷新后标记仍在。
  await ui.page.reload()
  await ui.page.locator('.workspace[aria-busy="false"]').waitFor()
  await expectSource(ui, pinnedOriginal)
  await expectTriggerPinned(ui, true)
  await ui.showLibrary()
  await expectPin(ui, { id: pinnedId, title: pinnedTitle, pinned: true })
  await expectPinnedSection(ui, true)
  assert.equal((await draftOrder(ui))[0], pinnedId, '刷新后置顶草稿仍排在最前')
  assert.deepEqual(onlyThese(await draftOrder(ui), mine), [pinnedId, threeId, twoId], '刷新后其余草稿仍按保存时间倒序')
  await ui.closeLibrary()

  // 「特别保存」入口：只列标记过的草稿，可切回全部草稿。
  const entry = await expectPinnedEntry(ui, 1)
  await entry.click()
  await ui.page.getByRole('heading', { name: '特别保存的草稿' }).waitFor()
  assert.deepEqual(onlyThese(await draftOrder(ui), mine), [pinnedId], '特别保存入口只能列出标记过的草稿')
  await ui.page.getByRole('button', { name: '查看全部草稿', exact: true }).click()
  await ui.page.getByRole('heading', { name: '本地草稿箱' }).waitFor()
  assert.deepEqual(onlyThese(await draftOrder(ui), mine), [pinnedId, threeId, twoId], '查看全部草稿必须恢复完整列表')
  await ui.closeLibrary()

  // 编辑置顶稿正文并手动保存，标记不能丢。
  await ui.source.fill(pinnedEdited)
  await ui.saveDraft()
  const savedEdit = (await inspectDraftStore(ui.page, [pinnedId]))[pinnedId]
  assert.equal(savedEdit.snapshot.state.markdown, pinnedEdited, '编辑置顶稿后必须完成手动保存')
  await expectTriggerPinned(ui, true)
  await ui.showLibrary()
  await expectPin(ui, { id: pinnedId, title: pinnedTitle, pinned: true })
  await expectPinnedSection(ui, true)
  assert.equal((await draftOrder(ui))[0], pinnedId, '保存后置顶草稿仍排在最前')

  // 重命名后标记仍在，可访问名跟随新标题。
  await startRename(ui, pinnedTitle).then(async ({ form, input }) => {
    await input.fill(renamedTitle)
    await form.getByRole('button', { name: '保存', exact: true }).click()
  })
  await expectStatusText(ui, `已重命名为「${renamedTitle}」。`)
  await expectPin(ui, { id: pinnedId, title: renamedTitle, pinned: true })
  await expectPinnedSection(ui, true)
  assert.equal((await draftOrder(ui))[0], pinnedId, '重命名后置顶草稿仍排在最前')
  await ui.closeLibrary()

  // 让一篇普通稿更晚保存，置顶稿仍须压在它前面。
  await selectDraft(ui, plainTwo, twoOriginal)
  const twoEdited = `# ${plainTwo}\n\n普通样稿二稍后保存的正文。`
  await ui.source.fill(twoEdited)
  await ui.saveDraft()
  await expectTriggerPinned(ui, false)
  await ui.showLibrary()
  assert.deepEqual(onlyThese(await draftOrder(ui), mine), [pinnedId, twoId, threeId], '更晚保存的普通稿不能越过置顶稿')

  // 取消标记：状态行、分组标题消失、顺序恢复按保存时间倒序。
  await draftRow(ui, pinnedId).locator('button.draft-library-popover__pin').click()
  await expectStatusText(ui, '已取消特别保存。')
  await expectPin(ui, { id: pinnedId, title: renamedTitle, pinned: false })
  await expectPinnedSection(ui, false)
  await expectPinnedEntry(ui, 0)
  assert.deepEqual(onlyThese(await draftOrder(ui), mine), [twoId, pinnedId, threeId], '取消标记后必须恢复按保存时间倒序')
  assert.equal((await draftOrder(ui))[0], twoId, '取消标记后最新的普通稿回到最前')

  // 删除已标记稿：第一次取消 -> 稿仍在且仍标记。
  await draftRow(ui, pinnedId).locator('button.draft-library-popover__pin').click()
  await expectStatusText(ui, '已标记为特别保存。')
  assert.equal((await draftOrder(ui))[0], pinnedId, '重新标记后再次置顶')
  await expectPinnedEntry(ui, 1)
  const cancelled = await deleteWithConfirms(ui, { id: pinnedId, title: renamedTitle, answers: [false], expected: 1 })
  assert.equal(cancelled.length, 1, '第一次确认取消后不得继续弹出删除确认')
  assert.match(cancelled[0].message, /已标记为特别保存/u, '删除已标记稿的首次确认必须说明它被标记为特别保存')
  assert(await draftRow(ui, pinnedId).isVisible(), '取消第一次确认后草稿必须仍在')
  await expectPin(ui, { id: pinnedId, title: renamedTitle, pinned: true })
  await expectPinnedSection(ui, true)
  assert.equal((await draftOrder(ui))[0], pinnedId, '取消删除后置顶顺序不变')
  const kept = await inspectDraftStore(ui.page, [pinnedId, `summary:${pinnedId}`])
  assert.equal(kept[pinnedId]?.snapshot?.state?.markdown, pinnedEdited, '取消删除不能移除草稿记录')

  // 删除已标记稿：两次都接受 -> 稿删除。
  const confirmed = await deleteWithConfirms(ui, { id: pinnedId, title: renamedTitle, answers: [true, true], expected: 2 })
  assert.equal(confirmed.length, 2, '删除已标记草稿必须连续弹出两次 window.confirm')
  assert.match(confirmed[0].message, /已标记为特别保存/u, '第一次确认必须说明已标记为特别保存')
  assert.match(confirmed[1].message, /删除后无法恢复/u, '第二次确认必须说明删除后无法恢复')
  await expectRemovedDraft(ui, renamedTitle, pinnedId)
  await expectPinnedSection(ui, false)
  await expectPinnedEntry(ui, 0)

  // 未标记稿仍然只确认一次。
  const single = await deleteWithConfirms(ui, { id: threeId, title: plainThree, answers: [true], expected: 1 })
  assert.equal(single.length, 1, '未标记草稿删除仍只确认一次')
  assert.match(single[0].message, /删除后无法恢复/u)
  assert.doesNotMatch(single[0].message, /已标记为特别保存/u)
  await expectRemovedDraft(ui, plainThree, threeId)
}

// 旧版摘要没有 revision；标记时必须保留缺失状态，否则整条摘要会被 isSummary 丢弃、草稿从列表消失。
const revisionlessSource = '# 无修订号旧稿\n\n旧摘要没有修订号。'
async function seedRevisionlessDraft(context, draftId = `draft:${'ab'.repeat(16)}`) {
  const page = await openLegacyFixture(context)
  await page.evaluate(async ({ markdown, draftId }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('typeset-studio', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('drafts')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    try {
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('drafts', 'readwrite')
        transaction.onabort = () => reject(transaction.error)
        transaction.oncomplete = resolve
        const store = transaction.objectStore('drafts')
        store.put({ revision: 1, snapshot: {
          version: 1,
          state: {
            markdown, sourceLocked: false, platform: 'wechat', revision: 1, report: null,
            platformTemplates: {}, typesetBaselines: {}, retainedDocuments: {}, titleOverrides: {},
            bodyPatches: {}, boundAssets: {},
          },
          images: new Map(),
        } }, draftId)
        // 草稿箱首个版本的摘要形态：只有 id / title / updatedAt。
        store.put({ id: draftId, title: '无修订号旧稿', updatedAt: Date.now() - 60_000 }, `summary:${draftId}`)
        store.put(draftId, 'library:active')
      })
    } finally { db.close() }
  }, { markdown: revisionlessSource, draftId })
  await page.close()
  return draftId
}

async function revisionlessSummaryKeepsPin(context, draftId) {
  const id = await seedRevisionlessDraft(context, draftId)
  const ui = await open(context)
  await expectSource(ui, revisionlessSource)
  await ui.showLibrary()
  await ui.button('无修订号旧稿').waitFor()
  await expectPin(ui, { id, title: '无修订号旧稿', pinned: false })
  await ui.page.getByRole('button', { name: '特别保存：无修订号旧稿', exact: true }).click()
  await expectStatusText(ui, '已标记为特别保存。')
  await expectPin(ui, { id, title: '无修订号旧稿', pinned: true })

  const key = `summary:${id}`
  const stored = await inspectDraftStore(ui.page, [key])
  assert.equal(stored[key].pinned, true, '标记必须写入摘要')
  assert.equal(stored[key].revision, undefined, '旧摘要缺失的修订号不能写成 null，否则摘要会被丢弃')
  assert.equal(stored[key].excerpt, undefined, '旧摘要缺失的摘录不必补写')

  await ui.page.reload()
  await ui.page.locator('.workspace[aria-busy="false"]').waitFor()
  await ui.showLibrary()
  await ui.button('无修订号旧稿').waitFor()
  await expectPin(ui, { id, title: '无修订号旧稿', pinned: true })
  await expectPinnedSection(ui, true)
  await searchDrafts(ui, '旧摘要没有修订号')
  await expectRows(ui, 0, '缺摘录的旧摘要按空串处理，不会悄悄重写')
  await searchDrafts(ui, '无修订号旧稿')
  await expectRows(ui, 1, '缺摘录的旧稿仍能按名字找到')
  await createSavedDraft(ui, sourceB)
  await ui.showLibrary()
  await ui.button('特别保存：无修订号旧稿').click()
  await expectStatusText(ui, '已取消特别保存。')
  await ui.button('特别保存：无修订号旧稿').click()
  await expectStatusText(ui, '已标记为特别保存。')
  await ui.button('复制草稿：无修订号旧稿').click()
  await ui.newDraft.waitFor({ state: 'hidden' })
  await expectSource(ui, revisionlessSource)
  await ui.showLibrary()
  assert.equal(await ui.button('无修订号旧稿 副本').getAttribute('aria-current'), 'true', '给非当前旧稿加星后无需刷新即可复制')
  assert.equal((await inspectDraftStore(ui.page, [key]))[key].revision, undefined, '旧摘要在磁盘上仍无修订号')
  await ui.button('无修订号旧稿').click()
  await ui.newDraft.waitFor({ state: 'hidden' })

  const updated = `${revisionlessSource}\n\n刷新后保存了这段文字。`
  await ui.source.fill(updated)
  await ui.saveDraft()
  await ui.showLibrary()
  await searchDrafts(ui, '刷新后保存了这段文字')
  await expectRows(ui, 1, '旧稿正常保存后可以按正文搜索')
  await expectPin(ui, { id, title: '无修订号旧稿', pinned: true })
}

async function revisionlessCurrentSummaryKeepsPin(context) {
  await revisionlessSummaryKeepsPin(context, 'current')
}

try {
  const failures = []
  const only = process.env.CASES?.split(',')
  const cases = [
    conflictingDeleteWithRevisionlessSummary, conflictingDeleteAfterSingleDraftWrite,
    cancelDraftDeletion, deleteNonCurrentDraft, deleteOtherTabsDefaultKeepsStartupDraft, deleteLastSavedDraftKeepsUnsavedDraft,
    deleteCurrentDraft, deleteLastLegacyDraft, deleteLastUnreadableDraftUnlocksEditor, conflictingDeleteAfterConfirmationOpens,
    lateLegacy, recoverUnreadable, staleImportStaysUnsaved, longDraftTitlesFit,
    renameWithComposition, searchAndRenameDrafts, renameLegacyDraft, conflictingRenameAcrossTabs, refreshedListCannotRenameStaleActiveDraft,
    newDraftWaitsForPendingSave, editingDuringLeaveSaveRequiresConfirmation, staleSaveConflictDoesNotBlockNewDraft, staleRenameCannotUnlockPendingImport,
    revisionlessSummaryKeepsPin, revisionlessCurrentSummaryKeepsPin,
    contentSearchAndDuplicate, frontmatterExcerptKeepsThematicBreakText, duplicateEditedDraft,
    duplicateUsesTitleFromSavedSnapshot, duplicateFromStaleList,
  ]
  for (const run of cases) {
    if (only && !only.includes(run.name)) continue
    try {
      await withContext(run)
      console.log(`PASS: ${run.name}`)
    } catch (error) {
      failures.push(error)
      console.error(`FAIL: ${run.name}: ${error.stack ?? error.message}`)
    }
  }
  if (only) {
    assert.equal(failures.length, 0, '草稿箱回归用例失败')
    console.log('选定用例通过')
    await browser.close()
    process.exit(0)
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
  // 未保存的新稿不改变当前稿指针：重开仍停在旧稿甲。
  await expectSource(ui, sourceA)

  await ui.button('一键排版').click()
  await ui.article.getByAltText('甲稿本地图').evaluate((img) => img.decode())
  await ui.page.getByRole('button', { name: /^排版模板：/u }).click()
  await ui.button('暖纸手记').click()
  await ui.page.getByRole('button', { name: /^应用到/u }).click()
  await ui.button('编辑正文').click()
  await ui.title.fill(editedTitle)
  await ui.article.locator('p').first().evaluate((paragraph) => {
    paragraph.closest('[contenteditable]').focus()
    getSelection().collapse(paragraph, paragraph.childNodes.length)
  })
  await ui.page.keyboard.insertText('手改只留在甲稿。')
  await ui.button('完成编辑').click()
  await ui.saveDraft()
  const oldUrl = await checkA(ui)

  await ui.showLibrary()
  await ui.newDraft.click()
  await expectSource(ui, '', true)
  const [chooser] = await Promise.all([ui.page.waitForEvent('filechooser'), ui.button('导入 .md').click()])
  await chooser.setFiles({ name: 'draft-b.md', mimeType: 'text/markdown', buffer: Buffer.from(sourceB) })
  await expectSource(ui, sourceB)
  await ui.button('一键排版').click()
  await checkB(ui)
  // 导入后第一次保存：命名框沿用源稿标题「新稿乙」。
  await ui.saveDraft()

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
  await ui.page.keyboard.press('ControlOrMeta+s')
  await ui.status('saved').waitFor()
  await stale.button('编辑正文').click()
  const rejected = '旧标签未保存标题'
  await stale.title.fill(rejected)
  await stale.page.keyboard.press('ControlOrMeta+s')
  await stale.status('conflict').waitFor()
  assert.equal(await stale.title.inputValue(), rejected, '冲突不能抹掉当前标签的手改')
  await stale.showLibrary()
  await stale.button(draftB).click()
  // 有未保存改动时先问是否保存；保存会撞上冲突，切稿被拒绝。
  const staleUnsaved = stale.page.getByRole('dialog', { name: '当前草稿还没保存' })
  await staleUnsaved.getByRole('button', { name: '保存', exact: true }).click()
  await stale.page.locator('.draft-library-popover').getByRole('status').filter({ hasText: '另一标签页已更新这篇稿件' }).waitFor()
  await expectSource(stale, sourceA, true)
  assert.equal(await stale.title.inputValue(), rejected, '已有未保存冲突时不可切走')
  await stale.page.close()
  await ui.page.close()

  ui = await open(context)
  await selectDraft(ui, /^(?:旧稿甲|先保存的甲稿标题)$/u, sourceA)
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
  await pinnedDraftLifecycle(ui)
  assert.deepEqual(errors, [])
  console.log('草稿箱：旧 current 迁移、甲乙隔离、切换及关页重开、Blob 图片和手改标题/正文/模板、搜索与重命名、同稿双标签冲突均通过')
} finally { await browser.close() }

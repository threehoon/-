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
  await ui.status('saved').waitFor()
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
  await ui.status('saved').waitFor()
  const retainedKeys = ['library:active', retainedId, `summary:${retainedId}`]
  const retained = await inspectDraftStore(ui.page, retainedKeys)

  await deleteViaDialog(ui, '旧稿甲')
  await expectRemovedDraft(ui, '旧稿甲', removedId)
  await checkB(ui)
  assert.equal(await ui.button('新稿乙').getAttribute('aria-current'), 'true')
  assert.deepEqual(await inspectDraftStore(ui.page, retainedKeys), retained, '删除非当前稿不能改写当前记录、摘要或指针')

  const staleEdit = '# 旧标签尝试写回\n\n本地尚未保存的段落。'
  await stale.source.fill(staleEdit)
  await stale.status('conflict').waitFor()
  await expectSource(stale, staleEdit)
  await expectRemovedDraft(ui, '旧稿甲', removedId)
  await ui.page.reload()
  await checkB(ui)
  await ui.showLibrary()
  await expectRemovedDraft(ui, '旧稿甲', removedId)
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
  await ui.status('saved').waitFor()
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
      const rows = [...element.querySelectorAll('li button:has(.draft-library-popover__title)')].map((row) => {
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

async function draftRows(ui) {
  return ui.page.getByRole('list', { name: '已保存的草稿' }).getByRole('listitem')
}

async function searchDrafts(ui, query) {
  const box = ui.page.getByRole('searchbox', { name: '搜索草稿名' })
  await box.fill(query)
  return box
}

async function clearSearch(ui, expectedRow) {
  const clear = ui.page.getByRole('button', { name: '清除', exact: true })
  await clear.focus()
  await ui.page.keyboard.press('Enter')
  const search = ui.page.getByRole('searchbox', { name: '搜索草稿名' })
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
  assert.equal(await rows.count(), 2, '搜索必须按草稿名过滤')
  await ui.button('香蕉选题').waitFor({ state: 'hidden' })
  await searchDrafts(ui, '香蕉')
  assert.equal(await rows.count(), 1)
  await searchDrafts(ui, '不存在')
  await ui.page.locator('.draft-library-popover__empty').filter({ hasText: '没有名字包含「不存在」的草稿。' }).waitFor()
  assert.equal(await rows.count(), 0)
  await clearSearch(ui, '香蕉选题')
  assert.equal(await rows.count(), total, '清除搜索后必须恢复完整列表')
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
  await ui.page.getByText(/^没有名字包含/u).waitFor()
  assert(await ui.page.locator('.draft-library-popover').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), '320px: 无匹配的长搜索词不得溢出')
  await ui.closeLibrary()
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
  await stale.status('conflict').waitFor()
  assert.deepEqual(await inspectDraftStore(writer.page, keys), baseline, '刷新列表不能让旧编辑器覆盖新正文')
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
  const { input } = await startRename(stale, '旧稿甲')
  await input.fill('陈旧导入前改名')
  await input.press('Enter')
  await stale.page.locator('.draft-library-popover__status').filter({ hasText: '重命名未执行' }).waitFor()
  await stale.closeLibrary()
  await stale.page.evaluate(() => window.finishDraftTestRead())
  await stale.status('conflict').waitFor()
  assert.deepEqual(await inspectDraftStore(writer, keys), saved, '旧标签改名和异步导入都不能覆盖新正文或图片')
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

try {
  const failures = []
  const cases = [
    conflictingDeleteWithRevisionlessSummary, conflictingDeleteAfterSingleDraftWrite,
    cancelDraftDeletion, deleteNonCurrentDraft, deleteCurrentDraft, deleteLastLegacyDraft, conflictingDeleteAfterConfirmationOpens,
    lateLegacy, recoverUnreadable, conflictingEmptyImport, longDraftTitlesFit,
    renameWithComposition, searchAndRenameDrafts, renameLegacyDraft, conflictingRenameAcrossTabs, refreshedListCannotRenameStaleActiveDraft,
    staleRenameCannotUnlockPendingImport,
  ]
  for (const run of cases) {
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
  assert.deepEqual(errors, [])
  console.log('草稿箱：旧 current 迁移、甲乙隔离、切换及关页重开、Blob 图片和手改标题/正文/模板、搜索与重命名、同稿双标签冲突均通过')
} finally { await browser.close() }

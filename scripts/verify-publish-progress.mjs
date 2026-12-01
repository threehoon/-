import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://127.0.0.1:5183/')
const installed = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? (existsSync(installed) ? installed : chromium.executablePath()),
  headless: true,
})
const titleA = '发稿进度验收甲'
const paragraphA = '沿溪记录本地观察，仅用于浏览器验收。'
const markdownA = `# ${titleA}\n\n${paragraphA}`
const titleB = '发稿进度验收乙'
const markdownB = `# ${titleB}\n\n这是一篇独立的测试稿件。`
const editedTitle = '甲稿公众号独立标题'
const bodyAddition = '这句只补在头条成稿。'
const editedParagraph = paragraphA + bodyAddition
const platforms = ['公众号', '头条', '搜狐', '百家', '知乎', '腾讯']

try {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url())
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
    if (url.origin === target.origin) socket.connectToServer()
    else void socket.close()
  })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: target.origin })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const source = page.getByRole('textbox', { name: 'Markdown 源稿', exact: true })
  const ready = page.locator('.workspace[aria-busy="false"]')
  const saved = page.locator('.draft-status[data-state="saved"]')
  const progress = button('发稿进度')
  const unsavedProgress = page.getByText('发稿进度未保存', { exact: true })
  const panel = page.getByRole('region', { name: '本稿发稿进度', exact: true })
  const panelButton = (name) => panel.getByRole('button', { name, exact: true })
  const checkbox = (name) => panel.getByRole('checkbox', { name, exact: true })
  const tabs = page.getByRole('tablist', { name: '目标平台', exact: true })
  const tab = (name) => tabs.getByRole('tab', { name: new RegExp(`^${name}`, 'u') })
  const platformBar = page.locator('.platform-strip')
  const shortcut = (name) => platformBar.getByRole('button', { name, exact: true })
  const sentStatus = platformBar.getByRole('status', { name: '已发（当前平台）', exact: true })
  const library = page.locator('.topbar').getByRole('button', { name: '草稿箱', exact: true })
  const newDraft = button('新建草稿')
  const headline = page.locator('.preview-canvas .article-title')
  const article = page.locator('#platform-article')
  const assertCurrent = async (name, stage, { focused = false } = {}) => {
    const current = tab(name)
    assert.equal(await current.getAttribute('aria-selected'), 'true', `${stage}：当前平台应为${name}`)
    if (focused) {
      assert.equal(await current.evaluate((node) => node === document.activeElement), true, `${stage}：焦点应在${name}标签`)
    }
  }
  const assertAutoAdvance = async (name, open, stage) => {
    await assertCurrent(name, stage, { focused: true })
    assert.equal(await panel.isVisible(), open, `${stage}：自动切换不应改变进度面板的开合`)
  }
  const selectPlatform = async (name) => {
    await tab(name).click()
    await assertCurrent(name, '手动选择')
  }
  const openProgress = async () => {
    if (!(await panel.isVisible())) await progress.click()
    await panel.waitFor()
    assert.equal(await panel.getByRole('button', { name: /标记已发|改回待发|撤销标记/u }).count(), 0,
      '展开面板不应重复提供已发标记或撤销')
  }
  const closeProgress = async () => {
    if (await panel.isVisible()) await progress.click()
    await panel.waitFor({ state: 'hidden' })
  }
  const assertProgress = async (expected, stage) => {
    const actual = await Promise.all(platforms.map(async (name) => [name, await tab(name).getAttribute('data-publish-progress')]))
    assert.deepEqual(Object.fromEntries(actual), Object.fromEntries(platforms.map((name) => [name, expected[name] ?? null])), stage)
  }
  const assertTracked = async (expected, stage) => {
    assert.equal(await panel.getByRole('checkbox').count(), platforms.length, `${stage}：应显示六个平台的复选框`)
    const actual = await Promise.all(platforms.map(async (name) => [name, await checkbox(name).isChecked()]))
    assert.deepEqual(actual.filter(([, checked]) => checked).map(([name]) => name), expected, stage)
  }
  const clearAll = async ({ accept = false, confirm, expected, stage }) => {
    const dialogs = []
    const onDialog = async (dialog) => {
      dialogs.push(dialog.type())
      if (accept) await dialog.accept()
      else await dialog.dismiss()
    }
    page.on('dialog', onDialog)
    try {
      await panelButton('全部取消').click()
      await assertTracked(platforms.filter((name) => expected[name] !== undefined), stage)
      await assertProgress(expected, stage)
      assert.deepEqual(dialogs, confirm ? ['confirm'] : [], `${stage}：确认弹窗`)
    } finally {
      page.off('dialog', onDialog)
    }
  }
  const markSent = () => shortcut('标记已发（当前平台）').click()
  const moveNext = async (expected) => {
    await openProgress()
    await panelButton('下一个待发').click()
    await panel.waitFor({ state: 'hidden' })
    await assertCurrent(expected, '手动下一个待发', { focused: true })
  }
  const copy = async (name, text, { body = false } = {}) => {
    // Start with a distinct clipboard value so a failed or no-op copy cannot pass.
    await page.evaluate(() => navigator.clipboard.writeText('发稿验收：等待复制'))
    await button(name).click()
    await page.waitForFunction(async ({ text, body }) => {
      if (!body) return (await navigator.clipboard.readText()) === text
      const item = (await navigator.clipboard.read()).find((value) => value.types.includes('text/html'))
      return item ? (await (await item.getType('text/html')).text()).includes(text) : false
    }, { text, body })
  }
  const failNextDraftWrite = () => page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name !== 'drafts') return put.apply(this, args)
      IDBObjectStore.prototype.put = put
      throw new DOMException('模拟本机配额不足', 'QuotaExceededError')
    }
  })
  const layout = async () => {
    await button('一键排版').click()
    await page.locator('.status-chip[data-state="typeset"]').waitFor()
  }
  const assertSource = async (markdown) => {
    await ready.waitFor()
    await page.waitForFunction((text) => document.querySelector('#source-markdown')?.value === text, markdown)
    assert.equal(await source.inputValue(), markdown)
  }
  const switchDraft = async (title, markdown) => {
    await library.click()
    await button(title).click()
    await newDraft.waitFor({ state: 'hidden' })
    await assertSource(markdown)
  }
  // 手动保存：进度随草稿写入本机；第一次保存要先命名。
  const saveDraft = async (name = '发稿进度验收乙') => {
    await button('保存草稿').click()
    const dialog = page.getByRole('dialog', { name: '保存草稿' })
    if (await dialog.isVisible().catch(() => false)) {
      await dialog.getByRole('textbox', { name: '草稿名' }).fill(name)
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
    }
    await saved.waitFor()
  }

  await page.goto(target.href)
  await ready.waitFor()
  await source.fill(markdownA)
  await layout()
  await progress.waitFor()
  assert.equal(await tabs.getByRole('tab').count(), platforms.length)
  assert.equal(await panel.isVisible(), false, '发稿面板默认收起')
  await assertProgress({}, '新排版稿默认不跟踪任何平台')
  await shortcut('标记已发（当前平台）').waitFor()
  await openProgress()
  await assertTracked([], '新稿默认不勾选任何平台')

  await checkbox('公众号').check()
  await checkbox('头条').check()
  const queued = { 公众号: 'pending', 头条: 'pending' }
  await assertProgress(queued, '只将勾选的平台标为待发')
  await closeProgress()
  await selectPlatform('公众号')
  await copy('复制标题', titleA)
  await assertProgress(queued, '成功复制标题不能自动标为已发')
  await copy('复制正文', paragraphA, { body: true })
  await assertProgress(queued, '成功复制正文不能自动标为已发')
  await assertCurrent('公众号', '复制不应自动切到下个平台')

  await openProgress()
  await markSent()
  await assertProgress({ 公众号: 'sent', 头条: 'pending' }, '人工确认只标记当前公众号已发')
  await assertAutoAdvance('头条', true, '标记公众号后自动切到待发头条')
  await selectPlatform('公众号')
  await moveNext('头条')
  await unsavedProgress.waitFor()
  await assertProgress({ 公众号: 'sent', 头条: 'pending' }, '手动切换到下一个待发也不改变进度')
  await button('保存草稿').click()
  const cancelNaming = page.getByRole('dialog', { name: '保存草稿' })
  await cancelNaming.getByRole('button', { name: '取消', exact: true }).click()
  await unsavedProgress.waitFor()
  assert.equal(await saved.count(), 0, '取消首次命名不代表进度已保存')
  await openProgress()
  await markSent()
  await assertProgress({ 公众号: 'sent', 头条: 'sent' }, '头条也必须人工确认才为已发')
  await assertCurrent('头条', '没有下一个待发时应留在刚标记的平台')
  await sentStatus.waitFor()
  assert.equal(await panel.isVisible(), true, '标记最后一个平台后应保持面板展开')
  assert.equal(await panelButton('下一个待发').isDisabled(), true, '没有待发或有改动平台时无法手动切换')

  // Keep an untouched sent platform as a control for both edit paths.
  await openProgress()
  await checkbox('腾讯').check()
  await closeProgress()
  await selectPlatform('腾讯')
  await markSent()
  await assertProgress({ 公众号: 'sent', 头条: 'sent', 腾讯: 'sent' }, '腾讯应保留独立的已发记录')
  await closeProgress()

  await selectPlatform('公众号')
  await button('编辑正文').click()
  await page.getByRole('textbox', { name: '当前平台标题', exact: true }).fill(editedTitle)
  await button('完成编辑').click()
  assert.equal(await headline.innerText(), editedTitle)
  await assertProgress({ 公众号: 'changed', 头条: 'sent', 腾讯: 'sent' }, '改标题只使当前已发平台变为有改动')

  // Once the only outstanding item is a changed one, it must be eligible too.
  await selectPlatform('头条')
  await moveNext('公众号')
  await selectPlatform('头条')
  await button('编辑正文').click()
  await article.locator('p').evaluate((node) => {
    node.closest('[contenteditable]').focus()
    getSelection().collapse(node, node.childNodes.length)
  })
  await page.keyboard.insertText(bodyAddition)
  await button('完成编辑').click()
  assert.equal(await article.locator('p').innerText(), editedParagraph)
  const changed = { 公众号: 'changed', 头条: 'changed', 腾讯: 'sent' }
  await assertProgress(changed, '改正文只使当前已发平台变为有改动')
  await assertSource(markdownA)

  // Cover all three stored values with the same refresh and draft-switch checks.
  await openProgress()
  await checkbox('知乎').check()
  await closeProgress()
  const progressA = { ...changed, 知乎: 'pending' }
  await assertProgress(progressA, '甲稿应同时保留待发、已发和有改动')
  await saveDraft(titleA)
  await unsavedProgress.waitFor({ state: 'hidden' })

  await page.reload()
  await assertSource(markdownA)
  await assertProgress(progressA, '刷新后恢复甲稿的发稿进度')
  assert.equal(await unsavedProgress.isVisible(), false, '重新打开已保存稿不应显示未保存进度')
  await openProgress()
  await assertTracked(['公众号', '头条', '知乎', '腾讯'], '刷新后已发、改过及待发平台仍处于跟踪中')
  await closeProgress()

  await library.click()
  await newDraft.click()
  await newDraft.waitFor({ state: 'hidden' })
  await assertSource('')
  await source.fill(markdownB)
  await layout()
  await assertProgress({}, '新建乙稿不得继承甲稿的进度')
  await selectPlatform('搜狐')
  await openProgress()
  await assertTracked([], '乙稿默认未勾选任何平台')
  await checkbox('搜狐').check()
  await markSent()
  const progressB = { 搜狐: 'sent' }
  await assertProgress(progressB, '乙稿只记录自己的搜狐进度')
  await closeProgress()
  await saveDraft(titleB)

  await switchDraft(titleA, markdownA)
  await assertProgress(progressA, '切回甲稿恢复原进度，与乙稿隔离')
  await selectPlatform('公众号')
  assert.equal(await headline.innerText(), editedTitle)
  await selectPlatform('头条')
  assert.equal(await article.locator('p').innerText(), editedParagraph)
  await switchDraft(titleB, markdownB)
  await assertProgress(progressB, '再次打开乙稿时仍只保留自己的进度')

  await selectPlatform('搜狐')
  await openProgress()
  await shortcut('撤销标记（当前平台）').click()
  await saveDraft()
  await failNextDraftWrite()
  await markSent()
  await button('保存草稿').click()
  await page.locator('.draft-status[data-state="save-error"]').waitFor()
  await unsavedProgress.waitFor()
  await openProgress()
  await panel.getByText('当前进度尚未保存', { exact: false }).waitFor({ timeout: 2000 })
  await panelButton('重试保存').click()
  await saved.waitFor()
  await unsavedProgress.waitFor({ state: 'hidden' })
  await page.reload()
  await assertSource(markdownB)
  await assertProgress(progressB, '重试后刷新应读到同一已发记录')

  await selectPlatform('公众号')
  await button('实时联动').click()
  const dialog = page.getByRole('dialog', { name: '实时联动' })
  await dialog.getByRole('checkbox', { name: '头条号' }).check()
  await dialog.getByRole('button', { name: '开始联动' }).click()
  await openProgress()
  await checkbox('公众号').check()
  await checkbox('头条').check()
  await markSent()
  await assertAutoAdvance('头条', true, '联动稿标记公众号后自动切到头条')
  await selectPlatform('公众号')
  await moveNext('头条')
  await markSent()
  await closeProgress()
  await selectPlatform('公众号')
  await button('编辑正文').click()
  const field = page.getByRole('textbox', { name: '当前平台标题', exact: true })
  const oldTitle = await field.inputValue()
  const linkedSent = { ...progressB, 公众号: 'sent', 头条: 'sent' }
  await field.dispatchEvent('compositionstart', { data: '' })
  await field.fill('未确认的中文候选')
  assert.equal(await field.inputValue(), '未确认的中文候选')
  await assertProgress(linkedSent, '组字过程不能更新发稿状态，也不能传到联动平台')
  await field.fill(oldTitle)
  await field.dispatchEvent('compositionend', { data: '' })
  await assertProgress(linkedSent, '取消组字应保留两端的已发状态')
  const confirmed = '已确认的新标题'
  await field.dispatchEvent('compositionstart', { data: '' })
  await field.fill(confirmed)
  await field.dispatchEvent('compositionend', { data: confirmed })
  await assertProgress({ ...linkedSent, 公众号: 'changed', 头条: 'changed' }, '确认组字后两端的已发稿应标为有改动')
  await button('完成编辑').click()
  await selectPlatform('头条')
  assert.equal(await headline.innerText(), confirmed)
  await saveDraft()

  // An old tab must not overwrite another tab's progress or offer an unsafe retry.
  const newer = await context.newPage()
  await newer.goto(target.href)
  await newer.locator('.workspace[aria-busy="false"]').waitFor()
  await newer.getByRole('button', { name: '发稿进度', exact: true }).click()
  await newer.getByRole('checkbox', { name: '搜狐', exact: true }).uncheck()
  await newer.getByRole('button', { name: '保存草稿', exact: true }).click()
  await newer.locator('.draft-status[data-state="saved"]').waitFor()
  await newer.close()
  await openProgress()
  await shortcut('重新标记已发（当前平台）').click()
  await assertAutoAdvance('公众号', true, '本页记录头条后切换到有改动的公众号，无需等待后台保存')
  await assertProgress({ 公众号: 'changed', 头条: 'sent', 搜狐: 'sent' }, '冲突前的本页操作只重标头条')
  await button('保存草稿').click()
  await page.locator('.draft-status[data-state="conflict"]').waitFor()
  await openProgress()
  await panel.getByText('刷新会丢失本页未保存的进度', { exact: false }).waitFor()
  assert.equal(await panelButton('重试保存').count(), 0, '冲突不能重试覆盖新版草稿')
  await page.reload()
  await assertSource(markdownB)
  const changedB = { 公众号: 'changed', 头条: 'changed' }
  await assertProgress(changedB, '刷新以另一标签已保存的进度为准')
  await openProgress()
  await clearAll({ confirm: true, expected: changedB, stage: '只有改动记录时仍需确认，拒绝后保留进度' })

  // Use the toolbar directly, including for an untracked current platform.
  await closeProgress()
  await selectPlatform('搜狐')
  await markSent()
  await assertAutoAdvance('公众号', false, '标记未勾选的搜狐后跳过未勾选平台，循环切到有改动的公众号')
  const shortcutSent = { ...changedB, 搜狐: 'sent' }
  await assertProgress(shortcutSent, '未勾选的搜狐应自动纳入并标为已发，其他平台不变')
  await selectPlatform('搜狐')
  await sentStatus.waitFor()
  assert.equal(await shortcut('已发（当前平台）').count(), 0, '已发是状态而非按钮')
  await shortcut('撤销标记（当前平台）').click()
  await assertCurrent('搜狐', '撤销标记在存在其他目标时也不切换平台')
  await sentStatus.waitFor({ state: 'hidden' })
  assert.equal(await panel.isVisible(), false, '撤销标记不应打开面板')
  await assertProgress({ ...changedB, 搜狐: 'pending' }, '撤销标记只让当前搜狐改回待发')
  await openProgress()
  await assertTracked(['公众号', '头条', '搜狐'], '撤销标记后搜狐仍已勾选')
  await closeProgress()
  await markSent()
  await assertAutoAdvance('公众号', false, '撤销后再次标记搜狐仍会自动切换')
  await selectPlatform('搜狐')
  await sentStatus.waitFor()
  await assertProgress(shortcutSent, '撤销后的搜狐可以再次快捷标为已发')
  await selectPlatform('头条')
  await shortcut('重新标记已发（当前平台）').click()
  await assertAutoAdvance('公众号', false, '重新标记头条后跳过已发的搜狐和未勾选平台，循环切到公众号')
  await assertProgress({ ...shortcutSent, 头条: 'sent' }, '重新标记头条不改变下一平台的有改动状态')
  await selectPlatform('头条')
  await sentStatus.waitFor()
  const mixed = { ...shortcutSent, 头条: 'sent', 腾讯: 'pending' }
  await openProgress()
  await assertTracked(['公众号', '头条', '搜狐'], '快捷标已发新增的搜狐应已勾选')
  await checkbox('腾讯').check()
  await assertProgress(mixed, '快捷重新标记只更新当前有改动的头条')

  const allSelected = { ...mixed, 百家: 'pending', 知乎: 'pending' }
  await panelButton('全部选中').click()
  await assertTracked(platforms, '全部选中勾选六个平台')
  await assertProgress(allSelected, '全部选中仅将未选平台标为待发，保留已有状态')
  await saveDraft()
  await openProgress()

  await clearAll({ confirm: true, expected: allSelected, stage: '拒绝确认后保留全部勾选和状态' })
  await saveDraft()
  await page.reload()
  await assertSource(markdownB)
  await assertProgress(allSelected, '全选并拒绝清空后的进度应在刷新后保留')
  await openProgress()
  await assertTracked(platforms, '刷新后六个平台应仍已勾选')

  await clearAll({ accept: true, confirm: true, expected: {}, stage: '接受确认后清除所有勾选和状态' })
  await saveDraft()
  await page.reload()
  await assertSource(markdownB)
  await assertProgress({}, '刷新后确认清空的进度不应恢复')
  await openProgress()
  await assertTracked([], '刷新后各平台应仍未勾选')

  await panelButton('全部选中').click()
  const allPending = Object.fromEntries(platforms.map((name) => [name, 'pending']))
  await assertTracked(platforms, '从空列表全选也应勾选全部平台')
  await assertProgress(allPending, '从空列表全选只产生待发状态')
  await closeProgress()
  await selectPlatform('百家')
  await markSent()
  await assertAutoAdvance('知乎', false, '全选后标记百家应切到顺序相邻的待发知乎')
  const withSent = { ...allPending, 百家: 'sent' }
  await assertProgress(withSent, '已勾选的待发平台也能在面板关闭时快捷标为已发')
  await openProgress()
  await clearAll({ confirm: true, expected: withSent, stage: '有已发但无改动记录时也需确认' })
  await selectPlatform('百家')
  await shortcut('撤销标记（当前平台）').click()
  await assertCurrent('百家', '面板打开时撤销也应留在百家')
  await assertProgress(allPending, '清空前只剩待发状态')
  await clearAll({ confirm: false, expected: {}, stage: '只有待发时无需确认，直接清除所有勾选和状态' })
  await saveDraft()

  await closeProgress()
  await selectPlatform('公众号')
  const picker = page.getByRole('button', { name: /^排版模板：/u })
  await picker.click()
  await page.locator('.wechat-templates__popover').getByRole('button', { name: '杂志长文', exact: true }).click()
  const trial = page.locator('[data-template-trial-preview]')
  await trial.waitFor()
  await openProgress()
  await checkbox('头条').check()
  const trialMark = shortcut('标记已发（当前平台）')
  assert.equal(await trialMark.isDisabled(), true, '试排期间不能标记已发')
  const markBox = await trialMark.boundingBox()
  assert.ok(markBox, '试排期间仍显示标记入口')
  await page.mouse.click(markBox.x + markBox.width / 2, markBox.y + markBox.height / 2)
  await assertCurrent('公众号', '被阻止的标记不能切到待发头条')
  await assertProgress({ 头条: 'pending' }, '被阻止的标记不能写入进度')
  await checkbox('头条').uncheck()
  await panelButton('全部选中').focus()
  await page.keyboard.press('Escape')
  assert.equal(await panel.isVisible(), false, '焦点在发稿面板时，Escape 应先收起面板')
  assert.equal(await trial.isVisible(), true, '收起进度不能同时退出试排')
  assert.equal(await progress.evaluate((node) => node === document.activeElement), true)
  await page.keyboard.press('Escape')
  await trial.waitFor({ state: 'hidden' })

  await shortcut('标记已发（当前平台）').focus()
  try {
    await page.keyboard.down('Enter')
    await assertProgress({ 公众号: 'sent' }, '按下 Enter 标记一次当前平台')
    await page.keyboard.down('Enter')
  } finally {
    await page.keyboard.up('Enter')
  }
  await assertProgress({ 公众号: 'sent' }, '按住 Enter 的重复事件不能撤销刚写入的记录')

  await openProgress()
  await checkbox('头条').check()
  await checkbox('搜狐').check()
  await checkbox('百家').check()
  await closeProgress()
  await selectPlatform('头条')
  await shortcut('标记已发（当前平台）').focus()
  const keyboardProgress = { 公众号: 'sent', 头条: 'sent', 搜狐: 'pending', 百家: 'pending' }
  await tab('搜狐').evaluate((node) => {
    node.addEventListener('focusin', () => {
      node.dataset.selectionOnFocus = `${node.getAttribute('aria-selected')}/${node.tabIndex}`
    }, { once: true })
  })
  try {
    await page.keyboard.down('Enter')
    await assertAutoAdvance('搜狐', false, 'Enter 标记头条后自动切换并聚焦搜狐')
    assert.equal(await tab('搜狐').getAttribute('data-selection-on-focus'), 'true/0', '移焦时目标标签应已切换为选中')
    await assertProgress(keyboardProgress, '首次按下 Enter 只标记头条')
    await page.keyboard.down('Enter')
    await page.keyboard.down('Enter')
  } finally {
    await page.keyboard.up('Enter')
  }
  await assertAutoAdvance('搜狐', false, '松开长按的 Enter 后仍留在搜狐')
  await assertProgress(keyboardProgress, '长按 Enter 不能顺带标记下一平台')

  await markSent()
  await assertAutoAdvance('百家', false, '单击标记搜狐后自动切到待发百家')
  const afterClick = { ...keyboardProgress, 搜狐: 'sent' }
  await assertProgress(afterClick, '首次点击只标记搜狐')
  // Deliver the second click to the new current platform's button even if the toolbar moved.
  await shortcut('标记已发（当前平台）').dispatchEvent('click', { detail: 2 })
  await assertCurrent('百家', '同一连击的第二次点击不能切换平台')
  await assertProgress(afterClick, '同一连击的第二次点击不能顺带标记下一平台')
  await markSent()
  const latestProgress = { ...afterClick, 百家: 'sent' }
  await assertProgress(latestProgress, '随后一次独立单击仍可标记百家')

  await saveDraft()
  await selectPlatform('知乎')
  await button('编辑正文').click()
  await page.getByRole('textbox', { name: '当前平台标题', exact: true }).fill('仅编辑未跟踪平台的标题')
  await button('完成编辑').click()
  await failNextDraftWrite()
  await button('保存草稿').click()
  await page.locator('.draft-status[data-state="save-error"]').waitFor()
  await openProgress()
  await panel.getByText('草稿尚未保存。重试保存后再刷新或离开。', { exact: true }).waitFor()
  assert.equal(await unsavedProgress.isVisible(), false, '只改标题导致的草稿保存失败不是进度未保存')
  await assertProgress(latestProgress, '保存失败不改变本来已保存的进度')
  await panelButton('重试保存').click()
  await saved.waitFor()

  assert.deepEqual(errors, [], '浏览器不能抛出未捕获异常')
  assert.equal(context.pages().length, 1, '发稿进度的本地操作不应打开其他页面')
  console.log('发稿进度验收通过：标记后自动切换与聚焦、手动下一个、撤销不跳转、长按与连击保护、改后留痕、刷新保存、逐稿隔离、保存重试、跨标签冲突、联动标题组字、全选与全取消。')
} finally {
  await browser.close()
}

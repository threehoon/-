import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const target = new URL(process.env.TARGET_URL ?? 'http://localhost:5183/')
const destination = new URL('/__verify-copy-destination', target)
const out = process.env.OUT_DIR ?? '.tmp/copy-bar'
const defaultChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const originalTitle = '源稿标题，只属于原稿'
const platformTitle = '公众号手动改过的标题'
const lastParagraph = '第 60 段：这是留在稿尾的正文。'
const markdown = `# ${originalTitle}\n\n${Array.from({ length: 60 }, (_, index) =>
  `第 ${index + 1} 段：这是留在稿尾的**正文**。`).join('\n\n')}`
const cases = [
  { width: 820, height: 720, focused: false },
  { width: 1440, height: 722, focused: true },
  { width: 390, height: 640, focused: true },
  { width: 390, height: 640, focused: false },
  { width: 1440, height: 722, focused: false },
]

await mkdir(out, { recursive: true })
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? (existsSync(defaultChrome) ? defaultChrome : chromium.executablePath()),
})
try {
  for (const { width, height, focused } of cases) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width === 390, locale: 'zh-CN', reducedMotion: 'reduce' })
    const label = `${width}-${focused ? 'focus' : 'split'}`
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: target.origin })
      await context.route('**/*', (route) => {
        const url = new URL(route.request().url())
        if (url.href === destination.href) return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<label>标题<input></label><div role="textbox" aria-label="正文" contenteditable></div>',
        })
        return url.origin === target.origin ? route.continue() : route.abort()
      })
      const page = await context.newPage()
      page.setDefaultTimeout(5_000)
      await page.goto(target.href)
      await page.locator('#source-markdown').fill(markdown)
      await page.getByRole('button', { name: '一键排版', exact: true }).click()
      await page.getByRole('button', { name: focused ? '专注编辑' : '编辑正文', exact: true }).click()
      await page.getByRole('textbox', { name: '当前平台标题' }).fill(platformTitle)
      if (!focused) await page.getByRole('button', { name: '完成编辑', exact: true }).click()

      const scroll = page.locator('.preview__scroll')
      await scroll.evaluate((el) => {
        el.scrollTop = el.scrollHeight
        window.scrollTo(0, document.documentElement.scrollHeight)
      })
      const position = () => scroll.evaluate((el) => ({ page: window.scrollY, article: el.scrollTop }))
      const before = await position()
      assert(Math.max(before.page, before.article) > height, `${label}：尝试从长稿底部复制`)
      const title = page.getByRole('button', { name: '复制标题', exact: true })
      const body = page.getByRole('button', { name: '复制正文', exact: true })
      assert.equal(await title.count(), 1, `${label}：复制标题可用且只有一个入口`)
      for (const button of [title, body]) {
        assert(await button.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') === el
        }), `${label}：在稿尾就能点到 ${await button.innerText()}`)
      }
      await body.click()
      await page.getByRole('status').filter({ hasText: '正文已复制' }).first().waitFor()
      assert.deepEqual(await position(), before, `${label}：正文复制成功不改变滚动`)

      const platform = await context.newPage()
      await platform.goto(destination.href)
      const paste = process.platform === 'darwin' ? 'Meta+v' : 'Control+v'
      const platformBody = platform.getByRole('textbox', { name: '正文' })
      await platformBody.press(paste)
      const pastedBody = await platformBody.innerText()
      assert(pastedBody.includes(lastParagraph), `${label}：粘贴到另一页时还保留稿尾`)
      assert(!pastedBody.includes(platformTitle) && !pastedBody.includes(originalTitle), `${label}：标题没有混进正文`)
      const boldWords = await platformBody.evaluate((el) => {
        const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        let count = 0
        while (text.nextNode()) {
          const word = text.currentNode
          if (word.textContent === '正文' && Number(getComputedStyle(word.parentElement).fontWeight) >= 600) count += 1
        }
        return count
      })
      assert.equal(boldWords, 60, `${label}：另一页收到富文本而不只是纯文本`)

      await page.bringToFront()
      assert.deepEqual(await position(), before, `${label}：切回后仍停在稿尾`)
      await page.screenshot({ path: join(out, `copy-${label}.png`) })
      await title.click()
      await page.getByRole('status').filter({ hasText: '标题已复制' }).first().waitFor()
      assert.deepEqual(await position(), before, `${label}：标题复制成功不改变滚动`)
      assert.equal(await page.evaluate(() => document.querySelector('.workspace')?.getAttribute('data-focus')), String(focused))
      await platform.bringToFront()
      const platformHeading = platform.getByRole('textbox', { name: '标题' })
      await platformHeading.press(paste)
      assert.equal(await platformHeading.inputValue(), platformTitle, `${label}：拿到的是手改的当前平台标题`)
      assert.equal(await platformBody.innerText(), pastedBody, `${label}：贴标题不会改变已贴正文`)

      if (width === 820) {
        await page.bringToFront()
        await page.evaluate(async () => {
          await navigator.clipboard.writeText('剪贴板原内容')
          document.execCommand = () => false
          navigator.clipboard.write = () => Promise.reject(new DOMException('test: denied', 'NotAllowedError'))
        })
        await title.click()
        const manual = page.getByRole('textbox', { name: '手动复制标题的内容' })
        assert.equal(await manual.inputValue(), platformTitle)
        assert(await manual.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return r.top >= 0 && r.bottom <= innerHeight
        }), `${label}：从稿尾复制失败时，手动复制框也在视口内`)
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '剪贴板原内容', '失败不覆盖原剪贴板')
      }
      console.log(`${label}：从稿尾复制富文本正文 → 另一页粘贴 → 原滚动位置直接复制并粘贴手改标题。`)
    } finally {
      await context.close()
    }
  }
} finally {
  await browser.close()
}

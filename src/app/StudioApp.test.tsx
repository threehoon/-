import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '@/App'
import { corePorts } from '@/app/core-ports'
import { PLATFORM_IDS } from '../core/types'

/**
 * 整页集成测试：真实核心层 + 真实平台注册表，只有剪贴板按 jsdom 的实际能力走失败分支。
 * 覆盖「导入原稿 → 排版 → 独立编辑 → 检查与复制」这条主链路在界面上的表现。
 */

let container: HTMLDivElement
let root: Root

function setValue(element: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value',
  )
  descriptor?.set?.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

function queryText(selector: string): string {
  return container.querySelector(selector)?.textContent ?? ''
}

function buttonByText(label: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
  const found = buttons.find((button) => button.textContent?.includes(label))
  if (!found) {
    throw new Error(`找不到按钮：${label}`)
  }
  return found
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
  })
}

function renderApp() {
  act(() => {
    root.render(<App />)
  })
}

function typeSource(markdown: string) {
  const textarea = container.querySelector<HTMLTextAreaElement>('#source-markdown')
  if (!textarea) {
    throw new Error('找不到源稿文本框')
  }
  act(() => {
    setValue(textarea, markdown)
  })
}

function titleField() {
  const field = container.querySelector<HTMLInputElement>('#platform-article-title')
  if (!field) throw new Error('找不到当前平台标题')
  return field
}

async function importDraft(markdown: string, name = '替换.md') {
  const panel = container.querySelector('.panel--source')
  if (!panel) throw new Error('找不到导入区')
  const file = new File([markdown], name)
  Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(new TextEncoder().encode(markdown).buffer) })
  const drop = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [file] } })
  await act(async () => {
    panel.dispatchEvent(drop)
    await Promise.resolve()
  })
}

async function typesetWithShortcut() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }))
  })
  await flush()
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
})

describe('工作台整页流程', () => {
  it('空稿时给出引导，一键排版按钮禁用', () => {
    renderApp()
    expect(container.textContent).toContain('左侧还没有源稿')
    expect(buttonByText('一键排版').disabled).toBe(true)
    expect(container.textContent).toContain('未开始 · 等待源稿')
  })

  it('空稿时也提供三个独立的官方发布页入口', () => {
    renderApp()
    const trigger = buttonByText('视频发布入口')
    const nav = container.querySelector('nav[popover="auto"]')
    expect(trigger.disabled).toBe(false)
    expect(nav?.id).toBe(trigger.getAttribute('popovertarget'))
    expect(nav?.getAttribute('aria-labelledby')).toBe(trigger.id)
    expect(nav?.closest('.action-bar__buttons')).not.toBeNull()
    const links = Array.from(nav?.querySelectorAll('a') ?? [])
    expect(links.map((link) => [link.textContent, link.href])).toEqual([
      ['微信视频号发布页（在新标签页打开）', 'https://channels.weixin.qq.com/platform/post/create'],
      ['小红书发布页（在新标签页打开）', 'https://creator.xiaohongshu.com/publish/publish'],
      ['抖音发布页（在新标签页打开）', 'https://creator.douyin.com/creator-micro/content/upload'],
    ])
    expect(links.every((link) => link.target === '_blank' && link.relList.contains('noopener') && link.relList.contains('noreferrer'))).toBe(true)
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(6)
    expect(queryText('[role="tab"][aria-selected="true"]')).toContain('公众号')
  })

  it('重新导入前后都可访问发布入口', async () => {
    renderApp()
    typeSource('# 标题\n\n原正文。')
    await typesetWithShortcut()
    expect(container.querySelectorAll('.publish-links a')).toHaveLength(3)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await importDraft('# 标题\n\n已修改的正文。')
    expect(queryText('.status-chip')).toContain('源稿就绪')
    expect(container.querySelectorAll('.publish-links a')).toHaveLength(3)
  })

  it('专注编辑隐藏发布入口，退出后恢复', async () => {
    renderApp()
    typeSource('# 标题\n\n原正文。')
    await typesetWithShortcut()
    act(() => buttonByText('专注编辑').click())
    expect(container.querySelector('.publish-links')).toBeNull()
    act(() => buttonByText('退出专注').click())
    expect(container.querySelectorAll('.publish-links a')).toHaveLength(3)
  })

  it('左侧保留导入，排版成功后只在右侧显示正文编辑工具', async () => {
    renderApp()
    expect(buttonByText('导入 .md').closest('.panel--source')).not.toBeNull()
    expect(container.querySelector('.editor-tools')).toBeNull()
    expect(queryText('.action-bar__buttons')).not.toContain('编辑正文')
    expect(queryText('.action-bar__buttons')).not.toContain('专注编辑')

    typeSource('# 标题\n\n原正文。')
    expect(queryText('.action-bar__buttons')).not.toContain('编辑正文')
    await typesetWithShortcut()
    const edit = buttonByText('编辑正文')
    expect(edit.closest('.action-bar__buttons')).toBe(buttonByText('复制正文').closest('.action-bar__buttons'))
    expect(container.querySelector('.article[contenteditable]')).toBeNull()

    act(() => edit.click())
    const tools = container.querySelector('[aria-label="成稿格式工具栏"]')
    expect(tools?.closest('.panel--preview')).not.toBeNull()
    expect(tools?.closest('.preview__scroll')).toBeNull()
    expect(document.activeElement).toBe(container.querySelector('.article[contenteditable]'))
    act(() => buttonByText('完成编辑').click())
    expect(container.querySelector('.editor-tools')).toBeNull()
    expect(container.querySelector('.article[contenteditable]')).toBeNull()
  })

  it('Ctrl/Cmd+Enter 排版后，粘贴原稿也只读且可复制成稿', async () => {
    renderApp()
    const markdown = '# 一篇中文样稿\n\n第一段正文。'
    typeSource(markdown)
    expect(queryText('.status-chip')).toContain('源稿就绪')
    await typesetWithShortcut()
    expect(queryText('.status-chip')).toContain('已排版')
    expect(container.querySelector<HTMLTextAreaElement>('#source-markdown')?.readOnly).toBe(true)
    expect(sourceDraft()).toBe(markdown)
    expect(queryText('.article')).toBe('第一段正文。')
    expect(buttonByText('复制正文').disabled).toBe(false)
  })

  it.each(['# 只有标题', '# 只有标题\n\n[](https://example.test)'])('没有可见正文时禁用正文复制 (%s)', async (markdown) => {
    renderApp()
    typeSource(markdown)
    await typesetWithShortcut()
    expect(buttonByText('复制标题').disabled).toBe(false)
    expect(buttonByText('复制正文').disabled).toBe(true)
    expect(queryText('#copy-block-reason')).toContain('没有可复制的正文')
    act(() => buttonByText('编辑正文').click())
    expect(titleField().value).toBe('只有标题')
    expect(container.querySelector('.wechat-templates')).toBeNull()
  })

  it('正文只有分隔线时仍然允许复制富文本', async () => {
    renderApp()
    typeSource('# 只有标题\n\n---')
    await typesetWithShortcut()
    expect(container.querySelector('.article hr')).not.toBeNull()
    expect(buttonByText('复制正文').disabled).toBe(false)
  })

  it('jsdom 没有剪贴板时复制失败，展示手动复制文本域而不是假成功', async () => {
    renderApp()
    typeSource('# 一篇中文样稿\n\n第一段正文。')
    await typesetWithShortcut()

    await act(async () => {
      buttonByText('复制正文').click()
      await Promise.resolve()
    })

    expect(container.querySelector('.manual-copy__title')?.textContent).toContain('手动复制')
    const manual = container.querySelector<HTMLTextAreaElement>('.manual-copy__textarea')
    expect(manual?.value).toContain('第一段正文')
    expect(container.querySelector('.copy-status')?.textContent).toBe('')
    expect(container.textContent).toContain('浏览器没有完成自动复制')
  })

  it.each([
    { label: '标题', other: '正文', draft: '# 震惊！周末活动\n\n欢迎报名。', risk: '标题可能夸张或误导', copied: '震惊！周末活动' },
    { label: '正文', other: '标题', draft: '# 周末活动\n\n欢迎报名。\n\n转发后领取资料。', risk: '正文第 2 个文字块', copied: '转发后领取资料。' },
  ])('仅对预检命中的$label逐次确认，取消不触发复制或手动兜底', async ({ label, other, draft, risk, copied }) => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockImplementation(async ({ plainText }) => {
      await Promise.resolve()
      return { ok: false, reason: '测试拒绝剪贴板权限', manualText: plainText }
    })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(false)
    renderApp()
    typeSource(draft)
    await typesetWithShortcut()
    expect(queryText('.publish-review__status')).toBe('发现 1 项疑似风险')
    expect(queryText('.publish-review__findings')).toContain(risk)
    copy.mockResolvedValueOnce({ ok: true, mode: 'rich-text' })
    act(() => buttonByText(`复制${other}`).click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledOnce()
    copy.mockClear()

    const action = () => act(() => buttonByText(`复制${label}`).click())
    action()
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(`仍要复制${label}吗？`))
    expect(copy).not.toHaveBeenCalled()
    expect(container.querySelector('.manual-copy')).toBeNull()
    action()
    await flush()
    expect(copy).toHaveBeenCalledTimes(1)
    expect(copy.mock.calls[0]?.[0].plainText).toContain(copied)
    expect(queryText('.manual-copy__title')).toContain(`手动复制${label}`)
    act(() => buttonByText('关闭手动复制').click())
    action()
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(copy).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.manual-copy')).toBeNull()
  })

  it('百家号的明文网址仍在正文时，未打开兼容清单也只确认正文', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(false)
    renderApp()
    typeSource('# 活动报道\n\n媒体来源：<https://example.test/story>')
    await typesetWithShortcut()
    act(() => document.getElementById('platform-tab-baijiahao')?.click())
    expect(queryText('.compat__message')).toContain('网址仍在正文')
    expect(queryText('.publish-review__status')).toBe('1 项兼容性提示')
    act(() => buttonByText('复制标题').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledWith(expect.objectContaining({ plainText: '活动报道' }))
    copy.mockClear()

    const action = () => act(() => buttonByText('复制正文').click())
    action()
    expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/百家号兼容性提示.*网址仍在正文/su))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('仍要复制正文吗？'))
    expect(copy).not.toHaveBeenCalled()
    expect(container.querySelector('.manual-copy')).toBeNull()
    action()
    await flush()
    expect(copy).toHaveBeenCalledOnce()
    expect(copy.mock.calls[0]?.[0].plainText).toContain('https://example.test/story')
    action()
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(copy).toHaveBeenCalledOnce()
  })

  it('删掉百家号的明文网址后，复制正文不再被源稿兼容提示打断', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 活动报道\n\n媒体来源：<https://example.test/story>\n\n参考社区周报。')
    await typesetWithShortcut()
    act(() => document.getElementById('platform-tab-baijiahao')?.click())
    act(() => buttonByText('编辑正文').click())
    const paragraph = container.querySelector('.article[contenteditable] p')
    if (!paragraph) throw new Error('找不到网址所在段落')
    act(() => {
      paragraph.textContent = '媒体来源：社区简报。'
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(queryText('.compat__message')).toContain('已取消外链的点击功能')
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledOnce()
    expect(copy.mock.calls[0]?.[0].plainText).toContain('社区周报')
  })

  it('百家号正文丢失外链地址时确认，删除链接文字后不误报另一段相同文字', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 活动报道\n\n参考[**完整报告**](https://example.test/story)。\n\n完整报告已经归档。')
    await typesetWithShortcut()
    act(() => document.getElementById('platform-tab-baijiahao')?.click())
    expect(queryText('.publish-review__status')).toBe('1 项兼容性提示')
    act(() => buttonByText('复制标题').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    copy.mockClear()
    act(() => buttonByText('复制正文').click())
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('只保留链接文字'))
    expect(copy).not.toHaveBeenCalled()
    confirm.mockClear()
    act(() => buttonByText('编辑正文').click())
    const paragraph = container.querySelector('.article[contenteditable] p')
    if (!paragraph) throw new Error('找不到链接所在段落')
    act(() => {
      paragraph.textContent = '参考档案。'
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy.mock.calls[0]?.[0].plainText).toContain('完整报告已经归档')
  })

  it('搜狐号外链只列为一条疑似发布风险，正文复制仍只提示一次', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 活动报道\n\n媒体来源：<https://example.test/story>')
    await typesetWithShortcut()
    act(() => document.getElementById('platform-tab-sohu')?.click())
    expect(queryText('.publish-review__finding-title')).toContain('搜狐号：正文或标题含站外网址')
    expect(container.querySelectorAll('.publish-review__findings li')).toHaveLength(1)
    expect(container.querySelector('.compat__list')).toBeNull()
    expect(queryText('.publish-review__status')).toBe('发现 1 项疑似风险')
    act(() => buttonByText('复制正文').click())
    expect(confirm).toHaveBeenCalledOnce()
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('1 项疑似风险'))
    expect(confirm).not.toHaveBeenCalledWith(expect.stringContaining('兼容性提示'))
    expect(copy).not.toHaveBeenCalled()
  })

  it('同一正文片段命中多条发布规则时只计一次，不合并其他位置的风险', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 活动报道\n\n微信号：public123\n\n这个方法保证盈利。')
    await typesetWithShortcut()
    act(() => document.getElementById('platform-tab-sohu')?.click())
    expect(queryText('.publish-review__status')).toBe('发现 3 项疑似风险')
    act(() => buttonByText('复制正文').click())
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('2 项疑似风险'))
  })

  it('未配对图有补插位置和操作提示，只在复制正文时确认', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    renderApp()
    typeSource('# 活动报道\n\n第一段。\n\n![待配对图](./待配对.png)')
    await typesetWithShortcut()
    expect(container.querySelector('.article img')).toBeNull()
    expect(queryText('.article')).toContain('［图片补插位：待配对图')
    const locate = container.querySelector('.compat__item button[aria-label^="定位"]')
    expect(locate?.getAttribute('aria-label')).toContain('没有与本地文件配对')
    expect(queryText('.compat__action')).toContain('于标记处手动插入图片')
    act(() => buttonByText('复制标题').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledOnce()
    act(() => buttonByText('复制正文').click())
    expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/没有与本地文件配对.*于标记处手动插入图片.*兼容性清单.*仍要复制正文吗/su))
    expect(copy).toHaveBeenCalledOnce()
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(copy).toHaveBeenCalledTimes(2)
  })

  it('表格中的未配对图只在富文本含补插标记时也需要确认', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    renderApp()
    typeSource('# 活动报道\n\n| 实物照片 |\n| --- |\n| ![待配对图](./a&b.png) |')
    await typesetWithShortcut()
    act(() => document.getElementById('platform-tab-zhihu')?.click())
    expect(queryText('.article td')).toContain('［图片补插位：待配对图')
    act(() => buttonByText('复制正文').click())
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('于标记处手动插入图片'))
    expect(copy).not.toHaveBeenCalled()
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(copy.mock.calls[0]?.[0].html).toContain('［图片补插位：待配对图')
    expect(copy.mock.calls[0]?.[0].plainText).not.toContain('［图片补插位：')
  })

  it('图片预览失败和发布预检风险合并为一次确认，取消时不访问剪贴板', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 活动通知\n\n转发后领取资料。\n\n![媒体图](https://example.test/photo.png)')
    await typesetWithShortcut()
    act(() => {
      container.querySelector('.article img')?.dispatchEvent(new Event('error'))
    })
    expect(container.querySelector('.compat__item button[aria-label^="定位"]')?.getAttribute('aria-label')).toContain('预览图片「媒体图」加载失败')
    act(() => buttonByText('复制标题').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledOnce()
    copy.mockClear()
    act(() => buttonByText('复制正文').click())
    expect(confirm).toHaveBeenCalledOnce()
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('预览图片「媒体图」加载失败'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('原位置手动补插'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('可能不符合微信公众号的发布规则'))
    expect(copy).not.toHaveBeenCalled()
  })

  it('已输出的图片只有潜在后台差异时，保留提示但正文直接复制', async () => {
    const actualTypeset = corePorts.typeset.bind(corePorts)
    vi.spyOn(corePorts, 'typeset').mockImplementationOnce((...args) => {
      const report = actualTypeset(...args)
      return { ...report, results: report.results.map((entry) => {
        if (entry.platform !== 'wechat' || !entry.outcome.ok) return entry
        const { document } = entry.outcome
        // Simulate an advisory about external paste behavior without modifying the rendered image.
        const advisory = {
          id: 'image-target-advisory', kind: 'image', severity: 'blocker',
          message: '图片已输出，目标编辑器可能不保留。', action: '粘贴后核对图片。', excerpt: '媒体图',
        } as const
        return { ...entry, outcome: { ...entry.outcome, document: { ...document, warnings: [...document.warnings, advisory] } } }
      }) }
    })
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 活动报道\n\n![媒体图](https://example.test/photo.png)')
    await typesetWithShortcut()
    expect(queryText('.compat__message')).toContain('目标编辑器可能不保留')
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy.mock.calls[0]?.[0].html).toContain('<img')
  })

  it('重排失败时明确把仍可复制的风险结果标为上次成稿', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 周末活动\n\n转发后领取资料。')
    await typesetWithShortcut()
    vi.spyOn(corePorts, 'typeset').mockImplementationOnce(() => { throw new Error('渲染中断') })
    await typesetWithShortcut()
    expect(queryText('.publish-review__status')).toBe('重排失败 · 上次成稿：发现 1 项疑似风险')
    expect(queryText('.publish-review__findings')).toContain('转发后领取资料。')
    expect(buttonByText('复制正文').disabled).toBe(false)
    act(() => buttonByText('复制正文').click())
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('可能不符合微信公众号的发布规则'))
  })

  it.each(['标题', '正文'] as const)('复制%s时预检未完成也先提醒，取消不访问剪贴板', async (label) => {
    const copy = vi.spyOn(corePorts, 'copyRichText')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 周末活动\n\n欢迎报名。')
    await typesetWithShortcut()
    vi.spyOn(document, 'createElement').mockImplementationOnce(() => { throw new Error('无法检查正文') })
    act(() => buttonByText(`复制${label}`).click())
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('未能完成微信公众号发布预检'))
    expect(copy).not.toHaveBeenCalled()
  })

  it('右侧改稿实时重新检查，不影响其它平台的检查和复制', async () => {
    await editArticle()
    const paragraph = container.querySelector<HTMLElement>('.article p')
    if (!paragraph) throw new Error('找不到正文段落')
    const change = (value: string) => act(() => {
      paragraph.textContent = value
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(queryText('.publish-review__status')).toBe('本地未发现疑似风险')
    change('这个产品保证盈利。')
    expect(queryText('.publish-review__findings')).toContain('这个产品保证盈利。')
    change('已经核对风险。')
    expect(queryText('.publish-review__status')).toBe('本地未发现疑似风险')
    expect(container.querySelector('.publish-review__findings')).toBeNull()
    act(() => container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]?.click())
    expect(queryText('.publish-review__status')).toBe('本地未发现疑似风险')
    expect(buttonByText('复制正文').disabled).toBe(false)
  })

  async function editArticle() {
    renderApp()
    typeSource('# 标题\n\n原正文。')
    await typesetWithShortcut()
    act(() => buttonByText('编辑正文').click())
    const paragraph = container.querySelector<HTMLElement>('.article p')
    if (!paragraph) throw new Error('找不到正文段落')
    act(() => {
      paragraph.textContent = '已修改的正文。'
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  function sourceDraft() {
    return container.querySelector<HTMLTextAreaElement>('#source-markdown')?.value
  }

  it('导入后编辑两个平台，切换与重排均不会改原稿或互相覆盖', async () => {
    renderApp()
    const markdown = '# 标题\n\n原正文。'
    await importDraft(markdown, '样稿.txt')
    expect(container.querySelector<HTMLTextAreaElement>('#source-markdown')?.readOnly).toBe(true)
    await typesetWithShortcut()
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    act(() => buttonByText('编辑正文').click())
    act(() => setValue(titleField(), '公众号新标题'))
    changeBodyParagraph('公众号改过的正文。')
    expect(container.textContent).not.toContain('同步到源稿')
    act(() => tabs[1]?.click())
    expect(queryText('.article-title')).toBe('标题')
    expect(queryText('.article')).toBe('原正文。')
    expect(buttonByText('复制正文').disabled).toBe(false)
    act(() => buttonByText('编辑正文').click())
    act(() => setValue(titleField(), '头条号新标题'))
    changeBodyParagraph('头条号改过的正文。')
    await typesetWithShortcut()
    expect(queryText('.article-title')).toBe('头条号新标题')
    expect(queryText('.article')).toBe('头条号改过的正文。')
    act(() => tabs[0]?.click())
    expect(queryText('.article-title')).toBe('公众号新标题')
    expect(queryText('.article')).toBe('公众号改过的正文。')
    expect(sourceDraft()).toBe(markdown)
    act(() => buttonByText('撤销右侧改动').click())
    expect(queryText('.article-title')).toBe('标题')
    expect(queryText('.article')).toBe('原正文。')
    act(() => tabs[1]?.click())
    expect(queryText('.article-title')).toBe('头条号新标题')
    expect(queryText('.article')).toBe('头条号改过的正文。')
  })

  async function enableDeepSeek() {
    vi.stubGlobal('isSecureContext', true)
    const modal = vi.fn(function (this: HTMLDialogElement) { this.open = true })
    const close = vi.fn(function (this: HTMLDialogElement) { this.open = false })
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { value: modal, configurable: true }, close: { value: close, configurable: true },
    })
    const reply = (issues: unknown[]) => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ issues }) } }] }))
    const fetchAi = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reply([]))
      .mockImplementation(() => Promise.resolve(reply([{ block: 0, quote: '自已', problem: '错别字', suggestion: '自己' }])))
    vi.stubGlobal('fetch', fetchAi)
    act(() => buttonByText('校对工具').click())
    expect(fetchAi).not.toHaveBeenCalled()
    act(() => buttonByText('配置 DeepSeek').click())
    expect(fetchAi).not.toHaveBeenCalled()
    const key = container.querySelector<HTMLInputElement>('#deepseek-key')
    if (!key) throw new Error('找不到 API Key 字段')
    act(() => setValue(key, 'test-only'))
    expect(buttonByText('启用 DeepSeek').disabled).toBe(true)
    act(() => buttonByText('测试连接').click())
    await flush()
    expect(queryText('.ai-settings__status')).toContain('连接成功')
    expect(buttonByText('启用 DeepSeek').disabled).toBe(true)
    act(() => container.querySelector<HTMLInputElement>('.ai-settings__consent input')?.click())
    act(() => buttonByText('启用 DeepSeek').click())
    expect(modal).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    return fetchAi
  }

  it('编辑中的标题可参与两项检查、定位及复制', async () => {
    await editArticle()
    const fetchAi = await enableDeepSeek()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    act(() => setValue(titleField(), '  自已保证盈利  '))
    expect(queryText('.publish-review__findings')).toContain('保证盈利')
    act(() => buttonByText('一键检测').click())
    expect(queryText('.publish-review__status')).toContain('重新检测')
    act(() => container.querySelector<HTMLButtonElement>('.publish-review__findings button')?.click())
    const title = titleField()
    expect(title.value.slice(title.selectionStart ?? 0, title.selectionEnd ?? 0)).toBe('保证盈利')
    act(() => buttonByText('校对工具').click())
    expect(fetchAi).toHaveBeenCalledOnce()
    act(() => buttonByText('运行 AI 检查').click())
    await flush()
    expect(fetchAi).toHaveBeenCalledTimes(2)
    expect(queryText('.content-check__list')).toContain('自已')
    act(() => container.querySelector<HTMLButtonElement>('.content-check__list button[aria-label^="定位标题"]')?.click())
    expect(title.value.slice(title.selectionStart ?? 0, title.selectionEnd ?? 0)).toBe('自已')
    act(() => buttonByText('复制标题').click())
    await flush()
    expect(confirm).toHaveBeenCalledOnce()
    expect(copy.mock.calls[0]?.[0].plainText).toBe('自已保证盈利')
    act(() => setValue(title, ''))
    await flush()
    expect(buttonByText('复制标题').disabled).toBe(true)
    expect(queryText('.content-check__list')).toContain('标题已清空，无法定位')
    expect(fetchAi).toHaveBeenCalledTimes(2)
  })

  it('标题校对结果在普通预览和编辑框之间可以继续定位', async () => {
    renderApp()
    typeSource('# 自已来检查\n\n正常正文。')
    await typesetWithShortcut()
    const locateTitle = () => {
      const button = container.querySelector<HTMLButtonElement>('.content-check__list button[aria-label^="定位标题"]')
      if (!button) throw new Error('找不到校对标题结果')
      act(() => button.click())
    }
    const fetchAi = await enableDeepSeek()
    act(() => buttonByText('校对工具').click())
    act(() => buttonByText('运行 AI 检查').click())
    await flush()
    act(() => buttonByText('编辑正文').click())
    locateTitle()
    expect(titleField().value.slice(titleField().selectionStart ?? 0, titleField().selectionEnd ?? 0)).toBe('自已')
    act(() => buttonByText('查看全部').click())
    await flush()
    expect(fetchAi).toHaveBeenCalledTimes(2)
    act(() => buttonByText('完成编辑').click())
    locateTitle()
    expect(container.querySelector('.content-check__notice')).toBeNull()
  })

  it('标题选区在进出专注编辑时保持不变', async () => {
    renderApp()
    typeSource('# 标题选区\n\n正常正文。')
    await typesetWithShortcut()
    act(() => buttonByText('编辑正文').click())
    const title = titleField()
    act(() => {
      title.focus()
      title.setSelectionRange(0, 2)
      buttonByText('专注编辑').click()
    })
    expect(document.activeElement).toBe(title)
    expect(title.selectionEnd).toBe(2)
    act(() => { title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(buttonByText('专注编辑')).toBeTruthy()
    expect(document.activeElement).toBe(title)
    expect(title.selectionEnd).toBe(2)
  })

  it('编辑后的正文进入复制失败的手动兜底', async () => {
    await editArticle()
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(container.querySelector<HTMLTextAreaElement>('.manual-copy__textarea')?.value).toBe('已修改的正文。')
  })

  it('相同基线重排不确认，保留平台文字和样式', async () => {
    await editArticle()
    const paragraph = container.querySelector<HTMLElement>('.article p')
    if (!paragraph) throw new Error('找不到正文段落')
    act(() => {
      paragraph.innerHTML = '<span style="background-color: yellow">已修改的正文。</span>'
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirm = vi.spyOn(window, 'confirm')
    await typesetWithShortcut()
    expect(confirm).not.toHaveBeenCalled()
    expect(queryText('.article')).toBe('已修改的正文。')
    expect(container.querySelector('.article span[style]')).not.toBeNull()
    expect(sourceDraft()).toBe('# 标题\n\n原正文。')
  })

  it('草稿箱不可用时，失败或取消导入不改旧稿；备份提示后确认才替换', async () => {
    await editArticle()
    act(() => setValue(titleField(), '上一稿平台标题'))
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    await importDraft('   ', '空稿.md')
    expect(queryText('.import-notice')).toContain('没有可排版的文字')
    expect(confirm).not.toHaveBeenCalled()
    await importDraft('# 新标题\n\n新版本。')
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('本机草稿箱不可用'))
    expect(titleField().value).toBe('上一稿平台标题')
    expect(queryText('.article')).toBe('已修改的正文。')
    expect(sourceDraft()).toBe('# 标题\n\n原正文。')
    await importDraft('# 新标题\n\n新版本。')
    expect(queryText('.status-chip')).toContain('源稿就绪')
    expect(container.querySelector('.article')).toBeNull()
    expect(buttonByText('复制正文').disabled).toBe(true)
    await typesetWithShortcut()
    expect(queryText('.article-title')).toBe('新标题')
    expect(queryText('.article')).toBe('新版本。')
  })

  function templateChoice(name: string) {
    const button = container.querySelector<HTMLButtonElement>(`.wechat-templates__name[aria-label="${name}"]`)
    if (!button) throw new Error(`找不到模板：${name}`)
    return button
  }

  function applyTemplateChoice(name: string) {
    act(() => templateChoice(name).click())
    const apply = container.querySelector<HTMLButtonElement>('.template-trial__actions .btn--primary')
    if (!apply) throw new Error(`没有生成可应用的试排稿：${name}`)
    act(() => apply.click())
  }

  function changeBodyParagraph(text: string) {
    const paragraph = container.querySelector<HTMLElement>('.article p')
    if (!paragraph) throw new Error('找不到正文段落')
    act(() => {
      paragraph.textContent = text
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('用当前稿试排，取消时不替换已应用的模板或正文', async () => {
    renderApp()
    typeSource('# 当前稿标题\n\n## 有辨识度的小节\n\n当前稿正文。')
    await typesetWithShortcut()
    const original = container.querySelector('#platform-article h2')?.getAttribute('style')
    act(() => templateChoice('清爽留白').click())
    expect(templateChoice('观点蓝调').getAttribute('aria-pressed')).toBe('true')
    const trial = container.querySelector('[data-template-trial-preview]')
    expect(trial?.textContent).toContain('当前稿正文。')
    expect(trial?.querySelector('h2[style]')?.getAttribute('style')).not.toBe(original)
    expect(container.querySelector('#platform-article h2')?.getAttribute('style')).toBe(original)
    act(() => buttonByText('取消试排').click())
    expect(container.querySelector('[data-template-trial-preview]')).toBeNull()
    expect(container.querySelector('#platform-article h2')?.getAttribute('style')).toBe(original)
  })

  it.each([0, 1])('换版只更新当前平台（标签 %s），标题改动不覆盖其他平台', async (index) => {
    renderApp()
    const markdown = '---\ntitle: 城市手记\n---\n\n原文。\n\n## 路线\n\n沿河向北。'
    typeSource(markdown)
    await typesetWithShortcut()
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    act(() => tabs[index]?.click())
    const timestamp = queryText('.status-chip')
    const classic = container.querySelector('.article h2')?.getAttribute('style')
    const render = vi.spyOn(corePorts, 'typeset')
    try {
      applyTemplateChoice('清爽留白')
      expect(render).toHaveBeenCalledOnce()
      expect(render.mock.calls[0]?.[1]).toMatchObject({ id: index === 0 ? 'wechat' : 'toutiao' })
      expect(queryText('.status-chip')).toBe(timestamp)
      expect(container.querySelector('.article h2')?.getAttribute('style')).not.toBe(classic)
      expect(container.querySelector<HTMLTextAreaElement>('#source-markdown')?.value).toBe(markdown)
      act(() => buttonByText('编辑正文').click())
      expect(templateChoice('杂志长文').disabled).toBe(true)
      act(() => setValue(titleField(), '独立标题'))
      act(() => buttonByText('完成编辑').click())
      applyTemplateChoice('杂志长文')
      expect(templateChoice('杂志长文').getAttribute('aria-pressed')).toBe('true')
      expect(queryText('.article-title')).toBe('独立标题')
      act(() => tabs[1 - index]?.click())
      expect(templateChoice('观点蓝调').getAttribute('aria-pressed')).toBe('true')
      expect(queryText('.article-title')).toBe('城市手记')
      expect(buttonByText('复制正文').disabled).toBe(false)
      act(() => tabs[index]?.click())
      expect(templateChoice('杂志长文').getAttribute('aria-pressed')).toBe('true')
      await typesetWithShortcut()
      expect(templateChoice('杂志长文').getAttribute('aria-pressed')).toBe('true')
      applyTemplateChoice('观点蓝调')
      expect(container.querySelector('.article h2')?.getAttribute('style')).toBe(classic)
      expect(sourceDraft()).toBe(markdown)
    } finally {
      render.mockRestore()
    }
  })

  it.each(PLATFORM_IDS)(
    '在 %s 的专注编辑里直接换版，继续编辑并保留平台标题', async (platform) => {
      renderApp()
      const markdown = '# 原稿标题\n\n## 正文标题\n\n原正文。'
      typeSource(markdown)
      await typesetWithShortcut()
      act(() => document.getElementById(`platform-tab-${platform}`)?.click())
      act(() => buttonByText('专注编辑').click())
      const headingStyle = container.querySelector('.article h2')?.getAttribute('style')
      act(() => setValue(titleField(), '专属标题'))
      const render = vi.spyOn(corePorts, 'typeset')
      try {
        expect(templateChoice('杂志长文').disabled).toBe(false)
        applyTemplateChoice('杂志长文')
        expect(render).toHaveBeenCalledOnce()
        expect(render.mock.calls[0]?.[1]).toMatchObject({ id: platform })
        expect(container.querySelector('.article h2')?.getAttribute('style')).not.toBe(headingStyle)
        expect(container.querySelector('.article')?.getAttribute('contenteditable')).toBe('true')
        expect(titleField().value).toBe('专属标题')
        expect(sourceDraft()).toBe(markdown)
        act(() => buttonByText('退出专注').click())
        expect(templateChoice('杂志长文').getAttribute('aria-pressed')).toBe('true')
        act(() => buttonByText('完成编辑').click())
        expect(queryText('.article-title')).toBe('专属标题')
      } finally {
        render.mockRestore()
      }
    },
  )

  it('专注时保护输入法中的文字和已手改的正文', async () => {
    renderApp()
    typeSource('# 标题\n\n原文。')
    await typesetWithShortcut()
    act(() => buttonByText('专注编辑').click())
    const paragraph = container.querySelector('.article p')
    if (!paragraph) throw new Error('找不到正文段落')
    act(() => { paragraph.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
    expect(templateChoice('清爽留白').disabled).toBe(true)
    expect(queryText('.wechat-templates__notice')).toContain('结束正在输入')
    act(() => { paragraph.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
    expect(templateChoice('清爽留白').disabled).toBe(false)
    changeBodyParagraph('专注手改后的正文。')
    expect(templateChoice('清爽留白').disabled).toBe(false)
    expect(queryText('.wechat-templates__notice')).toContain('手动正文改动')
    expect(queryText('.article')).toBe('专注手改后的正文。')
  })

  it('有平台专属样式时允许试排换版，不丢弃正文', async () => {
    await editArticle()
    const article = container.querySelector<HTMLElement>('.article')
    const paragraph = article?.querySelector('p')
    if (!article || !paragraph) throw new Error('找不到正文')
    act(() => {
      paragraph.innerHTML = '<span style="background-color: yellow">已修改的正文。</span>'
      article.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const edited = article.innerHTML
    act(() => buttonByText('完成编辑').click())
    expect(templateChoice('清爽留白').disabled).toBe(false)
    expect(queryText('.wechat-templates__notice')).toContain('手动正文改动')
    expect(article.innerHTML).toBe(edited)
  })

  it('小标题的手动换行不会写回源稿；换版限制不会丢失手改内容', async () => {
    renderApp()
    const markdown = '# 标题\n\n## 甲 乙\n\n正文。'
    typeSource(markdown)
    await typesetWithShortcut()
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    act(() => tabs[1]?.click())
    act(() => buttonByText('编辑正文').click())
    const heading = container.querySelector('.article h2')
    if (!heading) throw new Error('找不到正文小标题')
    act(() => {
      heading.innerHTML = '甲<br>乙'
      heading.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(sourceDraft()).toBe(markdown)
    act(() => buttonByText('完成编辑').click())
    expect(templateChoice('清爽留白').disabled).toBe(false)
    expect(container.querySelector('.article h2')?.innerHTML).toBe('甲<br>乙')
    act(() => templateChoice('杂志长文').click())
    expect(queryText('.wechat-templates__notice[role="alert"]')).toContain('小标题')
    expect(container.querySelector('.article h2')?.innerHTML).toBe('甲<br>乙')
    act(() => buttonByText('撤销右侧改动').click())
    expect(container.querySelector('.article h2')?.textContent).toBe('甲 乙')
  })

  it('换版只重新核对公众号图片告警，不会抹掉其他平台的告警', async () => {
    renderApp()
    typeSource('# 标题\n\n![外链图](https://example.test/photo.png)')
    await typesetWithShortcut()
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    const failImage = () => act(() => {
      container.querySelector('.article img')?.dispatchEvent(new Event('error'))
    })
    failImage()
    expect(queryText('.compat__message')).toContain('加载失败')
    act(() => tabs[1]?.click())
    failImage()
    expect(queryText('.compat__message')).toContain('加载失败')
    act(() => tabs[0]?.click())
    applyTemplateChoice('暖纸手记')
    expect(queryText('.compat__message')).not.toContain('加载失败')
    act(() => tabs[1]?.click())
    expect(queryText('.compat__message')).toContain('加载失败')
  })

  it('重新生成的正文与当前编辑文字不一致时拒绝安装模板', async () => {
    renderApp()
    typeSource('# 标题\n\n原正文。')
    await typesetWithShortcut()
    const realTypeset = corePorts.typeset.bind(corePorts)
    const render = vi.spyOn(corePorts, 'typeset').mockImplementationOnce((request, platform) =>
      realTypeset({ ...request, markdown: '# 标题\n\n与成稿不同的文字。' }, platform))
    try {
      act(() => templateChoice('清爽留白').click())
      expect(queryText('.wechat-templates__notice')).toContain('会改变正文文字')
      expect(queryText('.article')).toBe('原正文。')
      expect(templateChoice('观点蓝调').getAttribute('aria-pressed')).toBe('true')
    } finally {
      render.mockRestore()
    }
  })

  it.each([false, true])('切版渲染失败保留旧成稿、复制能力和当前模板，允许重试（专注：%s）', async (focused) => {
    renderApp()
    typeSource('# 标题\n\n## 正文标题\n\n原文。')
    await typesetWithShortcut()
    if (focused) act(() => buttonByText('专注编辑').click())
    const before = container.querySelector('.article')?.innerHTML
    const render = vi.spyOn(corePorts, 'typeset').mockImplementationOnce(() => { throw new Error('渲染中断') })
    try {
      act(() => templateChoice('清爽留白').click())
      expect(queryText('.wechat-templates__notice')).toContain('当前成稿已保留')
      expect(container.querySelector('.article')?.innerHTML).toBe(before)
      expect(templateChoice('观点蓝调').getAttribute('aria-pressed')).toBe('true')
      expect(buttonByText('复制正文').disabled).toBe(false)
      applyTemplateChoice('清爽留白')
      expect(queryText('.wechat-templates__notice')).toBe('')
      expect(templateChoice('清爽留白').getAttribute('aria-pressed')).toBe('true')
    } finally {
      render.mockRestore()
    }
  })

  it('专注编辑直接开启同一个正文编辑器，退出时继续编辑', async () => {
    renderApp()
    typeSource('# 标题\n\n原正文。')
    await typesetWithShortcut()
    const source = container.querySelector('#source-markdown')
    const article = container.querySelector<HTMLElement>('.article')
    act(() => buttonByText('专注编辑').click())
    expect(document.activeElement).toBe(article)
    expect(article?.getAttribute('contenteditable')).toBe('true')
    const paragraph = article?.querySelector('p')
    if (!paragraph) throw new Error('找不到正文段落')
    act(() => {
      paragraph.textContent = '专注时修改。'
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
      buttonByText('退出专注').click()
    })
    expect(container.querySelector('.article[contenteditable]')).toBe(article)
    expect(document.activeElement).toBe(article)
    expect(container.querySelector('#source-markdown')).toBe(source)
    expect(sourceDraft()).toBe('# 标题\n\n原正文。')
    expect(queryText('.article')).toBe('专注时修改。')
    expect(container.textContent).not.toContain('同步到源稿')
  })

  it('完全撤销后重新排版不需要确认', async () => {
    await editArticle()
    const paragraph = container.querySelector<HTMLElement>('.article p')
    if (!paragraph) throw new Error('找不到正文段落')
    act(() => {
      paragraph.textContent = '原正文。'
      paragraph.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirm = vi.spyOn(window, 'confirm')
    try {
      await typesetWithShortcut()
      expect(confirm).not.toHaveBeenCalled()
    } finally {
      confirm.mockRestore()
    }
  })

  it('切换平台不改动源稿内容，失败平台标签带文字标记', async () => {
    renderApp()
    typeSource('# 一篇中文样稿\n\n第一段正文。')
    await typesetWithShortcut()

    const sourceBefore = container.querySelector<HTMLTextAreaElement>('#source-markdown')?.value
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    act(() => {
      tabs[4]?.click()
    })
    expect(container.querySelector<HTMLTextAreaElement>('#source-markdown')?.value).toBe(
      sourceBefore,
    )
    expect(tabs[4]?.getAttribute('aria-selected')).toBe('true')
    expect(container.textContent).toContain('知乎')
  })

  it('预览图片加载失败时列出位置、原地址和补插方法，重新排版后不继承旧失败', async () => {
    renderApp()
    const url = 'https://example.test/missing.png'
    typeSource(`# 图文样稿\n\n第一段正文。\n\n![图示](${url})`)
    await typesetWithShortcut()
    const image = container.querySelector<HTMLImageElement>('.article img')
    expect(image).not.toBeNull()
    act(() => {
      image?.dispatchEvent(new Event('error'))
      image?.dispatchEvent(new Event('error'))
    })
    const messages = container.querySelectorAll('.compat__message')
    expect(messages).toHaveLength(1)
    expect(messages[0]?.textContent).toContain('第 1 张预览图片')
    expect(queryText('.compat__excerpt')).toContain(url)
    expect(queryText('.compat__action')).toContain('原位置手动补插')

    const toggle = buttonByText('发布前总览')
    const details = document.getElementById(toggle.getAttribute('popovertarget') ?? '')
    expect(details?.getAttribute('popover')).toBe('auto')
    expect(details?.querySelectorAll('.compat__message')).toHaveLength(1)
    expect(queryText('.publish-review__status')).toBe('1 项需处理')

    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await importDraft('# 新稿\n\n不含图片的正文。')
    await typesetWithShortcut()
    expect(container.querySelector('.compat__list')).toBeNull()
  })

  it('图片位置改变时兼容性提示随之更新；删除坏图后复制不再要求确认', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 图文样稿\n\n第一段正文。\n\n![好图](https://example.test/good.png)\n\n![坏图](https://example.test/missing.png)')
    await typesetWithShortcut()
    const images = container.querySelectorAll<HTMLImageElement>('.article img')
    act(() => { images[1]?.dispatchEvent(new Event('error')) })
    expect(queryText('.compat__message')).toContain('第 2 张预览图片「坏图」')
    act(() => buttonByText('编辑正文').click())
    const editor = container.querySelector('.article[contenteditable]')
    if (!editor) throw new Error('找不到成稿编辑器')
    const removeFirstImage = () => act(() => {
      const image = editor.querySelector('img')
      if (!image) throw new Error('找不到要删除的图片')
      ;(image.closest('figure, p') ?? image).remove()
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    removeFirstImage()
    expect(queryText('.compat__message')).toContain('第 1 张预览图片「坏图」')
    removeFirstImage()
    expect(container.querySelector('.compat__list')).toBeNull()
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledOnce()
    expect(copy.mock.calls[0]?.[0].html).not.toContain('<img')
  })

  it.each([
    { label: '标题', body: '| 项目 | 数量 |\n| --- | --- |\n| 苹果 | 两个 |', warning: '表格样式不再保留', copied: '图文样稿' },
    { label: '正文', body: '##### 小标题\n\n可复制的正文。', warning: '已转为加粗小标题', copied: '小标题' },
  ])('头条号仅有样式降级时直接复制$label，但保留兼容详情', async ({ label, body, warning, copied }) => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource(`# 图文样稿\n\n${body}`)
    await typesetWithShortcut()
    act(() => document.getElementById('platform-tab-toutiao')?.click())
    expect(queryText('.compat__message')).toContain(warning)
    act(() => buttonByText(`复制${label}`).click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledOnce()
    expect(copy.mock.calls[0]?.[0].plainText).toContain(copied)
    expect(queryText('.publish-review__status')).toMatch(/请核对|兼容性提示/u)
  })

  it('无警告的成稿不占用提示空间，可直接复制正文', async () => {
    const copy = vi.spyOn(corePorts, 'copyRichText').mockResolvedValue({ ok: true, mode: 'rich-text' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp()
    typeSource('# 一篇中文样稿\n\n第一段正文。')
    await typesetWithShortcut()

    expect(container.querySelector('.compat__list')).toBeNull()
    expect(container.querySelector('.preview-banner')).toBeNull()
    expect(queryText('.status-chip')).toContain('已排版')
    expect(queryText('.article')).toBe('第一段正文。')
    expect(buttonByText('复制正文').disabled).toBe(false)
    act(() => buttonByText('复制正文').click())
    await flush()
    expect(confirm).not.toHaveBeenCalled()
    expect(copy).toHaveBeenCalledOnce()
  })

  it('开启实时联动后，目标平台与可无损映射的来源平台均可切换模板，手动脱离后仍可换版', async () => {
    const showModalDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
    const closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      writable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute('open', '')
      },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      writable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute('open')
      },
    })

    try {
      renderApp()
      typeSource('# 原稿标题\n\n## 章节标题\n\n第一段正文。')
      await typesetWithShortcut()

      // 在知乎改标题与正文后开启实时联动到搜狐号和百家号
      act(() => document.getElementById('platform-tab-zhihu')?.click())
      act(() => buttonByText('编辑正文').click())
      act(() => setValue(titleField(), '联动后的标题'))
      const zhihuEditor = container.querySelector('.article[contenteditable]')
      if (!zhihuEditor) throw new Error('找不到知乎成稿编辑器')
      act(() => {
        const firstParagraph = zhihuEditor.querySelector('p')
        if (!firstParagraph) throw new Error('找不到知乎正文段落')
        firstParagraph.textContent = '知乎联动编辑后的正文。'
        zhihuEditor.dispatchEvent(new Event('input', { bubbles: true }))
      })

      act(() => buttonByText('实时联动').click())
      const dialog = container.querySelector('dialog.live-link-dialog')
      if (!dialog) throw new Error('找不到实时联动弹窗')
      const chooseTarget = (label: string) => {
        const option = Array.from(dialog.querySelectorAll('label')).find((node) => node.textContent?.includes(label))
        const checkbox = option?.querySelector<HTMLInputElement>('input[type="checkbox"]')
        if (!checkbox) throw new Error(`找不到联动目标：${label}`)
        act(() => checkbox.click())
      }
      chooseTarget('搜狐号')
      chooseTarget('百家号')
      act(() => buttonByText('开始联动').click())
      expect(buttonByText('联动中 · 2 个平台')).toBeTruthy()

      // 切到搜狐号（联动目标）并在常规视图切换为「水墨国风」
      act(() => document.getElementById('platform-tab-sohu')?.click())
      expect(queryText('.article-title')).toBe('联动后的标题')
      expect(queryText('.article')).toContain('知乎联动编辑后的正文。')
      expect(templateChoice('水墨国风').disabled).toBe(false)
      applyTemplateChoice('水墨国风')
      expect(templateChoice('水墨国风').getAttribute('aria-pressed')).toBe('true')
      expect(container.querySelector('.article section')?.getAttribute('style')).toContain('#1d2624')
      expect(queryText('.article')).toContain('知乎联动编辑后的正文。')
      expect(queryText('.article-title')).toBe('联动后的标题')
      expect(buttonByText('跟随知乎')).toBeTruthy()

      // 在专注编辑模式下对联动目标继续换版为「暖纸手记」
      act(() => buttonByText('专注编辑').click())
      expect(templateChoice('暖纸手记').disabled).toBe(false)
      applyTemplateChoice('暖纸手记')
      expect(templateChoice('暖纸手记').getAttribute('aria-pressed')).toBe('true')
      expect(container.querySelector('.article section')?.getAttribute('style')).toContain('#fdfaf4')
      expect(titleField().value).toBe('联动后的标题')
      act(() => buttonByText('退出专注').click())

      // 回到来源平台知乎，可无损映射时也能换版为「极简黑白」，且后续编辑继续沿用搜狐号「暖纸手记」
      act(() => document.getElementById('platform-tab-zhihu')?.click())
      expect(templateChoice('极简黑白').disabled).toBe(false)
      applyTemplateChoice('极简黑白')
      expect(templateChoice('极简黑白').getAttribute('aria-pressed')).toBe('true')
      expect(container.querySelector('.article section')?.getAttribute('style')).toContain('#141414')

      act(() => buttonByText('编辑正文').click())
      const nextZhihuEditor = container.querySelector('.article[contenteditable]')
      if (!nextZhihuEditor) throw new Error('换版后找不到知乎成稿编辑器')
      act(() => {
        const firstParagraph = nextZhihuEditor.querySelector('p')
        if (!firstParagraph) throw new Error('换版后找不到知乎正文段落')
        firstParagraph.textContent = '知乎换版后继续同步的正文。'
        nextZhihuEditor.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => document.getElementById('platform-tab-sohu')?.click())
      expect(queryText('.article')).toContain('知乎换版后继续同步的正文。')
      expect(container.querySelector('.article section')?.getAttribute('style')).toContain('#fdfaf4')

      // Markdown 对联动目标可以省略字体字号，但来源换版应保留当前成稿。
      act(() => document.getElementById('platform-tab-zhihu')?.click())
      act(() => buttonByText('专注编辑').click())
      const styledParagraph = container.querySelector('.article[contenteditable] p')
      if (!styledParagraph) throw new Error('找不到知乎正文段落')
      act(() => {
        styledParagraph.innerHTML = '<span style="font-size:26px">知乎换版后继续同步的正文。</span>'
        styledParagraph.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => buttonByText('退出专注').click())
      act(() => buttonByText('完成编辑').click())
      act(() => templateChoice('技术专栏').click())
      expect(container.querySelector('.template-trial')).not.toBeNull()
      expect(queryText('.template-trial__warning')).toContain('手动正文改动')
      expect(templateChoice('极简黑白').getAttribute('aria-pressed')).toBe('true')
      act(() => {
        const apply = container.querySelector<HTMLButtonElement>('.template-trial__actions .btn--primary')
        if (!apply) throw new Error('找不到应用试排按钮')
        apply.click()
      })
      expect(templateChoice('技术专栏').getAttribute('aria-pressed')).toBe('true')
      expect(queryText('.article')).toContain('知乎换版后继续同步的正文。')
      act(() => document.getElementById('platform-tab-sohu')?.click())

      // 停止联动后，目标平台仍可继续换版
      act(() => buttonByText('跟随知乎').click())
      act(() => buttonByText('停止联动').click())
      expect(templateChoice('森系轻读').disabled).toBe(false)
      applyTemplateChoice('森系轻读')
      expect(templateChoice('森系轻读').getAttribute('aria-pressed')).toBe('true')
      expect(container.querySelector('.article section')?.getAttribute('style')).toContain('#1d2b24')

      // 手动编辑搜狐号正文后，换版重新受保护
      act(() => buttonByText('编辑正文').click())
      const sohuEditor = container.querySelector('.article[contenteditable]')
      if (!sohuEditor) throw new Error('找不到搜狐号成稿编辑器')
      act(() => {
        const firstParagraph = sohuEditor.querySelector('p')
        if (!firstParagraph) throw new Error('找不到搜狐号正文段落')
        firstParagraph.textContent = '搜狐号手动改过的正文。'
        sohuEditor.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => buttonByText('完成编辑').click())
      expect(templateChoice('操作手册').disabled).toBe(false)
      expect(queryText('.wechat-templates__notice')).toContain('手动正文改动')
    } finally {
      if (showModalDescriptor) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModalDescriptor)
      else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal
      if (closeDescriptor) Object.defineProperty(HTMLDialogElement.prototype, 'close', closeDescriptor)
      else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close
    }
  })
})

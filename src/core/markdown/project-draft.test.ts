import { describe, expect, it } from 'vitest'
import { createAssetRegistry } from '@/core/images/assets'
import { typeset } from '@/core/pipeline/typeset'
import { PLATFORMS } from '@/platforms/registry'
import type { PlatformId } from '@/core/types'
import {
  FORMAT_DRAFT_PROJECTION,
  UNSAFE_DRAFT_PROJECTION,
  projectDraftBody,
} from './project-draft'

const linkMarkdown = '# 原标题\n\n第一段。\n\n参考[原资料][ref]。\n\n**重点**保留。\n\n[ref]: https://www.gov.cn/'
const tableMarkdown = '# 原标题\n\n| 栏一 | 栏二 |\n| --- | --- |\n| 甲 | 乙 |'

function render(platform: PlatformId, markdown: string, bodyOnly = false): string {
  const definition = PLATFORMS.find(({ id }) => id === platform)
  if (!definition) throw new Error(`Unknown platform: ${platform}`)
  const report = typeset(
    { markdown, bodyOnly, titleOverride: null, assets: createAssetRegistry({}) },
    { platforms: [definition] },
  )
  const outcome = report.results[0]?.outcome
  if (!outcome?.ok) throw new Error(report.parseError ?? 'Render failed')
  return outcome.document.html
}

describe('表格联动', () => {
  it.each(['a|b', 'a\\|b', 'a\\\\|b', 'a\\\\\\|b', '甲`\\|乙'])('保留单元格里的行内代码 %s', (code) => {
    const markdown = '# 表格边界复测\n\n| 代码 | 备注 |\n| --- | --- |\n| `old` | 第二列保留 |\n\n稿尾保持。'
    const projected = project('wechat', markdown, (html) => html.replace('>old</code>', `>${code}</code>`))
    const result = document.createElement('template')
    result.innerHTML = render('zhihu', projected, true)
    const cells = Array.from(result.content.querySelectorAll('td'))
    expect(cells.map((cell) => cell.textContent)).toEqual([code, '第二列保留'])
    expect(cells[0].querySelector('code')?.textContent).toBe(code)
    for (const platform of ['toutiao', 'baijiahao'] as const) {
      result.innerHTML = render(platform, projected, true)
      expect(result.content.textContent).toContain(`代码：${code}`)
      expect(result.content.textContent).toContain('备注：第二列保留')
      expect(result.content.textContent).not.toContain('第3列')
      expect(result.content.querySelector('table')).toBeNull()
    }
  })
})

function project(platform: PlatformId, markdown: string, rewrite: (html: string) => string): string {
  const html = render(platform, markdown)
  return projectDraftBody({
    markdown,
    bodyOnly: false,
    originalHtml: html,
    editedHtml: rewrite(html),
    assets: {},
  })
}

describe('受保护块的文字级投影', () => {
  it('在降级链接段落里改文字，保留引用链接语法与定义', () => {
    const projected = project('baijiahao', linkMarkdown, (html) => html.replace('原资料', '改过的链接文字'))
    expect(projected).toContain('参考[改过的链接文字][ref]。')
    expect(projected).toContain('[ref]: https://www.gov.cn/')
    expect(projected.match(/第一段。/g)).toHaveLength(1)
    expect(projected.match(/\[ref\]: https:\/\/www\.gov\.cn\//g)).toHaveLength(1)
    expect(projected).not.toContain('# 原标题')
  })

  it('在受保护块里的加粗文字改字，保留加粗结构', () => {
    const projected = project('baijiahao', linkMarkdown, (html) => html.replace('重点', '要点'))
    expect(projected).toContain('**要点**保留。')
    expect(projected).toContain('参考[原资料][ref]。')
  })

  it('在降级链接段落里加粗，拒绝猜测并报格式变化', () => {
    expect(() => project('baijiahao', linkMarkdown, (html) => html.replace('参考', '<strong>参考</strong>')))
      .toThrow(FORMAT_DRAFT_PROJECTION)
  })

  it('降级表格不是纯文字替换，拒绝投影', () => {
    expect(() => project('toutiao', tableMarkdown, (html) => html.replace('甲', '丙')))
      .toThrow(UNSAFE_DRAFT_PROJECTION)
  })

  it('没有改动或只改未受保护的块时原样返回', () => {
    const html = render('baijiahao', linkMarkdown)
    const unchanged = projectDraftBody({
      markdown: linkMarkdown,
      bodyOnly: false,
      originalHtml: html,
      editedHtml: html,
      assets: {},
    })
    expect(unchanged).toContain('参考[原资料][ref]。')
    expect(unchanged).not.toContain('# 原标题')
    expect(project('baijiahao', linkMarkdown, (html) => html.replace('第一段。', '第一段改过。')))
      .toContain('第一段改过。')
  })
})

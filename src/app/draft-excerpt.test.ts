import { describe, expect, it } from 'vitest'
import { DRAFT_EXCERPT_MAX, draftExcerpt } from './draft-store'

describe('草稿正文摘录', () => {
  it('去掉 frontmatter 与 Markdown 标记，只留可读文字', () => {
    const markdown = [
      '---',
      'title: 内部标题',
      'tags: [草稿]',
      '---',
      '# 文章主标题',
      '',
      '- 第一条要点',
      '> 一句引用',
      '',
      '| 环节 | 问题 |',
      '| --- | --- |',
      '| 选题 | 跑偏 |',
      '',
      '正文里提到 **重点词** 和 `代码`。',
    ].join('\n')
    const excerpt = draftExcerpt(markdown)
    expect(excerpt).toBe('文章主标题 第一条要点 一句引用 环节 问题 选题 跑偏 正文里提到 重点词 和 。')
    expect(excerpt).not.toContain('内部标题')
  })

  it('保留链接文字、丢掉地址与图片', () => {
    expect(draftExcerpt('参考[平台规则库](https://example.com/rules)，配图 ![示意](images/a.png)。'))
      .toBe('参考平台规则库，配图 。')
  })

  it('代码块内容不进入摘录', () => {
    expect(draftExcerpt('说明文字。\n\n```js\nconst a = 1\n```\n\n后续正文。')).toBe('说明文字。 后续正文。')
  })

  it('空稿返回空串，长稿按上限截断', () => {
    expect(draftExcerpt('')).toBe('')
    expect(draftExcerpt('   \n\n  ')).toBe('')
    const long = draftExcerpt('字'.repeat(400))
    expect(Array.from(long)).toHaveLength(DRAFT_EXCERPT_MAX)
  })
})

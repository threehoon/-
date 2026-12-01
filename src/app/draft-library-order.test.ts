import { describe, expect, it } from 'vitest'
import { groupDrafts, orderDrafts } from './draft-library-order'
import type { DraftSummary } from './draft-store'

const draft = (id: string, updatedAt: number | null, pinned = false): DraftSummary =>
  ({ id, title: id, excerpt: '', updatedAt, revision: 1, pinned })

describe('草稿箱排序', () => {
  it('特别保存置顶，分区内按保存时间倒序，其余当前稿优先', () => {
    const ordered = orderDrafts([draft('a', 300), draft('b', 200, true), draft('c', 100), draft('d', 50, true)], 'a')
    expect(ordered.map(({ id: draftId }) => draftId)).toEqual(['b', 'd', 'a', 'c'])
  })

  it('没有标记时保持当前稿优先和保存时间倒序', () => {
    const ordered = orderDrafts([draft('a', 100), draft('b', 300), draft('c', 200)], 'a')
    expect(ordered.map(({ id: draftId }) => draftId)).toEqual(['a', 'b', 'c'])
  })

  it('当前稿被标记时仍排在置顶分区最前', () => {
    const ordered = orderDrafts([draft('a', 100, true), draft('b', 300, true), draft('c', 200)], 'a')
    expect(ordered.map(({ id: draftId }) => draftId)).toEqual(['a', 'b', 'c'])
  })

  it('保存时间缺失时排在最后', () => {
    const ordered = orderDrafts([draft('a', null), draft('b', 100)], null)
    expect(ordered.map(({ id: draftId }) => draftId)).toEqual(['b', 'a'])
  })

  it('按标记分组且保持传入顺序', () => {
    const { pinned, others } = groupDrafts([draft('a', 3, true), draft('b', 2), draft('c', 1, true)])
    expect(pinned.map(({ id: draftId }) => draftId)).toEqual(['a', 'c'])
    expect(others.map(({ id: draftId }) => draftId)).toEqual(['b'])
  })
})

import type { DraftSummary } from './draft-store'

/** 特别保存的草稿置顶；同一分区内当前稿优先，其余按保存时间倒序。 */
export function orderDrafts(drafts: readonly DraftSummary[], activeId: string | null): readonly DraftSummary[] {
  return [...drafts].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) ||
    Number(b.id === activeId) - Number(a.id === activeId) ||
    (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

export function groupDrafts(drafts: readonly DraftSummary[]): {
  readonly pinned: readonly DraftSummary[]
  readonly others: readonly DraftSummary[]
} {
  return {
    pinned: drafts.filter((draft) => draft.pinned),
    others: drafts.filter((draft) => !draft.pinned),
  }
}

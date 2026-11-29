import { useId, useRef, useState } from 'react'
import { Icon } from '@/components/Icon'
import type { DraftSummary } from './draft-store'
import { reasonOf } from './text'

interface DraftLibraryControlProps {
  readonly disabled: boolean
  readonly busy: boolean
  readonly drafts: readonly DraftSummary[]
  readonly activeId: string | null
  readonly onRefresh: () => Promise<void>
  readonly onCreate: () => Promise<void>
  readonly onSelect: (id: string) => Promise<void>
}

const time = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

export function DraftLibraryControl({ disabled, busy, drafts, activeId, onRefresh, onCreate, onSelect }: DraftLibraryControlProps) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const opening = useRef(false)
  const [error, setError] = useState('')
  const ordered = [...drafts].sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

  async function openDraft(operation: () => Promise<void>) {
    if (opening.current || busy) return
    opening.current = true
    setError('')
    try {
      await operation()
      if (panel.current?.matches(':popover-open')) {
        panel.current.hidePopover()
        trigger.current?.focus()
      }
    } catch (error) {
      setError(reasonOf(error))
    } finally {
      opening.current = false
    }
  }

  return (
    <>
      <button ref={trigger} type="button" className="btn btn--ghost" popoverTarget={id} disabled={disabled}>
        草稿箱 <Icon name="chevron" size={12} />
      </button>
      <section ref={panel} className="draft-library-popover" id={id} popover="auto" aria-labelledby={`${id}-title`} onToggle={(event) => {
        if (event.newState !== 'open') return
        setError('')
        void onRefresh().catch((error: unknown) => { if (!opening.current) setError(reasonOf(error)) })
      }}>
        <div className="draft-library-popover__header">
          <h2 id={`${id}-title`}>本地草稿箱</h2>
          <button type="button" className="btn btn--secondary btn--small" disabled={busy} onClick={() => { void openDraft(onCreate) }}>新建草稿</button>
        </div>
        <p>自动保存在此浏览器。换浏览器或网址时，请先导出需要的整稿。</p>
        {ordered.length === 0 ? <p className="draft-library-popover__empty">还没有保存的草稿。</p> : (
          <ul aria-label="已保存的草稿" className="draft-library-popover__list">
            {ordered.map((draft) => {
              const current = draft.id === activeId
              const updated = draft.updatedAt === null ? undefined : time.format(draft.updatedAt)
              return (
                <li key={draft.id}>
                  <button type="button" className="btn btn--ghost" title={draft.title} aria-label={draft.title}
                    aria-current={current ? 'true' : undefined} aria-description={updated ? `上次保存：${updated}` : undefined}
                    disabled={busy} onClick={() => { void openDraft(() => onSelect(draft.id)) }}>
                    <span className="draft-library-popover__title">{draft.title}</span>
                    {current || updated ? <span className="draft-library-popover__meta" aria-hidden="true">{current ? '当前' : updated}</span> : null}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        <p className="draft-library-popover__status" role="status" data-failed={error !== ''}>{error}</p>
      </section>
    </>
  )
}

import { useId, useRef, useState } from 'react'
import { Icon } from '@/components/Icon'
import { DRAFT_NAME_MAX, normalizeDraftName, type DraftSummary } from './draft-store'
import { reasonOf } from './text'

interface DraftLibraryControlProps {
  readonly disabled: boolean
  readonly busy: boolean
  readonly drafts: readonly DraftSummary[]
  readonly activeId: string | null
  readonly onRefresh: () => Promise<void>
  readonly onCreate: () => Promise<void>
  readonly onSelect: (id: string) => Promise<void>
  readonly onDelete: (draft: DraftSummary) => Promise<void>
  readonly onRename: (draft: DraftSummary, name: string) => Promise<void>
}

interface RenameState {
  readonly id: string
  readonly value: string
}

const time = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

export function DraftLibraryControl({
  disabled, busy, drafts, activeId, onRefresh, onCreate, onSelect, onDelete, onRename,
}: DraftLibraryControlProps) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const renameInput = useRef<HTMLInputElement>(null)
  const composingName = useRef(false)
  const opening = useRef(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<RenameState | null>(null)
  const ordered = [...drafts].sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const needle = query.trim().toLocaleLowerCase('zh-CN')
  const visible = needle ? ordered.filter(({ title }) => title.toLocaleLowerCase('zh-CN').includes(needle)) : ordered

  async function runDraftAction(operation: () => Promise<void>, afterSuccess: () => void, afterFailure?: () => void) {
    if (opening.current || busy) return
    opening.current = true
    setError('')
    setNotice('')
    try {
      await operation()
      afterSuccess()
    } catch (error) {
      setError(reasonOf(error))
      afterFailure?.()
    } finally {
      opening.current = false
    }
  }

  function clearMessages() {
    setError('')
    setNotice('')
  }

  function openDraft(operation: () => Promise<void>) {
    return runDraftAction(operation, () => {
      if (!panel.current?.matches(':popover-open')) return
      panel.current.hidePopover()
      trigger.current?.focus()
    })
  }

  function deleteDraft(draft: DraftSummary, button: HTMLButtonElement) {
    if (opening.current || busy || !window.confirm(`确定删除「${draft.title}」？删除后无法恢复。`)) return
    void runDraftAction(() => onDelete(draft), () => {
      setNotice(`已删除「${draft.title}」。`)
      if (panel.current?.matches(':popover-open')) heading.current?.focus()
    }, () => {
      if (panel.current?.matches(':popover-open')) (button.isConnected ? button : heading.current)?.focus()
    })
  }

  function startRename(draft: DraftSummary) {
    if (opening.current || busy) return
    composingName.current = false
    clearMessages()
    setRenaming({ id: draft.id, value: draft.title })
  }

  function stopRename() {
    if (opening.current) return
    composingName.current = false
    clearMessages()
    setRenaming(null)
    if (panel.current?.matches(':popover-open')) heading.current?.focus()
  }

  function renameDraft() {
    if (!renaming || composingName.current) return
    const draft = drafts.find(({ id: draftId }) => draftId === renaming.id)
    if (!draft) {
      stopRename()
      return
    }
    if (busy) {
      setError('当前稿件正在处理，请完成后再改名。')
      renameInput.current?.focus()
      return
    }
    const name = normalizeDraftName(renaming.value)
    if (!name) {
      setError('草稿名不能为空。')
      renameInput.current?.focus()
      return
    }
    if (name === draft.title) {
      stopRename()
      return
    }
    void runDraftAction(() => onRename(draft, name), () => {
      setRenaming(null)
      setNotice(`已重命名为「${name}」。`)
      if (panel.current?.matches(':popover-open')) heading.current?.focus()
    }, () => renameInput.current?.focus())
  }

  return (
    <>
      <button ref={trigger} type="button" className="btn btn--ghost" popoverTarget={id} disabled={disabled}>
        草稿箱 <Icon name="chevron" size={12} />
      </button>
      <section ref={panel} className="draft-library-popover" id={id} popover="auto" aria-labelledby={`${id}-title`} onToggle={(event) => {
        if (event.newState !== 'open') {
          setRenaming(null)
          return
        }
        setError('')
        setNotice('')
        setQuery('')
        setRenaming(null)
        void onRefresh().catch((error: unknown) => { if (!opening.current) setError(reasonOf(error)) })
      }}>
        <div className="draft-library-popover__header">
          <h2 ref={heading} id={`${id}-title`} tabIndex={-1}>本地草稿箱</h2>
          <button type="button" className="btn btn--secondary btn--small" disabled={busy} onClick={() => { void openDraft(onCreate) }}>新建草稿</button>
        </div>
        <p>自动保存在此浏览器。换浏览器或网址时，请先导出需要的整稿。</p>
        {ordered.length === 0 ? <p className="draft-library-popover__empty">还没有保存的草稿。</p> : (
          <>
            <div className="draft-library-popover__search">
              <label className="visually-hidden" htmlFor={`${id}-search`}>搜索草稿名</label>
              <input ref={searchInput} id={`${id}-search`} type="search" className="field__input draft-library-popover__input"
                value={query} placeholder="搜索草稿名" autoComplete="off" spellCheck={false} disabled={renaming !== null}
                onChange={(event) => { setQuery(event.currentTarget.value); clearMessages() }} />
              {query ? <button type="button" className="btn btn--ghost btn--small" disabled={renaming !== null} onClick={() => {
                setQuery('')
                clearMessages()
                searchInput.current?.focus()
              }}>清除</button> : null}
            </div>
            {visible.length === 0 ? (
              <p className="draft-library-popover__empty">没有名字包含「{query.trim()}」的草稿。</p>
            ) : (
              <ul aria-label="已保存的草稿" className="draft-library-popover__list">
                {visible.map((draft) => {
                  const current = draft.id === activeId
                  const updated = draft.updatedAt === null ? undefined : time.format(draft.updatedAt)
                  if (renaming?.id === draft.id) {
                    return (
                      <li key={draft.id} className="draft-library-popover__row draft-library-popover__row--editing" data-draft-id={draft.id}>
                        <form className="draft-library-popover__rename" aria-label={`重命名草稿：${draft.title}`}
                          onSubmit={(event) => {
                            event.preventDefault()
                            renameDraft()
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== 'Enter' && event.key !== 'Escape') return
                            if (composingName.current || event.nativeEvent.isComposing || event.keyCode === 229) {
                              event.preventDefault()
                            } else if (event.key === 'Escape') {
                              event.preventDefault()
                              stopRename()
                            }
                          }}>
                          <label className="visually-hidden" htmlFor={`${id}-rename`}>草稿名</label>
                          <input ref={renameInput} id={`${id}-rename`} className="field__input draft-library-popover__input"
                            value={renaming.value} maxLength={DRAFT_NAME_MAX} autoComplete="off" spellCheck={false} autoFocus
                            onFocus={(event) => event.currentTarget.select()}
                            onCompositionStart={() => { composingName.current = true }}
                            onCompositionEnd={() => { composingName.current = false }}
                            onChange={(event) => {
                              const value = event.currentTarget.value
                              setRenaming({ id: draft.id, value })
                              setError('')
                            }} />
                          <button type="submit" className="btn btn--primary btn--small" disabled={busy}>保存</button>
                          <button type="button" className="btn btn--ghost btn--small" onClick={stopRename}>取消</button>
                        </form>
                      </li>
                    )
                  }
                  return (
                    <li key={draft.id} className="draft-library-popover__row" data-draft-id={draft.id}>
                      <button type="button" className="btn btn--ghost draft-library-popover__open" title={draft.title} aria-label={draft.title}
                        aria-current={current ? 'true' : undefined} aria-description={updated ? `上次保存：${updated}` : undefined}
                        disabled={busy} onClick={() => { void openDraft(() => onSelect(draft.id)) }}>
                        <span className="draft-library-popover__title">{draft.title}</span>
                        {current || updated ? <span className="draft-library-popover__meta" aria-hidden="true">{current ? '当前' : updated}</span> : null}
                      </button>
                      <span className="draft-library-popover__actions">
                        <button type="button" className="btn btn--ghost draft-library-popover__action" aria-label={`重命名草稿：${draft.title}`}
                          title="重命名" aria-disabled={busy} onClick={() => startRename(draft)}><Icon name="edit" size={14} /></button>
                        <button type="button" className="btn btn--ghost draft-library-popover__delete" aria-label={`删除草稿：${draft.title}`}
                          aria-disabled={busy} onClick={(event) => deleteDraft(draft, event.currentTarget)}>删除</button>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}
        <p className="draft-library-popover__status" role="status" data-failed={error !== ''}>{error || notice}</p>
      </section>
    </>
  )
}

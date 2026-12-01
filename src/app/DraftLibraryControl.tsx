import { useId, useRef, useState } from 'react'
import { Icon } from '@/components/Icon'
import { DRAFT_NAME_MAX, DraftActionCancelled, normalizeDraftName, type DraftSummary } from './draft-store'
import { groupDrafts, orderDrafts } from './draft-library-order'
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
  readonly onTogglePin: (draft: DraftSummary, pinned: boolean) => Promise<void>
  readonly onDuplicate: (draft: DraftSummary) => Promise<void>
}

interface RenameState {
  readonly id: string
  readonly value: string
}

const time = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

export function DraftLibraryControl({
  disabled, busy, drafts, activeId, onRefresh, onCreate, onSelect, onDelete, onRename, onTogglePin, onDuplicate,
}: DraftLibraryControlProps) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const favorites = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const renameInput = useRef<HTMLInputElement>(null)
  const composingName = useRef(false)
  const opening = useRef(false)
  // 保存确认弹窗会把浮层关掉；从浮层发起的操作结束后按需把浮层放回来，并保留状态行提示。
  const reopening = useRef(false)
  const openingView = useRef<'all' | 'pinned'>('all')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<RenameState | null>(null)
  // 「特别保存」入口复用同一个面板，只切换显示范围，避免两套列表各自失同步。
  const [view, setView] = useState<'all' | 'pinned'>('all')
  const ordered = orderDrafts(drafts, activeId)
  const pinCount = drafts.filter(({ pinned: pinnedDraft }) => pinnedDraft).length
  const needle = query.trim().toLocaleLowerCase('zh-CN')
  // 标题和正文摘录都参与搜索：记得写过什么，但记不住标题时也能找到。
  const matched = needle
    ? ordered.filter(({ title, excerpt }) => title.toLocaleLowerCase('zh-CN').includes(needle) ||
      (excerpt ?? '').toLocaleLowerCase('zh-CN').includes(needle))
    : ordered
  const visible = view === 'pinned' ? matched.filter(({ pinned: pinnedDraft }) => pinnedDraft) : matched
  const { pinned, others } = groupDrafts(visible)
  const firstOther = others[0]?.id
  const activePinned = drafts.some((draft) => draft.id === activeId && draft.pinned)

  async function runDraftAction(operation: () => Promise<void>, afterSuccess: () => void, afterFailure?: () => void) {
    if (opening.current || busy) return
    opening.current = true
    const wasOpen = panel.current?.matches(':popover-open') ?? false
    const restorePanel = () => {
      if (!wasOpen) return
      window.requestAnimationFrame(() => {
        const node = panel.current
        if (!node) return
        if (node.matches(':popover-open')) {
          reopening.current = false
          return
        }
        reopening.current = true
        node.showPopover()
      })
    }
    setError('')
    setNotice('')
    try {
      await operation()
      afterSuccess()
    } catch (error) {
      // 用户在上一步选了「取消」或保存确认没能完成：不弹额外错误，草稿箱保持打开。
      if (error instanceof DraftActionCancelled) {
        restorePanel()
        return
      }
      restorePanel()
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

  function togglePin(draft: DraftSummary) {
    if (opening.current || busy) return
    const next = !draft.pinned
    void runDraftAction(() => onTogglePin(draft, next), () => {
      setNotice(next ? '已标记为特别保存。' : '已取消特别保存。')
      // 标记后整行会移到置顶分区，等重渲染后再把焦点交给同一篇草稿的星标按钮。
      window.requestAnimationFrame(() => {
        panel.current?.querySelector<HTMLElement>(`[data-draft-id="${draft.id}"] .draft-library-popover__pin`)?.focus()
      })
    })
  }

  function duplicateDraft(draft: DraftSummary) {
    if (opening.current || busy) return
    void runDraftAction(() => onDuplicate(draft), () => {
      if (!panel.current?.matches(':popover-open')) return
      panel.current.hidePopover()
      trigger.current?.focus()
    })
  }

  function deleteDraft(draft: DraftSummary, button: HTMLButtonElement) {
    if (opening.current || busy) return
    if (draft.pinned && !window.confirm(`「${draft.title}」已标记为特别保存。仍要删除吗？`)) return
    if (!window.confirm(`确定删除「${draft.title}」？删除后无法恢复。`)) return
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

  function renderRow(draft: DraftSummary) {
    const current = draft.id === activeId
    const updated = draft.updatedAt === null ? undefined : time.format(draft.updatedAt)
    if (renaming?.id === draft.id) {
      return (
        <li key={draft.id} className="draft-library-popover__row draft-library-popover__row--editing"
          data-draft-id={draft.id} data-pinned={draft.pinned ? 'true' : undefined}
          data-group-start={pinned.length > 0 && draft.id === firstOther ? 'true' : undefined}>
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
      <li key={draft.id} className="draft-library-popover__row" data-draft-id={draft.id}
        data-pinned={draft.pinned ? 'true' : undefined}
        data-group-start={pinned.length > 0 && draft.id === firstOther ? 'true' : undefined}>
        <button type="button" className="btn btn--ghost draft-library-popover__open" title={draft.title} aria-label={draft.title}
          aria-current={current ? 'true' : undefined} aria-description={updated ? `上次保存：${updated}` : undefined}
          disabled={busy} onClick={() => { void openDraft(() => onSelect(draft.id)) }}>
          <span className="draft-library-popover__title">{draft.title}</span>
          {current || updated ? <span className="draft-library-popover__meta" aria-hidden="true">{current ? '当前' : updated}</span> : null}
        </button>
        <span className="draft-library-popover__actions">
          <button type="button" className="btn btn--ghost draft-library-popover__action draft-library-popover__pin"
            aria-label={`特别保存：${draft.title}`} aria-pressed={draft.pinned}
            title={draft.pinned ? '取消特别保存' : '特别保存'} aria-disabled={busy} onClick={() => togglePin(draft)}>
            <Icon name="star" size={14} />
          </button>
          <button type="button" className="btn btn--ghost draft-library-popover__action" aria-label={`重命名草稿：${draft.title}`}
            title="重命名" aria-disabled={busy} onClick={() => startRename(draft)}><Icon name="edit" size={14} /></button>
          <button type="button" className="btn btn--ghost draft-library-popover__action draft-library-popover__duplicate"
            aria-label={`复制草稿：${draft.title}`} title="复制为新草稿" aria-disabled={busy}
            onClick={() => duplicateDraft(draft)}><Icon name="copy" size={14} /></button>
          <button type="button" className="btn btn--ghost draft-library-popover__delete" aria-label={`删除草稿：${draft.title}`}
            aria-disabled={busy} onClick={(event) => deleteDraft(draft, event.currentTarget)}>删除</button>
        </span>
      </li>
    )
  }

  return (
    <>
      <button ref={trigger} type="button" className="btn btn--ghost" popoverTarget={id} disabled={disabled}
        data-pinned={activePinned ? 'true' : undefined}
        aria-description={activePinned ? '当前草稿已特别保存' : undefined}
        onClick={() => { openingView.current = 'all' }}>
        {activePinned ? <Icon name="star" size={12} className="draft-library-popover__trigger-pin" /> : null}
        草稿箱 <Icon name="chevron" size={12} />
      </button>
      {pinCount > 0 ? (
        <button ref={favorites} type="button" className="btn btn--ghost draft-library-pinned-entry"
          popoverTarget={id} disabled={disabled} aria-label={`特别保存的草稿：${pinCount} 篇`}
          onClick={() => { openingView.current = 'pinned' }}>
          <Icon name="star" size={12} className="draft-library-popover__trigger-pin" />
          特别保存<span className="draft-library-pinned-entry__count" aria-hidden="true">{pinCount}</span>
        </button>
      ) : null}
      <section ref={panel} className="draft-library-popover" id={id} popover="auto"
        data-view={view} aria-labelledby={`${id}-title`} onToggle={(event) => {
          if (event.newState !== 'open') {
            setRenaming(null)
            return
          }
          // 被确认弹窗关掉后由 restorePanel 重新打开：保留当前视图、搜索词和状态行。
          if (reopening.current) {
            reopening.current = false
            return
          }
          setView(openingView.current)
          setError('')
          setNotice('')
          setQuery('')
          setRenaming(null)
          void onRefresh().catch((error: unknown) => { if (!opening.current) setError(reasonOf(error)) })
        }}>
        <div className="draft-library-popover__header">
          <h2 ref={heading} id={`${id}-title`} tabIndex={-1}>{view === 'pinned' ? '特别保存的草稿' : '本地草稿箱'}</h2>
          <div className="draft-library-popover__header-actions">
            {view === 'pinned' ? (
              <button type="button" className="btn btn--ghost btn--small" onClick={() => {
                setView('all')
                setQuery('')
                clearMessages()
              }}>查看全部草稿</button>
            ) : null}
            <button type="button" className="btn btn--secondary btn--small" disabled={busy} onClick={() => { void openDraft(onCreate) }}>新建草稿</button>
          </div>
        </div>
        <p>草稿保存在此浏览器，点「保存草稿」并命名后才会出现在这里。换浏览器或网址时，请先导出需要的整稿。</p>
        {view === 'pinned' && pinCount === 0 ? (
          <p className="draft-library-popover__empty">还没有特别保存的草稿。在草稿行点星标就能加入。</p>
        ) : ordered.length === 0 ? <p className="draft-library-popover__empty">还没有保存的草稿。</p> : (
          <>
            <div className="draft-library-popover__search">
              <label className="visually-hidden" htmlFor={`${id}-search`}>搜索草稿名或正文</label>
              <input ref={searchInput} id={`${id}-search`} type="search" className="field__input draft-library-popover__input"
                value={query} placeholder={view === 'pinned' ? '搜索名字或正文开头' : '搜索草稿名或正文开头'}
                autoComplete="off" spellCheck={false} disabled={renaming !== null}
                onChange={(event) => { setQuery(event.currentTarget.value); clearMessages() }} />
              {query ? <button type="button" className="btn btn--ghost btn--small" disabled={renaming !== null} onClick={() => {
                setQuery('')
                clearMessages()
                searchInput.current?.focus()
              }}>清除</button> : null}
            </div>
            {visible.length === 0 ? (
              <p className="draft-library-popover__empty">草稿名或正文摘录未找到「{query.trim()}」。</p>
            ) : (
              <>
                <div className="draft-library-popover__scroll">
                  {view === 'all' && pinned.length > 0 ? <h3 className="draft-library-popover__section">特别保存</h3> : null}
                  <ul aria-label="已保存的草稿" className="draft-library-popover__list">
                    {visible.map((draft) => renderRow(draft))}
                  </ul>
                </div>
              </>
            )}
          </>
        )}
        <p className="draft-library-popover__status" role="status" data-failed={error !== ''}>{error || notice}</p>
      </section>
    </>
  )
}

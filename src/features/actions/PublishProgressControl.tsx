import { useId, useRef, useState } from 'react'
import type { PlatformDefinition, PlatformId } from '@/core/types'
import { nextPublishPlatform, PUBLISH_STATUS_LABEL, type PublishProgress, type PublishProgressUpdate } from '@/app/studio-state'
import type { DraftStatus } from '@/app/use-draft-persistence'

const SAVE_WARNINGS: Partial<Record<DraftStatus, string>> = {
  'save-error': '草稿尚未保存。重试保存后再刷新或离开。',
  conflict: '另一标签页已更新这篇草稿。刷新前请先导出本页改动。',
  'load-error': '本机草稿存储不可用，改动只保留在当前页面。',
}

const PROGRESS_SAVE_WARNINGS: Partial<Record<DraftStatus, string>> = {
  'save-error': '当前进度尚未保存。重试保存后再刷新或离开。',
  conflict: '另一标签页已更新这篇草稿。刷新会丢失本页未保存的进度；整稿备份不含发稿进度。',
  'load-error': '本机草稿存储不可用，进度只保留在当前页面。',
}

interface PublishProgressControlProps {
  readonly platforms: readonly PlatformDefinition[]
  readonly activeId: PlatformId
  readonly progress: PublishProgress
  readonly markBlockReason: string | null
  readonly draftStatus: DraftStatus
  readonly progressDirty: boolean
  readonly onRetrySave: () => void
  readonly onUpdate: (id: PlatformId, status: PublishProgressUpdate, advance?: boolean) => void
  readonly onSetAllTargets: (selected: boolean) => void
  readonly onNext: (id: PlatformId) => void
}

export function PublishProgressControl({
  platforms, activeId, progress, markBlockReason, draftStatus, progressDirty, onRetrySave, onUpdate, onSetAllTargets, onNext,
}: PublishProgressControlProps) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const active = platforms.find(({ id }) => id === activeId)
  const tracked = platforms.filter(({ id }) => progress[id] !== undefined)
  const sent = tracked.filter(({ id }) => progress[id] === 'sent').length
  const changed = tracked.filter(({ id }) => progress[id] === 'changed').length
  const currentStatus = progress[activeId]
  const currentSent = currentStatus === 'sent'
  const markLabel = currentStatus === 'changed' ? '重新标记已发' : '标记已发'
  const quickActionLabel = currentSent ? '撤销标记' : markLabel
  const allSelected = tracked.length === platforms.length
  const nextId = nextPublishPlatform(activeId, progress)
  const next = platforms.find(({ id }) => id === nextId)
  const summary = `已选 ${tracked.length} 个平台 · 已发 ${sent} 个${changed ? ` · ${changed} 个发出后有改动` : ''}`
  const saveWarning = (progressDirty ? PROGRESS_SAVE_WARNINGS : SAVE_WARNINGS)[draftStatus]
  const unsavedLabel = progressDirty ? '发稿进度未保存' : ''

  return (
    <div className="publish-progress" data-publish-progress-open={open ? '' : undefined} onKeyDown={(event) => {
      if (!open || event.key !== 'Escape' || event.repeat || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }}>
      <div className="publish-progress__toolbar">
        <div className="publish-progress__quick" role="group" aria-label="当前平台发稿记录" data-publish-progress={currentStatus}>
          {currentSent ? (
            <span className="publish-progress__sent" role="status" aria-label="已发（当前平台）">
              <span aria-hidden="true">✓ </span>已发
            </span>
          ) : null}
          <button className="publish-progress__quick-action" type="button"
            aria-label={`${quickActionLabel}（当前平台）`}
            disabled={!currentSent && markBlockReason !== null}
            title={currentSent ? `把${active?.shortName ?? '当前平台'}改回待发，不会撤回平台文章。` :
              markBlockReason ?? `标记${active?.shortName ?? '当前平台'}已发，只记录，不代发。`}
            onKeyDown={(event) => {
              // The same focused button reverses its action after activation.
              if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
            }}
            onMouseDown={(event) => {
              if (event.detail > 1) event.preventDefault()
            }}
            onClick={(event) => {
              // A double click must not mark the newly selected platform or undo the first click.
              if (event.detail > 1) return
              onUpdate(activeId, currentSent ? 'pending' : 'sent', !currentSent)
            }}>
            {quickActionLabel}
          </button>
        </div>
        <span className="publish-progress__unsaved" role="status">{unsavedLabel}</span>
        <button ref={trigger} className="publish-progress__trigger" type="button" aria-label="发稿进度"
          aria-description={[tracked.length ? summary : '', unsavedLabel, saveWarning].filter(Boolean).join(' ') || undefined}
          aria-expanded={open} aria-controls={panelId} title={tracked.length ? summary : '选择本稿要发的平台'}
          onClick={() => setOpen(!open)}>
          发稿进度{tracked.length ? <span className="publish-progress__count">{sent}/{tracked.length}</span> : null}
        </button>
      </div>
      <section id={panelId} className="publish-progress__panel" aria-label="本稿发稿进度" hidden={!open}>
        <div className="publish-progress__intro">
          <strong>{tracked.length ? summary : '选择本稿要发的平台'}</strong>
          <span>手动记录，复制不会标记已发。</span>
          <div className="publish-progress__bulk" role="group" aria-label="批量选择发稿平台">
            <button className="publish-progress__button" type="button" disabled={allSelected}
              onClick={() => onSetAllTargets(true)}>全部选中</button>
            <button className="publish-progress__button" type="button" disabled={tracked.length === 0}
              onClick={() => {
                if ((sent > 0 || changed > 0) && !window.confirm('全部取消会清除本稿所有平台的发稿记录，包括已发或发出后有改动的记录。不会删除草稿，也不会撤回平台文章。确定全部取消？')) return
                onSetAllTargets(false)
              }}>全部取消</button>
          </div>
        </div>
        <div className="publish-progress__targets">
          {platforms.map(({ id, shortName }) => {
            const status = progress[id]
            return (
              <label className="publish-progress__target" key={id} data-publish-progress={status}>
                <input type="checkbox" aria-label={shortName} checked={status !== undefined}
                  onChange={(event) => onUpdate(id, event.target.checked ? 'pending' : null)} />
                <span>{shortName}</span>
                {status ? <span className="publish-progress__status">{PUBLISH_STATUS_LABEL[status]}</span> : null}
              </label>
            )
          })}
        </div>
        <div className="publish-progress__actions">
          <span className="publish-progress__current">当前：{active?.shortName}{currentStatus ? ` · ${PUBLISH_STATUS_LABEL[currentStatus]}` : ' · 未选为目标'}</span>
          <button className="publish-progress__button" type="button" disabled={!next}
            title={next?.shortName} onClick={() => {
              if (!next) return
              setOpen(false)
              onNext(next.id)
            }}>下一个待发</button>
        </div>
        {markBlockReason && (currentStatus === 'pending' || currentStatus === 'changed') ? (
          <p className="publish-progress__hint">{markBlockReason}</p>
        ) : null}
        {saveWarning ? (
          <div className="publish-progress__warning">
            <span role="status">{saveWarning}</span>
            {draftStatus === 'save-error' ? (
              <button className="publish-progress__button" type="button" onClick={() => {
                trigger.current?.focus()
                onRetrySave()
              }}>重试保存</button>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  )
}

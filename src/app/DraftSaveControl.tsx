import { useEffect, useRef, useState } from 'react'
import { DRAFT_NAME_MAX, normalizeDraftName } from './draft-store'
import type { UnsavedChoice } from './use-studio'

interface SaveDraftButtonProps {
  readonly disabled: boolean
  readonly dirty: boolean
  readonly saving: boolean
  readonly onSave: () => void
}

/** 顶栏唯一的保存入口：草稿只在这里（或 Ctrl/⌘+S）写进草稿箱。 */
export function SaveDraftButton({ disabled, dirty, saving, onSave }: SaveDraftButtonProps) {
  return (
    <button type="button" className="btn btn--secondary save-draft" data-dirty={dirty ? 'true' : undefined}
      disabled={disabled} aria-busy={saving}
      aria-description={dirty ? '有未保存的改动' : undefined}
      onClick={onSave}>
      {dirty ? <span className="save-draft__dot" aria-hidden="true" /> : null}
      {saving ? '正在保存…' : '保存草稿'}
    </button>
  )
}

interface SaveNameDialogProps {
  readonly value: string
  readonly onSubmit: (name: string) => void
  readonly onCancel: () => void
}

/** 新草稿第一次保存时命名；已经有名字的草稿直接覆盖，不再打断。 */
export function SaveNameDialog({ value, onSubmit, onCancel }: SaveNameDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const [name, setName] = useState(value)
  const [error, setError] = useState('')
  const normalized = normalizeDraftName(name)

  useEffect(() => {
    const modal = dialog.current
    const trigger = document.activeElement
    modal?.showModal()
    input.current?.select()
    return () => {
      modal?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])

  return (
    <dialog ref={dialog} className="draft-dialog" aria-labelledby="draft-name-title" onCancel={(event) => {
      event.preventDefault()
      onCancel()
    }}>
      <form onSubmit={(event) => {
        event.preventDefault()
        if (composing.current) return
        if (!normalized) {
          setError('草稿名不能为空。')
          input.current?.focus()
          return
        }
        onSubmit(normalized)
      }}>
        <h2 id="draft-name-title">保存草稿</h2>
        <p>写上草稿名再保存，之后可在「草稿箱」按名字找到它。草稿只保存在此浏览器。</p>
        <div className="field">
          <label className="field__label" htmlFor="draft-name">草稿名</label>
          <input ref={input} id="draft-name" className="field__input" value={name} maxLength={DRAFT_NAME_MAX}
            autoComplete="off" spellCheck={false}
            onChange={(event) => { setName(event.currentTarget.value); setError('') }}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }} />
        </div>
        <p className="draft-dialog__error" role="alert">{error}</p>
        <div className="draft-dialog__actions">
          <button className="btn btn--ghost" type="button" onClick={onCancel}>取消</button>
          <button className="btn btn--primary" type="submit" disabled={!normalized}>保存</button>
        </div>
      </form>
    </dialog>
  )
}

interface UnsavedChangesDialogProps {
  readonly name: string | null
  readonly onChoose: (choice: UnsavedChoice) => void
}

/** 新建、切稿、复制、导入前遇到未保存改动：保存 / 不保存 / 取消。 */
export function UnsavedChangesDialog({ name, onChoose }: UnsavedChangesDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const save = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const modal = dialog.current
    const trigger = document.activeElement
    modal?.showModal()
    save.current?.focus()
    return () => {
      modal?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])

  return (
    <dialog ref={dialog} className="draft-dialog" aria-labelledby="unsaved-draft-title" onCancel={(event) => {
      event.preventDefault()
      onChoose('cancel')
    }}>
      <h2 id="unsaved-draft-title">当前草稿还没保存</h2>
      <p>{name ? `「${name}」有未保存的改动。` : '这份草稿还没保存。'}要先保存它吗？</p>
      <div className="draft-dialog__actions">
        <button className="btn btn--ghost" type="button" onClick={() => onChoose('cancel')}>取消</button>
        <button className="btn btn--secondary" type="button" onClick={() => onChoose('discard')}>不保存</button>
        <button ref={save} className="btn btn--primary" type="button" onClick={() => onChoose('save')}>保存</button>
      </div>
    </dialog>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { DraftConflict, openDraftStore, type captureDraft, type DraftStore, type DraftSummary } from './draft-store'
import type { StudioState } from './studio-state'

export type DraftStatus =
  | 'loading'
  | 'ready'
  | 'unsaved'
  | 'saving'
  | 'saved'
  | 'load-error'
  | 'draft-unreadable'
  | 'save-error'
  | 'conflict'

type Snapshot = ReturnType<typeof captureDraft>
interface DraftSession {
  readonly store: DraftStore
  canSave: boolean
  writing: Promise<unknown> | null
  conflicted: boolean
}

/**
 * 草稿只由用户点「保存」写入本机；这里不监听编辑，也不做自动保存。
 * 未保存的改动留在编辑器和 dirty 标记里，切稿/关页前由界面确认。
 */
export function useDraftPersistence(restore: (store: DraftStore) => void) {
  const [status, setStatus] = useState<DraftStatus>(() => typeof indexedDB === 'undefined' ? 'load-error' : 'loading')
  const [drafts, setDrafts] = useState<readonly DraftSummary[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const session = useRef<DraftSession | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const listing = useRef(0)
  // 当前草稿的自定义名随每次手动保存一起写入，保存按钮不需要再问一次名字。
  const nameRef = useRef<string | null>(null)

  const selectActive = useCallback((id: string | null) => {
    // Unblock writes only when leaving the stale editor or installing a freshly read/written draft.
    if (session.current) session.current.conflicted = false
    activeIdRef.current = id
    setActiveId(id)
  }, [])

  const updateSummary = useCallback((summary: DraftSummary) => {
    ++listing.current
    setDrafts((entries) => [...entries.filter(({ id }) => id !== summary.id), summary])
  }, [])

  const markDirty = useCallback((next: boolean) => {
    setDirty(next)
    setStatus((current) => {
      if (current === 'saving' || current === 'conflict' || current === 'save-error' ||
        current === 'load-error' || current === 'draft-unreadable') return current
      if (next) return 'unsaved'
      return activeIdRef.current === null ? 'ready' : 'saved'
    })
  }, [])

  useEffect(() => {
    if (typeof indexedDB === 'undefined') return
    let disposed = false
    void openDraftStore().then((store) => {
      if (disposed) {
        store.close()
        return
      }
      const opened: DraftSession = { store, canSave: true, writing: null, conflicted: false }
      session.current = opened
      setDrafts(store.initialDrafts)
      if (store.unreadableId !== null) {
        setStatus('draft-unreadable')
        return
      }
      nameRef.current = store.activeName
      try {
        if (store.snapshot) restore(store)
      } catch {
        setStatus('draft-unreadable')
        return
      }
      selectActive(store.activeId)
      setStatus(store.snapshot?.state.markdown ? 'saved' : 'ready')
    }, () => {
      if (!disposed) setStatus('load-error')
    })
    return () => {
      disposed = true
      session.current?.store.close()
      session.current = null
    }
  }, [restore, selectActive])

  useEffect(() => {
    if (!dirty) return
    const warnOnExit = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnOnExit)
    return () => window.removeEventListener('beforeunload', warnOnExit)
  }, [dirty])

  const writableSession = useCallback(async () => {
    const current = session.current
    if (!current || !current.canSave) throw new Error('本机草稿存储不可用。')
    if (current.writing) await current.writing
    if (session.current !== current) throw new Error('本机草稿存储已关闭。')
    return current
  }, [])

  const write = useCallback(async (run: (current: DraftSession) => Promise<DraftSummary>, failure: string) => {
    const current = await writableSession()
    // 已发生冲突时先不写盘，让用户备份或刷新；切稿仍可继续。
    if (current.conflicted) throw new Error('另一标签页已更新这篇稿件。若本页有改动，请先备份再刷新。')
    setStatus('saving')
    const writing = (async () => {
      try {
        const summary = await run(current)
        if (session.current !== current) return summary
        nameRef.current = current.store.activeName
        updateSummary(summary)
        selectActive(current.store.activeId)
        setDirty(false)
        setStatus('saved')
        return summary
      } catch (error) {
        if (session.current !== current) throw error
        current.conflicted = error instanceof DraftConflict
        setStatus(current.conflicted ? 'conflict' : 'save-error')
        throw new Error(current.conflicted
          ? '另一标签页已更新草稿，请先备份本页并刷新。'
          : failure)
      } finally {
        current.writing = null
      }
    })()
    current.writing = writing
    return writing
  }, [selectActive, updateSummary, writableSession])

  const save = useCallback((snapshot: Snapshot) =>
    write((current) => current.store.save(snapshot), '未能写入本机，改动仍留在编辑器里。'),
  [write])

  const create = useCallback((snapshot: Snapshot) =>
    write((current) => current.store.create(snapshot), '未能在本机新建草稿，改动仍留在编辑器里。'),
  [write])

  /** 导入等操作把编辑器从已保存的草稿上摘下来：之后的保存会另建一条草稿。 */
  const detach = useCallback(() => {
    selectActive(null)
    nameRef.current = null
    setDirty(true)
    setStatus('unsaved')
  }, [selectActive])

  const switchTo = useCallback(async (id: string, prepare: (snapshot: Snapshot) => StudioState) => {
    const current = await writableSession()
    try {
      const state = await current.store.switchTo(id, prepare)
      if (session.current === current) {
        nameRef.current = current.store.activeName
        selectActive(id)
        setDirty(false)
        setStatus(state.markdown ? 'saved' : 'ready')
      }
      return state
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('要打开的草稿刚被另一标签页更新，请重试。')
      throw new Error('未能打开所选草稿，当前稿件已保留。')
    }
  }, [selectActive, writableSession])

  const remove = useCallback(async (draft: DraftSummary, prepare: (snapshot: Snapshot) => StudioState) => {
    const current = await writableSession()
    const unreadableId = status === 'draft-unreadable' ? current.store.unreadableId ?? current.store.activeId : null
    const deletingEditorDraft = (activeIdRef.current ?? unreadableId) === draft.id
    try {
      const replacement = await current.store.remove(draft, deletingEditorDraft ? prepare : undefined)
      if (session.current === current) {
        ++listing.current
        if (replacement) setDrafts(replacement.remaining)
        else setDrafts((entries) => entries.filter(({ id }) => id !== draft.id))
        if (replacement?.state) {
          nameRef.current = current.store.activeName
          selectActive(current.store.activeId)
          setDirty(false)
          setStatus(replacement.state.markdown ? 'saved' : 'ready')
        } else if (deletingEditorDraft) {
          nameRef.current = null
          selectActive(null)
          setDirty(false)
          setStatus('ready')
        }
      }
      return replacement?.state ?? null
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('草稿已在另一标签页更新或删除。此次删除未执行；若本页有改动，请先备份再刷新。')
      throw new Error('未能删除所选草稿，当前稿件已保留。请重试。')
    }
  }, [selectActive, status, writableSession])

  const rename = useCallback(async (draft: DraftSummary, name: string) => {
    const current = await writableSession()
    try {
      const summary = await current.store.rename(draft, name)
      if (session.current !== current) return
      if (activeIdRef.current === draft.id) nameRef.current = current.store.activeName
      updateSummary(summary)
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('草稿已在另一标签页更新或删除，重命名未执行。请刷新后重试。')
      throw new Error('未能重命名草稿，请重试。')
    }
  }, [updateSummary, writableSession])

  const togglePin = useCallback(async (draft: DraftSummary, pinned: boolean) => {
    const current = await writableSession()
    try {
      const summary = await current.store.setPinned(draft, pinned)
      if (session.current !== current) return
      updateSummary(summary)
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('草稿已在另一标签页更新或删除，标记未保存。请刷新后重试。')
      throw new Error('未能更新特别保存标记，请重试。')
    }
  }, [updateSummary, writableSession])

  const duplicate = useCallback(async (draft: DraftSummary, prepare: (snapshot: Snapshot) => StudioState) => {
    const current = await writableSession()
    try {
      const copied = await current.store.duplicate(draft, prepare)
      if (session.current === current) {
        nameRef.current = current.store.activeName
        updateSummary(copied.summary)
        selectActive(copied.summary.id)
        setDirty(false)
        setStatus(copied.state.markdown ? 'saved' : 'ready')
      }
      return copied.state
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('这份草稿刚被另一标签页更新，复制未执行。请刷新后重试。')
      throw new Error('未能复制这份草稿，原稿已保留。')
    }
  }, [selectActive, updateSummary, writableSession])

  // 恢复备份是明确的写操作：有当前草稿就覆盖它，没有就新建一条。
  const replace = useCallback((snapshot: Snapshot) =>
    write((current) => activeIdRef.current === null ? current.store.create(snapshot) : current.store.save(snapshot),
      '未能写入本机，原草稿已保留。'),
  [write])

  const refresh = useCallback(async () => {
    const current = session.current
    if (!current) throw new Error('本机草稿存储不可用。')
    const request = ++listing.current
    try {
      const entries = await current.store.list()
      if (session.current === current && listing.current === request) setDrafts(entries)
    } catch {
      throw new Error('未能刷新草稿列表，请重试。')
    }
  }, [])

  const currentName = useCallback(() => nameRef.current, [])
  const currentId = useCallback(() => activeIdRef.current, [])

  return {
    status, dirty, markDirty, save, create, replace, detach, drafts, activeId,
    switchTo, remove, rename, togglePin, duplicate, refresh, currentName, currentId,
  }
}

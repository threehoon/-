import { useCallback, useEffect, useRef, useState } from 'react'
import { captureDraft, DraftConflict, openDraftStore, type DraftStore, type DraftSummary } from './draft-store'
import type { StudioState } from './studio-state'

export type DraftStatus = 'loading' | 'ready' | 'saving' | 'saved' | 'load-error' | 'draft-unreadable' | 'save-error' | 'conflict'

type Snapshot = ReturnType<typeof captureDraft>
interface DraftSession {
  readonly store: DraftStore
  canSave: boolean
  pending: Snapshot | null
  writing: Promise<void> | null
  conflicted: boolean
}

export function useDraftPersistence(restore: (store: DraftStore) => void) {
  const [status, setStatus] = useState<DraftStatus>(() => typeof indexedDB === 'undefined' ? 'load-error' : 'loading')
  const [drafts, setDrafts] = useState<readonly DraftSummary[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const session = useRef<DraftSession | null>(null)
  const unsaved = useRef(false)
  const listing = useRef(0)
  // The active draft's custom name travels with every capture so autosave never drops it.
  const nameRef = useRef<string | null>(null)

  const updateSummary = useCallback((summary: DraftSummary) => {
    ++listing.current
    setDrafts((entries) => [...entries.filter(({ id }) => id !== summary.id), summary])
  }, [])

  useEffect(() => {
    if (typeof indexedDB === 'undefined') return
    let disposed = false
    void openDraftStore().then((store) => {
      if (disposed) {
        store.close()
        return
      }
      const opened: DraftSession = { store, canSave: false, pending: null, writing: null, conflicted: false }
      session.current = opened
      nameRef.current = store.activeName
      setDrafts(store.initialDrafts)
      try {
        if (store.activeId === null) throw new Error('No readable draft selected')
        restore(store)
        opened.canSave = true
        setActiveId(store.activeId)
        setStatus(store.snapshot?.state.markdown ? 'saved' : 'ready')
      } catch {
        setStatus('draft-unreadable')
      }
    }, () => {
      if (!disposed) setStatus('load-error')
    })
    return () => {
      disposed = true
      session.current?.store.close()
      session.current = null
    }
  }, [restore])

  useEffect(() => {
    if (status !== 'saving' && status !== 'save-error' && status !== 'load-error' && status !== 'conflict') return
    const warnOnExit = (event: BeforeUnloadEvent) => {
      if (!unsaved.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnOnExit)
    return () => window.removeEventListener('beforeunload', warnOnExit)
  }, [status])

  const save = useCallback((state: StudioState, images: ReadonlyMap<string, Blob>) => {
    const current = session.current
    if (current && !current.canSave) return
    unsaved.current = true
    if (!current || current.conflicted) return
    current.pending = captureDraft(state, images, nameRef.current)
    if (current.writing) return
    setStatus('saving')

    // Start the first write in the input event, not in an idle callback or on unload.
    // While it commits, keep only the newest snapshot rather than queueing every keystroke.
    current.writing = (async () => {
      try {
        while (current.pending && session.current === current) {
          const next = current.pending
          current.pending = null
          const summary = await current.store.save(next)
          if (session.current === current) updateSummary(summary)
        }
        if (session.current !== current) return
        unsaved.current = false
        setStatus('saved')
      } catch (error) {
        if (session.current !== current) return
        current.conflicted = error instanceof DraftConflict
        setStatus(current.conflicted ? 'conflict' : 'save-error')
      } finally {
        current.writing = null
        current.pending = null
      }
    })()
  }, [updateSummary])

  const cleanSession = useCallback(async (allowUnsaved = false) => {
    const current = session.current
    if (!current) throw new Error('本机草稿存储不可用。')
    await current.writing
    if (session.current !== current) throw new Error('本机草稿存储已关闭。')
    if (current.conflicted) throw new Error('另一标签页已更新这篇稿件。若本页有改动，请先备份再刷新。')
    if (!allowUnsaved && unsaved.current) throw new Error('当前稿件尚未保存。请继续编辑以重试，或先导出整稿。')
    return current
  }, [])

  const replace = useCallback(async (snapshot: Snapshot, mode: 'backup' | 'empty-import' = 'backup') => {
    const current = await cleanSession(mode === 'backup')
    if (!current.canSave) throw new Error('没有可写入的本机草稿。')
    try {
      const summary = await current.store.save(snapshot)
      if (session.current !== current) return
      nameRef.current = current.store.activeName
      updateSummary(summary)
      unsaved.current = false
      setStatus('saved')
    } catch (error) {
      if (error instanceof DraftConflict) {
        current.conflicted = true
        setStatus('conflict')
        throw new Error(mode === 'empty-import'
          ? '另一标签页已更新草稿。当前稿件未改动，请刷新后重新导入。'
          : '另一标签页已更新草稿，请先备份本页并刷新。')
      }
      throw new Error('未能写入本机，原草稿已保留。')
    }
  }, [cleanSession, updateSummary])

  const create = useCallback(async (snapshot: Snapshot) => {
    const current = await cleanSession()
    try {
      const summary = await current.store.create(snapshot)
      if (session.current !== current) return
      current.canSave = true
      nameRef.current = current.store.activeName
      updateSummary(summary)
      setActiveId(summary.id)
      setStatus(snapshot.state.markdown ? 'saved' : 'ready')
    } catch {
      throw new Error('未能在本机新建草稿，当前稿件已保留。')
    }
  }, [cleanSession, updateSummary])

  const switchTo = useCallback(async (id: string, prepare: (snapshot: Snapshot) => StudioState) => {
    const current = await cleanSession()
    try {
      const state = await current.store.switchTo(id, prepare)
      if (session.current === current) {
        current.canSave = true
        nameRef.current = current.store.activeName
        setActiveId(id)
        setStatus(state.markdown ? 'saved' : 'ready')
      }
      return state
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('要打开的草稿刚被另一标签页更新，请重试。')
      throw new Error('未能打开所选草稿，当前稿件已保留。')
    }
  }, [cleanSession])

  const remove = useCallback(async (draft: DraftSummary, blank: Snapshot, prepare: (snapshot: Snapshot) => StudioState) => {
    const current = await cleanSession()
    try {
      const replacement = await current.store.remove(draft, blank, prepare)
      if (session.current === current) {
        ++listing.current
        if (replacement) {
          setDrafts(replacement.remaining)
          current.canSave = true
          nameRef.current = current.store.activeName
          setActiveId(current.store.activeId)
          setStatus(replacement.state.markdown ? 'saved' : 'ready')
        } else {
          setDrafts((entries) => entries.filter(({ id }) => id !== draft.id))
        }
      }
      return replacement?.state ?? null
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('草稿已在另一标签页更新或删除。此次删除未执行；若本页有改动，请先备份再刷新。')
      throw new Error('未能删除所选草稿，当前稿件已保留。请重试。')
    }
  }, [cleanSession])

  const rename = useCallback(async (draft: DraftSummary, name: string) => {
    const current = await cleanSession()
    try {
      const summary = await current.store.rename(draft, name)
      if (session.current !== current) return
      nameRef.current = current.store.activeName
      updateSummary(summary)
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('草稿已在另一标签页更新或删除，重命名未执行。请刷新后重试。')
      throw new Error('未能重命名草稿，请重试。')
    }
  }, [cleanSession, updateSummary])

  const togglePin = useCallback(async (draft: DraftSummary, pinned: boolean) => {
    const current = await cleanSession()
    try {
      const summary = await current.store.setPinned(draft, pinned)
      if (session.current !== current) return
      updateSummary(summary)
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('草稿已在另一标签页更新或删除，标记未保存。请刷新后重试。')
      throw new Error('未能更新特别保存标记，请重试。')
    }
  }, [cleanSession, updateSummary])

  const duplicate = useCallback(async (draft: DraftSummary, prepare: (snapshot: Snapshot) => StudioState) => {
    const current = await cleanSession()
    try {
      const copied = await current.store.duplicate(draft, prepare)
      if (session.current === current) {
        current.canSave = true
        nameRef.current = current.store.activeName
        updateSummary(copied.summary)
        setActiveId(copied.summary.id)
        setStatus(copied.state.markdown ? 'saved' : 'ready')
      }
      return copied.state
    } catch (error) {
      if (error instanceof DraftConflict) throw new Error('这份草稿刚被另一标签页更新，复制未执行。请刷新后重试。')
      throw new Error('未能复制这份草稿，原稿已保留。')
    }
  }, [cleanSession, updateSummary])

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

  return {
    status, save, replace, drafts, activeId, create, switchTo, remove, rename, togglePin, duplicate, refresh, currentName,
  }
}

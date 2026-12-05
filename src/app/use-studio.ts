import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  CompatWarning,
  DocumentStats,
  ParsedDocument,
  PlatformDefinition,
  PlatformId,
  RenderFailure,
  RenderedDocument,
  TitleCandidate,
  TypesetRequest,
  WechatTemplateId,
} from '@/core/types'
import { DEFAULT_PLATFORM_ID, PLATFORMS } from '@/platforms/registry'
import { wechatBodyClipboardHtml } from '@/platforms/wechat/clipboard-html'
import type { StudioPorts } from './ports'
import { readMarkdownFile } from '@/features/source/import-markdown'
import { censusOf, parseInertArticleHtml, type ContentCensus } from '@/features/preview/content-census'
import { reassessWarnings } from '@/features/preview/assess'
import { compatibilityTargets } from '@/features/preview/issue-locations'
import { stripArticleSourceMarkers } from '@/core/render/source-markers'
import { embedClipboardImages } from '@/core/images/portable-image'
import { reviewPublishDocument, type PublishReviewResult } from '@/core/publish-review/review'
import {
  createInitialState,
  hasPlatformEdits,
  isEmptyDraft,
  isSyncedBodyPatch,
  reconcilePublishProgress,
  selectActiveDocument,
  selectActiveFailure,
  selectCopyBlockReason,
  selectPlatformResult,
  selectPreviewDocument,
  selectPatchBlockReason,
  selectStatus,
  selectSucceededPlatforms,
  selectActiveTemplate,
  selectTemplateBlockReason,
  selectTemplateEditWarning,
  studioReducer,
} from './studio-state'
import type { BodyPatch, CopyKind, PublishProgressUpdate, StudioEvent, StudioState, StudioStatus } from './studio-state'
import { escapeHtml, reasonOf } from './text'
import { captureDraft, draftChanged, draftDirty, DraftActionCancelled, restoreDraft, type DraftStore, type DraftSummary } from './draft-store'
import { decodeDraftBackup, downloadDraftBackup, encodeDraftBackup } from './draft-backup'
import { useDraftPersistence, type DraftStatus } from './use-draft-persistence'
import { configureLiveLink, followLiveLink, projectLiveBody, renderPortableBody, retryLiveLink } from './live-link'

const COPY_NOTICE_MS = 2000
const NO_WARNINGS: readonly CompatWarning[] = []

type TemplateApply = Extract<StudioEvent, { type: 'template/applied' }>

interface TemplateTrial {
  readonly template: WechatTemplateId
  readonly document: RenderedDocument
  readonly warning?: string | null
  readonly followCount?: number
}

interface PreparedTemplateTrial extends TemplateTrial {
  readonly snapshot: StudioState
  readonly event: TemplateApply
}

function canApplyTrial(trial: PreparedTemplateTrial, current: StudioState): boolean {
  const { snapshot } = trial
  return !current.typesetting && !current.typesetFailure &&
    current.platform === snapshot.platform && current.generation === snapshot.generation &&
    current.report === snapshot.report && current.revision === snapshot.revision &&
    current.bodyPatches === snapshot.bodyPatches && current.titleOverrides === snapshot.titleOverrides &&
    current.liveLink === snapshot.liveLink
}

interface ParseState {
  readonly document: ParsedDocument | null
  readonly error: string | null
}

export interface StudioApi {
  readonly state: StudioState
  readonly status: StudioStatus
  readonly draftStatus: DraftStatus
  readonly dirty: boolean
  readonly publishProgressDirty: boolean
  readonly saveDraft: () => Promise<boolean>
  readonly saveNamePrompt: { readonly value: string } | null
  readonly submitSaveName: (name: string | null) => void
  readonly unsavedPrompt: { readonly name: string | null } | null
  readonly answerUnsavedPrompt: (choice: UnsavedChoice) => void
  readonly restoringBackup: boolean
  readonly changingDraft: boolean
  readonly drafts: readonly DraftSummary[]
  readonly activeDraftId: string | null
  readonly refreshDrafts: () => Promise<void>
  readonly newDraft: () => Promise<void>
  readonly selectDraft: (id: string) => Promise<void>
  readonly deleteDraft: (draft: DraftSummary) => Promise<void>
  readonly renameDraft: (draft: DraftSummary, name: string) => Promise<void>
  readonly toggleDraftPin: (draft: DraftSummary, pinned: boolean) => Promise<void>
  readonly duplicateDraft: (draft: DraftSummary) => Promise<void>
  readonly exportBackup: () => Promise<void>
  readonly importBackup: (file: File) => Promise<boolean>
  readonly platforms: readonly PlatformDefinition[]
  readonly platform: PlatformDefinition
  readonly parsed: ParsedDocument | null
  readonly parseErrorMessage: string | null
  readonly stats: DocumentStats | null
  readonly titleCandidate: TitleCandidate | null
  readonly imageSources: readonly string[]
  readonly remoteImages: readonly string[]
  readonly warnings: readonly CompatWarning[]
  readonly publishReview: PublishReviewResult | null
  readonly contentBaseline: ContentCensus | null
  readonly document: RenderedDocument | null
  readonly failure: RenderFailure | null
  readonly succeededPlatforms: readonly PlatformId[]
  readonly copyBlockReason: string | null
  readonly titleBlockReason: string | null
  readonly setMarkdown: (markdown: string) => void
  readonly editTitle: (value: string) => void
  readonly titleInput: string
  readonly selectPlatform: (platform: StudioState['platform']) => void
  readonly updatePublishProgress: (platform: PlatformId, status: PublishProgressUpdate, advance?: boolean) => PlatformId | undefined
  readonly setAllPublishTargets: (selected: boolean) => void
  readonly templateTrial: TemplateTrial | null
  readonly tryTemplate: (template: WechatTemplateId) => string | null
  readonly cancelTemplateTrial: () => void
  readonly applyTemplateTrial: () => string | null
  readonly editBody: (html: string, plainText: string) => void
  readonly hasPlatformEdits: boolean
  readonly patchBlockReason: string | null
  readonly discardPatch: () => void
  readonly setLiveLinkTargets: (targets: readonly PlatformId[], followTemplate: boolean) => string | null
  readonly retryLiveLink: () => string | null
  readonly notice: StudioState['notice']
  readonly dismissNotice: () => void
  readonly runTypeset: () => void
  readonly importFiles: (files: readonly File[]) => Promise<void>
  readonly copy: (kind: CopyKind, previewWarnings: readonly CompatWarning[]) => Promise<void>
  readonly bindAsset: (raw: string, file: File) => void
  readonly unbindAsset: (raw: string) => void
  readonly dismissManualCopy: () => void
  readonly dismissImportNotice: () => void
}

function platformOf(id: StudioState['platform']): PlatformDefinition {
  return PLATFORMS.find((candidate) => candidate.id === id) ?? PLATFORMS[0]
}

function isRemoteSource(raw: string): boolean {
  return /^https?:\/\//i.test(raw.trim())
}

export function hasCopyableBody(document: RenderedDocument): boolean {
  // 空标签不算正文；分隔线等无文本节点仍是有效的富文本内容。
  return document.plainText.trim() !== '' || /<(?:hr|img)\b/.test(document.html)
}

function isCurrentBodyCopyRisk(warning: CompatWarning, plainText: string, body: Element | null): boolean {
  const evidence = warning.copyEvidence
  const richText = body?.textContent ?? ''
  if (evidence && typeof evidence.text === 'string' && evidence.text !== '') {
    if (evidence.kind === 'image-placeholder' || evidence.kind === 'visible-url') {
      return plainText.includes(evidence.text) || richText.includes(evidence.text)
    }
    if (evidence.kind === 'removed-link') {
      if (!body) return false
      const locations = (warning.locations ?? []).flatMap((location) =>
        location.kind === 'source' ? [{ kind: 'block', span: location.block } as const] : [])
      return compatibilityTargets(body, locations).ranges.some((range) => range.toString().includes(evidence.text))
    }
  }

  // 排版结果可以来自已保存的旧版本草稿。只用旧渲染器明确标注的事实兜底，
  // 不把「后台可能不保留」等无补插标记的提醒当作已知丢图。
  if (warning.kind === 'image' && /已(?:在原位置插入|转为)补插标记/u.test(warning.message)) {
    return plainText.includes('［图片补插位：') || richText.includes('［图片补插位：')
  }
  if (warning.kind !== 'link' || !warning.message.includes('网址仍在正文')) return false
  const url = /^原地址：(https?:\/\/.+?)。发布前/u.exec(warning.action)?.[1]
  if (!url) return false
  const short = /^https?:\/\/(www\..+)/i.exec(url)?.[1]
  return plainText.includes(url) || (short !== undefined && plainText.includes(short))
}

function revokeObjectUrl(url: string): void {
  if (url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

const hasIndexedDb = (): boolean => typeof indexedDB !== 'undefined'

function typesetInput(ports: StudioPorts, state: StudioState, platformTemplates = state.platformTemplates): TypesetRequest {
  return {
    markdown: state.markdown,
    titleOverride: null,
    assets: ports.createAssets(state.boundAssets),
    platformTemplates,
  }
}

/** 新建草稿保存时给命名框的建议名：排版标题优先，其次源稿首行标题。 */
function suggestedDraftName(state: StudioState): string {
  const source = state.markdown.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u, '')
  const firstLine = source.trimStart().split(/\r?\n/u, 1)[0].replace(/^#{1,6}\s+/u, '').trim()
  return state.report?.title?.trim() || firstLine || '未命名草稿'
}

export type UnsavedChoice = 'save' | 'discard' | 'cancel'

export function useStudio(ports: StudioPorts): StudioApi {
  const [state, setState] = useState(() => createInitialState({ platform: DEFAULT_PLATFORM_ID }))
  const [templateTrial, setTemplateTrial] = useState<PreparedTemplateTrial | null>(null)
  const cancelTemplateTrial = useCallback(() => setTemplateTrial(null), [])
  // Commit in event order even before React renders: an immediate copy or typeset must see
  // the last confirmed composition/input; late work must never write to a newer source.
  const stateRef = useRef(state)
  const ownedObjectUrls = useRef(new Map<string, Blob>())
  const replacingDraft = useRef<Promise<unknown> | null>(null)
  // 最近一次成功写入或打开的稿件；手动保存靠它判断编辑器里还有没有未保存的改动。
  const savedRef = useRef<StudioState>(state)
  const savingDraft = useRef<Promise<boolean> | null>(null)
  const [savedPublishProgress, setSavedPublishProgress] = useState(state.publishProgress)
  const [restoringBackup, setRestoringBackup] = useState(false)
  const [changingDraft, setChangingDraft] = useState(false)
  const [saveNamePrompt, setSaveNamePrompt] = useState<{ value: string } | null>(null)
  const nameAnswer = useRef<((name: string | null) => void) | null>(null)
  const [unsavedPrompt, setUnsavedPrompt] = useState<{ name: string | null } | null>(null)
  const unsavedAnswer = useRef<((choice: UnsavedChoice) => void) | null>(null)
  const restore = useCallback((store: DraftStore) => {
    if (!store.snapshot) return
    const restored = restoreDraft(store.snapshot, stateRef.current, ownedObjectUrls.current)
    setTemplateTrial(null)
    savedRef.current = restored
    setSavedPublishProgress(restored.publishProgress)
    stateRef.current = restored
    setState(restored)
  }, [])
  const {
    status: draftStatus, dirty, markDirty, save: saveDraftRecord, replace, detach: detachDraft, drafts,
    activeId: activeDraftId, create: createDraftRecord, switchTo: switchDraftRecord, remove: removeDraftRecord,
    refresh: refreshDrafts, rename: renameDraftRecord, togglePin: toggleDraftPinRecord,
    duplicate: duplicateDraftRecord, currentName: currentDraftName, currentId: currentDraftId,
  } = useDraftPersistence(restore)
  const commit = useCallback((updated: StudioState, previous: StudioState) => {
    if (replacingDraft.current || updated === previous) return
    const next = reconcilePublishProgress(previous, updated)
    stateRef.current = next
    setState(next)
    setTemplateTrial((trial) => trial && !canApplyTrial(trial, next) ? null : trial)
    markDirty(draftDirty(savedRef.current, next))
  }, [markDirty])
  const dispatch = useCallback((event: StudioEvent) => {
    const previous = stateRef.current
    const next = studioReducer(previous, event)
    if (next !== previous) commit(followLiveLink(next, event, ports), previous)
  }, [commit, ports])
  const setLiveLinkTargets = useCallback((targets: readonly PlatformId[], followTemplate: boolean): string | null => {
    const snapshot = stateRef.current
    try {
      commit(configureLiveLink(snapshot, targets, ports, followTemplate), snapshot)
      return null
    } catch (error) {
      return `未更新联动，目标平台草稿保持原样。${reasonOf(error)}`
    }
  }, [commit, ports])
  const retryLiveTargets = useCallback((): string | null => {
    const snapshot = stateRef.current
    commit(retryLiveLink(snapshot, ports), snapshot)
    return stateRef.current.liveLink?.error ?? null
  }, [commit, ports])
  const dismissNotice = useCallback(() => {
    dispatch({ type: 'notice/dismissed' })
  }, [dispatch])
  const typesetTimer = useRef<number | null>(null)
  const noticeTimer = useRef<number | null>(null)
  const importRequest = useRef(0)
  const copyRequest = useRef(0)
  const backupRequest = useRef(0)

  const installDraft = useCallback((next: StudioState, images: ReadonlyMap<string, Blob>, saved = true) => {
    ++importRequest.current
    ++copyRequest.current
    ++backupRequest.current
    if (noticeTimer.current !== null) {
      window.clearTimeout(noticeTimer.current)
      noticeTimer.current = null
    }
    for (const [url, image] of images) ownedObjectUrls.current.set(url, image)
    setTemplateTrial(null)
    stateRef.current = next
    setState(next)
    setSavedPublishProgress(next.publishProgress)
    if (saved) {
      savedRef.current = next
      markDirty(false)
    } else {
      // 导入的内容还没写进草稿箱：仍按未保存处理，保存时才命名建档。
      markDirty(true)
    }
  }, [markDirty])

  const changeDraft = useCallback(async (
    load: (initial: StudioState, images: Map<string, Blob>) => StudioState | null | Promise<StudioState | null>,
    { saved = true }: { readonly saved?: boolean } = {},
  ) => {
    const previous = stateRef.current
    if (replacingDraft.current || previous.typesetting) throw new Error('当前稿件正在处理，请完成后再试。')
    const initial = createInitialState({ platform: DEFAULT_PLATFORM_ID })
    const images = new Map<string, Blob>()
    setChangingDraft(true)
    try {
      const operation = Promise.resolve(load(initial, images))
      replacingDraft.current = operation
      const next = await operation
      if (next) installDraft({ ...next, generation: previous.generation + 1 }, images, saved)
    } catch (error) {
      for (const url of images.keys()) revokeObjectUrl(url)
      throw error
    } finally {
      replacingDraft.current = null
      setChangingDraft(false)
    }
  }, [installDraft])

  // 手动保存：先问名字再写入；已有草稿沿用当前名，重命名请用草稿箱的重命名。
  const askSaveName = useCallback((suggestion: string) => new Promise<string | null>((resolve) => {
    nameAnswer.current?.(null)
    nameAnswer.current = resolve
    setSaveNamePrompt({ value: suggestion })
  }), [])

  const submitSaveName = useCallback((name: string | null) => {
    const resolve = nameAnswer.current
    nameAnswer.current = null
    setSaveNamePrompt(null)
    resolve?.(name)
  }, [])

  const askUnsaved = useCallback((name: string | null) => new Promise<UnsavedChoice>((resolve) => {
    unsavedAnswer.current?.('cancel')
    unsavedAnswer.current = resolve
    setUnsavedPrompt({ name })
  }), [])

  const answerUnsavedPrompt = useCallback((choice: UnsavedChoice) => {
    const resolve = unsavedAnswer.current
    unsavedAnswer.current = null
    setUnsavedPrompt(null)
    resolve?.(choice)
  }, [])

  const saveDraft = useCallback((): Promise<boolean> => {
    if (savingDraft.current) return savingDraft.current
    const saving = (async () => {
      if (replacingDraft.current) throw new Error('当前稿件正在处理，请稍后再保存。')
      const snapshot = stateRef.current
      const captured = captureDraft(snapshot, ownedObjectUrls.current, currentDraftName())
      if (currentDraftId() === null) {
        const name = await askSaveName(suggestedDraftName(snapshot))
        if (name === null) return false
        if (replacingDraft.current || currentDraftId() !== null || stateRef.current.generation !== snapshot.generation) {
          throw new Error('命名期间稿件已切换，请重新保存。')
        }
        await createDraftRecord({ ...captured, name })
      } else {
        await saveDraftRecord(captured)
      }
      savedRef.current = snapshot
      setSavedPublishProgress(snapshot.publishProgress)
      markDirty(draftDirty(snapshot, stateRef.current))
      return true
    })().finally(() => { savingDraft.current = null })
    savingDraft.current = saving
    return saving
  }, [askSaveName, createDraftRecord, currentDraftId, currentDraftName, markDirty, saveDraftRecord])

  // 保存完成后再判断还有哪些改动需要用户选择，包括写入期间的新增编辑。
  const confirmLeave = useCallback(async (): Promise<boolean> => {
    if (savingDraft.current) await savingDraft.current.catch(() => {})
    while (!replacingDraft.current) {
      if (!draftDirty(savedRef.current, stateRef.current)) return true
      const choice = await askUnsaved(currentDraftName())
      if (choice === 'cancel') return false
      if (choice === 'discard') return true
      if (!(await saveDraft())) return false
    }
    return false
  }, [askUnsaved, currentDraftName, saveDraft])

  const newDraft = useCallback(async () => {
    if (!(await confirmLeave())) throw new DraftActionCancelled()
    await changeDraft((initial) => {
      detachDraft()
      return initial
    })
  }, [changeDraft, confirmLeave, detachDraft])

  const selectDraft = useCallback(async (id: string) => {
    if (id === activeDraftId) return
    if (!(await confirmLeave())) throw new DraftActionCancelled()
    await changeDraft((initial, images) => switchDraftRecord(id, (snapshot) => restoreDraft(snapshot, initial, images)))
  }, [activeDraftId, changeDraft, confirmLeave, switchDraftRecord])

  const deleteDraft = useCallback((draft: DraftSummary) => changeDraft(async (initial, images) => {
    const replacement = await removeDraftRecord(draft, (snapshot) => restoreDraft(snapshot, initial, images))
    if (replacement) return replacement
    // 删掉最后一篇时编辑器换成未保存的新稿；删别的稿不影响正在编辑的内容。
    return draft.id === activeDraftId ? initial : null
  }), [activeDraftId, changeDraft, removeDraftRecord])

  const renameDraft = useCallback((draft: DraftSummary, name: string) => changeDraft(async () => {
    await renameDraftRecord(draft, name)
    return null
  }), [changeDraft, renameDraftRecord])

  const toggleDraftPin = useCallback((draft: DraftSummary, pinned: boolean) => changeDraft(async () => {
    await toggleDraftPinRecord(draft, pinned)
    return null
  }), [changeDraft, toggleDraftPinRecord])

  const duplicateDraft = useCallback(async (draft: DraftSummary) => {
    if (!(await confirmLeave())) throw new DraftActionCancelled()
    await changeDraft((initial, images) =>
      duplicateDraftRecord(draft, (snapshot) => restoreDraft(snapshot, initial, images)))
  }, [changeDraft, confirmLeave, duplicateDraftRecord])

  const exportBackup = useCallback(async () => {
    const snapshot = stateRef.current
    if (isEmptyDraft(snapshot)) throw new Error('还没有可备份的草稿。')
    const backup = await encodeDraftBackup(captureDraft({ ...snapshot, liveLink: null }, ownedObjectUrls.current, currentDraftName()))
    downloadDraftBackup(backup)
  }, [currentDraftName])

  const importBackup = useCallback(async (file: File) => {
    const request = ++backupRequest.current
    const beforeRead = stateRef.current
    const beforeDraftId = currentDraftId()
    const snapshot = await decodeDraftBackup(file)
    if (savingDraft.current || unsavedAnswer.current) {
      throw new Error('当前稿件正在保存或等待命名、确认。请完成后重新恢复。')
    }
    const previous = stateRef.current
    if (request !== backupRequest.current || currentDraftId() !== beforeDraftId ||
      draftChanged(beforeRead, previous) || beforeRead.generation !== previous.generation ||
      replacingDraft.current || beforeRead.typesetting || previous.typesetting) {
      throw new Error('读取期间稿件已变化或正在排版，请重试。')
    }
    if (!isEmptyDraft(previous) && !window.confirm('恢复备份会替换当前原稿、六平台成稿、草稿名及本地图片。确定恢复吗？')) return false

    const images = new Map<string, Blob>()
    const next = {
      ...restoreDraft(snapshot, createInitialState({ platform: DEFAULT_PLATFORM_ID }), images, true),
      generation: previous.generation + 1,
    }
    setRestoringBackup(true)
    try {
      const replacement = replace(captureDraft(next, images, snapshot.name ?? currentDraftName()))
      replacingDraft.current = replacement
      await replacement
      installDraft(next, images)
      return true
    } catch (error) {
      for (const url of images.keys()) revokeObjectUrl(url)
      throw error
    } finally {
      replacingDraft.current = null
      setRestoringBackup(false)
    }
  }, [currentDraftId, currentDraftName, installDraft, replace])

  useEffect(() => {
    const bound = new Set(Object.values(state.boundAssets))
    const patchHtml = Object.values(state.bodyPatches).flatMap(({ html, baseline }) => [html, baseline.html])
    const retainedHtml = [...patchHtml, ...Object.values(state.retainedDocuments).map((document) => document.html)]
    for (const { outcome } of state.report?.results ?? []) {
      if (outcome.ok) retainedHtml.push(outcome.document.html)
    }
    // Old previews remain visible until replaced or explicitly discarded.
    for (const url of ownedObjectUrls.current.keys()) {
      if (bound.has(url) || retainedHtml.some((html) => html.includes(`src="${url}"`))) continue
      revokeObjectUrl(url)
      ownedObjectUrls.current.delete(url)
    }
  }, [state.bodyPatches, state.boundAssets, state.report, state.retainedDocuments])

  useEffect(() => {
    const objectUrls = ownedObjectUrls.current
    return () => {
      if (typesetTimer.current !== null) {
        window.clearTimeout(typesetTimer.current)
      }
      if (noticeTimer.current !== null) {
        window.clearTimeout(noticeTimer.current)
      }
      for (const url of objectUrls.keys()) revokeObjectUrl(url)
      objectUrls.clear()
    }
  }, [])

  const parsed = useMemo<ParseState>(() => {
    if (state.markdown.trim() === '') {
      return { document: null, error: null }
    }
    try {
      return { document: ports.parse(state.markdown), error: null }
    } catch (error) {
      return { document: null, error: reasonOf(error) }
    }
  }, [ports, state.markdown])

  const imageSources = useMemo<readonly string[]>(() => {
    if (!parsed.document) {
      return []
    }
    try {
      return ports.collectImages(parsed.document)
    } catch {
      // 取不到图片清单不影响排版与复制，配对区退化为空清单。
      return []
    }
  }, [ports, parsed.document])

  const setMarkdown = useCallback((markdown: string) => {
    dispatch({ type: 'source/changed', markdown })
  }, [dispatch])

  const editTitle = useCallback((value: string) => {
    dispatch({ type: 'title/edited', platform: state.platform, generation: state.generation, value })
  }, [dispatch, state.generation, state.platform])

  const selectPlatform = useCallback((platform: StudioState['platform']) => {
    dispatch({ type: 'platform/changed', platform })
  }, [dispatch])

  const updatePublishProgress = useCallback((platform: PlatformId, status: PublishProgressUpdate, advance = false) => {
    if (status === 'sent' && templateTrial) return
    const before = stateRef.current.platform
    dispatch({ type: 'publish/updated', platform, status, advance })
    const after = stateRef.current.platform
    return before !== after ? after : undefined
  }, [dispatch, templateTrial])

  const setAllPublishTargets = useCallback((selected: boolean) => {
    dispatch({ type: 'publish/targets-set', selected })
  }, [dispatch])

  const runTypeset = useCallback(() => {
    const snapshot = stateRef.current
    if (replacingDraft.current || snapshot.typesetting || isEmptyDraft(snapshot)) {
      return
    }
    dispatch({ type: 'typeset/started' })
    // 让「排版中」先渲染一帧：10k 字稿件的同步排版不该把状态提示吞掉。
    typesetTimer.current = window.setTimeout(() => {
      typesetTimer.current = null
      try {
        const report = ports.typeset(typesetInput(ports, snapshot))
        dispatch({ type: 'typeset/succeeded', report })
      } catch (error) {
        dispatch({ type: 'typeset/failed', reason: reasonOf(error), at: Date.now() })
      }
    }, 0)
  }, [dispatch, ports])

  const tryTemplate = useCallback((template: WechatTemplateId): string | null => {
    const snapshot = stateRef.current
    if (template === selectActiveTemplate(snapshot)) {
      setTemplateTrial(null)
      return null
    }
    const { platform } = snapshot
    const current = selectActiveDocument(snapshot)
    const blocked = selectTemplateBlockReason(snapshot)
    if (blocked) return blocked
    if (replacingDraft.current || !snapshot.report || snapshot.typesetFailure || selectCopyBlockReason(snapshot) ||
      !current || !hasCopyableBody(current)) return '当前成稿不能换版。请先生成当前平台可复制的正文。'
    try {
      const templates = { ...snapshot.platformTemplates, [platform]: template }
      const patch = snapshot.bodyPatches[platform]
      let event: TemplateApply
      if (!patch) {
        const report = ports.typeset(typesetInput(ports, snapshot, templates), platformOf(platform))
        const outcome = report.results.find((entry) => entry.platform === platform)?.outcome
        if (report.parseError) throw new Error(report.parseError)
        if (!outcome) throw new Error('没有生成新成稿。')
        if (!outcome.ok) throw new Error(outcome.failure.reason)
        if (!hasCopyableBody(outcome.document)) throw new Error('没有生成可复制正文。')
        const previous = selectPlatformResult(snapshot, platform)?.outcome
        if (previous?.ok && previous.document.plainText !== outcome.document.plainText) {
          return '换版会改变正文文字，已保留当前成稿。请核对源稿后再试。'
        }
        event = { type: 'template/applied', platform, template, baselineReport: snapshot.report, revision: snapshot.revision, document: outcome.document }
      } else {
        const synced = isSyncedBodyPatch(patch)
        const portableBody = synced ? patch.linkedMarkdown : projectLiveBody(snapshot, platform)
        const render = (platformTemplates: StudioState['platformTemplates']) => {
          const report = renderPortableBody({
            state: snapshot,
            platforms: [platform],
            markdown: portableBody,
            currentHtml: current.html,
            keepDraftImages: true,
            platformTemplates,
            ports,
          })
          const outcome = report.results.find((entry) => entry.platform === platform)?.outcome
          if (report.parseError) throw new Error(report.parseError)
          if (!outcome) throw new Error('没有生成新成稿。')
          if (!outcome.ok) throw new Error(outcome.failure.reason)
          if (!hasCopyableBody(outcome.document)) throw new Error('没有生成可复制正文。')
          return outcome.document
        }
        const styledDocument = render(templates)
        // 同步补丁的正文来自 Markdown，文字必须一致；手改补丁由投影保证文字，
        // 图片的 alt 文本等差异不应阻断换版。
        if (synced && styledDocument.plainText !== patch.plainText) {
          return '换版会改变正文文字，已保留成稿。请撤销相关改动后再试。'
        }
        const nextPatch: BodyPatch = {
          html: styledDocument.html,
          plainText: styledDocument.plainText,
          baseline: {
            html: styledDocument.html,
            warnings: styledDocument.warnings,
          },
          linkedMarkdown: portableBody,
        }
        const previous = selectPlatformResult(snapshot, platform)?.outcome
        if (!previous?.ok) throw new Error('没有找到当前平台的基准成稿。')
        let baseDocument = previous.document
        try {
          const baseReport = ports.typeset(typesetInput(ports, snapshot, templates), platformOf(platform))
          const baseOutcome = baseReport.results.find((entry) => entry.platform === platform)?.outcome
          if (!baseReport.parseError && baseOutcome?.ok && hasCopyableBody(baseOutcome.document) &&
            baseOutcome.document.plainText === previous.document.plainText) {
            baseDocument = baseOutcome.document
          }
        } catch {
          // 源稿基准重排失败时保留旧基准，仍应用已成功重排的同步正文补丁。
        }
        event = { type: 'template/applied', platform, template, baselineReport: snapshot.report, revision: snapshot.revision, document: baseDocument, bodyPatch: nextPatch }
      }
      const prepared = studioReducer(snapshot, event)
      const candidate = prepared === snapshot ? null : selectActiveDocument(prepared)
      if (!candidate) return '没有生成试排稿，当前成稿已保留。'
      const link = snapshot.liveLink
      setTemplateTrial({ template, snapshot, event, document: candidate, warning: selectTemplateEditWarning(snapshot),
        followCount: link?.followTemplate && link.source === platform ? link.targets.length : undefined })
      return null
    } catch (error) {
      return `未切换模板，当前成稿已保留。${reasonOf(error)}`
    }
  }, [ports])

  const applyTemplateTrial = useCallback((): string | null => {
    const snapshot = stateRef.current
    if (!templateTrial || replacingDraft.current || !canApplyTrial(templateTrial, snapshot)) {
      return '稿件已变化，未切换模板。请重新试排。'
    }
    dispatch(templateTrial.event)
    if (stateRef.current.platformTemplates[snapshot.platform] !== templateTrial.template) {
      return '稿件已变化，未切换模板。请重新试排。'
    }
    if (noticeTimer.current !== null) {
      window.clearTimeout(noticeTimer.current)
      noticeTimer.current = null
    }
    return null
  }, [dispatch, templateTrial])

  const originalBody = selectPlatformResult(state, state.platform)?.outcome
  const originalDocument = originalBody?.ok ? originalBody.document : null
  const originalHtml = originalDocument?.html ?? null
  const normalizedOriginalHtml = useMemo(() => {
    if (originalHtml === null) return null
    const template = window.document.createElement('template')
    template.innerHTML = originalHtml
    return template.innerHTML
  }, [originalHtml])
  const editBody = useCallback((html: string, plainText: string) => {
    const snapshot = stateRef.current
    // Delayed image reads must not install an edit into a replaced or discarded editor.
    if (!snapshot.report || snapshot.report !== state.report || snapshot.generation !== state.generation ||
      snapshot.platform !== state.platform || !originalDocument || selectPatchBlockReason(snapshot)) return
    const previous = snapshot.bodyPatches[snapshot.platform]
    const baseline = previous?.baseline ?? { html: originalDocument.html, warnings: originalDocument.warnings }
    const patch: BodyPatch = { ...previous, html: html === normalizedOriginalHtml ? originalDocument.html : html, plainText, baseline }
    dispatch({
      type: 'body/edited', platform: snapshot.platform, report: snapshot.report,
      revision: snapshot.revision, generation: snapshot.generation, patch,
    })
  }, [dispatch, normalizedOriginalHtml, originalDocument, state.generation, state.platform, state.report])

  const discardPatch = useCallback(() => {
    dispatch({ type: 'patch/discarded', platform: stateRef.current.platform })
  }, [dispatch])

  const importFiles = useCallback(async (files: readonly File[]) => {
    if (files.length === 0 || draftStatus === 'draft-unreadable') return
    const request = ++importRequest.current
    if (files.length !== 1) {
      dispatch({
        type: 'import/failed',
        message: '一次只能导入一份稿件。',
        detail: '请单独拖入一份 Markdown 或 TXT 文件，当前稿件已保留。',
      })
      return
    }
    const [file] = files
    const { revision, bodyPatches, titleOverrides } = stateRef.current
    const outcome = await readMarkdownFile(file)
    if (request !== importRequest.current) return
    const replacement = replacingDraft.current
    if (replacement) {
      try {
        await replacement
      } catch {
        if (request === importRequest.current) dispatch({
          type: 'import/failed',
          message: `未导入「${file.name}」：正在切换或恢复草稿。`,
          detail: '原稿已保留。如需导入，请重新选择文件。',
        })
      }
      return
    }
    const current = stateRef.current
    if (revision !== current.revision || bodyPatches !== current.bodyPatches || titleOverrides !== current.titleOverrides) {
      dispatch({
        type: 'import/failed',
        message: `未导入「${file.name}」：读取期间稿件有改动。`,
        detail: '当前源稿保持原样。如需替换，请重新选择文件。',
      })
      return
    }
    if (outcome.ok) {
      const imported = { type: 'import/succeeded', markdown: outcome.markdown, fileName: outcome.fileName } as const
      if (activeDraftId !== null || hasIndexedDb()) {
        if (!(await confirmLeave())) return
        try {
          await changeDraft((initial) => {
            // 导入的内容先留在编辑器里：草稿箱只在用户点「保存」时新增记录，原稿不会被悄悄覆盖。
            detachDraft()
            const next = studioReducer(initial, imported)
            return { ...next, importNotice: next.importNotice && { ...next.importNotice, detail: '已载入编辑器，点「保存草稿」并命名后才会进入草稿箱。' } }
          }, { saved: false })
        } catch (error) {
          if (error instanceof DraftActionCancelled) return
          if (request === importRequest.current) dispatch({ type: 'import/failed', message: `未导入「${file.name}」。`, detail: reasonOf(error) })
        }
        return
      }
      if (!isEmptyDraft(current)) {
        // Without IndexedDB the workspace can still be used in single-draft mode, with explicit confirmation.
        if (!window.confirm(`本机草稿箱不可用。导入「${outcome.fileName}」会替换当前原稿和成稿，请确认已备份。是否替换？`)) return
        if (current !== stateRef.current) return
      }
      if (typesetTimer.current !== null) {
        window.clearTimeout(typesetTimer.current)
        typesetTimer.current = null
      }
      dispatch(imported)
      return
    }
    dispatch({ type: 'import/failed', message: outcome.message, detail: outcome.detail })
  }, [activeDraftId, changeDraft, confirmLeave, detachDraft, dispatch, draftStatus])

  const copy = useCallback(
    async (kind: CopyKind, previewWarnings: readonly CompatWarning[]) => {
      const snapshot = stateRef.current
      const document = selectActiveDocument(snapshot)
      if (!document || selectCopyBlockReason(snapshot, kind) !== null) return
      const platform = snapshot.platform
      const payload = kind === 'title'
        ? document.title === null ? null : { html: `<p>${escapeHtml(document.title)}</p>`, plainText: document.title }
        : hasCopyableBody(document) ? { html: stripArticleSourceMarkers(document.html), plainText: document.plainText } : null
      if (!payload) return

      const review = reviewPublishDocument(document)
      const { capabilities, name } = platformOf(platform)
      const label = kind === 'title' ? '标题' : '正文'
      const notices: string[] = []
      if (kind === 'body') {
        // 表格的纯文本可能不含补插标记；富文本也需要核对。外链文字限原块，
        // 避免删掉链接后另一段同名文字触发旧提醒。搜狐外链由发布预检统一提示。
        const body = document.warnings.length ? parseInertArticleHtml(document.html) : null
        const risks = [
          ...previewWarnings,
          ...reassessWarnings(document.warnings, document.html, capabilities)
            .filter((warning) => isCurrentBodyCopyRisk(warning, payload.plainText, body)),
        ]
        if (risks.length > 0) {
          const examples = [...new Set(risks.map(({ message, action }) => `${message}\n${action}`))].slice(0, 2)
          notices.push(`${name}兼容性提示（${risks.length} 项）：\n${examples.join('\n')}\n详情与位置请查看「发布前总览」的兼容性清单。`)
        }
      }
      if (review.status === 'unavailable') {
        notices.push(`当前成稿未能完成${name}发布预检，请先人工核对平台规则。`)
      } else {
        // 同一字句可能命中多条规则；确认框只计一次，完整规则仍在预检详情。
        const locations = new Set(review.findings
          .filter(({ unit }) => kind === 'title' ? unit === -1 : unit >= 0)
          .map(({ unit, start, end }) => `${unit}:${start}:${end}`))
        if (locations.size > 0) {
          notices.push(`当前${label}发现 ${locations.size} 项疑似风险，可能不符合${name}的发布规则。请先查看「发布前总览」并核对。`)
        }
      }
      if (notices.length > 0) {
        if (!window.confirm(`${notices.join('\n\n')}\n\n仍要复制${label}吗？本提示不代表平台审核结论。`)) return
        if (snapshot !== stateRef.current) return
      }

      const request = ++copyRequest.current
      const isCurrent = () => {
        const current = stateRef.current
        return request === copyRequest.current && current.revision === snapshot.revision &&
          current.report === snapshot.report && current.bodyPatches === snapshot.bodyPatches &&
          current.titleOverrides === snapshot.titleOverrides && current.platform === platform && selectCopyBlockReason(current, kind) === null
      }
      if (noticeTimer.current !== null) {
        window.clearTimeout(noticeTimer.current)
        noticeTimer.current = null
      }
      dispatch({ type: 'copy/cleared' })
      dispatch({ type: 'copy/manual-dismissed' })

      try {
        let html = payload.html
        if (kind === 'body' && /\bblob:/i.test(html)) {
          html = await embedClipboardImages(html, ownedObjectUrls.current)
          if (!isCurrent()) return
        }
        if (platform === 'wechat' && kind === 'body') html = wechatBodyClipboardHtml(html)
        const result = await ports.copyRichText({ ...payload, html })
        if (!isCurrent()) return
        if (result.ok) {
          dispatch({ type: 'copy/succeeded', kind, platform, mode: result.mode })
          noticeTimer.current = window.setTimeout(() => {
            noticeTimer.current = null
            dispatch({ type: 'copy/cleared' })
          }, COPY_NOTICE_MS)
          return
        }
        dispatch({ type: 'copy/failed', kind, platform, reason: result.reason, manualText: result.manualText })
      } catch (error) {
        if (!isCurrent()) return
        dispatch({
          type: 'copy/failed',
          kind,
          platform,
          reason: `浏览器没有完成复制：${reasonOf(error)}`,
          manualText: payload.plainText,
        })
      }
    },
    [dispatch, ports],
  )

  const bindAsset = useCallback((raw: string, file: File) => {
    if (replacingDraft.current) return
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      dispatch({
        type: 'assets/failed',
        message: `当前浏览器不支持本地预览地址，无法配对 ${raw}；可以改用 HTTPS 外链，或排版后在平台编辑器里手动补插。`,
      })
      return
    }
    const url = URL.createObjectURL(file)
    ownedObjectUrls.current.set(url, file)
    dispatch({ type: 'assets/bound', raw, url })
  }, [dispatch])

  const unbindAsset = useCallback((raw: string) => {
    dispatch({ type: 'assets/unbound', raw })
  }, [dispatch])

  const dismissManualCopy = useCallback(() => {
    dispatch({ type: 'copy/manual-dismissed' })
  }, [dispatch])

  const dismissImportNotice = useCallback(() => {
    dispatch({ type: 'import/notice-cleared' })
  }, [dispatch])

  // Ctrl/Cmd + Enter：任何位置都能触发一键排版。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Some Chromium IME confirmation keydowns report 229 before isComposing flips.
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) ||
        window.document.querySelector('dialog[open]')) return
      event.preventDefault()
      runTypeset()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [runTypeset])

  const platform = platformOf(state.platform)
  const document = selectPreviewDocument(state)
  const activeCapabilities = platform.capabilities
  // 兼容性提示跟着当前成稿实时重算：编辑后删掉的链接、表格不只留在旧快照里。
  // 成稿文字用字符串比较即可，计算只在 html、警告或平台变化时发生。
  const baseWarnings = document?.warnings ?? NO_WARNINGS
  const warnings = useMemo(
    () => document ? reassessWarnings(baseWarnings, document.html, activeCapabilities) : NO_WARNINGS,
    [activeCapabilities, baseWarnings, document],
  )
  const failure = selectActiveFailure(state)
  const titleCandidate = parsed.document?.title ?? null
  const sharedCopyBlockReason = selectCopyBlockReason(state)
  const baselineReviews = useMemo(() => {
    const reviews = new Map<PlatformId, PublishReviewResult>()
    for (const { platform: id, outcome } of state.report?.results ?? []) {
      if (outcome.ok) reviews.set(id, reviewPublishDocument(outcome.document))
    }
    return reviews
  }, [state.report])
  const bodyPatch = state.bodyPatches[state.platform]
  const baselineHtml = bodyPatch?.baseline.html ?? originalHtml
  const contentBaseline = useMemo(() => baselineHtml === null ? null : censusOf(baselineHtml), [baselineHtml])
  const titleOverride = state.titleOverrides[state.platform]
  const publishReview = useMemo(() => {
    if (sharedCopyBlockReason !== null || !originalBody?.ok) return null
    if (!bodyPatch && titleOverride === undefined) return baselineReviews.get(state.platform) ?? null
    return reviewPublishDocument({
      ...originalBody.document,
      html: bodyPatch?.html ?? originalBody.document.html,
      plainText: bodyPatch?.plainText ?? originalBody.document.plainText,
      title: titleOverride === undefined ? originalBody.document.title : titleOverride.trim() || null,
    })
  }, [baselineReviews, bodyPatch, originalBody, sharedCopyBlockReason, state.platform, titleOverride])
  const copyBlockReason = sharedCopyBlockReason ?? (document && !hasCopyableBody(document)
    ? '这篇稿子没有可复制的正文；请在当前成稿中补充正文。'
    : null)
  const titleBlockReason = selectCopyBlockReason(state, 'title') ?? (document?.title === null
    ? '这篇稿子没有标题；请在当前成稿中填写标题。'
    : null)
  const remoteImages = imageSources.filter(isRemoteSource)

  return {
    state,
    status: selectStatus(state),
    draftStatus,
    dirty,
    publishProgressDirty: PLATFORMS.some(({ id }) => state.publishProgress[id] !== savedPublishProgress[id]),
    saveDraft,
    saveNamePrompt,
    submitSaveName,
    unsavedPrompt,
    answerUnsavedPrompt,
    restoringBackup,
    changingDraft,
    drafts,
    activeDraftId,
    refreshDrafts,
    newDraft,
    selectDraft,
    deleteDraft,
    renameDraft,
    toggleDraftPin,
    duplicateDraft,
    exportBackup,
    importBackup,
    platforms: PLATFORMS,
    platform,
    parsed: parsed.document,
    parseErrorMessage: parsed.error,
    stats: parsed.document?.stats ?? state.report?.stats ?? null,
    titleCandidate,
    imageSources,
    remoteImages,
    warnings,
    publishReview,
    contentBaseline: sharedCopyBlockReason === null && state.typesetFailure === null ? contentBaseline : null,
    document,
    failure,
    succeededPlatforms: selectSucceededPlatforms(state),
    copyBlockReason,
    titleBlockReason,
    setMarkdown,
    editTitle,
    titleInput: titleOverride ?? document?.title ?? '',
    selectPlatform,
    updatePublishProgress,
    setAllPublishTargets,
    templateTrial: changingDraft || restoringBackup ? null : templateTrial,
    tryTemplate,
    cancelTemplateTrial,
    applyTemplateTrial,
    editBody,
    hasPlatformEdits: hasPlatformEdits(state),
    patchBlockReason: selectPatchBlockReason(state),
    discardPatch,
    setLiveLinkTargets,
    retryLiveLink: retryLiveTargets,
    notice: state.notice,
    dismissNotice,
    runTypeset,
    importFiles,
    copy,
    bindAsset,
    unbindAsset,
    dismissManualCopy,
    dismissImportNotice,
  }
}

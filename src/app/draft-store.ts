import { PLATFORM_IDS, type PlatformId } from '@/core/types'
import { inspectImageSource, inspectUrl } from '@/core/security/policy'
import { WECHAT_TEMPLATES } from '@/platforms/wechat/theme'
import type { PublishProgress, StudioState } from './studio-state'

const DATABASE = 'typeset-studio'
const STORE = 'drafts'
const KEY = 'current'
const ACTIVE_KEY = 'library:active'
const SUMMARY_PREFIX = 'summary:'
const VERSION = 1
const MAX_INLINE_STATE_COST = 16 * 1024 * 1024
export const DRAFT_NAME_MAX = 100
// 摘要里保留的正文片段长度：够按内容找到稿子，又不至于让列表读取变重。
export const DRAFT_EXCERPT_MAX = 120

/**
 * 从源稿里取一段纯文字摘录，供草稿箱按正文搜索。
 * 只做去标记和压缩空白，不追求还原排版；空稿返回空串。
 */
export function draftExcerpt(markdown: string, max = DRAFT_EXCERPT_MAX): string {
  const body = markdown
    .replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u, '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`[^`\n]*`/gu, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gmu, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gmu, '')
    .replace(/\|/gu, ' ')
    .replace(/[*_~]+/gu, '')
  return Array.from(body.replace(/\s+/gu, ' ').trim()).slice(0, max).join('')
}

// A draft name is optional: without one the list keeps deriving a title from the article.
export function normalizeDraftName(value: string | null | undefined): string {
  if (!value) return ''
  return Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, DRAFT_NAME_MAX).join('')
}

const SAVED_FIELDS = [
  'markdown', 'sourceLocked', 'platform', 'revision', 'report', 'platformTemplates',
  'typesetBaselines', 'retainedDocuments', 'titleOverrides', 'bodyPatches', 'boundAssets', 'liveLink',
] as const satisfies readonly (keyof StudioState)[]

type DraftState = Pick<StudioState, typeof SAVED_FIELDS[number]>
export interface DraftSnapshot {
  readonly version: typeof VERSION
  readonly state: DraftState
  readonly images: ReadonlyMap<string, Blob>
  readonly name?: string
  /** Same-browser workflow metadata; not included in portable article backups. */
  readonly publishProgress?: PublishProgress
}

export function draftChanged(previous: StudioState, next: StudioState): boolean {
  return (previous.publishProgress !== next.publishProgress || SAVED_FIELDS.some((field) => previous[field] !== next[field])) &&
    (previous.markdown !== '' || next.markdown !== '')
}

/** 编辑器里是否还有没写进草稿箱的改动；手动保存用它决定「未保存」提示和离开前确认。 */
export function draftDirty(saved: StudioState, current: StudioState): boolean {
  // 切换平台只是查看位置，不计入未保存改动；保存时仍会一起写入。
  return saved.publishProgress !== current.publishProgress ||
    SAVED_FIELDS.some((field) => field !== 'platform' && saved[field] !== current[field])
}

function mapDraftImages(state: DraftState, mapUrl: (url: string) => string, portable = false): DraftState {
  const { report, liveLink } = state
  const mapHtml = (html: string) => {
    if (!portable) return html.replace(/(<img\b[^>]*?\ssrc=")(blob:[^"]+)(")/gi,
      (_, before: string, url: string, after: string) => `${before}${mapUrl(url)}${after}`)
    const template = document.createElement('template')
    template.innerHTML = html
    const images = template.content.querySelectorAll('img[src^="blob:"]')
    if (images.length === 0) return html
    for (const image of images) image.setAttribute('src', mapUrl(image.getAttribute('src') ?? ''))
    return template.innerHTML
  }
  const mapDocument = <T extends { readonly html: string }>(document: T): T => ({ ...document, html: mapHtml(document.html) })
  return {
    ...state,
    boundAssets: Object.fromEntries(Object.entries(state.boundAssets).map(([raw, url]) => [raw, mapUrl(url)])),
    report: report && { ...report, results: report.results.map((entry) => entry.outcome.ok
      ? { ...entry, outcome: { ok: true, document: mapDocument(entry.outcome.document) } }
      : entry) },
    retainedDocuments: Object.fromEntries(Object.entries(state.retainedDocuments).map(([id, doc]) => [id, mapDocument(doc)])),
    bodyPatches: Object.fromEntries(Object.entries(state.bodyPatches).map(([id, patch]) => [id,
      { ...mapDocument(patch), baseline: mapDocument(patch.baseline) },
    ])),
    liveLink: liveLink?.pending ? { ...liveLink, pending: Object.fromEntries(Object.entries(liveLink.pending)
      .map(([id, issue]) => [id, issue.preview ? { ...issue, preview: mapDocument(issue.preview) } : issue])) } : liveLink,
  }
}

function draftFields(state: DraftState): DraftState {
  return {
    markdown: state.markdown, sourceLocked: state.sourceLocked, platform: state.platform, revision: state.revision,
    report: state.report, platformTemplates: state.platformTemplates, typesetBaselines: state.typesetBaselines,
    retainedDocuments: state.retainedDocuments, titleOverrides: state.titleOverrides, bodyPatches: state.bodyPatches,
    boundAssets: state.boundAssets, liveLink: state.liveLink,
  }
}

export function captureDraft(state: StudioState, ownedImages: ReadonlyMap<string, Blob>, name?: string | null): DraftSnapshot {
  const draft = draftFields(state)
  const images = new Map<string, Blob>()
  if (ownedImages.size) {
    mapDraftImages(draft, (url) => {
      const image = ownedImages.get(url)
      if (image) images.set(url, image)
      return url
    })
  }
  const normalized = normalizeDraftName(name)
  const { publishProgress } = state
  return { version: VERSION, state: draft, images, ...(normalized ? { name: normalized } : {}),
    ...(Object.keys(publishProgress).length ? { publishProgress } : {}) }
}

// The record is private to this origin, but is still parsed before any saved HTML reaches the DOM.
const htmlTags = new Set('a b blockquote br code del div em font h1 h2 h3 h4 h5 h6 hr i img li mark ol p pre s section span strike strong sub sup table tbody td th thead tr u ul'.split(' '))
const htmlAttributes = new Set('align alt class color dir face height size start style title type value width colspan rowspan rel target'.split(' '))
const metadataAttributes = new Set('article image code align table format title'.split(' ').map((name) => `data-uma-source-${name}`))

function isSafeHtml(html: string, images: ReadonlyMap<string, Blob>, portable: boolean, inlineImages?: Set<string>): boolean {
  const template = document.createElement('template')
  template.innerHTML = html
  return [...template.content.querySelectorAll('*')].every((element) =>
    htmlTags.has(element.localName) && element.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
    [...element.attributes].every(({ name, value }) => {
      if (name === 'src') {
        if (element.localName !== 'img') return false
        if (value.startsWith('blob:')) return images.has(value)
        if (portable && /^data:/i.test(value.trim())) {
          if (!/^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i.test(value)) return false
          inlineImages?.add(value)
        }
        return inspectImageSource(value).allowed && !/^blob:/i.test(value.trim())
      }
      if (name === 'href') return element.localName === 'a' && inspectUrl(value).allowed
      // App formatting uses inline declarations and gradients, not resource-loading CSS.
      if (name === 'style') return !/\\|\/\*|(?:url|image-set|image|expression|attr|var)\s*\(/i.test(value) &&
        (!portable || (element instanceof HTMLElement && Array.from(element.style).every((property) =>
          /^(?:background(?:-color|-image)?|border(?:-[a-z]+)*|box-(?:sizing|shadow)|color|display|font(?:-[a-z]+)*|(?:min-|max-)?(?:width|height)|letter-spacing|line-height|list-style-(?:type|position)|(?:margin|padding)(?:-[a-z]+)?|overflow(?:-[xy]|-wrap)?|text-(?:align|decoration(?:-line|-color|-style|-thickness)?|indent|shadow|transform|underline-offset)|vertical-align|white-space|word-(?:break|spacing|wrap))$/u.test(property))))
      return htmlAttributes.has(name) || metadataAttributes.has(name)
    }))
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
}
const text = (value: unknown): value is string => typeof value === 'string'
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const platform = (value: unknown): value is PlatformId => PLATFORM_IDS.some((id) => id === value)
const nullableText = (value: unknown): boolean => value === null || text(value)
const stats = (value: unknown): boolean => record(value) && number(value.characters) && number(value.blocks)
const span = (value: unknown): boolean => record(value) && number(value.start) && number(value.end)
const location = (value: unknown): boolean => record(value) && (value.kind === 'image' ? number(value.index)
  : value.kind === 'block' ? span(value.span) : value.kind === 'source' && span(value.span) && span(value.block))
const warnings = (value: unknown): boolean => Array.isArray(value) && value.every((entry: unknown) => record(entry) &&
  text(entry.id) && text(entry.kind) && text(entry.severity) && text(entry.message) && text(entry.action) &&
  text(entry.excerpt) && (entry.locations === undefined || (Array.isArray(entry.locations) && entry.locations.every(location))))
const platformRecord = (value: unknown, valid: (entry: unknown, id: string) => boolean): boolean =>
  record(value) && Object.entries(value).every(([id, entry]) => platform(id) && valid(entry, id))

function readPublishProgress(value: unknown): PublishProgress {
  return record(value) ? Object.fromEntries(Object.entries(value).filter(([id, status]) =>
    platform(id) && (status === 'pending' || status === 'sent' || status === 'changed'))) : {}
}

function liveLinkValue(value: unknown, html: (value: unknown) => boolean): boolean {
  if (!record(value) || !platform(value.source)) return false
  const targets = value.targets
  if (!Array.isArray(targets) || targets.length === 0) return false
  if (!targets.every((id) => platform(id) && id !== value.source)) return false
  if (new Set(targets).size !== targets.length) return false
  if (!(value.error === null || text(value.error)) || (value.stale !== undefined && typeof value.stale !== 'boolean') ||
    (value.followTemplate !== undefined && value.followTemplate !== true)) return false
  const unsynced = value.unsynced ?? []
  return Array.isArray(unsynced) &&
    unsynced.every((id) => platform(id) && targets.includes(id) && id !== value.source) &&
    (value.pending === undefined || platformRecord(value.pending, (issue, id) => unsynced.includes(id) &&
      record(issue) && text(issue.reason) && (issue.preview === undefined || record(issue.preview) &&
        html(issue.preview.html) && text(issue.preview.plainText) && warnings(issue.preview.warnings))))
}

export function isSnapshot(value: unknown, portable = false, inlineImages?: Set<string>): value is DraftSnapshot {
  if (!record(value) || value.version !== VERSION || !record(value.state) || !(value.images instanceof Map)) return false
  const { state, images } = value
  if (![...images].every(([url, blob]: [unknown, unknown]) => text(url) && url.startsWith('blob:') && blob instanceof Blob)) return false
  const html = (value: unknown): value is string => text(value) && isSafeHtml(value, images, portable, inlineImages)
  const baseline = (value: unknown): boolean => record(value) && html(value.html) && warnings(value.warnings)
  const rendered = (value: unknown, id: string): boolean => record(value) && value.platform === id &&
    nullableText(value.title) && text(value.plainText) && stats(value.stats) && baseline(value)
  const { report } = state
  return (!portable || Object.keys(state).every((key) => SAVED_FIELDS.some((field) => field === key))) &&
    text(state.markdown) && typeof state.sourceLocked === 'boolean' && platform(state.platform) &&
    number(state.revision) && platformRecord(state.titleOverrides, text) &&
    (value.name === undefined || (text(value.name) && normalizeDraftName(value.name) !== '' &&
      Array.from(value.name).length <= DRAFT_NAME_MAX)) &&
    platformRecord(state.platformTemplates, (value) => WECHAT_TEMPLATES.some(({ id }) => id === value)) &&
    platformRecord(state.bodyPatches, (value) => record(value) && html(value.html) && text(value.plainText) &&
      baseline(value.baseline) && (value.linkedMarkdown === undefined || text(value.linkedMarkdown)) &&
      (value.linkedSource === undefined || value.linkedSource === true)) &&
    platformRecord(state.typesetBaselines, (value) => record(value) && number(value.revision) && text(value.markdown)) &&
    platformRecord(state.retainedDocuments, rendered) && record(state.boundAssets) &&
    (state.liveLink === undefined || state.liveLink === null || liveLinkValue(state.liveLink, html)) &&
    Object.values(state.boundAssets).every((url) => text(url) && images.has(url)) &&
    (report === null || (record(report) && nullableText(report.title) && nullableText(report.parseError) &&
      (report.typesetAt === null || number(report.typesetAt)) && stats(report.stats) && number(report.durationMs) &&
      Array.isArray(report.results) && (!portable || report.results.length <= PLATFORM_IDS.length) && report.results.every((entry: unknown, index: number, entries: unknown[]) => {
        if (!record(entry) || !platform(entry.platform) || !record(entry.outcome)) return false
        if (portable && entries.slice(0, index).some((other) => record(other) && other.platform === entry.platform)) return false
        if (entry.outcome.ok === true) return rendered(entry.outcome.document, entry.platform)
        const { failure } = entry.outcome
        return entry.outcome.ok === false && record(failure) && failure.platform === entry.platform &&
          failure.code === 'render' && text(failure.reason)
      })))
}

export class DraftConflict extends Error {}

/** 用户在「保存 / 不保存 / 取消」里选了取消：界面保持原样，也不算失败。 */
export class DraftActionCancelled extends Error {
  constructor() {
    super('已取消此次操作。')
    this.name = 'DraftActionCancelled'
  }
}

export function restoreDraft(snapshot: DraftSnapshot, initial: StudioState, ownedImages: Map<string, Blob>, portable = false): StudioState {
  const urls = new Map<string, string>()
  try {
    const fields = draftFields(snapshot.state)
    const state = mapDraftImages(portable ? { ...fields, liveLink: null } : fields, (oldUrl) => {
      const existing = urls.get(oldUrl)
      if (existing) return existing
      const image = snapshot.images.get(oldUrl)
      if (!image) throw new Error('Missing draft image')
      const url = URL.createObjectURL(image)
      urls.set(oldUrl, url)
      ownedImages.set(url, image)
      return url
    }, portable)
    const liveLink = state.liveLink ? { ...state.liveLink, stale: state.liveLink.stale ?? false,
      unsynced: state.liveLink.unsynced ?? [] } : null
    return { ...initial, ...state, liveLink, publishProgress: portable ? {} : readPublishProgress(snapshot.publishProgress), generation: state.report ? 1 : 0 }
  } catch (error) {
    for (const url of urls.values()) {
      URL.revokeObjectURL(url)
      ownedImages.delete(url)
    }
    throw error
  }
}

export interface DraftSummary {
  readonly id: string
  readonly title: string
  /** 正文摘录，用于按内容搜索；旧摘要没有该字段时按空串处理。 */
  readonly excerpt: string
  readonly updatedAt: number | null
  readonly revision: number | null
  /** 特别保存：列表置顶，删除时多一次确认；浏览器本地工作流元数据。 */
  readonly pinned: boolean
}

type StoredSummary = Omit<DraftSummary, 'revision' | 'pinned' | 'excerpt'> & {
  readonly revision?: number
  readonly pinned?: boolean
  readonly excerpt?: string
}

export interface DraftStore {
  readonly activeId: string | null
  readonly activeName: string | null
  /** 上次选中的草稿记录存在但读不出来；此时应提示用户换稿，而不是当成新稿覆盖。 */
  readonly unreadableId: string | null
  readonly snapshot: DraftSnapshot | null
  readonly initialDrafts: readonly DraftSummary[]
  list(): Promise<readonly DraftSummary[]>
  save(snapshot: DraftSnapshot): Promise<DraftSummary>
  create(snapshot: DraftSnapshot): Promise<DraftSummary>
  rename(draft: DraftSummary, name: string): Promise<DraftSummary>
  setPinned(draft: DraftSummary, pinned: boolean): Promise<DraftSummary>
  /** 以这篇草稿为底新建一份副本，并把它设为当前稿。 */
  duplicate<T>(draft: DraftSummary, prepare: (snapshot: DraftSnapshot) => T): Promise<{
    readonly state: T
    readonly summary: DraftSummary
  }>
  switchTo<T>(id: string, prepare: (snapshot: DraftSnapshot) => T): Promise<T>
  /** 删除目标；只有编辑器也要切换时才给 prepare，重开默认稿独立更新。 */
  remove<T>(draft: DraftSummary, prepare?: (snapshot: DraftSnapshot) => T): Promise<{
    readonly state: T | null
    readonly remaining: readonly DraftSummary[]
  } | null>
  close(): void
}

function largeState(state: DraftState): boolean {
  const pending: unknown[] = [state]
  let cost = 0
  while (pending.length > 0) {
    const value = pending.pop()
    cost += typeof value === 'string' ? value.length + 1 : 8
    if (cost > MAX_INLINE_STATE_COST) return true
    if (Array.isArray(value)) {
      for (const item of value as unknown[]) pending.push(item)
    } else if (record(value)) {
      for (const [key, entry] of Object.entries(value)) {
        cost += key.length
        pending.push(entry)
      }
    }
  }
  return false
}

// IndexedDB structured clone has per-record IPC limits; a Blob is stored out of line.
// Compress large drafts before opening the CAS transaction to reduce disk usage.
// Keep ordinary snapshots and old records unchanged.
async function storeLargeDraft(snapshot: DraftSnapshot) {
  const text = new Blob([JSON.stringify(snapshot.state)])
  const state = await new Response(text.stream().pipeThrough(new CompressionStream('gzip'))).blob()
  return { ...snapshot, state }
}

async function readSnapshot(value: unknown): Promise<DraftSnapshot | undefined> {
  if (record(value) && value.state instanceof Blob) {
    const state: unknown = await new Response(value.state.stream().pipeThrough(new DecompressionStream('gzip'))).json()
    value = { ...value, state }
  }
  return isSnapshot(value) ? value : undefined
}

const isDraftId = (value: unknown): value is string => text(value) && (value === KEY || /^draft:[a-f0-9]{32}$/u.test(value))
const summaryKey = (id: string) => `${SUMMARY_PREFIX}${id}`
const newDraftId = () => `draft:${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`

function draftTitle(snapshot: DraftSnapshot): string {
  const markdown = snapshot.state.markdown.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u, '')
  const firstLine = markdown.trimStart().split(/\r?\n/u, 1)[0].replace(/^#{1,6}\s+/u, '').trim()
  return snapshot.name || snapshot.state.report?.title?.trim() || firstLine || '未命名草稿'
}

function summarize(id: string, snapshot: DraftSnapshot, updatedAt: number | null, revision: number, pinned = false): DraftSummary {
  const title = draftTitle(snapshot)
  return {
    id, title: Array.from(title.slice(0, 240)).slice(0, 100).join(''), excerpt: draftExcerpt(snapshot.state.markdown),
    updatedAt, revision, pinned,
  }
}

function isSummary(value: unknown): value is StoredSummary {
  return record(value) && isDraftId(value.id) && text(value.title) &&
    (value.revision === undefined || number(value.revision)) &&
    (value.pinned === undefined || typeof value.pinned === 'boolean') &&
    (value.excerpt === undefined || text(value.excerpt)) &&
    (value.updatedAt === null || (number(value.updatedAt) && Number.isFinite(new Date(value.updatedAt).getTime())))
}

function readRecord(db: IDBDatabase, key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readonly')
    const request = transaction.objectStore(STORE).get(key)
    transaction.onabort = () => reject(transaction.error ?? new Error('Could not read draft'))
    transaction.oncomplete = () => resolve(request.result as unknown)
  })
}

async function readDraft(db: IDBDatabase, id: string) {
  return decodeRecord(await readRecord(db, id), id)
}

async function decodeRecord(stored: unknown, id: string) {
  if (id === KEY && stored === undefined) return { revision: 0, snapshot: null }
  if (!record(stored) || !number(stored.revision)) throw new Error('Unsupported draft record')
  const snapshot = await readSnapshot(stored.snapshot)
  if (!snapshot) throw new Error('Unsupported draft snapshot')
  return { revision: stored.revision, snapshot }
}

function revisionOf(value: unknown) {
  return value === undefined ? 0 : record(value) && number(value.revision) ? value.revision : null
}

interface LibraryRead {
  readonly summaries: readonly DraftSummary[]
  readonly legacy: unknown
}

// Read old summaries and their missing revisions together; a timestamp is not a version token.
function collectLibrary(store: IDBObjectStore, done: (library: LibraryRead) => void) {
  const listing = store.getAll(IDBKeyRange.bound(SUMMARY_PREFIX, `${SUMMARY_PREFIX}\uffff`))
  const legacy = store.get(KEY)
  listing.onsuccess = () => {
    const entries = (listing.result as unknown[]).filter(isSummary)
    const older = new Map(entries.filter(({ id, revision }) => id !== KEY && revision === undefined)
      .map(({ id }) => [id, store.get(id)] as const))
    const last = [...older.values()].at(-1) ?? legacy
    last.onsuccess = () => {
      const summaries = entries.map((summary) => ({
        ...summary,
        revision: summary.revision ?? revisionOf(older.get(summary.id)?.result),
        excerpt: summary.excerpt ?? '',
        pinned: summary.pinned === true,
      }))
      done({ summaries, legacy: legacy.result as unknown })
    }
  }
}

async function readLibrary(db: IDBDatabase) {
  const library = await new Promise<LibraryRead>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readonly')
    transaction.onabort = () => reject(transaction.error ?? new Error('Could not list drafts'))
    collectLibrary(transaction.objectStore(STORE), resolve)
  })
  const entries = library.summaries.filter(({ id }) => id !== KEY)
  const legacySummary = library.summaries.find(({ id }) => id === KEY)
  const legacyRevision = revisionOf(library.legacy)
  if (legacySummary && legacySummary.revision === legacyRevision && legacyRevision !== 0) {
    entries.push(legacySummary)
  } else {
    // The original single-draft app can write `current` without touching its summary.
    const legacy = await decodeRecord(library.legacy, KEY).catch(() => null)
    if (legacy?.snapshot) {
      const summary = summarize(KEY, legacy.snapshot, null, legacy.revision, legacySummary?.pinned === true)
      entries.push({
        ...summary,
        // An existing summary without an excerpt stays unindexed until the draft is saved.
        excerpt: legacySummary?.excerpt === '' ? '' : summary.excerpt,
        updatedAt: legacySummary?.revision === 0 && legacySummary.title === summary.title ? legacySummary.updatedAt : null,
      })
    } else if (legacySummary && library.legacy !== undefined) {
      entries.push({ ...legacySummary, revision: legacyRevision })
    }
  }
  return { library, entries }
}

function sameLibrary(before: LibraryRead, after: LibraryRead) {
  return revisionOf(before.legacy) === revisionOf(after.legacy) && before.summaries.length === after.summaries.length &&
    before.summaries.every(({ id, revision, title, updatedAt, pinned }, index) => {
      const entry = after.summaries[index]
      return id === entry.id && revision === entry.revision && title === entry.title &&
        updatedAt === entry.updatedAt && pinned === entry.pinned
    })
}

function updateRecords(db: IDBDatabase, keys: readonly [string, ...string[]], update: (store: IDBObjectStore, values: unknown[]) => void,
  expectedLibrary?: LibraryRead): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite', { durability: 'strict' })
    const store = transaction.objectStore(STORE)
    const reads = keys.map((key) => store.get(key))
    let failure: unknown
    transaction.onabort = () => reject(failure instanceof Error ? failure : transaction.error ?? new Error('Could not save draft'))
    transaction.oncomplete = () => resolve()
    const commit = (library?: LibraryRead) => {
      try {
        if (expectedLibrary && (!library || !sameLibrary(expectedLibrary, library))) {
          throw new DraftConflict('Draft list changed in another tab')
        }
        update(store, reads.map((read) => read.result as unknown))
      } catch (error) {
        failure = error
        transaction.abort()
      }
    }
    if (expectedLibrary) collectLibrary(store, commit)
    else reads[reads.length - 1].onsuccess = () => commit()
  })
}

// The document, its lightweight list entry and (when needed) the active pointer commit together.
function writeDraft(db: IDBDatabase, id: string, expected: number,
  write: (store: IDBObjectStore, listed: unknown) => void): Promise<void> {
  return updateRecords(db, [id, summaryKey(id)], (store, [current, listed]) => {
    if (revisionOf(current) !== expected) throw new DraftConflict('Draft changed in another tab')
    write(store, listed)
  })
}

export async function openDraftStore(): Promise<DraftStore> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION)
    let blocked = false
    request.onblocked = () => { blocked = true; reject(new Error('Draft database blocked')) }
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onerror = () => reject(request.error ?? new Error('Could not open draft database'))
    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
  })
  db.onversionchange = () => db.close()

  try {
    const selected = await readRecord(db, ACTIVE_KEY)
    const selectedId = isDraftId(selected) ? selected : KEY
    const loaded = await readDraft(db, selectedId).catch(() => null)
    // 手动保存模式下，没有可读快照就是「未保存的新稿」，不算坏稿；只有明确选中过的记录读不出来才算坏稿。
    let active = loaded?.snapshot ? { id: selectedId, revision: loaded.revision, name: loaded.snapshot.name ?? null } : null
    const unreadableId = loaded === null && selectedId !== KEY ? selectedId : null
    const list = async () => (await readLibrary(db)).entries
    return {
      get activeId() { return active?.id ?? null },
      get activeName() { return active?.name ?? null },
      unreadableId,
      snapshot: loaded?.snapshot ?? null,
      initialDrafts: await list(),
      list,
      close: () => db.close(),
      save: async (next) => {
        if (!active) throw new Error('No readable draft selected')
        const { id, revision: expected } = active
        const snapshot = largeState(next.state) ? await storeLargeDraft(next) : next
        const now = Date.now()
        let summary = summarize(id, next, now, expected + 1)
        await writeDraft(db, id, expected, (store, listed) => {
          // 保存不能丢掉另一入口刚设置的特别保存标记。
          summary = summarize(id, next, now, expected + 1, isSummary(listed) && listed.pinned === true)
          store.put({ revision: expected + 1, snapshot }, id)
          store.put(summary, summaryKey(id))
        })
        active = { id, revision: expected + 1, name: next.name ?? null }
        return summary
      },
      create: async (next) => {
        const id = newDraftId()
        const snapshot = largeState(next.state) ? await storeLargeDraft(next) : next
        const summary = summarize(id, next, Date.now(), 1)
        await writeDraft(db, id, 0, (store) => {
          store.put({ revision: 1, snapshot }, id)
          store.put(summary, summaryKey(id))
          store.put(id, ACTIVE_KEY)
        })
        active = { id, revision: 1, name: next.name ?? null }
        return summary
      },
      rename: async (draft, rawName) => {
        if (!isDraftId(draft.id)) throw new Error('Invalid draft ID')
        const name = normalizeDraftName(rawName)
        if (!name) throw new Error('草稿名不能为空。')
        const current = await readDraft(db, draft.id)
        if (!current.snapshot) throw new Error('Draft not found')
        const localRevision = active?.id === draft.id ? active.revision : draft.revision
        // A freshly listed row must not advance the revision of a stale editor.
        if (current.revision !== draft.revision || current.revision !== localRevision) throw new DraftConflict('Draft changed in another tab')
        const revision = current.revision + 1
        const named = { ...current.snapshot, name }
        const snapshot = largeState(named.state) ? await storeLargeDraft(named) : named
        let summary: DraftSummary | undefined
        await updateRecords(db, [draft.id, summaryKey(draft.id)], (store, [stored, listed]) => {
          if (revisionOf(stored) !== draft.revision) throw new DraftConflict('Draft changed in another tab')
          const listedHere = isSummary(listed) ? listed.id === draft.id : draft.id === KEY && stored !== undefined
          if (!listedHere) throw new DraftConflict('Draft changed in another tab')
          // Read the flag in the same transaction so a concurrent pin is never overwritten.
          summary = summarize(draft.id, named, draft.updatedAt, revision,
            isSummary(listed) ? listed.pinned === true : draft.pinned)
          store.put({ revision, snapshot }, draft.id)
          store.put(summary, summaryKey(draft.id))
        })
        if (!summary) throw new DraftConflict('Draft changed in another tab')
        if (active?.id === draft.id) active = { ...active, revision, name }
        return summary
      },
      setPinned: async (draft, pinned) => {
        if (!isDraftId(draft.id)) throw new Error('Invalid draft ID')
        const key = summaryKey(draft.id)
        let updated: DraftSummary | undefined
        await updateRecords(db, [draft.id, key], (store, [stored, listed]) => {
          // Legacy single-draft rows can be missing their summary; rebuild one instead of failing.
          const base = isSummary(listed) && listed.id === draft.id ? listed
            : draft.id === KEY && stored !== undefined
              ? { id: draft.id, title: draft.title, updatedAt: draft.updatedAt, revision: undefined }
              : null
          if (!base) throw new Error('Draft not found')
          const revision = base.revision ?? (stored === undefined ? null : revisionOf(stored))
          if (base.revision === undefined && (revision === null || revision !== draft.revision)) {
            throw new DraftConflict('Draft changed in another tab')
          }
          // Give the UI the verified revision without changing the legacy summary format on disk.
          const next = { ...base, pinned: pinned === true }
          store.put(next, key)
          updated = { ...next, revision, excerpt: next.excerpt ?? '' }
        })
        if (!updated) throw new Error('Draft not found')
        return updated
      },
      duplicate: async (draft, prepare) => {
        if (!isDraftId(draft.id)) throw new Error('Invalid draft ID')
        const expected = active?.id === draft.id ? active.revision : draft.revision
        const source = await readDraft(db, draft.id)
        if (!source.snapshot) throw new Error('Draft not found')
        if (source.revision !== expected) throw new DraftConflict('Source draft changed in another tab')
        const id = newDraftId()
        const suffix = ' 副本'
        const base = normalizeDraftName(draftTitle(source.snapshot)) || '未命名草稿'
        const name = `${Array.from(base).slice(0, DRAFT_NAME_MAX - suffix.length).join('').trimEnd()}${suffix}`
        const copy: DraftSnapshot = {
          version: VERSION,
          state: { ...source.snapshot.state, sourceLocked: false },
          images: source.snapshot.images,
          name,
        }
        // 先恢复再落盘：坏快照不能成为下一次打开页面时的当前稿。
        const prepared = prepare(copy)
        const snapshot = largeState(copy.state) ? await storeLargeDraft(copy) : copy
        const summary = summarize(id, copy, Date.now(), 1)
        await updateRecords(db, [draft.id, id], (store, [storedSource, storedCopy]) => {
          if (revisionOf(storedSource) !== source.revision || storedCopy !== undefined) {
            throw new DraftConflict('Source draft changed in another tab')
          }
          store.put({ revision: 1, snapshot }, id)
          store.put(summary, summaryKey(id))
          store.put(id, ACTIVE_KEY)
        })
        active = { id, revision: 1, name }
        return { state: prepared, summary }
      },
      switchTo: async (id, prepare) => {
        if (!isDraftId(id)) throw new Error('Invalid draft ID')
        const target = await readDraft(db, id)
        if (!target.snapshot) throw new Error('Draft not found')
        // Rehydrate first: corrupt snapshots must not become the default on the next reload.
        const prepared = prepare(target.snapshot)
        await writeDraft(db, id, target.revision, (store) => {
          store.put(id, ACTIVE_KEY)
        })
        active = { id, revision: target.revision, name: target.snapshot.name ?? null }
        return prepared
      },
      remove: async (draft, prepare) => {
        if (!isDraftId(draft.id)) throw new Error('Invalid draft ID')
        const current = active
        // ACTIVE_KEY controls the next page open; `active` is this tab's checked revision.
        const isStartupDraft = (selected: unknown) => (isDraftId(selected) ? selected : KEY) === draft.id
        const library = prepare || isStartupDraft(await readRecord(db, ACTIVE_KEY)) ? await readLibrary(db) : null
        const remaining = library?.entries.filter(({ id }) => id !== draft.id) ?? []
        let next: { id: string; expected: number; name: string | null; state: ReturnType<NonNullable<typeof prepare>> | null } | null = null
        if (library) {
          const candidates = [...remaining].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
          for (const { id, revision } of candidates) {
            const entry = await readDraft(db, id).catch(() => null)
            if (!entry?.snapshot) continue
            if (entry.revision !== revision) throw new DraftConflict('Replacement draft changed in another tab')
            next = { id, expected: entry.revision, name: entry.snapshot.name ?? null, state: prepare?.(entry.snapshot) ?? null }
            break
          }
        }
        const fallbackId = next?.id
        await updateRecords(db, [draft.id, summaryKey(draft.id), ACTIVE_KEY, ...(fallbackId ? [fallbackId] : [])],
          (store, [stored, summary, selected, fallback]) => {
            const actual = revisionOf(stored)
            const listed = isSummary(summary) ? summary.id === draft.id : draft.id === KEY && stored !== undefined
            if (!listed || actual !== draft.revision ||
              (current?.id === draft.id && actual !== current.revision)) throw new DraftConflict('Draft changed in another tab')
            const deletingStartupDraft = isStartupDraft(selected)
            if (deletingStartupDraft && !library) throw new DraftConflict('Startup draft changed in another tab')
            if (next && revisionOf(fallback) !== next.expected) throw new DraftConflict('Replacement draft changed in another tab')

            // Keep no manuscript data, but prevent legacy tabs (including blank ones) from writing `current` again.
            if (draft.id === KEY) store.put({ deleted: true }, KEY)
            else store.delete(draft.id)
            store.delete(summaryKey(draft.id))
            if (deletingStartupDraft) {
              if (fallbackId) store.put(fallbackId, ACTIVE_KEY)
              else if (selected === draft.id) store.delete(ACTIVE_KEY)
            }
          }, library?.library)
        if (prepare && next) active = { id: next.id, revision: next.expected, name: next.name }
        else if (current?.id === draft.id) active = null
        return next ? { state: next.state, remaining } : null
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}

import { draftTableMarkdown, projectDraftBody, type BlockedDraftTable } from '@/core/markdown/project-draft'
import { isLinkedInlineImage } from '@/core/markdown/serialize-edit'
import { IMAGE_SOURCE_ATTR } from '@/core/render/source-markers'
import type { PlatformId, TypesetReport } from '@/core/types'
import { PLATFORMS } from '@/platforms/registry'
import type { StudioPorts } from './ports'
import {
  isStale, isSyncedBodyPatch, selectActiveDocument, selectActiveTemplate, selectPatchBlockReason, selectPlatformResult,
  type LiveLink, type StudioEvent, type StudioState,
} from './studio-state'
import { reasonOf } from './text'

export function projectLiveBody(state: StudioState, platform: PlatformId, label = '当前',
  onBlockedTable?: (table: BlockedDraftTable) => void): string {
  const result = selectPlatformResult(state, platform)?.outcome
  const platformState = state.platform === platform ? state : { ...state, platform }
  const current = selectActiveDocument(platformState)
  if (!result?.ok || !current) throw new Error(`请先为${label}平台生成可编辑的成稿。`)
  const patch = state.bodyPatches[platform]
  const linkedMarkdown = patch?.linkedMarkdown
  const markdown = linkedMarkdown ?? state.typesetBaselines[platform]?.markdown
  if (markdown === undefined) throw new Error(`找不到${label}平台的排版原文，请先重新排版。`)
  return projectDraftBody({
    markdown,
    bodyOnly: linkedMarkdown !== undefined,
    originalHtml: patch?.baseline.html ?? result.document.html,
    editedHtml: current.html,
    assets: state.boundAssets,
    onBlockedTable,
  })
}

export function renderPortableBody(options: {
  readonly state: StudioState
  readonly platforms: readonly PlatformId[]
  readonly markdown: string
  readonly currentHtml: string
  readonly keepDraftImages?: boolean
  readonly platformTemplates?: StudioState['platformTemplates']
  readonly ports: StudioPorts
}): TypesetReport {
  const { state, platforms, markdown, currentHtml, keepDraftImages, platformTemplates = state.platformTemplates, ports } = options
  const registry = ports.createAssets(state.boundAssets)
  // Only images already present in the rendered editor may bypass raw Markdown's data: rule.
  const template = document.createElement('template')
  template.innerHTML = currentHtml
  const inlineImages = new Set<string>()
  const draftImages = new Map<string, string>()
  for (const image of template.content.querySelectorAll('img[src]')) {
    const src = image.getAttribute('src') ?? ''
    const inline = isLinkedInlineImage(src)
    if (inline) inlineImages.add(src)
    const path = image.getAttribute(IMAGE_SOURCE_ATTR)
    // A template changes the style of the current draft. Its retained files
    // can differ from the latest source bindings used by live link.
    if (keepDraftImages && path && (src.startsWith('blob:') || inline)) draftImages.set(path, src)
  }
  return ports.typeset({
    markdown,
    bodyOnly: true,
    titleOverride: null,
    platformTemplates,
    assets: { resolve: (path) => {
      const url = draftImages.get(path) ?? (inlineImages.has(path) ? path : undefined)
      return url === undefined ? registry.resolve(path) : { kind: 'bound', url }
    } },
  }, PLATFORMS.filter(({ id }) => platforms.includes(id)))
}

const platformName = (id: PlatformId): string => PLATFORMS.find((platform) => platform.id === id)?.name ?? id

type PendingTargets = NonNullable<LiveLink['pending']>

function updatePending(link: LiveLink, pending: PendingTargets): LiveLink {
  const unsynced = link.targets.filter((id) => pending[id] !== undefined)
  const reasons = unsynced.map((id) => pending[id]?.reason)
  return {
    ...link,
    unsynced,
    error: [...new Set(reasons)].join(' ') || null,
    pending: unsynced.length ? Object.fromEntries(unsynced.map((id) => [id, pending[id]])) : undefined,
  }
}

function pendingTargets(link: LiveLink): PendingTargets {
  return Object.fromEntries(link.unsynced.map((id) => [id, link.pending?.[id] ?? {
    reason: link.error ?? `${platformName(id)}的正文待同步。`,
  }]))
}

function failTargets(state: StudioState, link: LiveLink, targets: readonly PlatformId[], reason: string): StudioState {
  const pending = { ...pendingTargets(link) }
  for (const id of targets) pending[id] = { reason }
  return { ...state, liveLink: updatePending(link, pending), copyNotice: null, manualCopy: null }
}

function canKeepTables(previous: string, tables: readonly BlockedDraftTable[]): boolean {
  const previousTables = draftTableMarkdown(previous)
  return tables.every(({ markdown }) => previousTables.filter((table) => table === markdown).length === 1)
}

/** Only complete renders replace the previous applied draft and its template. */
function syncTargets(
  state: StudioState,
  link: LiveLink,
  targets: readonly PlatformId[],
  body: boolean,
  ports: StudioPorts,
): StudioState {
  const sourceState = { ...state, platform: link.source }
  const current = selectActiveDocument(sourceState)
  if (!current || selectPatchBlockReason(sourceState)) throw new Error('请先为来源平台生成可编辑的成稿。')

  const pending = { ...pendingTargets(link) }
  const titleOverrides = { ...state.titleOverrides }
  const available: PlatformId[] = []
  for (const id of targets) {
    const original = selectPlatformResult(state, id)?.outcome
    if (!original?.ok) {
      pending[id] ??= { reason: `${platformName(id)}没有可编辑的成稿，请先重新排版。` }
      continue
    }
    available.push(id)
    if (current.title === original.document.title) delete titleOverrides[id]
    else titleOverrides[id] = current.title ?? ''
  }
  if (!body) {
    // Updating a title leaves any previous body preview and its diagnosis in place.
    return { ...state, titleOverrides, liveLink: updatePending(link, pending) }
  }

  const blockedTables: BlockedDraftTable[] = []
  const markdown = projectLiveBody(state, link.source, '来源', (table) => blockedTables.push(table))
  const partial = blockedTables.length > 0
  const renderTargets = partial
    ? available.filter((id) => {
      const previous = state.bodyPatches[id]
      return isSyncedBodyPatch(previous) && canKeepTables(previous.linkedMarkdown, blockedTables)
    })
    : available
  const template = selectActiveTemplate(state, link.source)
  const restyling = link.followTemplate && !partial
    ? renderTargets.filter((id) => selectActiveTemplate(state, id) !== template)
    : []
  const proposedTemplates = restyling.length
    ? { ...state.platformTemplates, ...Object.fromEntries(restyling.map((id) => [id, template])) }
    : state.platformTemplates

  // A retained table can reference a local image that's only in the last complete draft.
  const currentHtml = partial ? current.html + renderTargets.map((id) => state.bodyPatches[id]?.html ?? '').join('') : current.html
  const rendered = renderTargets.length ? renderPortableBody({
    state, platforms: renderTargets, markdown, currentHtml, platformTemplates: proposedTemplates, ports,
  }) : null
  if (rendered?.parseError) throw new Error(rendered.parseError)
  const baselineReport = restyling.length ? ports.typeset({
    markdown: state.markdown,
    titleOverride: null,
    assets: ports.createAssets(state.boundAssets),
    platformTemplates: proposedTemplates,
  }, PLATFORMS.filter(({ id }) => restyling.includes(id))) : null

  const bodyPatches = { ...state.bodyPatches }
  const platformTemplates = { ...state.platformTemplates }
  const updatedBaselines = new Map<PlatformId, TypesetReport['results'][number]>()
  for (const id of available) {
    const outcome = rendered?.results.find(({ platform }) => platform === id)?.outcome
    if (partial) {
      const tables = blockedTables.map(({ label }) => `「${label}」`).join('、')
      const previous = outcome?.ok ? '其他可同步的段落已更新预览，表格暂用上一版。' : '已保留上一份完整成稿。'
      pending[id] = {
        reason: `${platformName(id)}的表格 ${tables} 有改动无法同步。${previous}请在来源修正表格后重新同步。`,
        preview: outcome?.ok ? {
          html: outcome.document.html, plainText: outcome.document.plainText, warnings: outcome.document.warnings,
        } : undefined,
      }
      continue
    }
    const baseline = baselineReport?.results.find(({ platform }) => platform === id)
    const needsTemplate = restyling.includes(id)
    if (!outcome?.ok || (needsTemplate && !baseline?.outcome.ok)) {
      const reason = (outcome?.ok === false ? outcome.failure.reason : null) ??
        (baseline?.outcome.ok === false ? baseline.outcome.failure.reason : null) ?? baselineReport?.parseError ??
        '排版没有返回成稿，请重新排版后再试。'
      pending[id] = { reason: `${platformName(id)}本次${needsTemplate ? '未换版' : '未同步'}，仍保留上一版：${reason}` }
      continue
    }
    if (baseline && needsTemplate) {
      updatedBaselines.set(id, baseline)
      platformTemplates[id] = template
    }
    const { html, plainText, warnings } = outcome.document
    bodyPatches[id] = { html, plainText, baseline: { html, warnings }, linkedMarkdown: markdown }
    delete pending[id]
  }
  // Keep the input editor's HTML and the matching source positions. The active
  // contenteditable still uses those positions for the user's next keystroke.
  const sourcePatch = bodyPatches[link.source]
  const structure = (html: string) => html.replace(/ \/>/g, '>').replace(/>[^<]*</g, '><')
  if (!partial && sourcePatch && structure(sourcePatch.html) === structure(sourcePatch.baseline.html)) {
    bodyPatches[link.source] = { ...sourcePatch, linkedSource: true }
  }
  const report = state.report && updatedBaselines.size ? {
    ...state.report,
    results: state.report.results.map((entry) => updatedBaselines.get(entry.platform) ?? entry),
  } : state.report
  return {
    ...state,
    report,
    bodyPatches,
    titleOverrides,
    platformTemplates: updatedBaselines.size ? platformTemplates : state.platformTemplates,
    liveLink: updatePending({ ...link, stale: false }, pending),
    copyNotice: null,
    manualCopy: null,
  }
}

function syncOrReport(state: StudioState, link: LiveLink, targets: readonly PlatformId[], body: boolean, ports: StudioPorts): StudioState {
  try {
    return syncTargets(state, link, targets, body, ports)
  } catch (error) {
    if (!body) return state
    const reason = `本次正文未同步，目标平台保留上一版。${reasonOf(error)}`
    return failTargets(state, link, targets, reason)
  }
}

export function configureLiveLink(state: StudioState, selection: readonly PlatformId[], ports: StudioPorts,
  followTemplate = state.liveLink?.followTemplate === true): StudioState {
  if (selection.length === 0) return state.liveLink ? { ...state, liveLink: null } : state
  const previous = state.liveLink
  const source = previous?.source ?? state.platform
  const targets = PLATFORMS.filter(({ id }) => id !== source && selection.includes(id)).map(({ id }) => id)
  if (targets.length === 0) return state
  const link = updatePending({
    source, targets, followTemplate: followTemplate ? true : undefined, error: null,
    stale: previous?.stale ?? false, unsynced: [],
  }, previous ? pendingTargets(previous) : {})
  const enablingTemplate = followTemplate && !previous?.followTemplate
  const disablingTemplate = !followTemplate && previous?.followTemplate
  const refresh = targets.filter((id) => enablingTemplate || !previous?.targets.includes(id) ||
    (disablingTemplate && !link.stale && link.unsynced.includes(id)))
  if (!refresh.length) return { ...state, liveLink: link }
  if (isStale({ ...state, platform: source })) throw new Error('源稿已更新，请先重新排版，再更新联动。')
  return syncOrReport(state, link, refresh, true, ports)
}

export function followLiveLink(state: StudioState, event: StudioEvent, ports: StudioPorts): StudioState {
  const link = state.liveLink
  if (!link) return state
  if (event.type === 'typeset/succeeded') {
    const sourceState = state.platform === link.source ? state : { ...state, platform: link.source }
    if (selectPatchBlockReason(sourceState) !== null) {
      return failTargets(state, { ...link, stale: true }, link.targets, '来源平台这次没有生成成稿，联动没有更新。')
    }
    return syncOrReport(state, { ...link, stale: false }, link.targets, true, ports)
  }
  if (event.type === 'template/applied') {
    return event.platform === link.source && link.followTemplate
      ? syncOrReport(state, link, link.targets, true, ports) : state
  }
  if (event.type !== 'body/edited' && event.type !== 'title/edited' && event.type !== 'patch/discarded') return state
  if (event.platform !== link.source) {
    // Editing a target deliberately detaches it so future source edits cannot erase its new changes.
    if (event.type === 'patch/discarded' || !link.targets.includes(event.platform)) return state
    const targets = link.targets.filter((id) => id !== event.platform)
    const notice = {
      message: event.type === 'body/edited'
        ? `已停止跟随：你在「${platformName(event.platform)}」手动改了正文；之后来源的改动不会再覆盖它。`
        : `已停止跟随：你在「${platformName(event.platform)}」手动改了标题；之后来源的改动不会再覆盖它。`,
      nonce: (state.notice?.nonce ?? 0) + 1,
    }
    if (targets.length === 0) return { ...state, liveLink: null, notice }
    return {
      ...state,
      liveLink: updatePending({ ...link, targets }, pendingTargets(link)),
      notice,
    }
  }
  return syncOrReport(state, link, link.targets, event.type !== 'title/edited', ports)
}

export function retryLiveLink(state: StudioState, ports: StudioPorts): StudioState {
  const link = state.liveLink
  if (!link) return state
  const sourceState = state.platform === link.source ? state : { ...state, platform: link.source }
  if (isStale(sourceState)) return { ...state, liveLink: { ...link, stale: true } }
  return syncOrReport(state, { ...link, stale: false }, link.targets, true, ports)
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { WorkspaceDivider } from '@/app/WorkspaceDivider'
import { DraftBackupControl } from '@/app/DraftBackupControl'
import { DraftLibraryControl } from '@/app/DraftLibraryControl'
import { SaveDraftButton, SaveNameDialog, UnsavedChangesDialog } from '@/app/DraftSaveControl'
import type { CompatibilityLocation, CompatWarning, PlatformId, RenderedDocument } from '@/core/types'
import type { StudioApi } from '@/app/use-studio'
import { hasCopyableBody } from '@/app/use-studio'
import { selectActiveTemplate, selectPlatformResult, selectTemplateBlockReason, selectTemplateEditWarning } from '@/app/studio-state'
import { formatClock } from '@/app/text'
import { Icon } from '@/components/Icon'
import { CopyActions } from '@/features/actions/CopyActions'
import { LiveLinkControl } from '@/features/actions/LiveLinkControl'
import { PublishProgressControl } from '@/features/actions/PublishProgressControl'
import { PlatformTabs } from '@/features/preview/PlatformTabs'
import { WechatTemplatePicker } from '@/features/preview/WechatTemplatePicker'
import { platformTabId } from '@/features/preview/panel-ids'
import { PreviewPanel } from '@/features/preview/PreviewPanel'
import { currentSourceSpan } from '@/features/preview/issue-locations'
import { SourcePanel } from '@/features/source/SourcePanel'
import { DeepSeekSettings } from '@/features/preview/DeepSeekSettings'
import type { DeepSeekConfig } from '@/features/preview/deepseek-check'
import { DEEPSEEK_STORAGE_KEY, loadRememberedDeepSeekConfig } from '@/features/preview/deepseek-config-store'

const PANEL_ID = 'platform-panel'
const DRAFT_LABELS: Readonly<Record<StudioApi['draftStatus'], string>> = {
  loading: '正在读取本机草稿…',
  ready: '',
  unsaved: '有未保存的改动',
  saving: '正在保存到本机…',
  saved: '草稿已保存到本机',
  'load-error': '无法读取本机草稿，草稿箱未启用。离开前请导出整稿。',
  'draft-unreadable': '上次打开的草稿无法读取。请从草稿箱打开其他稿件，或新建草稿；原记录不会被覆盖。',
  'save-error': '草稿未能保存。修改仍留在编辑器里，可再点「保存草稿」重试。',
  conflict: '另一标签页已更新草稿。若本页有未保存的改动，请先导出整稿，再刷新。',
}

function statusLabel(api: StudioApi): string {
  const typesetAt = api.state.report?.typesetAt ?? null
  switch (api.status) {
    case 'empty': {
      return '未开始 · 等待源稿'
    }
    case 'ready': {
      return '源稿就绪 · 尚未排版'
    }
    case 'typesetting': {
      return '正在排版…'
    }
    case 'typeset': {
      return typesetAt === null ? '已排版' : `已排版 · ${formatClock(typesetAt)}`
    }
    case 'stale': {
      return '原稿配图已更新 · 需重新排版'
    }
    case 'parse-error': {
      return '源稿无法解析'
    }
    default: {
      return '状态未知'
    }
  }
}

function failedPlatformIds(api: StudioApi): readonly PlatformId[] {
  const report = api.state.report
  if (!report || report.parseError !== null) {
    return []
  }
  return report.results
    .filter((result) => !result.outcome.ok)
    .map((result) => result.platform)
}

function platformName(api: StudioApi, id: PlatformId): string {
  return api.platforms.find((candidate) => candidate.id === id)?.name ?? id
}

/** 1440×900 三段式工作台：顶栏 / 源稿 / 预览 + 平台栏。 */
export function StudioApp({ api }: { readonly api: StudioApi }) {
  const { state, platform } = api
  const typesetting = state.typesetting
  const loadingDraft = api.draftStatus === 'loading'
  const unreadableDraft = api.draftStatus === 'draft-unreadable'
  const workspaceBusy = loadingDraft || unreadableDraft || api.restoringBackup || api.changingDraft
  const canTypeset = state.markdown.trim() !== '' && !typesetting && !workspaceBusy
  const failed = failedPlatformIds(api)
  const [sourceShare, setSourceShare] = useState<number | null>(null)
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false)
  const [ai, setAi] = useState<{ config: DeepSeekConfig | null; remembered: boolean; revision: number }>(() => {
    const config = loadRememberedDeepSeekConfig()
    return { config, remembered: config !== null, revision: 0 }
  })
  const openAiSettings = () => setAiSettingsOpen(true)
  useEffect(() => {
    function syncRememberedConfig(event: StorageEvent) {
      if (event.key !== null && event.key !== DEEPSEEK_STORAGE_KEY) return
      const config = loadRememberedDeepSeekConfig()
      setAi((previous) => {
        if (!previous.remembered || (config?.key === previous.config?.key && config?.model === previous.config?.model)) return previous
        return { config, remembered: config !== null, revision: previous.revision + 1 }
      })
    }
    window.addEventListener('storage', syncRememberedConfig)
    return () => window.removeEventListener('storage', syncRememberedConfig)
  }, [])
  const [focusedArticle, setFocusedArticle] = useState<{
    readonly generation: number
    readonly platform: PlatformId
  } | null>(null)
  const focused = api.document !== null && focusedArticle?.generation === state.generation && focusedArticle.platform === state.platform
  const publishTabToFocus = useRef<PlatformId | undefined>(undefined)
  useLayoutEffect(() => {
    const next = publishTabToFocus.current
    publishTabToFocus.current = undefined
    // Assistive technology should encounter the new tab already selected when focus arrives.
    if (next === state.platform) window.document.getElementById(platformTabId(next))?.focus()
  }, [state.platform])
  const changeFocus = useCallback((enabled: boolean) => {
    setFocusedArticle(enabled ? { generation: state.generation, platform: state.platform } : null)
  }, [state.generation, state.platform])
  const workspaceStyle = sourceShare === null ? undefined : { '--source-share': `${sourceShare * 100}%` } as CSSProperties
  const [imageFailures, setImageFailures] = useState<Readonly<Partial<Record<PlatformId, {
    readonly generation: number
    readonly document: RenderedDocument | null
    readonly sources: ReadonlySet<string>
  }>>>>({})
  const activeOutcome = selectPlatformResult(state, platform.id)?.outcome
  const baseline = activeOutcome?.ok ? activeOutcome.document : state.retainedDocuments[platform.id] ?? null
  const knownFailures = imageFailures[platform.id]
  const failedSources = knownFailures?.generation === state.generation && knownFailures.document === baseline
    ? knownFailures.sources
    : null
  const articleHtml = api.document?.html
  const previewWarnings = useMemo(() => {
    if (!failedSources || !articleHtml) return []
    // Match the current article, not the old image index: editing can remove or reorder images.
    const fragment = document.createElement('template')
    fragment.innerHTML = articleHtml
    const warnings: CompatWarning[] = []
    fragment.content.querySelectorAll('img[src]').forEach((image, index) => {
      const src = image.getAttribute('src') ?? ''
      if (!failedSources.has(src)) return
      const alt = image.getAttribute('alt') ?? ''
      const boundPath = Object.keys(state.boundAssets).find((path) => state.boundAssets[path] === src)
      const local = boundPath !== undefined || /^(?:blob:|data:)/i.test(src)
      warnings.push({
        id: `preview-image-error-${index + 1}`,
        kind: 'image',
        severity: 'blocker',
        message: `第 ${index + 1} 张预览图片${alt ? `「${alt}」` : ''}加载失败。`,
        action: local
          ? '请在本地图片配对区重选有效文件后重新排版，或在平台编辑器的原位置手动补插。'
          : '请检查图片地址是否可访问、换用有效地址后重新排版，或在平台编辑器的原位置手动补插。',
        excerpt: local ? boundPath ?? '本地配对图片' : src,
        locations: [{ kind: 'image', index }],
      })
    })
    return warnings
  }, [articleHtml, failedSources, state.boundAssets])
  const warnings = [...api.warnings, ...previewWarnings]
  const activeTemplate = selectActiveTemplate(state)
  const templateTrigger = useRef<HTMLButtonElement>(null)
  const templateTrial = workspaceBusy ? null : api.templateTrial
  const focusTemplateTrigger = useCallback(() => templateTrigger.current?.focus({ preventScroll: true }), [])
  const { cancelTemplateTrial } = api
  const cancelTrialAndRestoreFocus = useCallback(() => {
    cancelTemplateTrial()
    focusTemplateTrigger()
  }, [cancelTemplateTrial, focusTemplateTrigger])
  useEffect(() => {
    if (!templateTrial) return
    // Trial sits below native overlays and a focused open progress disclosure.
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || event.repeat || event.isComposing || event.keyCode === 229) return
      if (document.querySelector(':is([popover]:popover-open, dialog[open])')) return
      if (event.target instanceof Element && event.target.closest('[data-publish-progress-open]')) return
      event.preventDefault()
      cancelTrialAndRestoreFocus()
    }
    window.addEventListener('keydown', cancelOnEscape, true)
    return () => window.removeEventListener('keydown', cancelOnEscape, true)
  }, [templateTrial, cancelTrialAndRestoreFocus])
  const showTemplates = api.document !== null && hasCopyableBody(api.document)
  const templateWarning = selectTemplateEditWarning(state)

  function locateSource(location: CompatibilityLocation): boolean {
    const baselineMarkdown = state.typesetBaselines[platform.id]?.markdown
    if (baselineMarkdown === undefined || state.bodyPatches[platform.id]?.linkedMarkdown !== undefined) return false
    const span = currentSourceSpan(location, baselineMarkdown, state.markdown)
    const field = document.querySelector<HTMLTextAreaElement>('#source-markdown')
    if (!span || !field) return false
    // The browser normalizes Windows line breaks in the textarea, but Markdown
    // locations refer to the source as imported.
    const normalizeLines = (text: string) => text.replace(/\r\n?/g, '\n')
    const value = normalizeLines(state.markdown)
    const start = normalizeLines(state.markdown.slice(0, span.start)).length
    const end = normalizeLines(state.markdown.slice(0, span.end)).length
    const select = () => {
      if (!field.isConnected || field.value !== value) return
      field.focus()
      field.setSelectionRange(start, end)
    }
    if (focused) {
      changeFocus(false)
      window.requestAnimationFrame(select)
    } else {
      select()
    }
    return true
  }

  function reportImageError(src: string) {
    if (!state.report) return
    const generation = state.generation
    setImageFailures((previous) => {
      const entry = previous[platform.id]
      const sources = entry?.generation === generation && entry.document === baseline ? entry.sources : null
      if (sources?.has(src)) return previous
      return { ...previous, [platform.id]: { generation, document: baseline, sources: new Set([...(sources ?? []), src]) } }
    })
  }

  const draftNotice = (
    <p className="draft-status" data-state={api.draftStatus} role="status" aria-atomic="true">
      {DRAFT_LABELS[api.draftStatus]}
    </p>
  )

  const { saveDraft } = api
  const runSave = useCallback(() => {
    // 失败原因由顶栏的草稿状态提示呈现，这里只避免未处理的 Promise。
    void saveDraft().catch(() => {})
  }, [saveDraft])
  useEffect(() => {
    const saveOnShortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 's' || event.defaultPrevented) return
      if (window.document.querySelector('dialog[open]')) return
      event.preventDefault()
      runSave()
    }
    window.addEventListener('keydown', saveOnShortcut)
    return () => window.removeEventListener('keydown', saveOnShortcut)
  }, [runSave])

  return (
    <div className="studio">
      <a className="skip-link" href="#source-markdown" hidden={focused || unreadableDraft}>
        跳到 Markdown 原稿区
      </a>

      <header className="topbar" hidden={focused}>
        <div className="topbar__identity">
          <span className="topbar__mark" aria-hidden="true">
            <Icon name="file" size={18} />
          </span>
          <div>
            <h1 className="topbar__title">多平台排版</h1>
            <p className="topbar__subtitle">一份 Markdown，六个平台的正文</p>
          </div>
        </div>

        <div className="topbar__state">
          <p className="status-chip" data-state={api.status}>
            <span className="status-chip__marker" aria-hidden="true" />
            <span className="status-chip__text" role="status" aria-live="polite">
              {statusLabel(api)}
            </span>
          </p>
          {focused ? null : draftNotice}
          {api.draftStatus === 'ready' ? <p className="topbar__shortcut">Ctrl / ⌘ + Enter 一键排版</p> : null}
        </div>

        <div className="topbar__actions">
          <SaveDraftButton disabled={loadingDraft || api.restoringBackup || api.changingDraft}
            dirty={api.dirty} saving={api.draftStatus === 'saving'} onSave={runSave} />
          <DraftLibraryControl disabled={loadingDraft || api.draftStatus === 'load-error' || api.restoringBackup} busy={api.changingDraft || typesetting}
            drafts={api.drafts} activeId={api.activeDraftId} onRefresh={api.refreshDrafts} onCreate={api.newDraft}
            onSelect={api.selectDraft} onDelete={api.deleteDraft} onRename={api.renameDraft} onTogglePin={api.toggleDraftPin}
            onDuplicate={api.duplicateDraft} />
          <DraftBackupControl disabled={loadingDraft || unreadableDraft || api.changingDraft} canExport={state.markdown.trim() !== ''} onExport={api.exportBackup} onRestore={api.importBackup} />
          <button className="btn btn--ghost" type="button" onClick={openAiSettings}>AI 设置</button>
          <button
            className="btn btn--primary"
            type="button"
            onClick={api.runTypeset}
            disabled={!canTypeset}
            aria-busy={typesetting}
            aria-describedby={state.markdown.trim() === '' ? 'typeset-block-reason' : undefined}
          >
            <Icon name="refresh" className={typesetting ? 'icon-spin' : undefined} />
            {typesetting ? '正在排版…' : '一键排版'}
          </button>
          {state.markdown.trim() === '' ? (
            <p className="topbar__reason" id="typeset-block-reason">
              先粘贴或导入源稿
            </p>
          ) : null}
        </div>
      </header>

      <main className="workspace" data-focus={focused} style={workspaceStyle} inert={workspaceBusy} aria-busy={workspaceBusy}>
        <div className="workspace__source" id="workspace-source" hidden={focused}>
          <SourcePanel
            key={api.activeDraftId}
            markdown={state.markdown}
            sourceLocked={state.sourceLocked}
            onMarkdownChange={api.setMarkdown}
            onImport={(files) => {
              void api.importFiles(files)
            }}
            importNotice={state.importNotice}
            onDismissImportNotice={api.dismissImportNotice}
            status={api.status}
            stats={api.stats}
            parseErrorMessage={api.parseErrorMessage}
            titleCandidate={api.titleCandidate}
            remoteImages={api.remoteImages}
            localImages={api.imageSources.filter((raw) => !api.remoteImages.includes(raw))}
            boundAssets={state.boundAssets}
            assetNotice={state.assetNotice}
            onBindAsset={api.bindAsset}
            onUnbindAsset={api.unbindAsset}
          />
        </div>
        <WorkspaceDivider preferredShare={sourceShare} onShareChange={setSourceShare} hidden={focused} />

        <section className="panel panel--preview" aria-label="成稿与复制">
          <div className="platform-strip" hidden={focused}>
            <PlatformTabs
              platforms={api.platforms}
              activeId={state.platform}
              failedIds={failed}
              panelId={PANEL_ID}
              publishProgress={state.publishProgress}
              unsyncedIds={state.liveLink?.stale ? state.liveLink.targets : state.liveLink?.unsynced ?? []}
              onSelect={api.selectPlatform}
            />
            {state.report !== null || Object.keys(state.publishProgress).length > 0 ? (
              <PublishProgressControl key={api.activeDraftId ?? 'active'}
                platforms={api.platforms} activeId={state.platform} progress={state.publishProgress}
                draftStatus={api.draftStatus} progressDirty={api.publishProgressDirty} onRetrySave={runSave}
                markBlockReason={templateTrial ? '先应用或退出试排，再标记正式成稿。' : api.copyBlockReason}
                onUpdate={(id, status, advance) => {
                  const next = api.updatePublishProgress(id, status, advance)
                  if (next) publishTabToFocus.current = next
                }} onSetAllTargets={api.setAllPublishTargets} onNext={(id) => {
                  api.selectPlatform(id)
                  publishTabToFocus.current = id
                }} />
            ) : null}
          </div>

          <div
            className="panel__preview"
            id={PANEL_ID}
            role={focused ? 'region' : 'tabpanel'}
            aria-labelledby={focused ? 'focused-platform-name' : platformTabId(state.platform)}
          >
            <PreviewPanel
              renderActions={(editAction, focusAction, editing, templateBlockReason) => (
                <CopyActions
                  editAction={editAction}
                  focusAction={focusAction}
                  templateAction={showTemplates ? (
                    <WechatTemplatePicker
                      key={`${platform.id}:${focused}`}
                      platform={platform}
                      selected={activeTemplate}
                      trying={templateTrial?.template}
                      triggerRef={templateTrigger}
                      blocked={editing && !focused ? '先点「完成编辑」，再切换模板。' : templateBlockReason ?? selectTemplateBlockReason(state)}
                      warning={templateWarning}
                      onSelect={api.tryTemplate}
                    />
                  ) : null}
                  linkAction={state.liveLink || (api.patchBlockReason === null && api.succeededPlatforms.length > 1) ? (
                    <LiveLinkControl key={`${platform.id}:${state.generation}`} platform={platform} platforms={api.platforms}
                      available={api.succeededPlatforms} link={state.liveLink} onSave={api.setLiveLinkTargets} />
                  ) : null}
                  link={state.liveLink}
                  onRetryLink={api.retryLiveLink}
                  notice={state.notice}
                  onDismissNotice={api.dismissNotice}
                  focused={focused}
                  draftStatus={focused ? draftNotice : undefined}
                  platform={platform}
                  copyBlockReason={api.copyBlockReason}
                  titleBlockReason={api.titleBlockReason}
                  copyNotice={state.copyNotice}
                  manualCopy={state.manualCopy}
                  onCopyTitle={() => {
                    void api.copy('title', previewWarnings)
                  }}
                  onCopyBody={() => {
                    void api.copy('body', previewWarnings)
                  }}
                  onDismissManual={api.dismissManualCopy}
                  onRevealAppliedBody={templateTrial ? cancelTrialAndRestoreFocus : undefined}
                />
              )}
              publishReview={api.publishReview}
              compatibilityWarnings={warnings}
              onLocateSource={locateSource}
              platform={platform}
              template={activeTemplate}
              templateTrial={templateTrial}
              onCancelTemplateTrial={cancelTrialAndRestoreFocus}
              onApplyTemplateTrial={api.applyTemplateTrial}
              onFinishTemplateTrial={focusTemplateTrigger}
              status={api.status}
              document={api.document}
              failure={api.failure}
              report={state.report}
              generation={state.generation}
              sourceRevision={state.revision}
              parseErrorMessage={api.parseErrorMessage}
              typesetFailureReason={state.typesetFailure?.reason ?? null}
              onImageError={reportImageError}
              onBodyEdit={api.editBody}
              contentBaseline={api.contentBaseline}
              hasPlatformEdits={api.hasPlatformEdits}
              titleInput={api.titleInput}
              onTitleEdit={api.editTitle}
              patchBlockReason={api.patchBlockReason}
              onDiscard={api.discardPatch}
              deepSeekConfig={ai.config}
              aiRevision={ai.revision}
              onOpenAiSettings={openAiSettings}
              focused={focused}
              onFocusChange={changeFocus}
              availablePlatformNames={api.succeededPlatforms.map((id) =>
                platformName(api, id),
              )}
            />
          </div>
        </section>
      </main>
      {aiSettingsOpen ? <DeepSeekSettings key={ai.revision} config={ai.config} remembered={ai.remembered} onClose={() => setAiSettingsOpen(false)} onSave={(config, remembered) => {
        setAi((previous) => ({ config, remembered, revision: previous.revision + 1 }))
        setAiSettingsOpen(false)
      }} /> : null}
      {api.saveNamePrompt ? (
        <SaveNameDialog key={api.saveNamePrompt.value} value={api.saveNamePrompt.value}
          onSubmit={(name) => api.submitSaveName(name)} onCancel={() => api.submitSaveName(null)} />
      ) : null}
      {api.unsavedPrompt ? (
        <UnsavedChangesDialog name={api.unsavedPrompt.name} onChoose={api.answerUnsavedPrompt} />
      ) : null}
    </div>
  )
}

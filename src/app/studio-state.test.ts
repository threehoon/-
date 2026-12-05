import { describe, expect, it } from 'vitest'
import type {
  PlatformId,
  RenderedDocument,
  RenderFailure,
  TypesetReport,
} from '@/core/types'
import type { LiveLink, StudioEvent, StudioState } from './studio-state'
import {
  createInitialState,
  isEmptyDraft,
  isStale,
  isSyncedBodyPatch,
  selectActiveDocument,
  selectActiveFailure,
  selectActiveTemplate,
  selectCopyBlockReason,
  selectPlatformResult,
  selectPatchBlockReason,
  selectTemplateBlockReason,
  selectTemplateEditWarning,
  selectStatus,
  selectSucceededPlatforms,
  studioReducer,
} from './studio-state'

function makeDocument(
  platform: PlatformId,
  overrides: Partial<RenderedDocument> = {},
): RenderedDocument {
  return {
    platform,
    title: '一篇中文样稿',
    html: '<p>正文段落</p>',
    plainText: '正文段落',
    warnings: [],
    stats: { characters: 4, blocks: 1 },
    ...overrides,
  }
}

function makeReport(
  results: TypesetReport['results'],
  overrides: Partial<TypesetReport> = {},
): TypesetReport {
  return {
    title: '一篇中文样稿',
    typesetAt: 1_700_000_000_000,
    results,
    stats: { characters: 4, blocks: 1 },
    parseError: null,
    durationMs: 18,
    ...overrides,
  }
}

function okReport(): TypesetReport {
  return makeReport([
    { platform: 'wechat', outcome: { ok: true, document: makeDocument('wechat') } },
    {
      platform: 'toutiao',
      outcome: { ok: true, document: makeDocument('toutiao', { title: null }) },
    },
  ])
}

function failureOf(platform: PlatformId, reason: string): RenderFailure {
  return { platform, code: 'render', reason }
}

function runEvents(events: readonly StudioEvent[], from?: StudioState): StudioState {
  const start = from ?? createInitialState({ platform: 'wechat' })
  return events.reduce(studioReducer, start)
}

function typedState(): StudioState {
  return runEvents([
    { type: 'source/changed', markdown: '# 一篇中文样稿\n\n正文段落。' },
    { type: 'typeset/started' },
    { type: 'typeset/succeeded', report: okReport() },
  ])
}

function bodyPatchFixture() {
  return {
    html: '<p>同步正文</p>',
    plainText: '同步正文',
    baseline: { html: '<p>同步正文</p>', warnings: [] },
    linkedMarkdown: '同步正文',
  }
}

describe('工作台状态机 · 发稿进度', () => {
  it('标记已发并请求前进时，环回跳过未选和已发项，打开需要重发的平台', () => {
    const base: StudioState = {
      ...typedState(), platform: 'toutiao',
      publishProgress: { wechat: 'changed', toutiao: 'pending', sohu: 'sent' },
    }
    const event = { type: 'publish/updated', platform: 'toutiao', status: 'sent', advance: true } as const
    const advanced = studioReducer(base, event)
    expect(advanced).toMatchObject({ platform: 'wechat', publishProgress: { wechat: 'changed', toutiao: 'sent', sohu: 'sent' } })
    expect(studioReducer(advanced, event)).toBe(advanced)
  })

  it('撤销、未能标记以及没有下个目标时不跳转', () => {
    const event = { type: 'publish/updated', platform: 'wechat', status: 'sent', advance: true } as const
    const base: StudioState = { ...typedState(), publishProgress: { wechat: 'pending', toutiao: 'sent' } }
    const last = studioReducer(base, event)
    expect(last).toMatchObject({ platform: 'wechat', publishProgress: { wechat: 'sent', toutiao: 'sent' } })
    expect(studioReducer(last, { ...event, status: 'pending' }).platform).toBe('wechat')
    const blocked: StudioState = { ...base, typesetting: true, publishProgress: { wechat: 'pending', toutiao: 'pending' } }
    expect(studioReducer(blocked, event)).toBe(blocked)
  })

  it('可直接把当前未选平台标为已发，不影响其他平台', () => {
    const initial = typedState()
    const event = { type: 'publish/updated', platform: 'wechat', status: 'sent' } as const
    expect(studioReducer(initial, event).publishProgress).toEqual({ wechat: 'sent' })
    const empty = createInitialState({ platform: 'wechat' })
    expect(studioReducer(empty, event)).toBe(empty)
  })

  it('批量全选保留已有已发和改稿记录，全部取消只清除进度', () => {
    const base: StudioState = { ...typedState(), publishProgress: { wechat: 'sent', toutiao: 'changed' } }
    const action = { type: 'publish/targets-set', selected: true } as const
    const all = studioReducer(base, action)
    expect(all.publishProgress).toEqual({
      wechat: 'sent', toutiao: 'changed', sohu: 'pending', baijiahao: 'pending', zhihu: 'pending', qq: 'pending',
    })
    expect(studioReducer(all, action)).toBe(all)
    const cleared = studioReducer(all, { ...action, selected: false })
    expect(cleared).toEqual({ ...all, publishProgress: {} })
  })

  it('只跟踪手动选的目标，复制不改变发稿状态', () => {
    const state = runEvents([
      { type: 'publish/updated', platform: 'wechat', status: 'pending' },
      { type: 'copy/succeeded', platform: 'wechat', kind: 'body', mode: 'rich-text' },
    ], typedState())
    expect(state).toMatchObject({ publishProgress: { wechat: 'pending' } })
    const marked = studioReducer(state, { type: 'publish/updated', platform: 'wechat', status: 'sent' })
    expect(marked).toMatchObject({ publishProgress: { wechat: 'sent' } })
  })
})

describe('工作台状态机 · 空稿与就绪', () => {
  it('没有任何源稿时是空稿状态，并说明为什么不能复制', () => {
    const state = createInitialState({ platform: 'wechat' })
    expect(isEmptyDraft(state)).toBe(true)
    expect(selectStatus(state)).toBe('empty')
    expect(selectCopyBlockReason(state)).toContain('源稿还是空的')
  })

  it('只有空白字符也算空稿', () => {
    const state = runEvents([{ type: 'source/changed', markdown: '   \n\n\t  ' }])
    expect(selectStatus(state)).toBe('empty')
  })

  it('有源稿但没排版时是「源稿就绪」，复制按钮要求先排版', () => {
    const state = runEvents([{ type: 'source/changed', markdown: '# 标题\n\n正文' }])
    expect(selectStatus(state)).toBe('ready')
    expect(selectCopyBlockReason(state)).toContain('尚未排版')
  })
})

describe('工作台状态机 · 排版中与成功', () => {
  it('点一键排版后进入排版中，并保留上一版结果', () => {
    const before = typedState()
    const state = runEvents([{ type: 'typeset/started' }], before)
    expect(selectStatus(state)).toBe('typesetting')
    expect(selectActiveDocument(state)?.plainText).toBe('正文段落')
    expect(selectCopyBlockReason(state)).toContain('正在排版')
  })

  it('排版成功后记录时间并允许复制', () => {
    const state = typedState()
    expect(selectStatus(state)).toBe('typeset')
    expect(state.report?.typesetAt).toBe(1_700_000_000_000)
    expect(isStale(state)).toBe(false)
    expect(selectCopyBlockReason(state)).toBeNull()
    expect(selectActiveDocument(state)?.platform).toBe('wechat')
  })

  it('整体解析失败时状态是 parse-error，并给出解析原因', () => {
    const report = makeReport([], {
      typesetAt: null,
      parseError: '第 3 行的表格缺少分隔行',
    })
    const state = runEvents([
      { type: 'source/changed', markdown: '|a|b|' },
      { type: 'typeset/started' },
      { type: 'typeset/succeeded', report },
    ])
    expect(selectStatus(state)).toBe('parse-error')
    expect(selectCopyBlockReason(state)).toContain('源稿无法解析')
    expect(selectCopyBlockReason(state)).toContain('表格缺少分隔行')
    expect(selectActiveDocument(state)).toBeNull()
  })

  it('排版过程抛错时不算成功，并保留失败原因', () => {
    const state = runEvents([
      { type: 'source/changed', markdown: '# 标题\n\n正文' },
      { type: 'typeset/started' },
      { type: 'typeset/failed', reason: '内存不足', at: 1_700_000_000_500 },
    ])
    expect(state.typesetting).toBe(false)
    expect(state.report).toBeNull()
    expect(state.typesetFailure?.reason).toBe('内存不足')
    expect(selectCopyBlockReason(state)).toContain('尚未排版')
  })
})

describe('工作台状态机 · 输出过期', () => {
  it('成功排版后锁定粘贴的原稿，不接受原稿区改动', () => {
    const before = typedState()
    expect(before.sourceLocked).toBe(true)
    expect(studioReducer(before, { type: 'source/changed', markdown: '不应改动' })).toBe(before)
  })

  it('本地图片配对变化后同样要求重新排版', () => {
    const bound = runEvents(
      [{ type: 'assets/bound', raw: 'images/a.png', url: 'blob:mock-a' }],
      typedState(),
    )
    expect(selectStatus(bound)).toBe('stale')
    const unbound = runEvents([{ type: 'assets/unbound', raw: 'images/a.png' }], bound)
    expect(selectStatus(unbound)).toBe('stale')
  })

  it('重新排版后恢复为可复制', () => {
    const stale = runEvents(
      [{ type: 'assets/bound', raw: 'cover.png', url: 'blob:cover' }],
      typedState(),
    )
    const refreshed = runEvents(
      [
        { type: 'typeset/started' },
        { type: 'typeset/succeeded', report: okReport() },
      ],
      stale,
    )
    expect(selectStatus(refreshed)).toBe('typeset')
    expect(selectCopyBlockReason(refreshed)).toBeNull()
  })

  it('同样的源稿再次触发 changed 不会误判为过期', () => {
    const state = typedState()
    const same = runEvents(
      [{ type: 'source/changed', markdown: state.markdown }],
      state,
    )
    expect(same).toBe(state)
    expect(selectStatus(same)).toBe('typeset')
  })
})

describe('工作台状态机 · 平台隔离', () => {
  function bodyEdit(state: StudioState): StudioEvent {
    if (!state.report) throw new Error('测试需要先排版')
    return {
      type: 'body/edited', report: state.report, platform: state.platform, revision: state.revision, generation: state.generation,
      patch: { html: '<p>右侧改过</p>', plainText: '右侧改过', baseline: { html: '<p>正文段落</p>', warnings: [] } },
    }
  }

  it('标题和正文只改当前平台，不改变源稿、不触发其它平台过期', () => {
    const before = typedState()
    const next = runEvents([
      bodyEdit(before),
      { type: 'title/edited', platform: 'wechat', generation: before.generation, value: '公众号新标题' },
    ], before)
    expect(next.markdown).toBe(before.markdown)
    expect(next.revision).toBe(before.revision)
    expect(selectActiveDocument(next)).toMatchObject({ title: '公众号新标题', plainText: '右侧改过' })
    expect(selectCopyBlockReason(next)).toBeNull()
    expect(selectTemplateEditWarning(next)).toContain('手动正文改动')
    expect(selectTemplateBlockReason(next)).toBeNull()
    const switched = studioReducer(next, { type: 'platform/changed', platform: 'toutiao' })
    expect(selectCopyBlockReason(switched)).toBeNull()
    expect(selectActiveDocument(switched)).toMatchObject({ title: null, plainText: '正文段落' })
  })

  it.each<StudioEvent>([
    { type: 'assets/bound', raw: 'cover.png', url: 'blob:cover' },
    { type: 'import/succeeded', markdown: '另一个文件', fileName: '新稿.md' },
    { type: 'platform/changed', platform: 'toutiao' },
    { type: 'typeset/started' },
  ])('拒绝落在 %s 之后的旧编辑事务', (intervening) => {
    const before = typedState()
    const after = studioReducer(before, intervening)
    expect(studioReducer(after, bodyEdit(before))).toBe(after)
    expect(studioReducer(after, { type: 'title/edited', platform: 'wechat', generation: before.generation, value: '迟到的标题' })).toBe(after)
  })

  it('重新排版保留平台正文；撤销只恢复当前平台的稿件', () => {
    const wechat = typedState()
    const toutiao = runEvents([bodyEdit(wechat), { type: 'platform/changed', platform: 'toutiao' }], wechat)
    const dirty = studioReducer(toutiao, bodyEdit(toutiao))
    const refreshed = runEvents([
      { type: 'typeset/started' }, { type: 'typeset/succeeded', report: okReport() },
    ], dirty)
    expect(selectActiveDocument(refreshed)?.plainText).toBe('右侧改过')
    expect(selectPatchBlockReason(refreshed)).toBeNull()
    const reverted = studioReducer(refreshed, { type: 'patch/discarded', platform: 'toutiao' })
    expect(selectActiveDocument(reverted)?.plainText).toBe('正文段落')
    expect(reverted.bodyPatches.wechat).toBe(refreshed.bodyPatches.wechat)
    expect(reverted.markdown).toBe(dirty.markdown)
    expect(studioReducer(reverted, bodyEdit(refreshed))).toBe(reverted)
  })

  it('失败重排不丢掉上一版的独立成稿，也不改变源稿', () => {
    const before = typedState()
    const dirty = studioReducer(before, bodyEdit(before))
    const failed = runEvents([
      { type: 'typeset/started' },
      { type: 'typeset/succeeded', report: makeReport([], { typesetAt: null, parseError: '无法重新解析' }) },
    ], dirty)
    expect(failed.report).toBe(dirty.report)
    expect(failed.generation).toBe(dirty.generation)
    expect(failed.markdown).toBe(dirty.markdown)
    expect(failed.typesetFailure?.reason).toBe('无法重新解析')
    expect(selectActiveDocument(failed)?.plainText).toBe('右侧改过')
    expect(selectCopyBlockReason(failed)).toBeNull()
    expect(selectPatchBlockReason(failed)).toContain('排版失败')
  })

  it('在首次排版时继续粘贴不会安装根据旧稿生成的结果', () => {
    const next = runEvents([
      { type: 'source/changed', markdown: '原来的源稿' },
      { type: 'typeset/started' },
      { type: 'source/changed', markdown: '左侧刚提交的源稿' },
      { type: 'typeset/succeeded', report: okReport() },
    ])
    expect(next.report).toBeNull()
    expect(next.typesetting).toBe(false)
    expect(next.markdown).toBe('左侧刚提交的源稿')
    expect(selectStatus(next)).toBe('ready')
  })
})

describe('工作台状态机 · 单平台失败', () => {
  const mixedReport = makeReport([
    {
      platform: 'wechat',
      outcome: { ok: false, failure: failureOf('wechat', '公众号主题样式表读取失败') },
    },
    { platform: 'toutiao', outcome: { ok: true, document: makeDocument('toutiao') } },
  ])

  function mixedState(): StudioState {
    return runEvents([
      { type: 'source/changed', markdown: '# 一篇中文样稿\n\n正文段落。' },
      { type: 'typeset/started' },
      { type: 'typeset/succeeded', report: mixedReport },
    ])
  }

  it('失败平台不可复制，并说明其它平台仍可用', () => {
    const state = mixedState()
    expect(selectStatus(state)).toBe('typeset')
    expect(selectActiveFailure(state)?.reason).toBe('公众号主题样式表读取失败')
    expect(selectActiveDocument(state)).toBeNull()
    expect(selectCopyBlockReason(state)).toContain('该平台本次排版失败')
    expect(selectSucceededPlatforms(state)).toEqual(['toutiao'])
    expect(selectPlatformResult(state, 'toutiao')?.outcome.ok).toBe(true)
  })

  it('重排只有部分平台成功时，失败的平台仍可查看上一版正文', () => {
    const before = typedState()
    const after = runEvents([{ type: 'typeset/started' }, { type: 'typeset/succeeded', report: mixedReport }], before)
    expect(selectActiveDocument(after)?.plainText).toBe('正文段落')
    expect(selectActiveFailure(after)).not.toBeNull()
    expect(selectCopyBlockReason(after)).toContain('该平台本次排版失败')
  })

  it('切到成功平台后照常可复制，且不改动源稿与版本号', () => {
    const state = mixedState()
    const switched = runEvents([{ type: 'platform/changed', platform: 'toutiao' }], state)
    expect(switched.markdown).toBe(state.markdown)
    expect(switched.revision).toBe(state.revision)
    expect(selectCopyBlockReason(switched)).toBeNull()
    expect(selectActiveDocument(switched)?.platform).toBe('toutiao')
    expect(selectActiveFailure(switched)).toBeNull()
  })
})

describe('工作台状态机 · 复制反馈', () => {
  it('复制成功后给出 2 秒提示内容，并清掉旧的手动复制面板', () => {
    const failed = runEvents(
      [
        {
          type: 'copy/failed',
          kind: 'body',
          platform: 'wechat',
          reason: '剪贴板权限被拒绝',
          manualText: '正文段落',
        },
      ],
      typedState(),
    )
    expect(failed.manualCopy?.text).toBe('正文段落')

    const ok = runEvents(
      [{ type: 'copy/succeeded', kind: 'body', platform: 'wechat', mode: 'rich-text' }],
      failed,
    )
    expect(ok.manualCopy).toBeNull()
    expect(ok.copyNotice?.message).toContain('正文已复制为富文本')
    expect(ok.copyNotice?.nonce).toBe(1)

    const cleared = runEvents([{ type: 'copy/cleared' }], ok)
    expect(cleared.copyNotice).toBeNull()
  })

  it('复制失败保留原因与手动文本，不生成成功提示', () => {
    const state = runEvents(
      [
        {
          type: 'copy/failed',
          kind: 'title',
          platform: 'wechat',
          reason: '浏览器不支持富文本剪贴板',
          manualText: '一篇中文样稿',
        },
      ],
      typedState(),
    )
    expect(state.copyNotice).toBeNull()
    expect(state.manualCopy).toMatchObject({
      kind: 'title',
      platform: 'wechat',
      reason: '浏览器不支持富文本剪贴板',
      text: '一篇中文样稿',
    })
    const dismissed = runEvents([{ type: 'copy/manual-dismissed' }], state)
    expect(dismissed.manualCopy).toBeNull()
  })
})

describe('工作台状态机 · 导入', () => {
  it('导入成功会替换源稿、加一版并要求重新排版', () => {
    const state = runEvents([
      { type: 'source/changed', markdown: '# 旧稿\n\n旧正文' },
      { type: 'import/succeeded', markdown: '# 新稿\n\n新正文', fileName: '新稿.md' },
    ])
    expect(state.markdown).toBe('# 新稿\n\n新正文')
    expect(state.sourceLocked).toBe(true)
    expect(studioReducer(state, { type: 'source/changed', markdown: '拒绝覆盖' })).toBe(state)
    expect(state.importNotice?.tone).toBe('success')
    expect(state.importNotice?.message).toContain('新稿.md')
  })

  it('导入新稿不复用上篇稿件的手填标题与同路径图片', () => {
    const typed = typedState()
    const before = runEvents([
      { type: 'title/edited', platform: 'wechat', generation: typed.generation, value: '旧稿手填标题' },
      { type: 'assets/bound', raw: 'images/cover.png', url: 'blob:old' },
    ], typed)
    const state = runEvents([
      { type: 'import/succeeded', markdown: '# 新稿\n\n![新封面](images/cover.png)', fileName: '新稿.md' },
    ], before)
    expect(state.titleOverrides).toEqual({})
    expect(state.boundAssets).toEqual({})
    expect(state.assetNotice).toBeNull()
    expect(selectStatus(state)).toBe('ready')
    expect(selectActiveDocument(state)).toBeNull()
  })

  it('导入失败不覆盖当前稿', () => {
    const before = typedState()
    const state = runEvents(
      [
        {
          type: 'import/failed',
          message: '无法导入「a.pdf」：工具只接收 Markdown 文件。',
          detail: '当前源稿保持原样。',
        },
      ],
      before,
    )
    expect(state.markdown).toBe(before.markdown)
    expect(state.revision).toBe(before.revision)
    expect(state.importNotice?.tone).toBe('failure')
    expect(state.importNotice?.detail).toContain('当前源稿保持原样')
    expect(selectStatus(state)).toBe('typeset')
  })

  it('导入只有空白的文件按失败处理，源稿不变', () => {
    const before = typedState()
    const state = runEvents(
      [{ type: 'import/succeeded', markdown: '   \n\n', fileName: '空.md' }],
      before,
    )
    expect(state.markdown).toBe(before.markdown)
    expect(state.importNotice?.tone).toBe('failure')
    expect(state.importNotice?.message).toContain('没有可排版的内容')
  })
})

describe('工作台状态机 · 平台切换', () => {
  it('切换平台只改当前平台，不清空成稿', () => {
    const state = typedState()
    const switched = runEvents([{ type: 'platform/changed', platform: 'zhihu' }], state)
    expect(switched.platform).toBe('zhihu')
    expect(switched.report).toBe(state.report)
    expect(switched.markdown).toBe(state.markdown)
  })

  it('选同一个平台不会产生新状态', () => {
    const state = typedState()
    const same = runEvents([{ type: 'platform/changed', platform: 'wechat' }], state)
    expect(same).toBe(state)
  })
})

describe('工作台状态机 · 联动与换版提示', () => {
  const link = (overrides: Partial<LiveLink> = {}): LiveLink => ({
    source: 'wechat', targets: ['toutiao'], error: null, stale: false, unsynced: [], ...overrides,
  })

  it('同步联动、脱离后的手改与非联动改动都只提示，不再直接禁用换版', () => {
    const base = typedState()
    const syncedPatch = bodyPatchFixture()
    const detachedPatch = {
      html: '<p>目标手动改动</p>',
      plainText: '目标手动改动',
      baseline: { html: '<p>同步正文</p>', warnings: [] },
      linkedMarkdown: '同步正文',
    }
    const manualPatch = {
      html: '<p>非联动改动</p>',
      plainText: '非联动改动',
      baseline: { html: '<p>正文段落</p>', warnings: [] },
    }

    expect(isSyncedBodyPatch(undefined)).toBe(false)
    expect(isSyncedBodyPatch(syncedPatch)).toBe(true)
    expect(isSyncedBodyPatch(detachedPatch)).toBe(false)
    expect(isSyncedBodyPatch(manualPatch)).toBe(false)

    const syncedActive: StudioState = {
      ...base,
      platform: 'toutiao',
      bodyPatches: { toutiao: syncedPatch },
      liveLink: link(),
    }
    expect(selectTemplateEditWarning(syncedActive)).toBeNull()
    expect(selectTemplateBlockReason(syncedActive)).toBeNull()

    const syncedStopped: StudioState = { ...syncedActive, liveLink: null }
    expect(selectTemplateEditWarning(syncedStopped)).toBeNull()
    expect(selectTemplateBlockReason(syncedStopped)).toBeNull()

    const detachedTarget: StudioState = {
      ...base,
      platform: 'toutiao',
      bodyPatches: { toutiao: detachedPatch },
      liveLink: null,
    }
    expect(selectTemplateEditWarning(detachedTarget)).toContain('手动正文改动')
    expect(selectTemplateBlockReason(detachedTarget)).toBeNull()

    const nonLinkedManual: StudioState = {
      ...base,
      bodyPatches: { wechat: manualPatch },
      liveLink: null,
    }
    expect(selectTemplateEditWarning(nonLinkedManual)).toContain('手动正文改动')
    expect(selectTemplateBlockReason(nonLinkedManual)).toBeNull()
  })

  it('联动来源还有未同步改动时给出换版提醒', () => {
    const base = typedState()
    const sourcePatch = {
      html: '<p>来源编辑正文</p>',
      plainText: '来源编辑正文',
      baseline: { html: '<p>正文段落</p>', warnings: [] },
    }
    const okSource: StudioState = { ...base, bodyPatches: { wechat: sourcePatch }, liveLink: link() }
    expect(selectTemplateEditWarning(okSource)).toContain('手动正文改动')

    const erroredSource: StudioState = { ...okSource, liveLink: link({ error: '本次正文未同步' }) }
    expect(selectTemplateEditWarning(erroredSource)).toContain('未同步')
  })

  it('未同步的平台阻止复制与换版，但仍允许继续手改', () => {
    const base = typedState()
    const patch = {
      html: '<p>目标手动改动</p>',
      plainText: '目标手动改动',
      baseline: { html: '<p>同步正文</p>', warnings: [] },
      linkedMarkdown: '同步正文',
    }
    const state: StudioState = {
      ...base,
      platform: 'toutiao',
      bodyPatches: { toutiao: patch },
      liveLink: link({ error: '搜狐号本次未同步，仍保留上一版。', unsynced: ['toutiao'] }),
    }
    expect(selectTemplateBlockReason(state)).toContain('还没同步')
    expect(selectCopyBlockReason(state)).toContain('重新同步')
    expect(selectPatchBlockReason(state)).toBeNull()
  })

  it('源稿更新后保留联动并标记待同步，重新排版后清除旧稿补丁并提示', () => {
    const base = typedState()
    const patch = bodyPatchFixture()
    const linked: StudioState = { ...base, sourceLocked: false, bodyPatches: { toutiao: patch }, liveLink: link() }
    const changed = studioReducer(linked, { type: 'source/changed', markdown: '# 新稿\n\n新正文。' })
    expect(changed.liveLink).toMatchObject({ source: 'wechat', targets: ['toutiao'], stale: true })
    expect(selectTemplateBlockReason(changed)).toContain('重新排版')
    expect(selectPatchBlockReason(changed)).toContain('可编辑')

    const started = studioReducer(changed, { type: 'typeset/started' })
    expect(started.liveLink).toEqual(changed.liveLink)
    const next = studioReducer(started, { type: 'typeset/succeeded', report: okReport() })
    expect(next.bodyPatches).toEqual({})
    expect(next.notice?.message).toContain('右侧改动已清除')
    expect(next.liveLink).toMatchObject({ source: 'wechat', targets: ['toutiao'] })
  })

  it('同一版源稿重排保留右侧补丁', () => {
    const base = typedState()
    const patch = bodyPatchFixture()
    const linked: StudioState = { ...base, bodyPatches: { toutiao: patch }, liveLink: link() }
    const next = studioReducer(
      studioReducer(linked, { type: 'typeset/started' }),
      { type: 'typeset/succeeded', report: okReport() },
    )
    expect(next.bodyPatches.toutiao).toEqual(patch)
  })

  it('template/applied 携带 bodyPatch 时同时更新同步正文与基准稿并保留 liveLink', () => {
    const base = typedState()
    if (!base.report) throw new Error('测试需要先排版')
    const syncedPatch = bodyPatchFixture()
    const state: StudioState = {
      ...base,
      platform: 'toutiao',
      bodyPatches: { toutiao: syncedPatch },
      liveLink: link(),
    }
    const styledBase = makeDocument('toutiao', { html: '<section style="color:#141414"><p>正文段落</p></section>' })

    // 缺少 bodyPatch 时不允许静默丢弃已有同步补丁。
    const rejected = studioReducer(state, {
      type: 'template/applied',
      platform: 'toutiao',
      template: 'minimal',
      baselineReport: base.report,
      revision: state.revision,
      document: styledBase,
    })
    expect(rejected).toBe(state)

    const nextPatch = {
      html: '<section style="color:#141414"><p>同步正文</p></section>',
      plainText: '同步正文',
      baseline: { html: '<section style="color:#141414"><p>同步正文</p></section>', warnings: [] },
      linkedMarkdown: '同步正文',
    }
    const applied = studioReducer(state, {
      type: 'template/applied',
      platform: 'toutiao',
      template: 'minimal',
      baselineReport: base.report,
      revision: state.revision,
      document: styledBase,
      bodyPatch: nextPatch,
    })
    expect(selectActiveTemplate(applied)).toBe('minimal')
    expect(applied.liveLink).toEqual(state.liveLink)
    expect(applied.bodyPatches.toutiao).toEqual(nextPatch)
    expect(selectActiveDocument(applied)?.html).toBe(nextPatch.html)
    const baseResult = selectPlatformResult(applied, 'toutiao')?.outcome
    expect(baseResult?.ok && baseResult.document.html).toBe(styledBase.html)
  })
})

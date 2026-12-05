import { describe, expect, it } from 'vitest'
import type { PlatformId, WechatTemplateId } from '@/core/types'
import { captureDraft, isSnapshot, restoreDraft } from './draft-store'
import { corePorts } from './core-ports'
import { configureLiveLink, followLiveLink, projectLiveBody, renderPortableBody, retryLiveLink } from './live-link'
import {
  createInitialState,
  hasPlatformEdits,
  isSyncedBodyPatch,
  selectActiveDocument,
  selectCopyBlockReason,
  selectPlatformResult,
  selectPreviewDocument,
  selectTemplateBlockReason,
  selectTemplateEditWarning,
  studioReducer,
  type StudioEvent,
  type StudioState,
} from './studio-state'
import type { StudioPorts } from './ports'

const markdown = '# 原标题\n\n第一段。\n\n参考[原资料][ref]。\n\n| 栏一 | 栏二 |\n| --- | --- |\n| 甲 | 乙 |\n\n[ref]: https://www.gov.cn/'
const localImage = 'data:image/png;base64,iVBORw0KGgo='

function initial(platform: PlatformId = 'baijiahao', source = markdown): StudioState {
  const state = createInitialState({ platform, markdown: source })
  const report = corePorts.typeset({ markdown: source, titleOverride: null, assets: corePorts.createAssets({}) })
  return studioReducer(studioReducer(state, { type: 'typeset/started' }), { type: 'typeset/succeeded', report })
}

function read(state: StudioState, platform: PlatformId) {
  return selectActiveDocument({ ...state, platform })
}

function apply(state: StudioState, event: StudioEvent, ports: StudioPorts = corePorts): StudioState {
  const next = studioReducer(state, event)
  return next === state ? state : followLiveLink(next, event, ports)
}

function edit(state: StudioState, rewrite: (html: string) => string, ports: StudioPorts = corePorts): StudioState {
  const current = selectActiveDocument(state)
  if (!state.report || !current) throw new Error('Missing draft')
  const patch = state.bodyPatches[state.platform]
  return apply(state, { type: 'body/edited', platform: state.platform, report: state.report,
    generation: state.generation, revision: state.revision, patch: {
      ...patch, html: rewrite(current.html), plainText: current.plainText, baseline: patch?.baseline ?? current,
    } }, ports)
}

function rename(state: StudioState, value: string) {
  return apply(state, { type: 'title/edited', value, generation: state.generation, platform: state.platform })
}

describe('成稿实时联动', () => {
  it('确认前不写入其他草稿，开启后只更新目标并固定来源', () => {
    const independent = edit(initial(), (html) => html.replace('第一段。', '手改第一段。'))
    expect(read(independent, 'qq')?.html).not.toContain('手改第一段。')
    const linked = configureLiveLink(independent, ['baijiahao', 'zhihu', 'toutiao', 'zhihu'], corePorts)
    expect(linked.liveLink?.targets).toEqual(['toutiao','zhihu'])
    expect(read(linked, 'zhihu')?.html).toContain('手改第一段。')
    const titled = rename(linked, '同步标题')
    expect(read(titled, 'toutiao')?.title).toBe('同步标题')
    expect(read(titled, 'baijiahao')?.title).toBe('同步标题')
    expect(read(titled, 'qq')).toBe(read(independent, 'qq'))
    expect(titled.markdown).toBe(markdown)
  })

  it('保留未改的链接定义及表格，根据各平台分别保留或降级', () => {
    const linked = configureLiveLink(initial(), ['zhihu', 'toutiao'], corePorts)
    const edited = edit(linked, (html) => html.replace('第一段。', '改字。'))
    expect(read(edited, 'zhihu')?.html).toMatch(/href="https:\/\/www\.gov\.cn\/"/)
    expect(read(edited, 'zhihu')?.html).toContain('<table')
    expect(read(edited, 'toutiao')?.html).not.toContain('<table')
    expect(read(edited, 'toutiao')?.warnings.some(({ kind }) => kind === 'table')).toBe(true)
    expect(edited.bodyPatches.zhihu?.html).not.toBe(edited.bodyPatches.toutiao?.html)
  })

  it('保留目标自己的模板，字体字号不直接照搬来源 DOM', () => {
    const state = { ...initial('zhihu'), platformTemplates: { qq: 'warm' as const } }
    const edited = edit(state, (html) => html.replace('第一段。', '<span style="font-size:70px"><u>插入文字</u></span>'))
    const linked = configureLiveLink(edited, ['qq', 'wechat'], corePorts)
    expect(read(linked, 'qq')?.html).toContain('<u')
    expect(read(linked, 'qq')?.html).not.toContain('70px')
    expect(read(linked, 'qq')?.html).not.toBe(read(linked, 'wechat')?.html)
    expect(linked.platformTemplates).toBe(state.platformTemplates)
  })

  it('同步编辑中插入的常规本地图片和正文一级标题，不当作文章标题提走', () => {
    const active = configureLiveLink(initial('zhihu'), ['qq'], corePorts)
    const edited = edit(active, () => `<h1>正文一级标题</h1><p><img src="${localImage}" alt="配图"></p>`)
    expect(read(edited, 'qq')?.html).toContain('<h1')
    expect(read(edited, 'qq')?.html).toContain(`src="${localImage}"`)
    expect(read(edited, 'qq')?.title).toBe('原标题')
  })

  it('已降级链接段落里改文字可以直接投影，目标继续同步并保留引用定义', () => {
    const linked = configureLiveLink(initial(), ['zhihu'], corePorts)
    const edited = edit(linked, (html) => html.replace('原资料', '改过的链接文字'))
    expect(read(edited, 'baijiahao')?.html).toContain('改过的链接文字')
    expect(edited.liveLink?.error).toBeNull()
    expect(read(edited, 'zhihu')?.html).toContain('改过的链接文字')
    expect(read(edited, 'zhihu')?.html).toMatch(/href="https:\/\/www\.gov\.cn\/"/)
    expect(read(edited, 'zhihu')?.html.match(/<table\b/g)).toHaveLength(1)
    expect(projectLiveBody(edited, 'baijiahao')).toContain('[改过的链接文字][ref]')
    expect(projectLiveBody(edited, 'baijiahao')).toContain('[ref]: https://www.gov.cn/')
    expect(selectTemplateEditWarning(edited)).toBeNull()
  })

  it('结构或格式变化无法文字级投影时保留目标上一版，撤销后可恢复', () => {
    const linked = configureLiveLink(initial(), ['zhihu'], corePorts)
    const lossy = edit(linked, (html) => html.replace('参考', '<strong>参考</strong>'))
    expect(lossy.liveLink?.error).toContain('格式变化')
    expect(lossy.bodyPatches.zhihu).toBe(linked.bodyPatches.zhihu)
    expect(() => projectLiveBody(lossy, 'baijiahao')).toThrow(/格式变化/)
    const fixed = edit(lossy, (html) => html.replace('<strong>参考</strong>', '参考').replace('第一段。', '可转换的改动。'))
    expect(fixed.liveLink?.error).toBeNull()
    expect(read(fixed, 'zhihu')?.html).toContain('可转换的改动。')
  })

  it('表格改动待同步时先预览其他正文，更新标题和刷新都保留原因，退出使用完整成稿', () => {
    const linked = configureLiveLink(initial(), ['zhihu', 'toutiao'], corePorts)
    const edited = edit(linked, (html) => html.replace('甲', '新表格值'))
    const partial = rename(edit(edited, (html) => html.replace('第一段。', '更新普通段落。')), '更新标题')
    const target = { ...partial, platform: 'zhihu' as const }
    expect(selectActiveDocument(target)?.html).toContain('第一段。')
    expect(selectPreviewDocument(target)?.html).toContain('更新普通段落。')
    expect(selectPreviewDocument(target)?.html).toContain('>甲</td>')
    expect(selectPreviewDocument(target)?.title).toBe('更新标题')
    expect(selectPreviewDocument({ ...target, platform: 'toutiao' })?.html).not.toContain('<table')
    expect(partial.liveLink?.pending?.zhihu?.reason).toContain('栏一 | 栏二')
    expect(partial.liveLink?.error).toContain('表格暂用上一版')
    expect(selectCopyBlockReason(target)).toContain('重新同步')
    expect(selectCopyBlockReason(target, 'title')).toBeNull()

    const snapshot = captureDraft(partial, new Map())
    expect(isSnapshot(snapshot)).toBe(true)
    const restored = restoreDraft(snapshot, createInitialState({ platform: 'wechat' }), new Map())
    expect(selectPreviewDocument({ ...restored, platform: 'zhihu' })?.html).toContain('更新普通段落。')
    const stopped = configureLiveLink(restored, [], corePorts)
    expect(selectPreviewDocument({ ...stopped, platform: 'zhihu' })?.html).toContain('第一段。')
    const fixed = edit(restored, (html) => html.replace('新表格值', '甲'))
    expect(fixed.liveLink?.error).toBeNull()
    expect(read(fixed, 'zhihu')?.html).toContain('更新普通段落。')
    expect(selectCopyBlockReason({ ...fixed, platform: 'zhihu' })).toBeNull()
  })

  it('来源有两张相同表格时保留整篇，避免猜错表格对应位置', () => {
    const duplicate = '| 栏一 | 栏二 |\n| --- | --- |\n| 甲 | 乙 |'
    const linked = configureLiveLink(initial('baijiahao', `# 原标题\n\n第一段。\n\n${duplicate}\n\n${duplicate}`), ['zhihu'], corePorts)
    const edited = edit(linked, (html) => html.replace('甲', '新表格值').replace('第一段。', '更新普通段落。'))
    expect(edited.liveLink?.unsynced).toEqual(['zhihu'])
    expect(edited.liveLink?.pending?.zhihu?.preview).toBeUndefined()
    expect(selectPreviewDocument({ ...edited, platform: 'zhihu' })?.html).toContain('第一段。')
  })

  it('重新添加已独立改过的目标时，使用目标现有完整稿而非旧联动表格', () => {
    const linked = configureLiveLink(initial(), ['zhihu'], corePorts)
    const stopped = configureLiveLink(linked, [], corePorts)
    const independent = edit({ ...stopped, platform: 'zhihu' }, (html) => html.replace('>甲</td>', '>目标平台改过的值</td>'))
    const changed = edit({ ...independent, platform: 'baijiahao' }, (html) => html.replace('甲', '新表格值'))
    const reconnected = configureLiveLink(changed, ['zhihu'], corePorts)
    expect(reconnected.liveLink?.pending?.zhihu?.preview).toBeUndefined()
    expect(selectPreviewDocument({ ...reconnected, platform: 'zhihu' })?.html).toContain('目标平台改过的值')
  })

  it('完整表格出现无法转换的多行单元格时也可先预览普通段落', () => {
    const linked = configureLiveLink(initial('zhihu'), ['sohu'], corePorts)
    const htmlWithLineBreak = edit(linked, (html) => html.replace('>甲</td>', '>甲<br>另起一行</td>'))
    const updated = edit(htmlWithLineBreak, (html) => html.replace('第一段。', '表格外更新。'))
    const target = { ...updated, platform: 'sohu' as const }
    expect(selectPreviewDocument(target)?.html).toContain('表格外更新。')
    expect(selectPreviewDocument(target)?.html).not.toContain('另起一行')
    expect(updated.liveLink?.pending?.sohu?.reason).toContain('表格暂用上一版')
  })

  it('遇到不安全的图片地址时不把成稿覆盖成空白或不安全的 HTML', () => {
    const linked = configureLiveLink(initial('zhihu'), ['qq'], corePorts)
    const unsafe = edit(linked, () => '<p><img src="data:image/svg+xml;base64,AAAA"></p>')
    expect(unsafe.liveLink?.error).not.toBeNull()
    expect(unsafe.bodyPatches.qq).toBe(linked.bodyPatches.qq)
  })

  it('保留原先被拒绝的 Markdown 内嵌地址的补插提示，不放宽原稿图片策略', () => {
    const sourceMarkdown = `# 原标题\n\n![原始地址](${localImage})`
    const draft = createInitialState({ platform: 'zhihu', markdown: sourceMarkdown })
    const report = corePorts.typeset({ markdown: sourceMarkdown, titleOverride: null, assets: corePorts.createAssets({}) })
    const state = studioReducer(studioReducer(draft, { type: 'typeset/started' }), { type: 'typeset/succeeded', report })
    const linked = configureLiveLink(state, ['qq'], corePorts)
    expect(read(linked, 'qq')?.html).toContain('图片补插位')
    expect(read(linked, 'qq')?.html).not.toContain('<img')
  })

  it('联动写入草稿并在恢复后保留，目标平台仍可继续转发', () => {
    const linked = configureLiveLink(initial('zhihu'), ['baijiahao'], corePorts)
    const restored = restoreDraft(captureDraft(linked, new Map()), createInitialState({ platform: 'wechat' }), new Map())
    expect(restored.liveLink).toEqual(linked.liveLink)
    expect(read(restored, 'baijiahao')?.html).not.toContain('<table')
    const stopped = configureLiveLink(restored, [], corePorts)
    const target = apply(stopped, { type: 'platform/changed', platform: 'baijiahao' })
    const next = configureLiveLink(target, ['sohu'], corePorts)
    expect(read(next, 'sohu')?.html).toContain('<table')
    const snapshot = captureDraft(linked, new Map())
    const legacy = { ...snapshot, state: { ...snapshot.state, liveLink: { source: 'zhihu', targets: ['baijiahao'], error: null } } }
    expect(isSnapshot(legacy)).toBe(true)
    if (!isSnapshot(legacy)) throw new Error('Invalid legacy snapshot')
    expect(restoreDraft(legacy, createInitialState({ platform: 'wechat' }), new Map()).liveLink)
      .toMatchObject({ stale: false, unsynced: [] })
  })

  it('目标独立编辑会脱离并提示；取消选择或停止保留最后的内容', () => {
    let state = configureLiveLink(initial('wechat'), ['qq', 'zhihu', 'sohu'], corePorts)
    const lastSohu = state.bodyPatches.sohu
    state = apply(state, { type: 'platform/changed', platform: 'qq' })
    state = rename(state, '腾讯独立标题')
    expect(state.liveLink?.source).toBe('wechat')
    expect(state.liveLink?.targets).not.toContain('qq')
    expect(state.notice?.message).toContain('已停止跟随')
    expect(state.notice?.message).toContain('腾讯内容开放平台')
    state = configureLiveLink(state, ['zhihu'], corePorts)
    nowTitleOnWechat('仅同步知乎')
    expect(read(state, 'qq')?.title).toBe('腾讯独立标题')
    expect(state.bodyPatches.sohu).toBe(lastSohu)
    expect(read(state, 'zhihu')?.title).toBe('仅同步知乎')
    state = configureLiveLink(state, [], corePorts)
    nowTitleOnWechat('停止后的标题')
    expect(read(state, 'zhihu')?.title).toBe('仅同步知乎')
    function nowTitleOnWechat(value: string) {
      state = rename(apply(state, { type: 'platform/changed', platform: 'wechat' }), value)
    }
  })

  it('目标撤销自己的改动后恢复跟随', () => {
    let state = configureLiveLink(initial('wechat'), ['qq'], corePorts)
    state = apply(state, { type: 'platform/changed', platform: 'qq' })
    state = edit(state, (html) => html.replace('第一段。', '目标手改。'))
    expect(state.liveLink).toBeNull()
    state = apply(state, { type: 'patch/discarded', platform: 'qq' })
    state = apply(state, { type: 'platform/changed', platform: 'wechat' })
    state = configureLiveLink(state, ['qq'], corePorts)
    expect(state.liveLink?.targets).toEqual(['qq'])
    expect(read(state, 'qq')?.html).toContain('第一段。')
  })

  it('跟随中的目标不能用撤销回到可复制的旧稿，停止跟随后可以单独重置', () => {
    let source = configureLiveLink(initial('wechat'), ['toutiao', 'baijiahao'], corePorts)
    source = rename(edit(source, (html) => html.replace('第一段。', '联动后的第一段。')), '联动标题')
    const target = apply(source, { type: 'platform/changed', platform: 'toutiao' })
    expect(hasPlatformEdits(target)).toBe(false)
    expect(apply(target, { type: 'patch/discarded', platform: 'toutiao' })).toBe(target)
    expect(read(target, 'toutiao')?.title).toBe('联动标题')
    expect(read(target, 'toutiao')?.html).toContain('联动后的第一段。')
    expect(selectCopyBlockReason(target)).toBeNull()

    const stopped = configureLiveLink(target, ['baijiahao'], corePorts)
    expect(hasPlatformEdits(stopped)).toBe(true)
    const discarded = apply(stopped, { type: 'patch/discarded', platform: 'toutiao' })
    expect(read(discarded, 'toutiao')?.title).toBe('原标题')
    expect(read(discarded, 'baijiahao')?.title).toBe('联动标题')
  })

  it('更换原稿配图后保留手改，跟随稿继承手改文字并更新配图', () => {
    const raw = 'images/cover.png'
    const sourceMarkdown = `${markdown}\n\n![原稿配图](${raw})`
    const typeset = (state: StudioState) => apply(apply(state, { type: 'typeset/started' }), {
      type: 'typeset/succeeded',
      report: corePorts.typeset({ markdown: state.markdown, titleOverride: null, assets: corePorts.createAssets(state.boundAssets) }),
    })
    const first = typeset(apply(createInitialState({ platform: 'wechat', markdown: sourceMarkdown }),
      { type: 'assets/bound', raw, url: 'blob:original' }))
    const linked = configureLiveLink(first, ['toutiao', 'baijiahao'], corePorts, true)
    const edited = rename(edit(linked, (html) => html.replace('第一段。', '手改第一段。')), '手改标题')
    const refreshed = typeset(apply(edited, { type: 'assets/bound', raw, url: 'blob:replacement' }))
    expect(read(refreshed, 'wechat')?.html).toContain('src="blob:original"')
    for (const platform of ['wechat', 'toutiao', 'baijiahao'] as const) {
      expect(read(refreshed, platform)?.title).toBe('手改标题')
      expect(read(refreshed, platform)?.html).toContain('手改第一段。')
      expect(selectCopyBlockReason({ ...refreshed, platform })).toBeNull()
    }
    for (const platform of ['toutiao', 'baijiahao', 'zhihu'] as const) {
      expect(read(refreshed, platform)?.html).toContain('src="blob:replacement"')
    }
  })

  it('源稿更新后联动保留并标记待同步，重新排版后自动同步', () => {
    const linked = configureLiveLink(initial('wechat'), ['qq'], corePorts)
    expect(linked.liveLink).toMatchObject({ source: 'wechat', targets: ['qq'], stale: false, unsynced: [] })
    const changed = apply({ ...linked, sourceLocked: false }, { type: 'source/changed', markdown: '# 新标题\n\n新正文。' })
    expect(changed.liveLink).toMatchObject({ source: 'wechat', targets: ['qq'], stale: true })
    expect(read(changed, 'qq')?.html).not.toContain('新正文。')
    const retyped = apply(changed, { type: 'typeset/started' })
    expect(retyped.liveLink?.stale).toBe(true)
    const report = corePorts.typeset({ markdown: changed.markdown, titleOverride: null, assets: corePorts.createAssets({}) })
    const next = apply(retyped, { type: 'typeset/succeeded', report })
    expect(next.liveLink?.stale).toBe(false)
    expect(next.liveLink?.error).toBeNull()
    expect(read(next, 'qq')?.html).toContain('新正文。')
    expect(read(next, 'qq')?.title).toBe('新标题')
  })

  it('部分目标转换失败时其余目标继续更新，失败目标保留上一版并可重试', () => {
    const linked = configureLiveLink(initial('baijiahao'), ['zhihu', 'qq'], corePorts)
    const beforeZhihu = linked.bodyPatches.zhihu
    const beforeQq = linked.bodyPatches.qq
    let failing = true
    const flaky: StudioPorts = {
      ...corePorts,
      typeset: (input, only) => {
        const report = corePorts.typeset(input, only)
        const targets = (Array.isArray(only) ? only : only ? [only] : []).map((entry) => (entry as { id: string }).id)
        if (!failing || !targets.includes('zhihu')) return report
        return {
          ...report,
          results: report.results.map((entry) => entry.platform === 'zhihu'
            ? { platform: 'zhihu', outcome: { ok: false, failure: { platform: 'zhihu', code: 'render', reason: '测试故障' } } }
            : entry),
        }
      },
    }
    const partial = edit(linked, (html) => html.replace('第一段。', '部分失败的第一段。'), flaky)
    expect(partial.liveLink?.unsynced).toEqual(['zhihu'])
    expect(partial.liveLink?.error).toContain('测试故障')
    expect(partial.bodyPatches.zhihu).toBe(beforeZhihu)
    expect(partial.bodyPatches.qq).not.toBe(beforeQq)
    expect(read(partial, 'qq')?.html).toContain('部分失败的第一段。')
    expect(selectCopyBlockReason({ ...partial, platform: 'zhihu' })).toContain('重新同步')
    expect(selectCopyBlockReason({ ...partial, platform: 'qq' })).toBeNull()

    // 只改标题不能把正文的待同步标记清掉。
    const renamed = apply(partial, {
      type: 'title/edited',
      platform: 'baijiahao',
      generation: partial.generation,
      value: '部分失败的新标题',
    }, flaky)
    expect(renamed.liveLink?.unsynced).toEqual(['zhihu'])
    expect(renamed.liveLink?.error).toContain('测试故障')
    expect(read(renamed, 'zhihu')?.title).toBe('部分失败的新标题')

    failing = false
    const retried = retryLiveLink(partial, flaky)
    expect(retried.liveLink?.unsynced).toEqual([])
    expect(retried.liveLink?.error).toBeNull()
    expect(read(retried, 'zhihu')?.html).toContain('部分失败的第一段。')
  })

  it('模板跟随默认关闭，启用和应用时按目标平台换版，失败后重试且关闭时保留最后模板', () => {
    const source = initial('zhihu')
    const linked = configureLiveLink(source, ['sohu', 'toutiao'], corePorts)
    expect(linked.liveLink?.followTemplate).toBeUndefined()
    const withImage = edit(linked, (html) => html.replace('第一段。', `改过的正文。<img src="${localImage}" alt="现场图">`))
    const withTitle = rename(withImage, '保留标题')
    const applyTemplate = (state: StudioState, template: WechatTemplateId, ports = corePorts) => {
      const { report } = state
      const outcome = selectPlatformResult(state, 'zhihu')?.outcome
      if (!report || !outcome?.ok) throw new Error('Missing source draft')
      return apply(state, { type: 'template/applied', platform: 'zhihu', template, revision: state.revision,
        baselineReport: report, document: outcome.document, bodyPatch: state.bodyPatches.zhihu }, ports)
    }
    const independentlyStyled = applyTemplate(withTitle, 'warm')
    expect(independentlyStyled.platformTemplates.sohu).toBeUndefined()
    const following = configureLiveLink(independentlyStyled, ['sohu', 'toutiao'], corePorts, true)
    expect(following.platformTemplates).toMatchObject({ zhihu: 'warm', sohu: 'warm', toutiao: 'warm' })
    expect(read(following, 'sohu')?.html).toContain('<table')
    expect(read(following, 'toutiao')?.html).not.toContain('<table')
    expect(read(following, 'toutiao')?.title).toBe('保留标题')
    expect(read(following, 'toutiao')?.html).toContain(localImage)

    const flaky: StudioPorts = {
      ...corePorts,
      typeset: (input, platforms) => {
        const report = corePorts.typeset(input, platforms)
        return { ...report, results: report.results.map((entry) => entry.platform === 'toutiao' && input.platformTemplates?.toutiao === 'ink'
          ? { ...entry, outcome: { ok: false, failure: { platform: 'toutiao', code: 'render', reason: '测试换版失败' } } } : entry) }
      },
    }
    const failed = applyTemplate(following, 'ink', flaky)
    expect(failed.platformTemplates).toMatchObject({ zhihu: 'ink', sohu: 'ink', toutiao: 'warm' })
    expect(read(failed, 'toutiao')?.html).toBe(read(following, 'toutiao')?.html)
    expect(failed.liveLink?.pending?.toutiao?.reason).toContain('测试换版失败')
    const restored = restoreDraft(captureDraft(failed, new Map()), createInitialState({ platform: 'wechat' }), new Map())
    expect(restored.liveLink?.followTemplate).toBe(true)
    const retried = retryLiveLink(restored, corePorts)
    expect(retried.platformTemplates.toutiao).toBe('ink')
    expect(retried.liveLink?.error).toBeNull()
    const disabled = configureLiveLink(retried, ['sohu', 'toutiao'], corePorts, false)
    expect(applyTemplate(disabled, 'forest').platformTemplates.toutiao).toBe('ink')
    expect(selectTemplateBlockReason({ ...disabled, platform: 'toutiao' })).toBeNull()
  })

  it('联动目标换版后保留同步正文、标题与配图，且后续源端编辑继续沿用目标新模板', () => {
    function switchTemplate(state: StudioState, template: WechatTemplateId): StudioState {
      const { platform } = state
      const current = selectActiveDocument(state)
      const previous = selectPlatformResult(state, platform)?.outcome
      if (!state.report || !current || !previous?.ok) throw new Error('Missing draft')
      expect(selectTemplateBlockReason(state)).toBeNull()
      const patch = state.bodyPatches[platform]
      const portableBody = isSyncedBodyPatch(patch) ? patch.linkedMarkdown : projectLiveBody(state, platform)
      const templates = { ...state.platformTemplates, [platform]: template }
      const rendered = renderPortableBody({
        state,
        platforms: [platform],
        markdown: portableBody,
        currentHtml: current.html,
        platformTemplates: templates,
        ports: corePorts,
      })
      const styled = rendered.results[0]?.outcome
      if (!styled?.ok) throw new Error('Template render failed')
      return apply(state, {
        type: 'template/applied',
        platform,
        template,
        baselineReport: state.report,
        revision: state.revision,
        document: previous.document,
        bodyPatch: {
          html: styled.document.html,
          plainText: styled.document.plainText,
          baseline: { html: styled.document.html, warnings: styled.document.warnings },
          linkedMarkdown: portableBody,
        },
      })
    }

    let state = configureLiveLink(initial('zhihu'), ['sohu', 'baijiahao'], corePorts)
    state = rename(state, '联动新标题')
    state = edit(state, (html) => html.replace('第一段。', `同步后的第一段。<img src="${localImage}" alt="现场图">`))

    // 切到搜狐号切换为暖纸手记
    state = apply(state, { type: 'platform/changed', platform: 'sohu' })
    state = switchTemplate(state, 'warm')
    expect(state.platformTemplates.sohu).toBe('warm')
    expect(state.liveLink?.targets).toEqual(['sohu', 'baijiahao'])
    expect(read(state, 'sohu')?.title).toBe('联动新标题')
    expect(read(state, 'sohu')?.html).toContain('#fdfaf4')
    expect(read(state, 'sohu')?.html).toContain('同步后的第一段。')
    expect(read(state, 'sohu')?.html).toContain(`src="${localImage}"`)

    // 回到知乎继续编辑，搜狐号保持暖纸手记，百家号保持默认版
    state = apply(state, { type: 'platform/changed', platform: 'zhihu' })
    state = edit(state, (html) => html.replace('同步后的第一段。', '再次联动正文。'))
    expect(read(state, 'sohu')?.html).toContain('再次联动正文。')
    expect(read(state, 'sohu')?.html).toContain('#fdfaf4')
    expect(read(state, 'baijiahao')?.html).toContain('再次联动正文。')
    expect(read(state, 'baijiahao')?.html).not.toContain('#fdfaf4')

    // 来源平台（知乎）在可无损转换时也可以切换模板，不影响目标模板且继续联动
    state = switchTemplate(state, 'ink')
    expect(state.platformTemplates.zhihu).toBe('ink')
    expect(state.platformTemplates.sohu).toBe('warm')
    expect(read(state, 'zhihu')?.html).toContain('#1d2624')
    state = edit(state, (html) => html.replace('再次联动正文。', '来源换版后再改。'))
    expect(read(state, 'sohu')?.html).toContain('来源换版后再改。')
    expect(read(state, 'sohu')?.html).toContain('#fdfaf4')

    // 停止联动并经草稿持久化恢复后，目标平台仍可继续切换模板
    const stopped = configureLiveLink(state, [], corePorts)
    const restored = restoreDraft(captureDraft(stopped, new Map()), createInitialState({ platform: 'wechat' }), new Map())
    const onSohu = apply(restored, { type: 'platform/changed', platform: 'sohu' })
    expect(selectTemplateBlockReason(onSohu)).toBeNull()
    const switchedAgain = switchTemplate(onSohu, 'forest')
    expect(switchedAgain.platformTemplates.sohu).toBe('forest')
    expect(read(switchedAgain, 'sohu')?.html).toContain('#1d2b24')
    expect(read(switchedAgain, 'sohu')?.html).toContain('来源换版后再改。')
  })
})

import { useRef, useState, type ReactNode } from 'react'
import { clipExcerpt, formatClock } from '@/app/text'
import { Icon } from '@/components/Icon'
import { getPublishPolicy, PUBLISH_POLICY_CHECKED_ON, PUBLISH_RULES } from '@/core/publish-review/policies'
import { reviewPublishUnits, type PublishFinding, type PublishReviewResult } from '@/core/publish-review/review'
import { collectBodyUnits } from '@/core/publish-review/units'
import type { CompatWarning, PlatformDefinition } from '@/core/types'
import type { StudioStatus } from '@/app/studio-state'
import { CompatibilityList, type LocateFeedback } from './CompatibilityList'
import { InspectionPopover } from './InspectionPopover'
import { articleTitleElement, locatePublishFinding, publishFindingElement } from './issue-locations'

interface PublishReviewProps {
  readonly platform: PlatformDefinition
  readonly status: StudioStatus
  readonly result: PublishReviewResult | null
  readonly failed: boolean
  readonly proofingAction?: ReactNode
  readonly draftAction?: ReactNode
  readonly compatibilityWarnings?: readonly CompatWarning[]
  readonly onLocateCompatibility?: (warning: CompatWarning) => LocateFeedback
}

/**
 * 手动重算的结果：只代表点按钮那一刻屏幕上的正文。
 * 绑定当前成稿的自动检查结果；成稿一变，这份手动结果就自动失效。
 */
interface ManualScan {
  readonly status: 'reviewed' | 'unavailable'
  readonly findings: readonly PublishFinding[]
  readonly at: number
  readonly basedOn: PublishReviewResult | null
}

function reviewStatus(result: PublishReviewResult | null, status: StudioStatus, failed: boolean) {
  const previous = failed ? '重排失败 · 上次成稿：' : ''
  if (result?.status === 'reviewed') {
    const summary = result.findings.length ? `发现 ${result.findings.length} 项疑似风险` : '本地未发现疑似风险'
    return `${previous}${summary}`
  }
  if (result?.status === 'unavailable') return `${previous}检查未完成，请人工核对`
  if (status === 'typesetting') return '排版完成后自动检查'
  if (status === 'stale') return '结果已过期，请重新排版'
  if (status === 'parse-error' || failed) return '未生成可检查的成稿'
  return '等待一键排版'
}

function scanStatus(scan: ManualScan, failed: boolean): string {
  const previous = failed ? '重排失败 · 上次成稿：' : ''
  if (scan.status === 'unavailable') return `${previous}重新检测未完成，请人工核对`
  return scan.findings.length > 0
    ? `${previous}重新检测 · 发现 ${scan.findings.length} 项疑似风险`
    : `${previous}重新检测 · 本地未发现疑似风险`
}

/** 组件内不能直接读时钟：把它包一层，渲染期与事件回调都保持纯。 */
function checkedAt(): number {
  return Date.now()
}

/** 一条提示的唯一标识：规则、位置和命中起点足以区分同一块里的不同提示。 */
function findingKey(finding: PublishFinding): string {
  return `${finding.rule}-${finding.location}-${finding.start}`
}

export function PublishReview({ platform, status, result, failed, proofingAction, draftAction, compatibilityWarnings = [], onLocateCompatibility }: PublishReviewProps) {
  const policy = getPublishPolicy(platform.id)
  const panel = useRef<HTMLElement>(null)
  const details = useRef<HTMLElement>(null)
  const [lastLocated, setLastLocated] = useState<{ finding: PublishFinding; element: Element | null } | null>(null)
  const [scan, setScan] = useState<ManualScan | null>(null)
  const [feedback, setFeedback] = useState<{
    readonly key: string
    readonly basedOn: PublishReviewResult | null
    readonly tone: 'warn' | 'muted'
    readonly text: string
  } | null>(null)

  const derived = result?.status === 'reviewed' ? result.findings : []
  // 成稿文字一变，上一次手动检测的结论就不再代表当前正文，自动退回自动检测结果。
  const activeScan = scan !== null && scan.basedOn === result ? scan : null
  const findings = activeScan ? activeScan.findings : derived
  const unavailable = Boolean(activeScan ? activeScan.status === 'unavailable' : result?.status === 'unavailable')
  const blockers = compatibilityWarnings.filter(({ severity }) => severity === 'blocker')
  const cautions = compatibilityWarnings.filter(({ severity }) => severity === 'attention')
  const notes = compatibilityWarnings.filter(({ severity }) => severity === 'info')
  const needsAttention = failed || findings.length > 0 || unavailable || blockers.length > 0 || cautions.length > 0
  const previousTarget = status === 'typeset' && result !== null && lastLocated !== null && !findings.some((item) =>
    findingKey(item) === findingKey(lastLocated.finding) && item.context === lastLocated.finding.context) ? lastLocated : null
  const feedbackFor = feedback !== null && feedback.basedOn === result ? feedback : null
  const blockReason = (() => {
    if (status === 'stale') return '源稿已更新，当前是上一版成稿；重新排版后再检测。'
    if (status === 'typesetting') return '正在排版，完成后可检测。'
    if (status === 'parse-error') return '源稿无法解析，没有可检测的成稿。'
    if (status === 'empty' || status === 'ready') return '先点「一键排版」生成成稿，再检测。'
    if (result === null) return '当前平台这次没有生成成稿；切到其它平台或重新排版后再检测。'
    return null
  })()
  const policySummary = activeScan ? scanStatus(activeScan, failed) : reviewStatus(result, status, failed)
  const reviewed = blockReason === null && (activeScan ?? result)?.status === 'reviewed'
  const matchedRules = new Set(findings.map(({ rule }) => rule))
  const passedRules = policy.rules.filter((rule) => !matchedRules.has(rule))
  const checkItems = [
    blockers.length ? `${blockers.length} 项需处理` : '',
    findings.length ? `${findings.length} 项疑似风险` : '',
    cautions.length ? `${cautions.length} 项请核对` : '',
    unavailable ? '平台规则检查未完成' : '',
  ].filter(Boolean)
  const compatibilitySummary = checkItems.join(' · ') || `${notes.length} 项兼容性提示`
  const summary = blockReason === null && (blockers.length || cautions.length || notes.length) > 0
    ? `${failed ? '重排失败 · 上次成稿：' : ''}${compatibilitySummary}`
    : policySummary

  function closeDetails() {
    details.current?.hidePopover?.()
  }

  function canvas(): Element | null {
    return panel.current?.closest('.preview__scroll')?.querySelector('.preview-canvas') ?? null
  }

  function recheck() {
    setFeedback(null)
    setLastLocated(null)
    const root = canvas()
    const article = root?.querySelector('#platform-article')
    if (!root || !article) {
      setScan({ status: 'unavailable', findings: [], at: checkedAt(), basedOn: result })
      return
    }
    const field = articleTitleElement(root)
    const title = (field instanceof HTMLInputElement ? field.value : field?.textContent)?.trim() ?? ''
    const outcome = reviewPublishUnits(platform.id, title === '' ? null : title, collectBodyUnits(article))
    setScan(outcome.status === 'reviewed'
      ? { status: 'reviewed', findings: outcome.findings, at: checkedAt(), basedOn: result }
      : { status: 'unavailable', findings: [], at: checkedAt(), basedOn: result })
  }

  function locate(finding: PublishFinding, previousElement?: Element | null) {
    const root = canvas()
    if (!root) return setFeedback({ key: findingKey(finding), basedOn: result, tone: 'warn', text: '当前没有可定位的正文。' })
    if (previousElement === undefined) setLastLocated({ finding, element: publishFindingElement(root, finding) })
    const outcome = locatePublishFinding(root, finding, previousElement, closeDetails)
    if (outcome.status === 'unavailable') {
      setFeedback({
        key: findingKey(finding),
        basedOn: result,
        tone: 'warn',
        text: `未能定位：${outcome.message ?? '正文已变化'} 点「一键检测」更新结果后再试。`,
      })
      return
    }
    setFeedback(outcome.message === null ? null : {
      key: findingKey(finding),
      basedOn: result,
      tone: 'muted',
      text: outcome.message,
    })
  }

  return (
    <section className="publish-review" data-tone={needsAttention ? 'warn' : 'quiet'} ref={panel} aria-label="发布前总览">
      <div className="publish-review__header">
        <button
          className="publish-review__summary"
          type="button"
          popoverTarget="publish-review-details"
        >
          <Icon name={needsAttention ? 'alert' : 'file'} />
          <span>发布前总览</span>
          <Icon name="chevron" className="publish-review__chevron" />
        </button>
        <p className="publish-review__status" role="status">
          {summary}
        </p>
        <button
          className="btn btn--ghost btn--small publish-review__action"
          type="button"
          onClick={recheck}
          disabled={blockReason !== null}
          aria-describedby={blockReason === null ? undefined : 'publish-review-block'}
          title={blockReason ?? '按当前正文重新检测一次'}
        >
          <Icon name="refresh" />
          一键检测
        </button>
        {proofingAction ? <div className="publish-review__proofing">{proofingAction}</div> : null}
        {draftAction ? <div className="publish-review__draft">{draftAction}</div> : null}
      </div>
      {blockReason === null ? null : (
        <p className="publish-review__check publish-review__check--bar" data-tone="warn" id="publish-review-block">{blockReason}</p>
      )}
      <p className="visually-hidden" role="status">{feedbackFor?.tone === 'muted' ? feedbackFor.text : null}</p>
      <InspectionPopover id="publish-review-details" heading="发布前总览详情" panelRef={details}>
        <div className="publish-review__verdict" data-tone={needsAttention ? 'warn' : 'quiet'}>
          <p className="publish-review__verdict-title">
            <strong>{platform.name}</strong>
            {reviewed && activeScan ? (
              <span className="publish-review__check" role="status">已按当前正文检测 · {formatClock(activeScan.at)}</span>
            ) : null}
          </p>
          {reviewed ? (
            <>
              <p className="publish-review__verdict-line">
                {failed ? '重排失败 · 已按上次成稿检查' : '已按当前标题和正文检查'} {policy.rules.length} 项平台规则 · <strong>{matchedRules.size} 项规则命中</strong>
                {findings.length > 0 ? `（${findings.length} 处疑似风险）` : null}
              </p>
              {passedRules.length > 0 ? (
                <>
                  <p className="publish-review__passed-label">已检查、未命中的规则：</p>
                  <ul className="publish-review__passed" aria-label="已检查且未命中的规则">
                    {passedRules.map((rule) => <li key={rule}>{PUBLISH_RULES[rule].title}</li>)}
                  </ul>
                </>
              ) : null}
            </>
          ) : <p className="publish-review__verdict-line">{policySummary}</p>}
        </div>
        {blockers.length ? (
          <section className="publish-review__group" aria-label="必须处理">
            <h3>必须处理</h3>
            <CompatibilityList warnings={blockers} onLocate={onLocateCompatibility} onLocated={closeDetails} />
          </section>
        ) : null}
        {previousTarget ? (
          <div className="publish-review__check">
            <span>上一次定位的提示已变化；以当前检测结果为准。</span>{' '}
            <button className="btn btn--ghost btn--small" type="button" onClick={() => locate(previousTarget.finding, previousTarget.element)}>
              定位上次提示所在段落
            </button>
            {feedbackFor?.key === findingKey(previousTarget.finding) ? (
              <p className="publish-review__check" data-tone={feedbackFor.tone} role={feedbackFor.tone === 'warn' ? 'status' : undefined}>{feedbackFor.text}</p>
            ) : null}
          </div>
        ) : null}
        {findings.length > 0 || cautions.length > 0 ? (
          <section className="publish-review__group" aria-label="请核对">
            <h3>请核对</h3>
            <CompatibilityList warnings={cautions} onLocate={onLocateCompatibility} onLocated={closeDetails} />
            {findings.length > 0 ? (
              <ol className="publish-review__findings" aria-label="疑似风险位置">
                {findings.map((finding) => (
                  <li key={findingKey(finding)}>
                    <p className="publish-review__finding-title">
                      <strong>{PUBLISH_RULES[finding.rule].title}</strong>
                      <span>{finding.location}</span>
                    </p>
                    <p className="publish-review__excerpt">「{finding.excerpt}」</p>
                    <p>{PUBLISH_RULES[finding.rule].action}</p>
                    <button
                      className="btn btn--ghost btn--small"
                      type="button"
                      aria-label={`定位${finding.location}的「${clipExcerpt(finding.excerpt, 24)}」`}
                      onClick={() => locate(finding)}
                    >
                      定位
                    </button>
                    {feedbackFor?.key === findingKey(finding) ? (
                      <p className="publish-review__check" data-tone={feedbackFor.tone} role={feedbackFor.tone === 'warn' ? 'status' : undefined}>{feedbackFor.text}</p>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : null}
          </section>
        ) : null}
        {notes.length ? (
          <section className="publish-review__group" aria-label="仅提示">
            <h3>仅提示</h3>
            <CompatibilityList warnings={notes} onLocate={onLocateCompatibility} onLocated={closeDetails} />
          </section>
        ) : null}
        <section className="publish-review__group" aria-label="发布前人工核对">
          <h3>发布前人工核对</h3>
          <ul className="publish-review__manual">
            {policy.manualChecks.map((check) => <li key={check}>{check}</li>)}
          </ul>
        </section>
        <p className="publish-review__note">
          「一键检测」在本机重查平台规则；没有命中不等于平台审核通过。「校对工具」单独检查错别字、标点等文字问题。
          {findings.length > 0 ? '每个文字块的同类提示只列首处。' : null}
        </p>
        <details className="publish-review__sources">
          <summary>{platform.name}发布规则与来源</summary>
          <ul className="publish-review__source-list">
            {policy.sources.map((source) => (
              <li key={source.url}>
                <a href={source.url} target="_blank" rel="noreferrer">{source.label}<Icon name="external" size={12} /></a>
                <span className="publish-review__source-type">{source.access === 'public-text' ? '公开正文' : '官方入口'}</span>
                <p>{source.detail}</p>
              </li>
            ))}
          </ul>
          <p><strong>本地检查：</strong>{policy.rules.map((id) => PUBLISH_RULES[id].title).join('、')}。</p>
          <p className="publish-review__note">规则资料查阅于 <time dateTime={PUBLISH_POLICY_CHECKED_ON}>{PUBLISH_POLICY_CHECKED_ON}</time>，以平台当前公告和审核为准。</p>
        </details>
      </InspectionPopover>
    </section>
  )
}

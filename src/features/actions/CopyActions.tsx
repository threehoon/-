import type { ReactNode } from 'react'
import type { PlatformDefinition } from '@/core/types'
import { Icon } from '@/components/Icon'
import type { CopyKind, CopyNotice, LiveLink, ManualCopy, StudioNotice } from '@/app/studio-state'
import { PublishLinks } from './PublishLinks'

const COPY_BLOCK_REASON_ID = 'copy-block-reason'

const KIND_LABEL: Record<CopyKind, string> = {
  title: '标题',
  body: '正文',
}

export interface ManualCopyFallbackProps {
  readonly manualCopy: ManualCopy
  readonly onDismiss: () => void
  readonly onRevealAppliedBody?: () => void
}

/** 复制失败时的兜底：把要粘贴的内容原样交回用户，不假装已经复制。 */
export function ManualCopyFallback({ manualCopy, onDismiss, onRevealAppliedBody }: ManualCopyFallbackProps) {
  const hasText = manualCopy.text.trim() !== ''
  return (
    <div className="manual-copy" role="group" aria-labelledby="manual-copy-title">
      <p className="manual-copy__title" id="manual-copy-title">
        手动复制{KIND_LABEL[manualCopy.kind]}：浏览器没有完成自动复制
      </p>
      <p className="manual-copy__reason">原因：{manualCopy.reason}</p>
      <p className="manual-copy__hint">
        {hasText
          ? '点下方文本框自动全选，按 Ctrl / ⌘ + C 复制。这里仅提供纯文本；如果有图片，请在平台编辑器内手动上传补插。'
          : '当前没有可手动复制的纯文本。请允许剪贴板访问后重试，或在平台编辑器中补插非文本内容。'}
        {manualCopy.kind === 'body' ? onRevealAppliedBody
          ? ' 想保留格式，请先退出试排，再从已应用成稿手动复制。'
          : ' 想保留格式，可在下方成稿预览里选中正文，按 Ctrl / ⌘ + C，再到平台编辑器正常粘贴。' : null}
      </p>
      {hasText ? <textarea
        className="manual-copy__textarea"
        aria-label={`手动复制${KIND_LABEL[manualCopy.kind]}的内容`}
        readOnly
        rows={6}
        value={manualCopy.text}
        onFocus={(event) => {
          event.currentTarget.select()
        }}
      /> : null}
      <div className="manual-copy__actions">
        {manualCopy.kind === 'body' && onRevealAppliedBody ? (
          <button className="btn btn--secondary" type="button" onClick={onRevealAppliedBody}>退出试排，查看已应用成稿</button>
        ) : null}
        <button className="btn btn--secondary manual-copy__dismiss" type="button" onClick={onDismiss}>
          关闭手动复制
        </button>
      </div>
    </div>
  )
}

export interface CopyActionsProps {
  readonly platform: PlatformDefinition
  /** 正文不可复制时的原因，可能与标题共享。 */
  readonly copyBlockReason: string | null
  /** 只有标题不可复制时（例如源稿没有标题）的原因。 */
  readonly titleBlockReason: string | null
  readonly copyNotice: CopyNotice | null
  readonly manualCopy: ManualCopy | null
  readonly onCopyTitle: () => void
  readonly onCopyBody: () => void
  readonly editAction?: ReactNode
  readonly focusAction?: ReactNode
  readonly templateAction?: ReactNode
  readonly linkAction?: ReactNode
  readonly link?: LiveLink | null
  readonly onRetryLink?: () => void
  readonly notice?: StudioNotice | null
  readonly onDismissNotice?: () => void
  readonly focused?: boolean
  readonly draftStatus?: ReactNode
  readonly onDismissManual: () => void
  readonly onRevealAppliedBody?: () => void
}

export function CopyActions({
  platform,
  copyBlockReason,
  titleBlockReason,
  copyNotice,
  manualCopy,
  onCopyTitle,
  onCopyBody,
  editAction,
  focusAction,
  templateAction,
  linkAction,
  link,
  onRetryLink,
  notice,
  onDismissNotice,
  focused = false,
  draftStatus,
  onDismissManual,
  onRevealAppliedBody,
}: CopyActionsProps) {
  const reason = copyBlockReason ?? titleBlockReason
  const separateTitleReason = copyBlockReason !== null && titleBlockReason !== null && copyBlockReason !== titleBlockReason
  const copied = copyNotice?.platform === platform.id ? copyNotice : null
  const targetPending = link?.unsynced.includes(platform.id) === true
  const linkError = link?.source === platform.id ? link.error
    : targetPending ? link?.pending?.[platform.id]?.reason ?? link?.error ?? null : null
  return (
    <div className="action-bar" data-copy-ready={copyBlockReason === null || titleBlockReason === null}>
      <div className="action-bar__buttons">
        {focused ? (
          <div className="action-bar__identity">
            <h1 id="focused-platform-name" className="action-bar__platform">{platform.name}</h1>
            {draftStatus}
          </div>
        ) : null}
        <div className="action-bar__delivery">
          <button
            className="btn btn--primary action-bar__copy"
            type="button"
            onClick={onCopyBody}
            disabled={copyBlockReason !== null}
            aria-label="复制正文"
            aria-describedby={copyBlockReason === null ? undefined : COPY_BLOCK_REASON_ID}
            data-copied={copied?.kind === 'body' ? true : undefined}
            title={copied?.kind === 'body' ? copied.message : undefined}
          >
            <Icon name="copy" />
            <span>复制正文</span>
          </button>
          <button
            className="btn btn--secondary action-bar__copy"
            type="button"
            onClick={onCopyTitle}
            disabled={titleBlockReason !== null}
            aria-label="复制标题"
            aria-describedby={titleBlockReason === null ? undefined : separateTitleReason ? 'title-copy-block-reason' : COPY_BLOCK_REASON_ID}
            data-copied={copied?.kind === 'title' ? true : undefined}
            title={copied?.kind === 'title' ? copied.message : undefined}
          >
            <span>复制标题</span>
          </button>
          {focused ? null : editAction}
          <p className="copy-status visually-hidden" role="status" aria-live="polite">
            {copied?.message ?? ''}
          </p>
        </div>
        <div className="action-bar__utilities">
          {focusAction}
          <a
            hidden={focused}
            className="btn btn--ghost"
            href={platform.entryUrl}
            target="_blank"
            rel="noreferrer"
            aria-label={platform.id === 'sohu'
              ? '在新窗口打开搜狐号创作中心（需登录）'
              : `在新窗口打开${platform.name}的${platform.articleLabel}编辑器（需要登录后粘贴）`}
          >
            {platform.id === 'sohu' ? '打开创作中心' : '打开平台'}
            <Icon name="external" />
          </a>
          {templateAction}
          {linkAction}
          {focused ? null : <PublishLinks />}
        </div>
      </div>

      {notice ? (
        <div className="action-bar__notice" role="status">
          <span>{notice.message}</span>
          {onDismissNotice ? (
            <button className="btn btn--ghost" type="button" onClick={onDismissNotice}>知道了</button>
          ) : null}
        </div>
      ) : null}

      {link && (link.source === platform.id || link.targets.includes(platform.id)) ? (
        <div className="action-bar__link-status">
          {linkError !== null ? (
            <p className="live-link-note" role="alert">{linkError}</p>
          ) : link.stale ? (
            <p className="live-link-note">{`源稿已更新，重新排版后自动同步到 ${link.targets.length} 个平台。`}</p>
          ) : targetPending ? (
            <p className="live-link-note">这个平台还没同步到最新正文。</p>
          ) : null}
          {!link.stale && (linkError !== null || targetPending) && onRetryLink ? (
            <button className="btn btn--ghost live-link-note__retry" type="button" onClick={onRetryLink}>重新同步</button>
          ) : null}
        </div>
      ) : null}

      {reason === null ? null : (
        <p className="action-bar__reason" id={COPY_BLOCK_REASON_ID}>
          <Icon name="info" className="action-bar__reason-icon" />
          {titleBlockReason === null ? '正文复制已禁用' : '复制已禁用'}：{reason}
        </p>
      )}

      {separateTitleReason ? (
        <p className="action-bar__reason" id="title-copy-block-reason">复制标题已禁用：{titleBlockReason}</p>
      ) : null}

      {manualCopy === null ? null : (
        <ManualCopyFallback manualCopy={manualCopy} onDismiss={onDismissManual} onRevealAppliedBody={onRevealAppliedBody} />
      )}
    </div>
  )
}

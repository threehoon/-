import { useId, useRef, useState } from 'react'
import { Icon } from '@/components/Icon'
import { reasonOf } from './text'

interface DraftBackupControlProps {
  readonly disabled: boolean
  readonly canExport: boolean
  readonly onExport: () => Promise<void>
  readonly onRestore: (file: File) => Promise<boolean>
}

export function DraftBackupControl({ disabled, canExport, onExport, onRestore }: DraftBackupControlProps) {
  const id = useId()
  const fileInput = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null)

  async function perform(operation: 'export' | 'restore', file?: File) {
    setBusy(true)
    setMessage(null)
    try {
      let text: string
      if (operation === 'restore' && file) {
        text = await onRestore(file) ? '已恢复整稿，并保存到本机。' : '已取消恢复，当前草稿未改动。'
      } else {
        await onExport()
        text = '整稿备份已交给浏览器下载。'
      }
      setMessage({ text, failed: false })
    } catch (error) {
      setMessage({ text: `${operation === 'restore' ? '未恢复' : '未导出'}：${reasonOf(error)}`, failed: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button type="button" className="btn btn--ghost" popoverTarget={id} disabled={disabled}>
        草稿备份 <Icon name="chevron" size={12} />
      </button>
      <section className="draft-backup-popover" id={id} popover="auto" aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>整稿备份</h2>
        <p>包含源稿、六平台成稿与本地图片，不包含 AI 设置。文件未加密，请妥善保存。</p>
        <div className="draft-backup-popover__actions">
          <button type="button" className="btn btn--secondary btn--small" disabled={busy || !canExport} onClick={() => { void perform('export') }}>
            导出整稿
          </button>
          <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => fileInput.current?.click()}>
            从备份恢复
          </button>
          <input data-draft-backup ref={fileInput} type="file" accept=".json,application/json" hidden disabled={busy} onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) void perform('restore', file)
          }} />
        </div>
        <p className="draft-backup-popover__status" role="status" data-failed={message?.failed ?? false}>
          {busy ? '正在处理备份…' : message?.text}
        </p>
      </section>
    </>
  )
}

import { describe, expect, it } from 'vitest'
import { decodeDraftBackup, encodeDraftBackup } from './draft-backup'
import { captureDraft, DRAFT_NAME_MAX, normalizeDraftName, restoreDraft, type DraftSnapshot } from './draft-store'
import { createInitialState } from './studio-state'

function snapshot(name?: string): DraftSnapshot {
  return captureDraft(createInitialState({ markdown: '# 标题\n\n正文。', platform: 'wechat' }), new Map(), name)
}

// jsdom 的 Blob 没有 arrayBuffer()，补一层只读包装供 decodeDraftBackup 使用。
async function readable(blob: Blob): Promise<Blob> {
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error ?? new Error('读取备份失败'))
    reader.readAsArrayBuffer(blob)
  })
  return { size: blob.size, arrayBuffer: () => Promise.resolve(bytes) } as unknown as Blob
}

describe('草稿名', () => {
  it('折叠空白、去掉首尾空格并限制长度', () => {
    expect(normalizeDraftName('  周五  选题 \n 第二版 ')).toBe('周五 选题 第二版')
    expect(normalizeDraftName('')).toBe('')
    expect(Array.from(normalizeDraftName('稿'.repeat(DRAFT_NAME_MAX + 20)))).toHaveLength(DRAFT_NAME_MAX)
  })

  it('备份往返保留草稿名', async () => {
    const backup = await encodeDraftBackup(snapshot('  自定义  稿名  '))
    const restored = await decodeDraftBackup(await readable(backup))
    expect(restored.name).toBe('自定义 稿名')
    expect(restored.state.markdown).toBe('# 标题\n\n正文。')
  })

  it('没有草稿名时备份不写入 name', async () => {
    const restored = await decodeDraftBackup(await readable(await encodeDraftBackup(snapshot())))
    expect(restored.name).toBeUndefined()
  })

  it('拒绝超长草稿名', async () => {
    await expect(encodeDraftBackup({ ...snapshot(), name: '稿'.repeat(DRAFT_NAME_MAX + 1) }))
      .rejects.toThrow('当前稿件含无法安全备份的正文格式或图片引用。')
  })

  it('从旧备份恢复时清除运行中的联动，同浏览器重开仍恢复联动', () => {
    const initial = createInitialState({ markdown: '# 标题\n\n正文。', platform: 'wechat' })
    const previous = captureDraft({ ...initial, liveLink: {
      source: 'wechat', targets: ['toutiao'], followTemplate: true, stale: false, error: null, unsynced: [],
    } }, new Map())
    expect(restoreDraft(previous, initial, new Map(), true).liveLink).toBeNull()
    expect(restoreDraft(previous, initial, new Map()).liveLink).toEqual(previous.state.liveLink)
  })
})

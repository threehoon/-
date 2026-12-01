import { describe, expect, it } from 'vitest'
import { draftDirty } from './draft-store'
import { createInitialState } from './studio-state'

const initial = () => createInitialState({ platform: 'wechat' })

describe('draftDirty', () => {
  it('没有改动时不算未保存', () => {
    const state = initial()
    expect(draftDirty(state, state)).toBe(false)
  })

  it('切换平台只改变查看位置，不算未保存改动', () => {
    const state = initial()
    expect(draftDirty(state, { ...state, platform: 'toutiao' })).toBe(false)
  })

  it('正文、发稿进度等保存字段改动算未保存', () => {
    const state = initial()
    expect(draftDirty(state, { ...state, markdown: '# 新稿' })).toBe(true)
    expect(draftDirty(state, { ...state, publishProgress: { toutiao: 'sent' } })).toBe(true)
  })
})

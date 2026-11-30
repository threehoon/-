import { isSnapshot, type DraftSnapshot } from './draft-store'

const FORMAT = 'typeset-studio-backup'
const VERSION = 2
const MAX_FILE_BYTES = 96 * 1024 * 1024
const MAX_EXPANDED_CHARS = 256 * 1024 * 1024
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_IMAGES = 128
const MAX_INLINE_IMAGES = 512
const MAX_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const IMAGE_TYPE = /^image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/u
const IMAGE_KEY = /^blob:[^\s"'<>]+$/u
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
}

function base64Of(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += 24576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))))
  }
  return parts.join('')
}

async function withDecodedImage<T>(image: Blob, consume: (preview: HTMLImageElement) => T | Promise<T>): Promise<T> {
  if (image.size === 0 || image.size > MAX_IMAGE_BYTES) {
    throw new Error('备份只支持每张不超过 20 MB 的常见位图（如 PNG、JPG、WebP、GIF、AVIF）。')
  }
  const url = URL.createObjectURL(image)
  try {
    const preview = new Image()
    preview.src = url
    try {
      await preview.decode()
      if (!preview.naturalWidth || !preview.naturalHeight) throw new Error('Empty image')
    } catch {
      throw new Error('有一张备份图片无法解码，请检查或重新配对。')
    }
    return await consume(preview)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function decodeBitmap(type: unknown, data: unknown): Blob {
  if (typeof type !== 'string' || !IMAGE_TYPE.test(type) || typeof data !== 'string' ||
    data.length > MAX_BASE64_LENGTH || data.length % 4 !== 0 || !BASE64.test(data)) {
    throw new Error('备份中的图片数据或格式无效。')
  }
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type })
}

async function validateInlineImages(sources: ReadonlySet<string>) {
  if (sources.size > MAX_INLINE_IMAGES) throw new Error('备份中的内嵌图片过多。')
  for (const source of sources) {
    const comma = source.indexOf(',')
    const bitmap = decodeBitmap(source.slice(5, comma - ';base64'.length).toLowerCase(), source.slice(comma + 1))
    await withDecodedImage(bitmap, () => undefined)
  }
}

async function portableImage(image: Blob): Promise<Blob> {
  if (IMAGE_TYPE.test(image.type)) {
    await withDecodedImage(image, () => undefined)
    return image
  }
  if (image.type !== 'image/svg+xml') throw new Error('备份包含不支持的配对图片格式，请重新配对为 PNG 或 JPG。')
  // The SVG is opened only in image context (no scripts or external subresources).
  // Only the rasterized pixels, never the SVG document, go into the portable file.
  return withDecodedImage(image, (preview) => {
    const scale = Math.min(1, 2048 / Math.max(preview.naturalWidth, preview.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(preview.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(preview.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法将 SVG 配图转换为 PNG。')
    context.drawImage(preview, 0, 0, canvas.width, canvas.height)
    return new Promise<Blob>((resolve, reject) => canvas.toBlob((bitmap) => {
      if (bitmap && bitmap.size <= MAX_IMAGE_BYTES) resolve(bitmap)
      else reject(new Error('无法将 SVG 配图转换为不超过 20 MB 的 PNG。'))
    }, 'image/png'))
  })
}

// Intern exact data URLs across the serialized state, including baselines and linked Markdown.
// Pick a prefix absent from the original JSON so literal manuscript text round-trips too.
function packState(state: DraftSnapshot['state'], sources: ReadonlySet<string>) {
  const json = JSON.stringify(state)
  if (json.length > MAX_EXPANDED_CHARS) throw new Error('展开后的稿件内容过大，无法安全备份。')
  const inlineImages = [...sources]
  const ids = new Map(inlineImages.map((source, index) => [source, index]))
  const used = new Set([...json.matchAll(/~typeset-image-(\d{1,10}):/gu)].map((match) => match[1]))
  let suffix = 0
  while (used.has(String(suffix))) suffix++
  const prefix = `~typeset-image-${suffix}:`
  const packed = json.replace(/data:image\/[a-z.0-9+-]+;base64,[a-z0-9+/]+={0,2}/gi, (source) => {
    const id = ids.get(source)
    return id === undefined ? source : `${prefix}${id}~`
  })
  return { state: JSON.parse(packed) as unknown, prefix, inlineImages }
}

function unpackState(state: unknown, prefix: unknown, entries: unknown): unknown {
  if (!object(state) || typeof prefix !== 'string' || !/^~typeset-image-\d{1,10}:$/u.test(prefix) ||
    !Array.isArray(entries) || entries.length > MAX_INLINE_IMAGES || !entries.every((entry: unknown) =>
      typeof entry === 'string' && entry.length <= MAX_BASE64_LENGTH + 64 &&
      /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i.test(entry))) {
    throw new Error('备份内嵌图片清单无效。')
  }
  const sources: readonly unknown[] = entries
  const json = JSON.stringify(state)
  let length = json.length
  const refs = new RegExp(`${prefix}(\\d{1,3})~`, 'gu')
  for (const [ref, index] of json.matchAll(refs)) {
    const image = sources[Number(index)]
    if (typeof image !== 'string') throw new Error('备份中的内嵌图片引用不存在。')
    length += image.length - ref.length
    if (length > MAX_EXPANDED_CHARS) throw new Error('展开后的备份内容过大。')
  }
  return JSON.parse(json.replace(refs, (_, index: string) => sources[Number(index)] as string)) as unknown
}

export async function encodeDraftBackup(snapshot: DraftSnapshot): Promise<Blob> {
  const sources = new Set<string>()
  if (!isSnapshot(snapshot, true, sources)) throw new Error('当前稿件含无法安全备份的正文格式或图片引用。')
  await validateInlineImages(sources)
  if (snapshot.images.size > MAX_IMAGES) throw new Error('备份最多包含 128 张配对图片。')
  const images: { id: string; type: string; data: string }[] = []
  let imageBytes = 0
  for (const [id, original] of snapshot.images) {
    const image = await portableImage(original)
    imageBytes += Math.ceil(image.size / 3) * 4
    if (imageBytes > MAX_FILE_BYTES) throw new Error('备份超过 96 MB，请减少图片体积。')
    images.push({ id, type: image.type, data: base64Of(await image.arrayBuffer()) })
  }
  const { state, prefix, inlineImages } = packState(snapshot.state, sources)
  const backup = new Blob([JSON.stringify({ format: FORMAT, version: VERSION, snapshot: {
    version: snapshot.version, state, images, prefix, inlineImages, ...(snapshot.name ? { name: snapshot.name } : {}),
  } })], { type: 'application/json' })
  if (backup.size > MAX_FILE_BYTES) throw new Error('备份超过 96 MB，请减少图片体积。')
  return backup
}

export async function decodeDraftBackup(file: Blob): Promise<DraftSnapshot> {
  if (file.size === 0 || file.size > MAX_FILE_BYTES) throw new Error('备份为空或超过 96 MB。')
  const bytes = await file.arrayBuffer()
  let json: string
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('备份不是有效的 UTF-8 文件。')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(json) as unknown
  } catch {
    throw new Error('无法读取备份，文件不是有效的 JSON。')
  }
  if (!object(parsed) || parsed.format !== FORMAT || (parsed.version !== 1 && parsed.version !== VERSION) || !object(parsed.snapshot)) {
    throw new Error('这不是此工具支持的备份版本。')
  }
  const { version, state, images: entries, prefix, inlineImages, name } = parsed.snapshot
  if (!Array.isArray(entries) || entries.length > MAX_IMAGES) throw new Error('备份图片清单无效。')
  const images = new Map<string, Blob>()
  for (const entry of entries as unknown[]) {
    if (!object(entry) || typeof entry.id !== 'string' || !IMAGE_KEY.test(entry.id) || images.has(entry.id)) {
      throw new Error('备份中的图片数据、格式或引用无效。')
    }
    const image = decodeBitmap(entry.type, entry.data)
    await withDecodedImage(image, () => undefined)
    images.set(entry.id, image)
  }
  const snapshot = {
    version,
    state: parsed.version === VERSION ? unpackState(state, prefix, inlineImages) : state,
    images,
    ...(name !== undefined ? { name } : {}),
  }
  const sources = new Set<string>()
  if (!isSnapshot(snapshot, true, sources)) throw new Error('备份内容不完整，或含不支持的正文格式。')
  await validateInlineImages(sources)
  return snapshot
}

export function downloadDraftBackup(blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `多平台整稿备份-${new Date().toISOString().replace(/[:.]/gu, '-')}.typeset.json`
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

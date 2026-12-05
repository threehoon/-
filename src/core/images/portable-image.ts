const CLIPBOARD_BITMAP = /^image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/i

export function rasterizeImageAsPng(image: HTMLImageElement): Promise<Blob> {
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight))
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法将图片转换为 PNG。')
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('无法将图片转换为 PNG。')), 'image/png')
  })
}

function readImageDataUrl(image: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string'
      ? resolve(reader.result) : reject(new Error('无法读取本地图片。'))
    reader.onerror = reader.onabort = () => reject(new Error('无法读取本地图片。'))
    reader.readAsDataURL(image)
  })
}

async function clipboardImageData(src: string, image: Blob): Promise<string> {
  if (CLIPBOARD_BITMAP.test(image.type)) return readImageDataUrl(image)
  // Decode SVG and other locally supported image formats as images, then copy only the bitmap.
  const preview = new Image()
  preview.src = src
  await preview.decode()
  return readImageDataUrl(await rasterizeImageAsPng(preview))
}

/** Embed the bytes of paired images so a different website can read them after pasting. */
export async function embedClipboardImages(html: string, ownedImages: ReadonlyMap<string, Blob>): Promise<string> {
  const template = document.createElement('template')
  template.innerHTML = html
  const images = Array.from(template.content.querySelectorAll('img[src^="blob:" i]'))
  if (!images.length) return html
  const sources = new Map<string, Promise<string>>()
  await Promise.all(images.map(async (element) => {
    const src = element.getAttribute('src') ?? ''
    const image = ownedImages.get(src)
    if (!image) throw new Error('有一张本地配图不可用，请重新配对或在目标编辑器补插。')
    const data = sources.get(src) ?? clipboardImageData(src, image)
    sources.set(src, data)
    element.setAttribute('src', await data)
  }))
  return template.innerHTML
}

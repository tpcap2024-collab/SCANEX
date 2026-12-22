/** Whole-label preview: align a single complete dealer sticker in the guide. */
export type PlasticDealerReading = { dealerCode: string; confidence: number }
type PlasticWorker = { recognize(image: HTMLCanvasElement): Promise<{ data: { text: string; confidence: number } }> }
export type PlasticDebug = { stage: string; labelFound: boolean; size: string; crop: string; raw: string; confidence: number | null; dealer: string; ms: number; pass: number }
type PlasticReadOptions = { active?: () => boolean; onDebug?: (debug: PlasticDebug) => void; allowedDealers?: ReadonlySet<string>; locateLabels?: (frame: HTMLCanvasElement) => HTMLCanvasElement[] }
const minConfidence = 75
const pad = 16
const primary = [.385, .24, .735, .565] as const
const higher = [.38, .23, .735, .55] as const

export function parsePlasticDealer(text: string): string | null {
  const line = text.normalize('NFKC').trim().toUpperCase().replace(/[ \t]/g, '')
  return /^[0-9]{5}[A-Z]$/.test(line) ? line : null
}

function region(video: HTMLVideoElement, guide: HTMLElement) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null
  const v = video.getBoundingClientRect(), g = guide.getBoundingClientRect()
  if (v.width <= 0 || v.height <= 0 || g.width <= 0 || g.height <= 0) return null
  const scale = Math.max(v.width / video.videoWidth, v.height / video.videoHeight)
  const x = (g.left - v.left + (video.videoWidth * scale - v.width) / 2) / scale
  const y = (g.top - v.top + (video.videoHeight * scale - v.height) / 2) / scale
  const w = g.width / scale, h = g.height / scale
  if (![x,y,w,h].every(Number.isFinite) || x < 0 || y < 0 || w < 100 || h < 30 ||
      g.left < v.left || g.top < v.top || g.right > v.right || g.bottom > v.bottom ||
      x + w > video.videoWidth + .01 || y + h > video.videoHeight + .01) return null
  const canvas = document.createElement('canvas')
  const ratio = Math.min(1, 1280 / w)
  canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio)
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(video, x, y, w, h, 0, 0, canvas.width, canvas.height)
  return canvas
}

function dealerStrip(label: HTMLCanvasElement, [l,t,r,b]: readonly [number,number,number,number]) {
  const x = Math.round(l * label.width), y = Math.round(t * label.height)
  const w = Math.round(r * label.width) - x, h = Math.round(b * label.height) - y
  const scale = Math.min(3, Math.max(1, 336 / w))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale) + pad * 2; canvas.height = Math.round(h * scale) + pad * 2
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(label, x, y, w, h, pad, pad, canvas.width - 2 * pad, canvas.height - 2 * pad)
  return { canvas, ctx }
}

function contrast({ canvas, ctx }: NonNullable<ReturnType<typeof dealerStrip>>) {
  const w = canvas.width - 2 * pad, h = canvas.height - 2 * pad
  const image = ctx.getImageData(pad, pad, w, h), pixels = image.data
  const bins = new Uint32Array(256)
  for (let i = 0; i < pixels.length; i += 4) {
    const gray = (77 * pixels[i] + 150 * pixels[i + 1] + 29 * pixels[i + 2]) >> 8
    pixels[i] = gray; bins[gray]++
  }
  const percentile = (p: number) => {
    let count = 0
    for (let i = 0; i < bins.length; i++) { count += bins[i]; if (count >= w * h * p) return i }
    return 255
  }
  const low = percentile(.03), high = percentile(.97)
  if (high - low < 18) return false
  const gain = Math.min(4, 255 / (high - low))
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = pixels[i + 1] = pixels[i + 2] = Math.round(255 - (high - pixels[i]) * gain)
  }
  ctx.putImageData(image, pad, pad)
  return true
}

/** The existing single-line worker remains unchanged. No counting or writes. */
export async function readPlasticDealer(worker: PlasticWorker, video: HTMLVideoElement, guide: HTMLElement,
  { active = () => true, allowedDealers, locateLabels, onDebug }: PlasticReadOptions = {}): Promise<PlasticDealerReading | null> {
  const start = performance.now()
  let debug: PlasticDebug = { stage: 'capture', labelFound: false, size: '', crop: '', raw: '', confidence: null, dealer: '', ms: 0, pass: 0 }
  const report = (patch: Partial<PlasticDebug>) => {
    debug = { ...debug, ...patch, ms: Math.round(performance.now() - start) }
    if (active() && onDebug) onDebug(debug)
  }
  if (!active()) return null
  const frame = region(video, guide)
  if (!frame) { report({ stage: 'invalid guide / camera frame' }); return null }
  const candidates = locateLabels ? locateLabels(frame) : []
  const label = candidates[0] ?? frame
  report({ stage: 'label ready', labelFound: candidates.length > 0, size: `${label.width} x ${label.height}` })
  let seen: string | null = null
  for (let pass = 0; pass < 3; pass++) {
    if (!active()) return null
    const strip = dealerStrip(label, pass === 1 ? higher : primary)
    if (!strip || (pass === 2 && !contrast(strip))) continue
    let crop = ''
    if (onDebug) { try { crop = strip.canvas.toDataURL('image/jpeg', .82) } catch { /* preview optional */ } }
    report({ stage: 'reading', crop, pass: pass + 1, raw: '', confidence: null, dealer: '' })
    const { data } = await worker.recognize(strip.canvas)
    if (!active()) return null
    const dealerCode = parsePlasticDealer(data.text)
    report({ stage: 'OCR result', raw: data.text.slice(0, 160), confidence: data.confidence, dealer: dealerCode ?? '' })
    if (!dealerCode || (allowedDealers && !allowedDealers.has(dealerCode))) continue
    if (seen && seen !== dealerCode) { report({ stage: 'conflicting codes' }); return null }
    seen = dealerCode
    if (Number.isFinite(data.confidence) && data.confidence >= minConfidence) { report({ stage: 'accepted frame' }); return { dealerCode, confidence: data.confidence } }
  }
  report({ stage: 'no accepted code' })
  return null
}

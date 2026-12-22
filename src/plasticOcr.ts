/** Whole-label reader: align a single complete dealer sticker in the guide. */
export type PlasticDealerReading = { dealerCode: string; confidence: number }
type PlasticWorker = { setParameters(parameters: { tessedit_char_whitelist: string }): Promise<unknown>; recognize(image: HTMLCanvasElement): Promise<{ data: { text: string; confidence: number } }> }
type PlasticReadOptions = { active?: () => boolean; allowedDealers?: ReadonlySet<string>; locateLabels?: (frame: HTMLCanvasElement) => HTMLCanvasElement[] }
const minConfidence = 75
const pad = 16
const primary = [.385, .24, .735, .565] as const
const higher = [.34, .25, .80, .64] as const

export function parsePlasticDealer(text: string): string | null {
  const line = text.normalize('NFKC').trim().toUpperCase().replace(/[ \t]/g, '')
  return /^[0-9]{5}[A-Z]$/.test(line) ? line : null
}

function region(video: HTMLVideoElement, guide: HTMLElement, margin = 0) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null
  const v = video.getBoundingClientRect(), g = guide.getBoundingClientRect()
  if (v.width <= 0 || v.height <= 0 || g.width <= 0 || g.height <= 0) return null
  const scale = Math.max(v.width / video.videoWidth, v.height / video.videoHeight)
  const left = Math.max(v.left, g.left - g.width * margin)
  const top = Math.max(v.top, g.top - g.height * margin)
  const right = Math.min(v.right, g.right + g.width * margin)
  const bottom = Math.min(v.bottom, g.bottom + g.height * margin)
  const x = Math.max(0, (left - v.left + (video.videoWidth * scale - v.width) / 2) / scale)
  const y = Math.max(0, (top - v.top + (video.videoHeight * scale - v.height) / 2) / scale)
  const w = Math.min(video.videoWidth - x, (right-left)/scale)
  const h = Math.min(video.videoHeight - y, (bottom-top)/scale)
  if (![x,y,w,h].every(Number.isFinite) || w < 100 || h < 30) return null
  const canvas = document.createElement('canvas')
  const ratio = Math.min(1, 1600 / w)
  canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio)
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(video, x, y, w, h, 0, 0, canvas.width, canvas.height)
  return canvas
}

function dealerStrip(label: HTMLCanvasElement, [l,t,r,b]: readonly [number,number,number,number]) {
  const x = Math.round(l * label.width), y = Math.round(t * label.height)
  const w = Math.round(r * label.width) - x, h = Math.round(b * label.height) - y
  const scale = Math.min(3, Math.max(1, 480 / w))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale) + pad * 2; canvas.height = Math.round(h * scale) + pad * 2
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(label, x, y, w, h, pad, pad, canvas.width - 2 * pad, canvas.height - 2 * pad)
  return { canvas, ctx }
}

// Find a dense horizontal text band inside the center of the straightened sticker.
// Ignore the route box and prefer the larger characters over nearby small print.
function smartStrip(label: HTMLCanvasElement) {
  const ctx = label.getContext('2d')
  if (!ctx) return null
  const w = label.width, h = label.height
  const l = Math.round(w * .30), r = Math.round(w * .80)
  const t = Math.round(h * .21), b = Math.round(h * .67)
  const bw = r - l, bh = b - t
  if (bw < 30 || bh < 15) return null
  const data = ctx.getImageData(l, t, bw, bh).data
  const gray = new Uint8Array(bw * bh), hist = new Uint32Array(256)
  for (let i = 0; i < gray.length; i++) {
    const k = i * 4
    gray[i] = (77 * data[k] + 150 * data[k+1] + 29 * data[k+2]) >> 8
    hist[gray[i]]++
  }
  let total = 0, paper = 255
  for (let i = 0; i < 256; i++) { total += hist[i]; if (total >= gray.length * .8) { paper = i; break } }
  const cutoff = Math.min(160, paper - 45)
  const rows = new Uint16Array(bh)
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (gray[y*bw+x] < cutoff) rows[y]++
  let best: { a: number; z: number; score: number } | null = null
  for (let a = 0; a < bh;) {
    if (rows[a] < bw * .035) { a++; continue }
    let z = a + 1
    while (z < bh && rows[z] >= bw * .035) z++
    const height = z - a, center = (t + (a+z)/2) / h
    if (height >= h*.055 && height <= h*.30) {
      const score = height * (1 - Math.min(.8, Math.abs(center-.42)*3))
      if (!best || score > best.score) best = {a,z,score}
    }
    a = z
  }
  if (!best) return null
  const top = t + best.a, bottom = t + best.z
  const cols = new Uint16Array(bw)
  for (let y=best.a; y<best.z; y++) for (let x=0; x<bw; x++) if (gray[y*bw+x]<cutoff) cols[x]++
  // Suppress isolated vertical rules at the far right by using the main text band.
  let left = 0, right = bw-1
  while (left < right && cols[left] < 2) left++
  while (right > left && cols[right] < 2) right--
  const padY = Math.max(2, Math.round(h*.012)), padX = Math.max(3, Math.round(w*.012))
  return dealerStrip(label, [Math.max(l,l+left-padX)/w, Math.max(t,top-padY)/h,
    Math.min(r,l+right+1+padX)/w, Math.min(b,bottom+padY)/h])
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

// V24: read the central text area first, without requiring a label edge.
// A complete, standalone code is required; never take a prefix of Sticker No.
export function parseDirectDealer(text: string): string | null {
  const normalized = text.normalize('NFKC').toUpperCase()
  const matches = normalized.match(/(?<![A-Z0-9])[0-9](?:[ \t]*[0-9]){4}[ \t]*[A-Z](?![A-Z0-9])/g) ?? []
  const codes = [...new Set(matches.map(code => code.replace(/[ \t]/g, '')))]
  return codes.length === 1 ? codes[0] : null
}
export async function readPlasticDealer(worker: PlasticWorker, video: HTMLVideoElement, guide: HTMLElement,
  { active = () => true, allowedDealers, locateLabels }: PlasticReadOptions = {}): Promise<PlasticDealerReading | null> {
  if (!active()) return null
  const frame = region(video, guide)
  if (!frame) return null
  let seen = ''
  let conflict = false
  // Keep the shared worker in its original single-line mode on exit.
  const parameters = (mode: '7' | '11', whitelist: string) => worker.setParameters({
    tessedit_char_whitelist: whitelist, tessedit_pageseg_mode: mode,
  } as { tessedit_char_whitelist: string })
  const attempt = async (canvas: HTMLCanvasElement, direct: boolean) => {
    if (!active()) return null
    const { data } = await worker.recognize(canvas)
    if (!active()) return null
    const dealerCode = direct ? parseDirectDealer(data.text) : parsePlasticDealer(data.text)
    if (!dealerCode || (allowedDealers && !allowedDealers.has(dealerCode))) return null
    if (seen && seen !== dealerCode) { conflict = true; return null }
    seen = dealerCode
    return Number.isFinite(data.confidence) && data.confidence >= minConfidence
      ? { dealerCode, confidence: data.confidence } : null
  }
  try {
    // Sparse text handles slanted lines and avoids forcing Thai + dealer into one line.
    // Do not whitelist here: it could erase separators in the longer Sticker No.
    await parameters('11', '')
    const direct = dealerStrip(frame, [.24, .10, .84, .76])
    if (direct) {
      const result = await attempt(direct.canvas, true)
      if (result || !active()) return result
    }
    // Only after the direct pass fails, reuse the existing perspective detector.
    const labels = locateLabels?.(frame) ?? []
    const label = labels[0] ?? frame
    await parameters('7', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')
    const strip = smartStrip(label) ?? dealerStrip(label, primary)
    if (strip) {
      const result = await attempt(strip.canvas, false)
      if (conflict || !active()) return null
      if (result) return result
    }
    // One final retry, rather than four passes across four labels.
    const retry = dealerStrip(label, higher)
    if (retry && contrast(retry)) {
      const result = await attempt(retry.canvas, false)
      return conflict ? null : result
    }
    return null
  } finally { await parameters('7', '') }
}

/** Plastic crate OCR. Aim the guide at the large Dealer Code on one line. */
export type PlasticDealerReading = { dealerCode: string; confidence: number }

type PlasticWorker = {
  recognize(image: HTMLCanvasElement): Promise<{ data: { text: string; confidence: number } }>
}

type PlasticReadOptions = {
  active?: () => boolean
  allowedDealers?: ReadonlySet<string>
}

const minConfidence = 75

export function parsePlasticDealer(text: string): string | null {
  const line = text.normalize('NFKC').trim().toUpperCase().replace(/[ \t]/g, '')
  return /^[0-9]{5}[A-Z]$/.test(line) ? line : null
}

function dealerCrop(video: HTMLVideoElement, guide: HTMLElement) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null
  const v = video.getBoundingClientRect(), g = guide.getBoundingClientRect()
  if (!v.width || !v.height) return null
  // The camera preview is centered and uses object-fit: cover, as in V22.7.
  const scale = Math.max(v.width / video.videoWidth, v.height / video.videoHeight)
  const dx = (video.videoWidth * scale - v.width) / 2
  const dy = (video.videoHeight * scale - v.height) / 2
  const x = (g.left - v.left + dx) / scale
  const y = (g.top - v.top + dy) / scale
  const w = g.width / scale, h = g.height / scale
  if (![x, y, w, h].every(Number.isFinite) || w < 60 || h < 18 ||
      g.left < v.left || g.top < v.top || g.right > v.right || g.bottom > v.bottom ||
      x < 0 || y < 0 || x + w > video.videoWidth + .01 || y + h > video.videoHeight + .01) return null
  const resize = Math.max(.25, Math.min(2, 640 / w, 220 / h))
  const padding = 16
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * resize) + 2 * padding
  canvas.height = Math.round(h * resize) + 2 * padding
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(video, x, y, w, h, padding, padding, canvas.width - 2 * padding, canvas.height - 2 * padding)
  return { canvas, ctx, padding }
}

function enhance({ canvas, ctx, padding }: NonNullable<ReturnType<typeof dealerCrop>>) {
  const width = canvas.width - 2 * padding, height = canvas.height - 2 * padding
  const pixels = ctx.getImageData(padding, padding, width, height)
  const data = pixels.data, histogram = new Uint32Array(256)
  for (let i = 0; i < data.length; i += 4) {
    const value = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >> 8
    data[i] = value
    histogram[value]++
  }
  const percentile = (fraction: number) => {
    const target = Math.ceil(width * height * fraction)
    let count = 0
    for (let i = 0; i < histogram.length; i++) {
      count += histogram[i]
      if (count >= target) return i
    }
    return 255
  }
  const low = percentile(.03), high = percentile(.97)
  if (high - low < 18) return false
  const gain = Math.min(4, 255 / (high - low))
  for (let i = 0; i < data.length; i += 4) {
    data[i] = data[i + 1] = data[i + 2] = Math.round(255 - (high - data[i]) * gain)
  }
  ctx.putImageData(pixels, padding, padding)
  return true
}

/** Use the existing SINGLE_LINE worker, one call at a time. Does not change its
 * parameters, count crates or save data. Caller owns mode/duplicate checks. */
export async function readPlasticDealer(
  worker: PlasticWorker, video: HTMLVideoElement, guide: HTMLElement,
  { active = () => true, allowedDealers }: PlasticReadOptions = {},
): Promise<PlasticDealerReading | null> {
  if (!active()) return null
  const region = dealerCrop(video, guide)
  if (!region) return null
  const permitted = (code: string | null): code is string =>
    code !== null && (!allowedDealers || allowedDealers.has(code))
  const { data: first } = await worker.recognize(region.canvas)
  if (!active()) return null
  const original = parsePlasticDealer(first.text)
  if (permitted(original) && first.confidence >= minConfidence) {
    return { dealerCode: original, confidence: first.confidence }
  }
  if (!enhance(region)) return null
  const { data: retry } = await worker.recognize(region.canvas)
  if (!active()) return null
  const alternative = parsePlasticDealer(retry.text)
  if (!permitted(alternative) || (original && original !== alternative) || retry.confidence < minConfidence) return null
  return { dealerCode: alternative, confidence: retry.confidence }
}

import { useEffect, useRef, useState } from 'react'
import type { Worker } from 'tesseract.js'
import './LoadingScanner.css'

type Reading = { dealerCode: string; partNo: string; ocrText: string; conflict?: boolean }
type TestRow = { id: string; dealerCode: string; partNo: string; scannedAt: string; synced: boolean; route?: string }
const routeKey = 'scanex.loading.route.v1'
// Route names such as C31, CN2 or C01(1). Older queued rows may have no route.
const routePattern = /^[A-Z0-9][A-Z0-9()_-]{0,19}$/
function cleanRoute(value: string) {
  return value.normalize('NFKC').toUpperCase().replace(/\s+/g, '')
}
function loadRoute() {
  try { const saved = cleanRoute(localStorage.getItem(routeKey) ?? ''); return routePattern.test(saved) ? saved : '' } catch { return '' }
}
const queueKey = 'scanex.loading.ocr-test.v1'
const apiBase = ((import.meta as ImportMeta & { env?: { VITE_SCANEX_API_URL?: string } }).env?.VITE_SCANEX_API_URL ?? '').trim().replace(/\/+$/, '')
function loadRows(): TestRow[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    return Array.isArray(data) ? data.filter(row => row && ['id', 'dealerCode', 'partNo', 'scannedAt'].every(key => typeof row[key] === 'string') && typeof row.synced === 'boolean' && (row.route === undefined || typeof row.route === 'string')) : []
  } catch { return [] }
}

type Phase = 'off' | 'opening' | 'ready' | 'reading'

// Lower resolution = faster OCR. Text inside the guide still needs ~20px height.
const cameraWidth = 1280
const cameraHeight = 720
const guideMaxWidth = 960
const photoMaxSide = 1600

function cropLabel(video: HTMLVideoElement, guide: HTMLElement) {
  const v = video.getBoundingClientRect()
  const g = guide.getBoundingClientRect()
  // CSS uses object-fit: cover; invert its centered crop into camera pixels.
  const scale = Math.max(v.width / video.videoWidth, v.height / video.videoHeight)
  const x = (g.left - v.left + (video.videoWidth * scale - v.width) / 2) / scale
  const y = (g.top - v.top + (video.videoHeight * scale - v.height) / 2) / scale
  const w = Math.min(g.width / scale, video.videoWidth - x)
  const h = Math.min(g.height / scale, video.videoHeight - y)
  if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w < 60 || h < 30) {
    throw new Error('จัดฉลากให้อยู่ในกรอบแล้วลองอีกครั้ง')
  }
  const canvas = document.createElement('canvas')
  const resize = Math.min(1, guideMaxWidth / w)
  canvas.width = Math.round(w * resize)
  canvas.height = Math.round(h * resize)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('อุปกรณ์นี้ไม่สามารถอ่านภาพจากกล้องได้')
  ctx.drawImage(video, x, y, w, h, 0, 0, canvas.width, canvas.height)
  return canvas
}

async function photoCanvas(file: File) {
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, photoMaxSide / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('image-canvas-unavailable')
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return canvas
  } finally {
    bitmap.close()
  }
}

// Find a bright, horizontal label in a downsampled photo. No manual crop required.
function findLabelBounds(data: Uint8ClampedArray, w: number, h: number): readonly [number, number, number, number] | null {
  const queue = new Int32Array(w * h)
  // Fixed thresholds first (tested on photos), then thresholds from this frame's own brightness for shaded labels.
  const histogram = new Uint32Array(256)
  for (let p = 0; p < data.length; p += 4) histogram[Math.min(data[p], data[p + 1], data[p + 2])]++
  let seen = 0, p90 = 255
  for (let v = 0; v < 256; v++) { seen += histogram[v]; if (seen >= w * h * 0.9) { p90 = v; break } }
  const thresholds = [...new Set([165, 135, 195, p90 - 15, p90 - 30, p90 - 50].map(t => Math.round(t)).filter(t => t >= 60 && t <= 230))]
  for (const threshold of thresholds) {
    const mask = new Uint8Array(w * h)
    for (let i = 0; i < mask.length; i++) {
      const p = i * 4
      const r = data[p], g = data[p + 1], b = data[p + 2]
      if (Math.min(r, g, b) >= threshold && b >= r - 24) mask[i] = 1
    }
    const candidates: { bounds: readonly [number, number, number, number]; area: number }[] = []
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue
      let head = 0, tail = 0, left = w, right = 0, top = h, bottom = 0
      mask[i] = 0
      queue[tail++] = i
      const visit = (n: number) => { if (mask[n]) { mask[n] = 0; queue[tail++] = n } }
      while (head < tail) {
        const p = queue[head++], x = p % w, y = Math.floor(p / w)
        left = Math.min(left, x); right = Math.max(right, x)
        top = Math.min(top, y); bottom = Math.max(bottom, y)
        if (x > 0) visit(p - 1)
        if (x + 1 < w) visit(p + 1)
        if (y > 0) visit(p - w)
        if (y + 1 < h) visit(p + w)
      }
      const bw = right - left + 1, bh = bottom - top + 1, area = bw * bh
      if (bw < Math.max(32, w * 0.18) || bh < 12 || bw / bh < 2.3 || bw / bh > 3.9 || tail < area * 0.38) continue
      candidates.push({ bounds: [left / w, top / h, (right + 1) / w, (bottom + 1) / h], area })
    }
    candidates.sort((a, b) => b.area - a.area)
    if (candidates[1] && candidates[1].area >= candidates[0].area * 0.55) return null
    if (candidates[0]) return candidates[0].bounds
  }
  return null
}

function findPhotoLabel(image: HTMLCanvasElement) {
  const scale = Math.min(1, 420 / Math.max(image.width, image.height))
  const small = document.createElement('canvas')
  small.width = Math.max(1, Math.round(image.width * scale))
  small.height = Math.max(1, Math.round(image.height * scale))
  const ctx = small.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(image, 0, 0, small.width, small.height)
  const bounds = findLabelBounds(ctx.getImageData(0, 0, small.width, small.height).data, small.width, small.height)
  if (!bounds) return null
  const [l, t, r, b] = bounds
  const label = document.createElement('canvas')
  const x = Math.round(l * image.width), y = Math.round(t * image.height)
  label.width = Math.max(1, Math.round(r * image.width) - x)
  label.height = Math.max(1, Math.round(b * image.height) - y)
  const target = label.getContext('2d')
  if (!target) return null
  target.drawImage(image, x, y, label.width, label.height, 0, 0, label.width, label.height)
  return label
}

// Coordinates relative to the complete, upright sticker, cropped to its edges.
function stickerRegion(source: HTMLCanvasElement, bounds: readonly [number, number, number, number], minWidth: number) {
  const [left, top, right, bottom] = bounds
  const x = Math.round(source.width * left)
  const y = Math.round(source.height * top)
  const w = Math.max(1, Math.round(source.width * right) - x)
  const h = Math.max(1, Math.round(source.height * bottom) - y)
  const scale = Math.max(1, minWidth / w)
  const padding = 20
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale) + 2 * padding
  canvas.height = Math.round(h * scale) + 2 * padding
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('image-canvas-unavailable')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, x, y, w, h, padding, padding, canvas.width - 2 * padding, canvas.height - 2 * padding)
  return canvas
}

function dealerCodes(text: string) {
  const normalized = text.normalize('NFKC').toUpperCase()
  // Allow OCR to insert spaces between digits or before the final letter.
  const matches = normalized.match(/\b[0-9](?:[ \t]*[0-9]){4}[ \t]*[A-Z]\b/g) ?? []
  return [...new Set(matches.map((code) => code.replace(/[ \t]/g, '')))]
}

// Keep the original crop untouched; only create a contrast variant on retry.
function contrastVariant(source: HTMLCanvasElement): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas')
  canvas.width = source.width
  canvas.height = source.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, 0, 0)
  const padding = 20
  const width = canvas.width - 2 * padding, height = canvas.height - 2 * padding
  if (width < 1 || height < 1) return null
  const image = ctx.getImageData(padding, padding, width, height)
  const data = image.data
  const histogram = new Uint32Array(256)
  for (let i = 0; i < data.length; i += 4) {
    const gray = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >> 8
    data[i] = gray
    histogram[gray]++
  }
  const percentile = (fraction: number) => {
    const target = Math.ceil(width * height * fraction)
    let total = 0
    for (let i = 0; i < histogram.length; i++) {
      total += histogram[i]
      if (total >= target) return i
    }
    return 255
  }
  const low = percentile(0.03), high = percentile(0.97)
  // Avoid amplifying a nearly blank or blown-out crop into false text.
  if (high - low < 18) return null
  const gain = Math.min(4, 255 / (high - low))
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.max(0, Math.min(255, Math.round(255 - (high - data[i]) * gain)))
    data[i] = data[i + 1] = data[i + 2] = gray
  }
  ctx.putImageData(image, padding, padding)
  return canvas
}

function parseDealer(text: string) {
  const codes = dealerCodes(text)
  return codes.length === 1 ? codes[0] : ''
}

function parsePart(text: string) {
  const part = text.normalize('NFKC').toUpperCase().replace(/[ \t]/g, '').replace(/[\u2010-\u2015]/g, '-').trim()
  return /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(part) ? part : ''
}

// Confidence is a retry signal, not proof that a code is correct.
const ocrRetryThreshold = 75
async function readOcrField(worker: Worker, crop: HTMLCanvasElement, parse: (text: string) => string, active: () => boolean) {
  const { data: first } = await worker.recognize(crop)
  if (!active()) return null
  const original = parse(first.text)
  if (original && first.confidence >= ocrRetryThreshold) return { value: original, raw: first.text.trim(), conflict: false }
  const adjusted = contrastVariant(crop)
  if (!adjusted) return { value: '', raw: first.text.trim(), conflict: false }
  const { data: retry } = await worker.recognize(adjusted)
  if (!active()) return null
  const alternative = parse(retry.text)
  const conflict = Boolean(original && alternative && original !== alternative)
  const value = !conflict && alternative && (retry.confidence >= ocrRetryThreshold || alternative === original) ? alternative : ''
  return { value, raw: `${first.text.trim()} | retry: ${retry.text.trim()}`, conflict }
}

// Dealer Code box sits at slightly different positions between label templates.
// Read the original box first; only if it fails, read a box shifted to the right.
const dealerBox = [0.55, 0.39, 0.78, 0.565] as const
const dealerBoxShifted = [0.56, 0.37, 0.86, 0.58] as const
async function readDealerField(worker: Worker, label: HTMLCanvasElement, active: () => boolean) {
  const first = await readOcrField(worker, stickerRegion(label, dealerBox, 348), parseDealer, active)
  if (!first || first.value || first.conflict || !active()) return first
  const shifted = await readOcrField(worker, stickerRegion(label, dealerBoxShifted, 450), parseDealer, active)
  if (!shifted) return null
  const raw = `${first.raw} | shifted: ${shifted.raw}`
  return shifted.value || shifted.conflict ? { ...shifted, raw } : { ...first, raw }
}

// Per tap: up to cameraFrames quick label checks, and at most cameraOcrRuns OCR passes.
const cameraFrames = 20
const cameraOcrRuns = 3

function releaseWorker(worker: Worker | null) {
  if (worker) void worker.terminate().catch(() => undefined)
}

function cameraError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return 'ยังไม่ได้อนุญาตกล้อง ให้เปิดสิทธิ์ Camera ของเว็บไซต์แล้วลองอีกครั้ง'
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') return 'ไม่พบกล้องหลังที่ใช้งานได้'
    if (error.name === 'NotReadableError') return 'เปิดกล้องไม่ได้ ลองปิดแอปอื่นที่กำลังใช้กล้อง'
  }
  return 'เปิดกล้องไม่สำเร็จ กรุณาลองอีกครั้ง'
}

export default function LoadingScanner({ onBack }: { onBack: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<AudioContext | null>(null)
  const [cropPreview, setCropPreview] = useState('')
  const [rows, setRows] = useState<TestRow[]>(loadRows)
  const rowsRef = useRef(rows)
  const syncBusy = useRef(false)
  const [syncing, setSyncing] = useState(false)
  const [route, setRoute] = useState(loadRoute)
  const routeOk = routePattern.test(route)
  const [syncStatus, setSyncStatus] = useState('')
  const pending = rows.filter(row => !row.synced).length
  const photoInputRef = useRef<HTMLInputElement>(null)
  const guideRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const epoch = useRef(0)
  const busy = useRef(false)
  const [phase, setPhase] = useState<Phase>('off')
  const [status, setStatus] = useState('กดเปิดกล้องเพื่อเริ่มทดสอบ')
  const [result, setResult] = useState<Reading | null>(null)

  useEffect(() => {
    const video = videoRef.current
    const cleanup = () => {
      epoch.current += 1
      busy.current = false
      streamRef.current?.getTracks().forEach(track => track.stop())
      streamRef.current = null
      if (video) video.srcObject = null
      releaseWorker(workerRef.current)
      workerRef.current = null
    }
    const onHidden = () => {
      if (!document.hidden) return
      cleanup()
      setPhase('off')
      setResult(null)
      setStatus('ปิดกล้องแล้วเมื่อออกจากหน้า กดเปิดกล้องเพื่อเริ่มใหม่')
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      cleanup()
    }
  }, [])

  useEffect(() => () => {
    if (audioRef.current) void audioRef.current.close().catch(() => undefined)
    audioRef.current = null
  }, [])

  function armSound() {
    try {
      const audio = audioRef.current ?? new AudioContext()
      audioRef.current = audio
      if (audio.state === 'suspended') void audio.resume().catch(() => undefined)
    } catch { /* Sound is optional on devices that block audio. */ }
  }

  async function beep() {
    try { navigator.vibrate?.(90) } catch { /* Vibration is optional. */ }
    try {
      const audio = audioRef.current
      if (!audio) return
      if (audio.state !== 'running') await audio.resume()
      if (audio.state !== 'running') return
      const tone = audio.createOscillator()
      const volume = audio.createGain()
      tone.type = 'square'
      tone.frequency.value = 1300
      volume.gain.setValueAtTime(0.35, audio.currentTime)
      volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.16)
      tone.connect(volume).connect(audio.destination)
      tone.onended = () => { tone.disconnect(); volume.disconnect() }
      tone.start()
      tone.stop(audio.currentTime + 0.17)
    } catch { /* Do not discard a successful scan if sound fails. */ }
  }

  function changeRoute(value: string) {
    const next = cleanRoute(value).slice(0, 20)
    setRoute(next)
    try { if (routePattern.test(next)) localStorage.setItem(routeKey, next) } catch { /* Route memory is optional. */ }
  }

  function deleteRow(row: TestRow) {
    if (syncBusy.current) return
    const message = row.synced
      ? `ลบ ${row.partNo} | ${row.dealerCode} ออกจากรายการในเครื่องนี้?\nแถวในชีตจะยังอยู่`
      : `ลบ ${row.partNo} | ${row.dealerCode} ออกจากคิว?\nรายการนี้จะไม่ถูกส่งไปชีต`
    if (!window.confirm(message)) return
    try { saveRows(rowsRef.current.filter(item => item.id !== row.id)) }
    catch { setSyncStatus('ลบไม่สำเร็จ กรุณาลองใหม่') }
  }

  function saveRows(next: TestRow[]) {
    localStorage.setItem(queueKey, JSON.stringify(next))
    rowsRef.current = next
    setRows(next)
  }

  async function syncRows() {
    if (!apiBase || syncBusy.current) return
    const batch = rowsRef.current.filter(row => !row.synced).slice(0, 100)
    if (!batch.length) return
    syncBusy.current = true
    setSyncing(true)
    setSyncStatus('กำลังส่งไป Google Sheets…')
    try {
      const response = await fetch(`${apiBase}/api/loading-ocr-sync`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: batch.map(({ id, partNo, dealerCode, scannedAt, route }) => ({ id, partNo, dealerCode, scannedAt, route: route ?? '' })) }),
        signal: AbortSignal.timeout(60000),
      })
      if (response.status === 403) throw new Error('API ไม่อนุญาต URL ของแอปนี้')
      if (!response.ok) throw new Error(`ส่งไม่สำเร็จ (${response.status})`)
      const data: { acceptedIds?: unknown } = await response.json()
      if (!Array.isArray(data.acceptedIds)) throw new Error('API ไม่ยืนยันรายการ')
      const ids = new Set(data.acceptedIds)
      const confirmed = batch.filter(row => ids.has(row.id))
      if (!confirmed.length) throw new Error('ไม่มีรายการที่ได้รับการยืนยัน')
      const accepted = new Set(confirmed.map(row => row.id))
      const next = rowsRef.current.map(row => accepted.has(row.id) ? { ...row, synced: true } : row)
      saveRows(next)
      setSyncStatus(`ส่งแล้ว ${confirmed.length} รายการ · รอส่ง ${next.filter(row => !row.synced).length} รายการ`)
    } catch (error) {
      setSyncStatus(`${error instanceof Error ? error.message : 'ส่งไม่สำเร็จ'} · คิวยังอยู่ กด Sync ใหม่ได้`)
    } finally {
      syncBusy.current = false
      setSyncing(false)
    }
  }

  async function openCamera() {
    if (busy.current || streamRef.current) return
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setStatus('เปิดผ่าน HTTPS ของ Render บน Android Chrome เพื่อใช้กล้อง')
      return
    }
    armSound()
    const id = ++epoch.current
    busy.current = true
    setPhase('opening')
    setStatus('กำลังเปิดกล้องหลัง กรุณาอนุญาตการใช้กล้อง')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { exact: 'environment' }, width: { ideal: cameraWidth }, height: { ideal: cameraHeight } },
      })
      const video = videoRef.current
      if (id !== epoch.current || !video) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      video.srcObject = stream
      await video.play()
      if (id !== epoch.current) return
      setPhase('ready')
      setStatus('จัดฉลากขาวใบเล็กให้ครบในกรอบ แล้วกดสแกน')
    } catch (error) {
      if (id !== epoch.current) return
      streamRef.current?.getTracks().forEach(track => track.stop())
      streamRef.current = null
      if (videoRef.current) videoRef.current.srcObject = null
      setPhase('off')
      setStatus(cameraError(error))
    } finally {
      if (id === epoch.current) busy.current = false
    }
  }

  async function scan(file?: File) {
    const video = videoRef.current
    const guide = guideRef.current
    if (busy.current) return
    if (!routeOk) {
      setStatus('ใส่ชื่อ Route ก่อนสแกน')
      return
    }
    const scanRoute = route
    if (file && (file.size === 0 || file.size > 15 * 1024 * 1024)) {
      setResult(null)
      setStatus('เลือกรูปภาพขนาดไม่เกิน 15 MB')
      return
    }
    if (!file && (!streamRef.current || !video || !guide)) return
    if (!file && video && video.readyState < 2) {
      setStatus('กล้องยังไม่พร้อม ลองกดสแกนอีกครั้ง')
      return
    }
    armSound()
    const id = ++epoch.current
    busy.current = true
    setResult(null)
    setCropPreview('')
    setPhase('reading')
    setStatus('กำลังอ่านฉลาก…')
    let timer: number | undefined
    const scanProgress: { stage: 'image' | 'ocr' } = { stage: 'image' }
    const timedOut = new Error('scan-timeout')
    try {
      const run = async () => {
        const first = file ? await photoCanvas(file) : video && guide ? cropLabel(video, guide) : null
        if (id !== epoch.current || !first) return null
        scanProgress.stage = 'ocr'
        setStatus('กำลังอ่าน Part No. และ Dealer Code…')
        const { createWorker, PSM } = await import('tesseract.js')
        if (id !== epoch.current) return null
        let worker = workerRef.current
        if (!worker) {
          worker = await createWorker('eng')
          if (id !== epoch.current) {
            releaseWorker(worker)
            return null
          }
          workerRef.current = worker
          await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE })
        }
        if (id !== epoch.current) return null
        const ocrWorker = worker
        const active = () => id === epoch.current
        // Read one image: a detected label first, then the guide/photo crop as fallback.
        const readImage = async (image: HTMLCanvasElement): Promise<Reading | null> => {
          const label = findPhotoLabel(image)
          const ratio = image.width / image.height
          const candidates = label && (!file || (ratio >= 2.6 && ratio <= 3.35)) ? [label, image] : label ? [label] : file ? [] : [image]
          let best: Reading = { dealerCode: '', partNo: '', ocrText: '' }
          for (const candidate of candidates) {
            await ocrWorker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE })
            if (!active()) return null
            const dealer = await readDealerField(ocrWorker, candidate, active)
            if (!dealer || !active()) return null
            const part = await readOcrField(ocrWorker, stickerRegion(candidate, candidate === image ? [0.052, 0.389, 0.405, 0.556] : [0.025, 0.35, 0.43, 0.54], 460), parsePart, active)
            if (!part || !active()) return null
            const reading: Reading = { dealerCode: dealer.value, partNo: part.value,
              ocrText: `Dealer: ${dealer.raw}\nPart: ${part.raw}`.slice(0, 500), conflict: dealer.conflict || part.conflict }
            if (reading.conflict) return reading
            if (reading.dealerCode && reading.partNo) return reading
            if (!best.ocrText || reading.dealerCode || reading.partNo) best = reading
          }
          return best
        }
        if (file) return await readImage(first)
        // Camera: detect the label on each frame (fast), run OCR only on frames where a label is found.
        const readLabel = async (candidate: HTMLCanvasElement, isGuide: boolean): Promise<Reading | null> => {
          await ocrWorker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE })
          if (!active()) return null
          const dealer = await readDealerField(ocrWorker, candidate, active)
          if (!dealer || !active()) return null
          const part = await readOcrField(ocrWorker, stickerRegion(candidate, isGuide ? [0.052, 0.389, 0.405, 0.556] : [0.025, 0.35, 0.43, 0.54], 460), parsePart, active)
          if (!part || !active()) return null
          return { dealerCode: dealer.value, partNo: part.value,
            ocrText: `Dealer: ${dealer.raw}\nPart: ${part.raw}`.slice(0, 500), conflict: dealer.conflict || part.conflict }
        }
        let best: Reading = { dealerCode: '', partNo: '', ocrText: '' }
        let ocrRuns = 0
        let latest = first
        for (let frame = 1; frame <= cameraFrames && ocrRuns < cameraOcrRuns; frame++) {
          if (frame > 1) {
            await new Promise(resolve => window.setTimeout(resolve, 150))
            if (!active() || !video || !guide || !streamRef.current) return best.ocrText ? best : null
            latest = cropLabel(video, guide)
          }
          const label = findPhotoLabel(latest)
          if (!label) {
            setStatus(`กำลังหาฉลากในกรอบ… (${frame}/${cameraFrames})`)
            continue
          }
          ocrRuns++
          setCropPreview(label.toDataURL('image/jpeg', 0.7))
          setStatus(`พบฉลาก กำลังอ่าน… (${ocrRuns}/${cameraOcrRuns})`)
          const reading = await readLabel(label, false)
          if (!reading || !active()) return null
          if (!reading.conflict && reading.dealerCode && reading.partNo) return reading
          if (!best.ocrText || reading.conflict || reading.dealerCode || reading.partNo) best = reading
        }
        if (ocrRuns === 0) {
          // No label edge found in any frame: fall back to the fixed guide position once.
          setCropPreview(latest.toDataURL('image/jpeg', 0.7))
          setStatus('ไม่พบขอบฉลาก กำลังอ่านจากกรอบเล็งแทน…')
          const reading = await readLabel(latest, true)
          if (!reading || !active()) return null
          return reading
        }
        return best
      }
      const reading = await Promise.race([run(), new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(timedOut), file ? 45000 : 70000)
      })])
      if (id !== epoch.current || !reading) return
      setResult(reading)
      if (reading.conflict) {
        setStatus('ผล OCR สองรอบไม่ตรงกัน ยังไม่บันทึก กรุณาเทียบกับฉลากแล้วถ่ายใหม่')
        return
      }
      if (!reading.dealerCode || !reading.partNo) {
        setStatus('ลองแล้วยังอ่านไม่ครบ ยังไม่บันทึก ขยับกล้องให้ฉลากใหญ่ขึ้นในกรอบ หลบแสงสะท้อน แล้วกดสแกนอีกครั้ง')
        return
      }
      const row: TestRow = { id: crypto.randomUUID(), dealerCode: reading.dealerCode, partNo: reading.partNo,
        scannedAt: new Date().toISOString(), synced: false, route: scanRoute }
      try { saveRows([...rowsRef.current, row]) }
      catch { setStatus('บันทึกคิวในเครื่องไม่ได้ กรุณาลองใหม่'); return }
      setStatus(`สแกนสำเร็จ (Route ${scanRoute}) พร้อมสแกนใบถัดไป`)
      void beep()
    } catch (error) {
      if (id !== epoch.current) return
      if (scanProgress.stage === 'ocr' || error === timedOut) {
        releaseWorker(workerRef.current)
        workerRef.current = null
      }
      setStatus(error === timedOut
        ? 'อ่านข้อมูลนานเกินไป ตรวจอินเทอร์เน็ตแล้วลองสแกนใหม่'
        : scanProgress.stage === 'image'
          ? 'เปิดรูปไม่ได้ ลองเลือก JPG, PNG หรือ WebP'
          : 'OCR unavailable. Check your connection and try again.')
    } finally {
      window.clearTimeout(timer)
      if (id === epoch.current) {
        epoch.current += 1
        busy.current = false
        setPhase(streamRef.current ? 'ready' : 'off')
      }
    }
  }

  return (
    <main className="scanex-loading" lang="th">
      <button type="button" className="scanex-loading__back" onClick={onBack}>กลับหน้าหลัก / ปิดกล้อง</button>
      <h1>Loading Scan</h1>
      <label style={{ display: 'block', margin: '12px 0' }}>
        <span style={{ display: 'block', fontWeight: 700, marginBottom: 6 }}>Route</span>
        <input value={route} placeholder="เช่น C31" maxLength={20} autoCapitalize="characters" autoComplete="off"
          disabled={phase === 'reading'}
          onChange={(event: { currentTarget: HTMLInputElement }) => changeRoute(event.currentTarget.value)}
          style={{ width: '100%', boxSizing: 'border-box', minHeight: 48, padding: '8px 12px', borderRadius: 10, border: `2px solid ${routeOk ? '#45c8ec' : '#e0a33a'}`, fontSize: '1.2rem', fontWeight: 700 }} />
        {!routeOk && <small style={{ color: '#f3c46b' }}>ใส่ชื่อ Route ก่อนสแกน (ตัวอักษร/ตัวเลข เช่น C31, CN2)</small>}
      </label>
      <p>ทดสอบ Part No. / Dealer Code: เลือกรูปปกติได้ ไม่ต้องครอป ให้เห็นฉลากขาวแนวนอนใบเดียวชัดๆ</p>
      <div className="scanex-loading__stage" hidden={phase === 'off' || (phase === 'reading' && !streamRef.current)}>
        <video ref={videoRef} autoPlay muted playsInline aria-label="ภาพจากกล้องหลัง" />
        <div ref={guideRef} className="scanex-loading__guide" style={{ top: '50%', bottom: 'auto', aspectRatio: '3 / 1', transform: 'translateY(-50%)', boxSizing: 'border-box' }} aria-hidden="true" />
      </div>
      <p className="scanex-loading__status" role="status">{status}</p>
      {cropPreview && <figure style={{ margin: '0 0 12px' }}>
        <figcaption style={{ fontSize: '.8rem', color: '#b6c8df', marginBottom: 4 }}>ภาพที่ระบบครอปไปอ่าน</figcaption>
        <img src={cropPreview} alt="ภาพฉลากที่ระบบครอปอัตโนมัติ" style={{ display: 'block', width: '100%', maxWidth: 360, borderRadius: 8 }} />
      </figure>}
      {phase === 'off'
        ? <button type="button" onClick={() => void openCamera()}>เปิดกล้องหลัง</button>
        : <button type="button" disabled={phase !== 'ready' || !routeOk} onClick={() => void scan()}>{phase === 'reading' ? 'กำลังอ่าน…' : result ? 'สแกนใหม่' : 'สแกนฉลาก'}</button>}
      <input
        ref={photoInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        onChange={(event: { currentTarget: HTMLInputElement }) => {
          const input = event.currentTarget
          const file = input.files?.[0]
          input.value = ''
          if (file) void scan(file)
        }}
      />
      <button
        type="button"
        disabled={phase === 'opening' || phase === 'reading' || !routeOk}
        onClick={() => photoInputRef.current?.click()}
      >เลือกรูปฉลากจากแกลเลอรี</button>
      {result && <dl className="scanex-loading__result">
        <dt>Part No.</dt><dd>{result.partNo || '-'}</dd>
        <dt>Dealer Code จาก OCR</dt><dd>{result.dealerCode || 'ยังยืนยันไม่ได้'}</dd>
      </dl>}
      <section aria-label="OCR test results">
        <h2>OCR test ({rows.length})</h2>
          <p>รอส่ง {pending} รายการ</p>
          {!apiBase && <p>ยังไม่ได้ตั้งค่า VITE_SCANEX_API_URL</p>}
          <button type="button" disabled={!apiBase || !pending || syncing}
            onClick={() => void syncRows()}>{syncing ? 'กำลังส่ง…' : 'Sync'}</button>
          <p role="status">{syncStatus}</p>
        <ol style={{ paddingInlineStart: 24, overflowWrap: 'anywhere' }}>
          {rows.map(row => <li key={row.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <span style={{ flex: 1, minWidth: 0 }}>{row.route || 'ไม่ระบุ Route'} | {row.partNo} | {row.dealerCode} | {row.synced ? 'ส่งแล้ว' : 'รอส่ง'}</span>
            <button type="button" disabled={syncing} onClick={() => deleteRow(row)}
              style={{ width: 'auto', minHeight: 36, padding: '4px 12px', background: '#5a1f2b', color: '#ffd9df', borderColor: '#a8475a' }}>ลบ</button>
          </li>)}
        </ol>
      </section>
      {result?.ocrText !== undefined && (!result.dealerCode || !result.partNo) && (
        <details open>
          <summary>OCR</summary>
          <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {result.ocrText || '(no text detected)'}
          </p>
        </details>
      )}
      <p className="scanex-loading__note">ทดสอบบันทึก Part No. และ Dealer Code เท่านั้น ไม่ส่งภาพและยังไม่ตรวจร้านกับแผนเที่ยว</p>
    </main>
  )
}

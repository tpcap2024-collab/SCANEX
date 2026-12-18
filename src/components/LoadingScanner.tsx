import { useEffect, useRef, useState } from 'react'
import type { Worker } from 'tesseract.js'
import './LoadingScanner.css'

type Reading = { dealerCode: string; partNo: string; ocrText: string; conflict?: boolean }
type TestRow = { id: string; dealerCode: string; partNo: string; scannedAt: string; synced: boolean; route?: string; stickerNo?: string }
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
    return Array.isArray(data) ? data.filter(row => row && ['id', 'dealerCode', 'partNo', 'scannedAt'].every(key => typeof row[key] === 'string') && typeof row.synced === 'boolean' && (row.route === undefined || typeof row.route === 'string') && (row.stickerNo === undefined || typeof row.stickerNo === 'string')) : []
  } catch { return [] }
}


// Lower resolution = faster OCR. Text inside the guide still needs ~20px height.
const cameraWidth = 1280
const cameraHeight = 720
const guideMaxWidth = 960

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

// Short beep as a WAV data URI: plays through <audio>, which Android unlocks on the first tap.
function makeBeepUri() {
  const rate = 22050, length = Math.round(rate * 0.14)
  const bytes = new Uint8Array(44 + length)
  const view = new DataView(bytes.buffer)
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i) }
  text(0, 'RIFF'); view.setUint32(4, 36 + length, true); text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true)
  text(36, 'data'); view.setUint32(40, length, true)
  for (let i = 0; i < length; i++) {
    const fade = Math.min(1, i / 200, (length - i) / 400)
    bytes[44 + i] = 128 + Math.round(110 * fade * Math.sin(2 * Math.PI * 1500 * i / rate))
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return `data:audio/wav;base64,${btoa(binary)}`
}

const syncErrors: Record<string, string> = {
  origin_not_allowed: 'API ไม่อนุญาต URL ของแอปนี้ (ตรวจ SCANEX_ORIGIN)',
  invalid_rows: 'ข้อมูลบางรายการไม่ถูกต้อง',
  not_configured: 'Apps Script ยังตั้งค่าไม่ครบ',
  unauthorized: 'SCANEX_GAS_SECRET ใน Render กับ Apps Script ไม่ตรงกัน',
  busy_retry: 'ระบบไม่ว่าง ลองใหม่อีกครั้ง',
}

type Flash = '' | 'ok' | 'dup'
// Same Dealer + Part No. read again within this time is the same label still in view.
const sameLabelHoldMs = 4000

export default function LoadingScanner({ onBack }: { onBack: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const guideRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const beepRef = useRef<HTMLAudioElement | null>(null)
  const loopId = useRef(0)
  const syncBusy = useRef(false)
  const [rows, setRows] = useState<TestRow[]>(loadRows)
  const rowsRef = useRef(rows)
  const [route, setRoute] = useState(loadRoute)
  const routeRef = useRef(route)
  const routeOk = routePattern.test(route)
  const [scanning, setScanning] = useState(false)
  const [status, setStatus] = useState('')
  const [flash, setFlash] = useState<Flash>('')
  const [last, setLast] = useState<TestRow | null>(null)
  const [repeat, setRepeat] = useState<{ dealerCode: string; partNo: string; count: number } | null>(null)
  const repeatAnswer = useRef<((count: boolean) => void) | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [syncing, setSyncing] = useState(false)
  const [syncStatus, setSyncStatus] = useState('')
  const pending = rows.filter(row => !row.synced).length
  const syncedCount = rows.length - pending

  function answerRepeat(count: boolean) {
    const resolve = repeatAnswer.current
    repeatAnswer.current = null
    setRepeat(null)
    resolve?.(count)
  }

  function stopCamera() {
    loopId.current += 1
    answerRepeat(false)
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setScanning(false)
  }

  useEffect(() => {
    const onHidden = () => { if (document.hidden) stopCamera() }
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      stopCamera()
      releaseWorker(workerRef.current)
      workerRef.current = null
    }
  }, [])

  function saveRows(next: TestRow[]) {
    localStorage.setItem(queueKey, JSON.stringify(next))
    rowsRef.current = next
    setRows(next)
  }

  function changeRoute(value: string) {
    const next = cleanRoute(value).slice(0, 20)
    setRoute(next)
    routeRef.current = next
    try { if (routePattern.test(next)) localStorage.setItem(routeKey, next) } catch { /* optional */ }
  }

  function signal(kind: Flash) {
    setFlash(kind)
    window.setTimeout(() => setFlash(''), 700)
    try { navigator.vibrate?.(kind === 'ok' ? 120 : [60, 60, 60]) } catch { /* optional */ }
    if (kind !== 'ok') return
    const audio = beepRef.current
    if (audio) { audio.currentTime = 0; void audio.play().catch(() => undefined) }
  }

  async function getWorker() {
    if (workerRef.current) return workerRef.current
    const { createWorker, PSM } = await import('tesseract.js')
    const worker = await createWorker('eng')
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE })
    workerRef.current = worker
    return worker
  }

  async function readLabel(worker: Worker, label: HTMLCanvasElement, active: () => boolean): Promise<Reading | null> {
    const dealer = await readDealerField(worker, label, active)
    if (!dealer || !active()) return null
    const part = await readOcrField(worker, stickerRegion(label, [0.025, 0.35, 0.43, 0.54], 460), parsePart, active)
    if (!part || !active()) return null
    return { dealerCode: dealer.value, partNo: part.value, ocrText: '', conflict: dealer.conflict || part.conflict }
  }

  // Continuous scan: find label -> OCR Dealer + Part No. -> ask if already scanned in this route -> save.
  async function runLoop(id: number) {
    const active = () => id === loopId.current
    const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms))
    let armed = true, emptyFrames = 0, lastKey = '', lastSeenAt = 0
    setStatus('กำลังโหลดตัวอ่าน…')
    let worker: Worker
    try { worker = await getWorker() } catch {
      if (active()) { setStatus('โหลดตัวอ่านไม่สำเร็จ ตรวจอินเทอร์เน็ตแล้วเปิดกล้องใหม่'); stopCamera() }
      return
    }
    while (active()) {
      await sleep(180)
      const video = videoRef.current, guide = guideRef.current
      if (!active() || !video || !guide || video.readyState < 2) continue
      let label: HTMLCanvasElement | null = null
      try { label = findPhotoLabel(cropLabel(video, guide)) } catch { label = null }
      if (!label) {
        // Label must be out of view ~1 s before the next label is accepted.
        if (++emptyFrames >= 6) armed = true
        setStatus(armed ? 'เล็งฉลากให้อยู่ในกรอบ' : 'เลื่อนไปฉลากถัดไป')
        continue
      }
      emptyFrames = 0
      if (!armed && Date.now() - lastSeenAt < 1500) continue
      setStatus('กำลังอ่าน…')
      let reading: Reading | null
      try { reading = await readLabel(worker, label, active) } catch { reading = null }
      if (!active()) return
      if (!reading || reading.conflict || !reading.dealerCode || !reading.partNo) continue
      const key = `${reading.dealerCode}|${reading.partNo}`
      // Same label still in view: never count or ask again.
      if (key === lastKey && (!armed || Date.now() - lastSeenAt < sameLabelHoldMs)) { lastSeenAt = Date.now(); continue }
      const scanRoute = routeRef.current
      const already = rowsRef.current.filter(row => row.route === scanRoute && row.dealerCode === reading.dealerCode && row.partNo === reading.partNo).length
      armed = false
      lastKey = key
      if (already > 0) {
        signal('dup')
        setStatus('พบอะไหล่ซ้ำ')
        const count = await new Promise<boolean>(resolve => {
          repeatAnswer.current = resolve
          setRepeat({ dealerCode: reading.dealerCode, partNo: reading.partNo, count: already })
        })
        if (!active()) return
        lastSeenAt = Date.now()
        if (!count) { setStatus('ไม่นับ เลื่อนไปฉลากถัดไป'); continue }
      }
      const row: TestRow = { id: crypto.randomUUID(), dealerCode: reading.dealerCode, partNo: reading.partNo,
        scannedAt: new Date().toISOString(), synced: false, route: scanRoute }
      try { saveRows([...rowsRef.current, row]) } catch { setStatus('บันทึกในเครื่องไม่ได้'); continue }
      lastSeenAt = Date.now()
      setLast(row)
      setStatus('บันทึกแล้ว')
      signal('ok')
    }
  }

  async function openCamera() {
    if (streamRef.current || !routeOk) return
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { setStatus('ต้องเปิดผ่าน HTTPS'); return }
    // Unlock sound during this tap.
    if (!beepRef.current) beepRef.current = new Audio(makeBeepUri())
    const audio = beepRef.current
    audio.volume = 0
    void audio.play().then(() => { audio.pause(); audio.currentTime = 0; audio.volume = 1 }).catch(() => { audio.volume = 1 })
    const id = ++loopId.current
    setStatus('กำลังเปิดกล้อง…')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: cameraWidth }, height: { ideal: cameraHeight } },
      })
      const video = videoRef.current
      if (id !== loopId.current || !video) { stream.getTracks().forEach(track => track.stop()); return }
      streamRef.current = stream
      video.srcObject = stream
      setScanning(true)
      await video.play()
      void runLoop(id)
    } catch (error) {
      if (id !== loopId.current) return
      stopCamera()
      setStatus(cameraError(error))
    }
  }

  function toggle(id: string) {
    setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  }

  function deleteSelected() {
    if (syncBusy.current || !selected.length) return
    const chosen = new Set(selected)
    const unsent = rowsRef.current.filter(row => chosen.has(row.id) && !row.synced).length
    const warn = unsent ? `\nมี ${unsent} รายการที่ยังไม่ได้ส่ง จะไม่ถูกส่งไปชีต` : ''
    if (!window.confirm(`ลบ ${chosen.size} รายการที่เลือก?${warn}`)) return
    saveRows(rowsRef.current.filter(row => !chosen.has(row.id)))
    setSelected([])
  }

  function clearSynced() {
    if (syncBusy.current || !syncedCount) return
    if (!window.confirm(`ล้าง ${syncedCount} รายการที่ส่งแล้วออกจากเครื่องนี้? (ข้อมูลในชีตยังอยู่)`)) return
    const keep = rowsRef.current.filter(row => !row.synced)
    saveRows(keep)
    setSelected(current => current.filter(id => keep.some(row => row.id === id)))
  }

  async function syncRows() {
    if (!apiBase || syncBusy.current) return
    const batch = rowsRef.current.filter(row => !row.synced).slice(0, 100)
    if (!batch.length) return
    syncBusy.current = true
    setSyncing(true)
    setSyncStatus('กำลังส่ง… (ครั้งแรกอาจใช้เวลาเกือบ 1 นาที)')
    try {
      let response: Response
      try {
        response = await fetch(`${apiBase}/api/loading-ocr-sync`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rows: batch.map(({ id, partNo, dealerCode, scannedAt, route, stickerNo }) => ({ id, partNo, dealerCode, scannedAt, route: route ?? '', stickerNo: stickerNo ?? '' })) }),
          signal: AbortSignal.timeout(90000),
        })
      } catch {
        throw new Error('เชื่อมต่อ API ไม่ได้ (ตรวจ VITE_SCANEX_API_URL และ SCANEX_ORIGIN)')
      }
      const data: { acceptedIds?: unknown; error?: unknown; detail?: unknown } = await response.json().catch(() => ({}))
      if (!response.ok) {
        const code = typeof data.detail === 'string' && data.detail ? data.detail : typeof data.error === 'string' ? data.error : ''
        const base = code.split(':')[0]
        if (response.status === 409) throw new Error('รายการซ้ำกับในชีตแต่ข้อมูลไม่ตรงกัน')
        throw new Error(`${syncErrors[base] ?? 'ส่งไม่สำเร็จ'} [${response.status}${code ? ' ' + code : ''}]`)
      }
      if (!Array.isArray(data.acceptedIds)) throw new Error('API ไม่ยืนยันรายการ')
      const ids = new Set(data.acceptedIds)
      const next = rowsRef.current.map(row => ids.has(row.id) ? { ...row, synced: true } : row)
      saveRows(next)
      setSyncStatus(`ส่งแล้ว ${batch.filter(row => ids.has(row.id)).length} รายการ`)
    } catch (error) {
      setSyncStatus(error instanceof Error ? error.message : 'ส่งไม่สำเร็จ')
    } finally {
      syncBusy.current = false
      setSyncing(false)
    }
  }

  const flashStyle = flash === 'ok'
    ? { background: 'rgba(22,163,74,.55)', color: '#fff' }
    : flash === 'dup'
      ? { background: 'rgba(234,138,22,.55)', color: '#fff' }
      : { background: 'rgba(0,0,0,0)', color: 'transparent' }

  return (
    <main className="scanex-loading" lang="th">
      <button type="button" className="scanex-loading__back" onClick={() => { stopCamera(); onBack() }}>กลับหน้าหลัก</button>
      <h1>Loading Scan</h1>
      <label style={{ display: 'block', margin: '12px 0' }}>
        <span style={{ display: 'block', fontWeight: 700, marginBottom: 6 }}>Route</span>
        <input value={route} placeholder="เช่น C31" maxLength={20} autoCapitalize="characters" autoComplete="off"
          onChange={(event: { currentTarget: HTMLInputElement }) => changeRoute(event.currentTarget.value)}
          style={{ width: '100%', boxSizing: 'border-box', minHeight: 48, padding: '8px 12px', borderRadius: 10, border: `2px solid ${routeOk ? '#45c8ec' : '#e0a33a'}`, fontSize: '1.2rem', fontWeight: 700 }} />
      </label>
      <div className="scanex-loading__stage" hidden={!scanning}>
        <video ref={videoRef} autoPlay muted playsInline aria-label="กล้อง" />
        <div ref={guideRef} className="scanex-loading__guide" style={{ top: '50%', bottom: 'auto', aspectRatio: '3 / 1', transform: 'translateY(-50%)', boxSizing: 'border-box', borderColor: flash === 'ok' ? '#22c55e' : flash === 'dup' ? '#f59e0b' : undefined }} aria-hidden="true" />
        <div aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '3.5rem', fontWeight: 800, transition: 'background .15s', pointerEvents: 'none', ...flashStyle }}>{flash === 'dup' ? 'ซ้ำ?' : '✓'}</div>
      </div>
      <p className="scanex-loading__status" role="status" aria-live="polite">{status}</p>
      {scanning
        ? <button type="button" onClick={stopCamera}>หยุดสแกน</button>
        : <button type="button" disabled={!routeOk} onClick={() => void openCamera()}>{routeOk ? 'เริ่มสแกน' : 'ใส่ Route ก่อน'}</button>}
      {repeat && <div role="alertdialog" aria-labelledby="scanex-repeat" style={{ margin: '12px 0', padding: 14, borderRadius: 14, background: '#4a3312', border: '2px solid #e0a33a' }}>
        <p id="scanex-repeat" style={{ margin: '0 0 10px', fontWeight: 700 }}>
          พบอะไหล่ซ้ำ<br />{repeat.dealerCode} | {repeat.partNo}<br />
          <span style={{ fontWeight: 400 }}>สแกนไปแล้ว {repeat.count} ชิ้นใน Route นี้</span>
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" style={{ flex: 1 }} onClick={() => answerRepeat(true)}>นับเพิ่ม</button>
          <button type="button" style={{ flex: 1, background: '#5a1f2b', color: '#ffd9df', borderColor: '#a8475a' }} onClick={() => answerRepeat(false)}>ไม่นับ</button>
        </div>
      </div>}
      {last && <p style={{ fontWeight: 700, fontSize: '1.1rem', margin: '12px 0' }}>ล่าสุด: {last.route} | {last.dealerCode} | {last.partNo}</p>}

      <section aria-label="รายการที่สแกน" style={{ marginTop: 16 }}>
        <h2>รายการ ({rows.length}) · รอส่ง {pending}</h2>
        {!apiBase && <p>ยังไม่ได้ตั้งค่า VITE_SCANEX_API_URL</p>}
        <button type="button" disabled={!apiBase || !pending || syncing} onClick={() => void syncRows()}>{syncing ? 'กำลังส่ง…' : `Sync (${pending})`}</button>
        {syncStatus && <p role="status">{syncStatus}</p>}
        <div style={{ display: 'flex', gap: 8, margin: '10px 0', flexWrap: 'wrap' }}>
          <button type="button" style={{ flex: 1, minWidth: 130 }} disabled={!rows.length || syncing}
            onClick={() => setSelected(selected.length === rows.length ? [] : rows.map(row => row.id))}>
            {selected.length === rows.length && rows.length ? 'ยกเลิกเลือก' : 'เลือกทั้งหมด'}</button>
          <button type="button" style={{ flex: 1, minWidth: 130, background: '#5a1f2b', color: '#ffd9df', borderColor: '#a8475a' }}
            disabled={!selected.length || syncing} onClick={deleteSelected}>ลบที่เลือก ({selected.length})</button>
          <button type="button" style={{ flex: 1, minWidth: 130, background: '#3b2f12', color: '#ffe8b0', borderColor: '#a8873a' }}
            disabled={!syncedCount || syncing} onClick={clearSynced}>ล้างที่ส่งแล้ว ({syncedCount})</button>
        </div>
        <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {[...rows].reverse().map(row => <li key={row.id}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 4px', borderBottom: '1px solid #24405e', overflowWrap: 'anywhere' }}>
              <input type="checkbox" checked={selected.includes(row.id)} onChange={() => toggle(row.id)} style={{ width: 22, height: 22, flex: 'none' }} />
              <span style={{ flex: 1 }}>{row.route || '-'} | {row.dealerCode} | {row.partNo}</span>
              <span style={{ fontSize: '.8rem', color: row.synced ? '#6ee7a8' : '#f3c46b' }}>{row.synced ? 'ส่งแล้ว' : 'รอส่ง'}</span>
            </label>
          </li>)}
        </ol>
      </section>
    </main>
  )
}

import { useEffect, useRef, useState } from 'react'
import type { Worker } from 'tesseract.js'
import './LoadingScanner.css'

type Reading = { stickerNo: string; dealerCode: string; partNo?: string; ocrText?: string }
type ScanRow = { id: string; stickerNo: string; dealerCode: string; partNo: string; scannedAt: string; synced: boolean }
const queueKey = 'scanex.loading.queue.v1'
const apiBase = ((import.meta as ImportMeta & { env?: { VITE_SCANEX_API_URL?: string } }).env?.VITE_SCANEX_API_URL ?? '').trim().replace(/\/+$/, '')

function loadRows(): ScanRow[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => row && ['id', 'stickerNo', 'dealerCode', 'partNo', 'scannedAt'].every(key => typeof row[key] === 'string') && typeof row.synced === 'boolean') : []
  } catch { return [] }
}

type Phase = 'off' | 'opening' | 'ready' | 'reading'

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
  const resize = Math.min(2, 1400 / w)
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
    const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height))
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
  const syncBusy = useRef(false)
  const [rows, setRows] = useState<ScanRow[]>(loadRows)
  const rowsRef = useRef(rows)
  const [syncing, setSyncing] = useState(false)
  const [syncKey, setSyncKey] = useState('')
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

  function beep() {
    try {
      const audio = audioRef.current
      if (!audio || audio.state !== 'running') return
      const tone = audio.createOscillator()
      const volume = audio.createGain()
      tone.frequency.value = 1040
      volume.gain.setValueAtTime(0.13, audio.currentTime)
      volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.11)
      tone.connect(volume).connect(audio.destination)
      tone.onended = () => { tone.disconnect(); volume.disconnect() }
      tone.start()
      tone.stop(audio.currentTime + 0.12)
    } catch { /* Do not discard a successful scan if sound fails. */ }
  }

  function saveRows(next: ScanRow[]) {
    localStorage.setItem(queueKey, JSON.stringify(next))
    rowsRef.current = next
    setRows(next)
  }

  async function syncRows() {
    if (syncBusy.current || !apiBase || !syncKey.trim()) return
    const batch = rowsRef.current.filter(row => !row.synced).slice(0, 100)
    if (!batch.length) return
    syncBusy.current = true
    setSyncing(true)
    setSyncStatus('Sending to Google Sheets...')
    try {
      const response = await fetch(`${apiBase}/api/loading-sync`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${syncKey.trim()}` },
        body: JSON.stringify({ rows: batch }), signal: AbortSignal.timeout(60000),
      })
      if (response.status === 401) throw new Error('Invalid sync key')
      if (!response.ok) throw new Error(`Sync failed (${response.status})`)
      const data: { acceptedIds?: unknown } = await response.json()
      if (!Array.isArray(data.acceptedIds)) throw new Error('No confirmation from API')
      const confirmed = new Set(batch.filter(row => (data.acceptedIds as unknown[]).includes(row.id)).map(row => row.id))
      if (!confirmed.size) throw new Error('No rows confirmed')
      const next = rowsRef.current.map(row => confirmed.has(row.id) ? { ...row, synced: true } : row)
      saveRows(next)
      setSyncStatus(`Synced ${confirmed.size}; pending ${next.filter(row => !row.synced).length}`)
    } catch (error) {
      setSyncStatus(`${error instanceof Error ? error.message : 'Sync failed'}. Pending rows kept; retry Sync.`)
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
        video: { facingMode: { exact: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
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
    setPhase('reading')
    setStatus('กำลังอ่านบาร์โค้ดจากภาพในกรอบ')
    let timer: number | undefined
    const scanProgress: { stage: 'image' | 'barcode' | 'ocr' } = { stage: file ? 'image' : 'barcode' }
    const timedOut = new Error('scan-timeout')
    const wrongShape = new Error('sticker-aspect-ratio')
    try {
      const run = async () => {
        const image = file ? await photoCanvas(file) : video && guide ? cropLabel(video, guide) : null
        if (id !== epoch.current || !image) return null
        const ratio = image.width / image.height
        if (ratio < 2.6 || ratio > 3.35) throw wrongShape
        scanProgress.stage = 'barcode'
        let stickerNo = ''
        try {
          const { BrowserMultiFormatOneDReader } = await import('@zxing/browser')
          if (id !== epoch.current) return null
          const reader = new BrowserMultiFormatOneDReader()
          // Keep the original crop first; try a wider band on the same sticker only.
          const bands = [[0.035, 0.69, 0.55, 0.965], [0.035, 0.73, 0.585, 0.93]] as const
          for (const band of bands) {
            try {
              stickerNo = reader.decodeFromCanvas(stickerRegion(image, band, 0)).getText().trim()
              if (stickerNo) break
            } catch {
              // A long barcode can reach the right edge of the first crop.
            }
          }
          if (!stickerNo && !file) throw new Error('empty-barcode')
        } catch (error) {
          if (!file) throw error
          // A photo can be used to test OCR even when no barcode is visible.
        }
        if (id !== epoch.current) return null
        scanProgress.stage = 'ocr'
        setResult({ stickerNo, dealerCode: '' })
        setStatus('กำลังอ่านรหัสร้าน ครั้งแรกอาจต้องโหลดโมเดล OCR')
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
        const { data: { text } } = await worker.recognize(stickerRegion(image, [0.55, 0.39, 0.78, 0.565], 348))
        if (id !== epoch.current) return null
        const { data: { text: partText } } = await worker.recognize(stickerRegion(image, [0.052, 0.389, 0.405, 0.556], 460))
        const part = partText.normalize('NFKC').toUpperCase().replace(/[ \t]/g, '').replace(/[\u2010-\u2015]/g, '-').trim()
        const codes = dealerCodes(text)
        return {
          stickerNo,
          dealerCode: codes.length === 1 ? codes[0] : '',
          partNo: /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(part) ? part : '',
          ocrText: `Dealer: ${text.trim()}\nPart: ${partText.trim()}`.slice(0, 500),
        }
      }
      const reading = await Promise.race([run(), new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(timedOut), 45000)
      })])
      if (id !== epoch.current || !reading) return
      setResult(reading)
      if (!reading.stickerNo || !reading.dealerCode || !reading.partNo) {
        setStatus('Incomplete: check Sticker No., Dealer Code and Part No. and scan again.')
        return
      }
      if (rowsRef.current.some(row => row.stickerNo === reading.stickerNo)) {
        setStatus('Duplicate Sticker No. No new row added.')
        return
      }
      const row: ScanRow = { id: crypto.randomUUID(), stickerNo: reading.stickerNo, dealerCode: reading.dealerCode,
        partNo: reading.partNo, scannedAt: new Date().toISOString(), synced: false }
      try {
        saveRows([...rowsRef.current, row])
      } catch {
        setStatus('Cannot save to this device. No row added.')
        return
      }
      setStatus('Scan successful. Ready for the next sticker.')
      beep()
    } catch (error) {
      if (id !== epoch.current) return
      if (scanProgress.stage === 'ocr' || error === timedOut) {
        releaseWorker(workerRef.current)
        workerRef.current = null
      }
      if (error === wrongShape) {
        setStatus('ครอปให้เหลือสติ๊กเกอร์แนวนอนใบเดียว แล้วเลือกรูปใหม่')
        return
      }
      setStatus(error === timedOut
        ? 'อ่านข้อมูลนานเกินไป ตรวจอินเทอร์เน็ตแล้วลองสแกนใหม่'
        : scanProgress.stage === 'image'
          ? 'เปิดรูปไม่ได้ ลองเลือก JPG, PNG หรือ WebP'
          : scanProgress.stage === 'barcode'
          ? 'อ่านบาร์โค้ดไม่ได้ ให้เห็นเส้นบาร์โค้ดครบและไม่ติดฉลากข้าง ๆ แล้วลองใหม่'
          : 'OCR ยังไม่พร้อม ตรวจอินเทอร์เน็ตแล้วลองสแกนใหม่')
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
      <p>POC: Sticker No. / Dealer Code / Route | 1 sticker per image. Crop to the sticker edges before selecting a photo. Align all four sticker edges with the camera guide.</p>
      <div className="scanex-loading__stage" hidden={phase === 'off' || (phase === 'reading' && !streamRef.current)}>
        <video ref={videoRef} autoPlay muted playsInline aria-label="ภาพจากกล้องหลัง" />
        <div ref={guideRef} className="scanex-loading__guide" style={{ top: '50%', bottom: 'auto', aspectRatio: '3 / 1', transform: 'translateY(-50%)', boxSizing: 'border-box' }} aria-hidden="true" />
      </div>
      <p className="scanex-loading__status" role="status">{status}</p>
      {phase === 'off'
        ? <button type="button" onClick={() => void openCamera()}>เปิดกล้องหลัง</button>
        : <button type="button" disabled={phase !== 'ready'} onClick={() => void scan()}>{phase === 'reading' ? 'กำลังอ่าน…' : result ? 'สแกนใหม่' : 'สแกนฉลาก'}</button>}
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
        disabled={phase === 'opening' || phase === 'reading'}
        onClick={() => photoInputRef.current?.click()}
      >เลือกรูปฉลากจากแกลเลอรี</button>
      {result && <dl className="scanex-loading__result">
        <dt>Sticker No. จาก Barcode</dt><dd>{result.stickerNo || 'ไม่พบบาร์โค้ด'}</dd>
        <dt>Part No.</dt><dd>{result.partNo || '-'}</dd>
        <dt>Dealer Code จาก OCR</dt><dd>{result.dealerCode || 'ยังยืนยันไม่ได้'}</dd>
      </dl>}
      <section aria-label="Scan queue">
        <h2>Scan queue ({rows.length})</h2>
        <p>Pending sync: {pending}</p>
        {apiBase ? <label>Sync key <input type="password" autoComplete="off" value={syncKey} onChange={(event: { currentTarget: HTMLInputElement }) => setSyncKey(event.currentTarget.value)} /></label>
          : <p>Set VITE_SCANEX_API_URL to enable Sync.</p>}
        <button type="button" disabled={!apiBase || !syncKey.trim() || !pending || syncing} onClick={() => void syncRows()}>
          {syncing ? 'Syncing...' : 'Sync'}
        </button>
        <p role="status">{syncStatus}</p>
        <ol style={{ paddingInlineStart: 24, overflowWrap: 'anywhere' }}>
          {rows.map(row => <li key={row.id}>{row.stickerNo} | {row.dealerCode} | {row.partNo} | {row.synced ? 'Synced' : 'Pending'}</li>)}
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
      <p className="scanex-loading__note">ทดสอบอ่านข้อมูลเท่านั้น ไม่บันทึกผลหรือภาพ และยังไม่ตรวจร้านกับแผนเที่ยว</p>
    </main>
  )
}

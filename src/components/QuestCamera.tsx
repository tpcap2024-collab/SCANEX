import { useEffect, useRef, useState } from 'react'
import { captureJpeg, stampTime } from '../questPhoto'
import './LoadingScanner.css'
import './DeliveryScanner.css'
import './ScanexType.css'

// Full-screen in-app camera for quest photos. No gallery picker: the photo must be taken now.
// V26.2: watermark (quest, dealer, date-time, route) shown live and burned into the JPEG; optional count stepper.
type Props = {
  title: string; hint: string; stamp: string[]
  countLabel?: string; countUnit?: string
  onCapture: (image: string, count?: number) => Promise<void> | void; onCancel: () => void
}
export default function QuestCamera({ title, hint, stamp, countLabel, countUnit, onCapture, onCancel }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [status, setStatus] = useState('กำลังเปิดกล้อง…')
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [count, setCount] = useState(countLabel ? 1 : 0)
  const [now, setNow] = useState(() => stampTime())
  // V26.3: preview box takes the real camera ratio, so the screen shows the whole photo that will be saved.
  const [ratio, setRatio] = useState('3 / 4')
  const onCancelRef = useRef(onCancel); onCancelRef.current = onCancel
  useEffect(() => {
    const t = window.setInterval(() => setNow(stampTime()), 1000)
    return () => window.clearInterval(t)
  }, [])
  useEffect(() => {
    let alive = true
    const stop = () => { streamRef.current?.getTracks().forEach(t => t.stop()); streamRef.current = null }
    void (async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { setStatus('ต้องเปิดผ่าน HTTPS'); return }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } })
        if (!alive || !videoRef.current) { stream.getTracks().forEach(t => t.stop()); return }
        streamRef.current = stream
        videoRef.current.srcObject = stream
        try { await videoRef.current.play() } catch { /* autoplay muted */ }
        const v = videoRef.current
        if (alive && v && v.videoWidth && v.videoHeight) setRatio(`${v.videoWidth} / ${v.videoHeight}`)
        if (alive) { setReady(true); setStatus(hint) }
      } catch { if (alive) setStatus('เปิดกล้องไม่สำเร็จ ตรวจสิทธิ์ Camera แล้วลองใหม่') }
    })()
    const onHidden = () => { if (document.hidden) { stop(); onCancelRef.current() } }
    document.addEventListener('visibilitychange', onHidden)
    return () => { alive = false; document.removeEventListener('visibilitychange', onHidden); stop() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const countLine = countLabel ? `${countLabel} ${count} ${countUnit ?? ''}`.trim() : ''
  const lines = [...stamp.slice(0, 1), ...(countLine ? [countLine] : []), ...stamp.slice(1)]
  const allLines = [...lines, now]
  async function shoot() {
    const video = videoRef.current
    if (!video || !ready || busy) return
    if (countLabel && (count < 1 || count > 999)) { setStatus('ระบุจำนวน 1–999'); return }
    const image = captureJpeg(video, [...lines, stampTime()])
    if (!image) { setStatus('ถ่ายรูปไม่สำเร็จ ลองใหม่อีกครั้ง'); return }
    setBusy(true); setStatus('กำลังบันทึกรูป…')
    streamRef.current?.getTracks().forEach(t => t.stop()); streamRef.current = null
    try { await onCapture(image, countLabel ? count : undefined) } finally { setBusy(false) }
  }
  const setSafe = (n: number) => setCount(Math.max(1, Math.min(999, Number.isFinite(n) ? Math.round(n) : 1)))
  return (
    <main className="scanex-loading scanex-load" lang="th">
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" disabled={busy} onClick={onCancel}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
          <h1>{title}</h1>
        </header>
        <div className="scanex-loading__stage sx-qcam__stage" style={{ aspectRatio: ratio, width: `min(100%, calc(64dvh * ${ratio.replace(' / ', ' / ')}))` }}>
          <video ref={videoRef} autoPlay muted playsInline aria-label="กล้องถ่ายรูปเควส"
            onLoadedMetadata={e => { const v = e.currentTarget; if (v.videoWidth && v.videoHeight) setRatio(`${v.videoWidth} / ${v.videoHeight}`) }} />
          <div className="sx-qcam__stamp" aria-hidden="true">{allLines.map((l, i) => <span key={i}>{l}</span>)}</div>
        </div>
        {countLabel && <div className="sx-qcam__count" role="group" aria-label={`จำนวน${countLabel}`}>
          <span>{countLabel}</span>
          <button type="button" aria-label="ลด" disabled={busy || count <= 1} onClick={() => setSafe(count - 1)}>−</button>
          <input type="number" inputMode="numeric" min={1} max={999} value={count} disabled={busy}
            onChange={(e: { currentTarget: HTMLInputElement }) => setSafe(Number(e.currentTarget.value))} />
          <button type="button" aria-label="เพิ่ม" disabled={busy || count >= 999} onClick={() => setSafe(count + 1)}>+</button>
          <span>{countUnit}</span>
        </div>}
        <p className="scanex-load__status" role="status" aria-live="polite">{status}</p>
        <button type="button" className="scanex-quest__shutter" disabled={!ready || busy} onClick={() => void shoot()}>
          <span aria-hidden="true" className="scanex-quest__shutter-dot" />{busy ? 'กำลังบันทึก…' : 'ถ่ายรูป'}
        </button>
      </div>
    </main>
  )
}

import { useEffect, useRef, useState } from 'react'
import { captureJpeg } from '../questPhoto'
import './LoadingScanner.css'
import './DeliveryScanner.css'

// Full-screen in-app camera for quest photos. No gallery picker: the photo must be taken now.
export default function QuestCamera({ title, hint, onCapture, onCancel }: { title: string; hint: string; onCapture: (image: string) => Promise<void> | void; onCancel: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [status, setStatus] = useState('กำลังเปิดกล้อง…')
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const onCancelRef = useRef(onCancel); onCancelRef.current = onCancel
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
        if (alive) { setReady(true); setStatus(hint) }
      } catch { if (alive) setStatus('เปิดกล้องไม่สำเร็จ ตรวจสิทธิ์ Camera แล้วลองใหม่') }
    })()
    const onHidden = () => { if (document.hidden) { stop(); onCancelRef.current() } }
    document.addEventListener('visibilitychange', onHidden)
    return () => { alive = false; document.removeEventListener('visibilitychange', onHidden); stop() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  async function shoot() {
    const video = videoRef.current
    if (!video || !ready || busy) return
    const image = captureJpeg(video)
    if (!image) { setStatus('ถ่ายรูปไม่สำเร็จ ลองใหม่อีกครั้ง'); return }
    setBusy(true); setStatus('กำลังบันทึกรูป…')
    streamRef.current?.getTracks().forEach(t => t.stop()); streamRef.current = null
    try { await onCapture(image) } finally { setBusy(false) }
  }
  return (
    <main className="scanex-loading scanex-load" lang="th">
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" disabled={busy} onClick={onCancel}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
          <h1>{title}</h1>
        </header>
        <div className="scanex-loading__stage">
          <video ref={videoRef} autoPlay muted playsInline aria-label="กล้องถ่ายรูปเควส" />
        </div>
        <p className="scanex-load__status" role="status" aria-live="polite">{status}</p>
        <button type="button" className="scanex-quest__shutter" disabled={!ready || busy} onClick={() => void shoot()}>
          <span aria-hidden="true" className="scanex-quest__shutter-dot" />{busy ? 'กำลังบันทึก…' : 'ถ่ายรูป'}
        </button>
      </div>
    </main>
  )
}

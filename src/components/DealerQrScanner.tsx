import { useEffect, useRef, useState } from 'react'
import { parseDcQr, parseDealerQr } from '../delivery'
import { playSound } from '../sound'
import './LoadingScanner.css'
// Same camera / QR reader as RouteScanner (BarcodeDetector, ZXing fallback), but accepts only
// "SCANEX-DEALER:<code>" of a dealer that has parts in this trip.
type QrDetector = { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> }
type QrDetectorClass = { new (options: { formats: string[] }): QrDetector; getSupportedFormats?: () => Promise<string[]> }
// V28.1: optionally also accepts "SCANEX-DC:<code>" of a DC in allowedDcs (drop at DC). Without allowedDcs it works as before.
export default function DealerQrScanner({ allowed, onFound, onCancel, allowedDcs = [], onFoundDc }: { allowed: string[]; onFound: (dealerCode: string) => void; onCancel: () => void; allowedDcs?: string[]; onFoundDc?: (dcCode: string) => void }) {
  const dcRef = useRef({ allowedDcs, onFoundDc })
  dcRef.current = { allowedDcs, onFoundDc }
  const videoRef = useRef<HTMLVideoElement>(null)
  const onFoundRef = useRef(onFound)
  onFoundRef.current = onFound
  const allowedRef = useRef(allowed)
  allowedRef.current = allowed
  const [status, setStatus] = useState('กำลังเปิดกล้อง…')
  const [flash, setFlash] = useState<'' | 'ok' | 'err'>('')
  useEffect(() => {
    let alive = true
    let stream: MediaStream | null = null
    const stop = () => {
      alive = false
      stream?.getTracks().forEach(track => track.stop())
      stream = null
      if (videoRef.current) videoRef.current.srcObject = null
    }
    const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms))
    const run = async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { setStatus('ต้องเปิดผ่าน HTTPS'); return }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } })
      } catch {
        if (alive) setStatus('เปิดกล้องไม่สำเร็จ ตรวจสิทธิ์ Camera ของเว็บไซต์แล้วลองใหม่')
        return
      }
      const video = videoRef.current
      if (!alive || !video) { stop(); return }
      video.srcObject = stream
      try { await video.play() } catch { /* autoplay muted */ }
      let detector: QrDetector | null = null
      let zxing: { decodeFromCanvas(canvas: HTMLCanvasElement): { getText(): string } } | null = null
      const Native = (window as unknown as { BarcodeDetector?: QrDetectorClass }).BarcodeDetector
      try {
        if (Native && (!Native.getSupportedFormats || (await Native.getSupportedFormats()).includes('qr_code'))) detector = new Native({ formats: ['qr_code'] })
      } catch { detector = null }
      if (!detector) {
        try {
          const { BrowserQRCodeReader } = await import('@zxing/browser')
          zxing = new BrowserQRCodeReader()
        } catch {
          if (alive) setStatus('โหลดตัวอ่าน QR ไม่สำเร็จ ตรวจอินเทอร์เน็ตแล้วลองใหม่')
          return
        }
      }
      if (!alive) return
      setStatus(dcRef.current.onFoundDc && dcRef.current.allowedDcs.length ? 'เล็ง QR ของร้านหรือ DC ให้อยู่ในกล้อง' : 'เล็ง QR ของร้านให้อยู่ในกล้อง')
      let lastBad = '', lastBadAt = 0
      const canvas = document.createElement('canvas')
      while (alive) {
        await sleep(150)
        if (!alive || video.readyState < 2) continue
        let texts: string[] = []
        try {
          if (detector) texts = (await detector.detect(video)).map(code => code.rawValue)
          else if (zxing) {
            const scale = Math.min(1, 960 / video.videoWidth)
            canvas.width = Math.round(video.videoWidth * scale)
            canvas.height = Math.round(video.videoHeight * scale)
            canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height)
            try { texts = [zxing.decodeFromCanvas(canvas).getText()] } catch { texts = [] }
          }
        } catch { texts = [] }
        if (!alive || !texts.length) continue
        const dcCodes = dcRef.current.onFoundDc ? texts.map(parseDcQr).filter(Boolean) : []
        const dcFound = dcCodes.find(code => dcRef.current.allowedDcs.includes(code))
        if (dcFound) {
          setFlash('ok')
          playSound('ok')
          stop()
          dcRef.current.onFoundDc?.(dcFound)
          return
        }
        const codes = texts.map(parseDealerQr).filter(Boolean)
        const found = codes.find(code => allowedRef.current.includes(code))
        if (found) {
          setFlash('ok')
          playSound('ok')
          stop()
          onFoundRef.current(found)
          return
        }
        // Wrong QR (Route, parts label) or a dealer without parts in this trip: refuse, warn every few seconds.
        if (texts[0] !== lastBad || Date.now() - lastBadAt > 2500) {
          lastBad = texts[0]
          lastBadAt = Date.now()
          setStatus(dcCodes.length ? `DC ${dcCodes[0]} ไม่รับของในเที่ยวนี้` : codes.length ? `ร้าน ${codes[0]} ไม่มีอะไหล่ในเที่ยวนี้` : 'QR นี้ไม่ใช่ QR ร้าน')
          setFlash('err')
          window.setTimeout(() => setFlash(''), 700)
          playSound('err')
        }
      }
    }
    void run()
    const onHidden = () => { if (document.hidden) { stop(); onCancel() } }
    document.addEventListener('visibilitychange', onHidden)
    return () => { document.removeEventListener('visibilitychange', onHidden); stop() }
    // Runs once per mount; onCancel only leaves the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const overlay = flash === 'ok' ? 'rgba(22,163,74,.55)' : flash === 'err' ? 'rgba(220,38,38,.55)' : 'transparent'
  return (
    <main className="scanex-loading" lang="th">
      <header style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', width: '100%' }}>
        <button type="button" data-scanex-back="true" aria-label="กลับ" className="scanex-back-icon" onClick={onCancel}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
        <h1 style={{ margin: 0, minWidth: 0 }}>สแกน QR ร้าน</h1>
      </header>
      <div className="scanex-loading__stage">
        <video ref={videoRef} autoPlay muted playsInline aria-label="กล้อง" />
        <div aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '3.5rem', fontWeight: 800, color: '#fff', background: overlay, pointerEvents: 'none' }}>
          {flash === 'err' ? '✕' : flash === 'ok' ? '✓' : ''}</div>
      </div>
      <p className="scanex-loading__status" role="status" aria-live="polite">{status}</p>
    </main>
  )
}

import ScanModeSelector, { type ScanMode } from './ScanModeSelector'
import { apiBase } from '../session'
import { useEffect, useRef, useState } from 'react'
import type { Worker } from 'tesseract.js'
import './LoadingScanner.css'
import './DeliveryScanner.css'
import './ScanexType.css'
import './DealerGroup.css'
import './DeliveryHome.css'
import DealerQrScanner from './DealerQrScanner'
import QuestCamera from './QuestCamera'
import { listPhotos, prunePhotos, putPhoto, questHint, questNeedsCount, questPoints, questTitle, questUnit, uploadPhoto, type QuestKind, type QuestPhoto } from '../questPhoto'
import { contrastVariant, cropLabel, findPhotoLabels, ocrRetryThreshold, stickerRegion } from './LoadingScanner'
import { parsePlasticDealer, plasticDealerBounds, plasticLabelExitFrames } from '../plasticOcr'
import { cameraError, cameraHeight, cameraWidth, createOcrWorker, startLabelExitMonitor, readFrame, releaseWorker, type Reading } from '../ocr'
import { playSound, unlockSounds, type Sound } from '../sound'
import { bangkokDate, thaiDate, thaiTime } from '../trip'
import {
  dcAt, deliveryErrors, distanceM, fetchDelivery, getPosition, gpsErrors, loadQueue, rejectText, saveQueue, sendDelivery,
  type Checkin, type CheckinMethod, type DeliveryInfo, type DeliveryQueue, type DeliveryRow,
} from '../delivery'
// Big QR check-in button (main way to confirm the dealer).
const qrStyle = { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, minHeight: 150, borderRadius: 16 } as const
function QrIcon() {
  return <svg viewBox="0 0 64 64" width="52" height="52" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="8" y="8" width="18" height="18" rx="2" /><rect x="38" y="8" width="18" height="18" rx="2" /><rect x="8" y="38" width="18" height="18" rx="2" />
    <path d="M14 14h6v6h-6zM44 14h6v6h-6zM14 44h6v6h-6zM38 38h6v6M50 38v6M38 50h6M50 50h6v6" />
  </svg>
}
function LocationIcon() {
  return <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z" />
    <circle cx="12" cy="10" r="2.5" />
  </svg>
}
function CameraIcon() {
  return <svg viewBox="0 0 64 64" width="52" height="52" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 22a4 4 0 0 1 4-4h8l4-6h16l4 6h8a4 4 0 0 1 4 4v26a4 4 0 0 1-4 4H12a4 4 0 0 1-4-4z" /><circle cx="32" cy="34" r="10" />
  </svg>
}
// Finished screens: big green check + one word.
const doneText = { color: '#4ade80', fontSize: 'clamp(2rem, 10vw, 3rem)', lineHeight: 1.2 } as const
function DoneMark() {
  return <span aria-hidden="true" style={{ display: 'grid', placeItems: 'center', width: 'min(52vw, 220px)', aspectRatio: '1', borderRadius: '50%', background: 'rgba(34, 197, 94, .16)', border: '6px solid #22c55e', color: '#22c55e', fontSize: 'min(34vw, 140px)', fontWeight: 900, lineHeight: 1 }}>✓</span>
}
type Mode = 'home' | 'qr' | 'scan'
// V28.1: at a DC, dealerCode is '' and dcCode + dealers (the DC group) are set.
type Here = { dealerCode: string; checkinId: string; method: CheckinMethod; at: string; dcCode?: string; dcName?: string; dealers?: string[] }
type Flash = '' | Sound
// Same label still in view within this time is not counted again (same as the loading page).
const sameLabelHoldMs = 100
const methodText: Record<CheckinMethod, string> = { QR: 'QR', GPS: 'GPS', GPS_OUT: 'GPS นอกรัศมี' }
function keyOf(dealerCode: string, partNo: string) { return `${dealerCode}|${partNo}` }
function oneDifferent(a: string, b: string) {
  if (a.length !== b.length) return false
  let differences = 0
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++differences > 1) return false
  return differences === 1
}
function addDays(day: string, days: number) {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
const backButtonStyle = { minHeight: 44, minWidth: 64, paddingInline: 14, borderRadius: 10, border: '1px solid #bae6fd', background: '#e0f2fe', color: '#0f172a', fontWeight: 800, flexShrink: 0 } as const
// Bound the wait without attaching a late worker to an expired camera session.
function loadScannerWorker<T>(create: () => Promise<T>, release: (worker: T) => void, timeoutMs = 25000): Promise<T> {
  return new Promise((resolve, reject) => {
    let timedOut = false
    const timer = globalThis.setTimeout(() => {
      timedOut = true
      reject(new Error('ocr-startup-timeout'))
    }, timeoutMs)
    void Promise.resolve().then(create).then(worker => {
      globalThis.clearTimeout(timer)
      if (timedOut) release(worker)
      else resolve(worker)
    }, error => {
      globalThis.clearTimeout(timer)
      reject(error)
    })
  })
}

export default function DeliveryScanner({ route, token, onBack, onSessionExpired }: { route: string; token: string; onBack: () => void; onSessionExpired: () => void }) {
  const today = bangkokDate()
  const minDate = addDays(today, -2)
  const [date, setDate] = useState(today)
  const [info, setInfo] = useState<DeliveryInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [showDate, setShowDate] = useState(false)
  const [queue, setQueue] = useState<DeliveryQueue>(loadQueue)
  const [mode, setMode] = useState<Mode>('home')
  const [here, setHere] = useState<Here | null>(null)
  const [gpsBusy, setGpsBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [syncMsg, setSyncMsg] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [status, setStatus] = useState('')
  const correctionBusy = useRef(false)
  const [correcting, setCorrecting] = useState(false)
  const [finishing,setFinishing]=useState(false)
  const finishBusy=useRef(false)
  const [similar, setSimilar] = useState<{ scanned: string; candidates: string[] } | null>(null)
  const [flash, setFlash] = useState<Flash>('')
  const [torchAvailable, setTorchAvailable] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  // Shop confirmation: 'saving' while sending, 'done' when the sheet has every piece of this dealer.
  const [shopConfirm, setShopConfirm] = useState<'' | 'saving' | 'done'>('')
  // V26.0 quest: arrival photo of the dealer entrance.
  const [questKind, setQuestKind] = useState<QuestKind | null>(null)
  const [questPhotos, setQuestPhotos] = useState<QuestPhoto[]>([])
  // V26.2: photo being uploaded right now (for the upload status chip).
  const [uploadingId, setUploadingId] = useState('')
  // V26.1: quest pop-up ('open' card / 'mini' badge) and reward toast.
  const [questPop, setQuestPop] = useState<'' | 'open' | 'mini'>('')
  const [questToast, setQuestToast] = useState<{ id: number; points: number; text: string } | null>(null)
  useEffect(() => {
    if (questPop !== 'open') return
    const t = window.setTimeout(() => setQuestPop(p => p === 'open' ? 'mini' : p), 6000)
    return () => window.clearTimeout(t)
  }, [questPop])
  useEffect(() => {
    if (!questToast) return
    const t = window.setTimeout(() => setQuestToast(c => c?.id === questToast.id ? null : c), questToast.points > 0 ? 1800 : 2600)
    return () => window.clearTimeout(t)
  }, [questToast])
  function toast(points: number, text: string) { setQuestToast({ id: Date.now(), points, text }) }
  const questBusy = useRef(false)
  // V26.2: keep retrying waiting photos every 20 s and as soon as the phone is back online.
  const hasPendingPhoto = questPhotos.some(p => p.status === 'pending')
  useEffect(() => {
    if (!hasPendingPhoto) return
    const retry = () => { if (navigator.onLine) void syncQuest() }
    const t = window.setInterval(retry, 20000)
    window.addEventListener('online', retry)
    return () => { window.clearInterval(t); window.removeEventListener('online', retry) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasPendingPhoto, date])
  // Refs read by the scan loop and the background sync.
  const infoRef = useRef(info); infoRef.current = info
  const queueRef = useRef(queue)
  const hereRef = useRef(here); hereRef.current = here
  const dateRef = useRef(date); dateRef.current = date
  const videoRef = useRef<HTMLVideoElement>(null)
  const guideRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const loopId = useRef(0)
  const resetEpoch = useRef(0)
  const [scanMode, setScanMode] = useState<ScanMode>('parts')
  const scanModeRef = useRef<ScanMode>('parts')
  const modeEpoch = useRef(0)
  function selectScanMode(next: ScanMode) {
    if (scanModeRef.current === next) return
    scanModeRef.current = next
    modeEpoch.current++
    setScanMode(next)
    setFlash('')
    setStatus('')
  }
  const focusBusy = useRef(false)
  const [refocusing, setRefocusing] = useState(false)
  const syncBusy = useRef(false)
  const syncAgain = useRef(false)
  const aliveRef = useRef(true)
  function writeQueue(next: DeliveryQueue) {
    queueRef.current = next
    setQueue(next)
    try { saveQueue(next) } catch { setSyncMsg('บันทึกในเครื่องไม่ได้ (หน่วยความจำเต็ม?)') }
  }
  const inTrip = (x: { route: string; date: string }) => x.route === route && x.date === date
  // Delivered = sheet + this phone's unsent rows (not refused).
  function counts(src: DeliveryInfo | null, q: DeliveryQueue, day: string) {
    const loaded = new Map<string, number>(), done = new Map<string, number>()
    for (const c of src?.loaded ?? []) loaded.set(keyOf(c.dealerCode, c.partNo), c.count)
    for (const c of src?.delivered ?? []) done.set(keyOf(c.dealerCode, c.partNo), c.count)
    for (const r of q.rows) if (r.route === route && r.date === day && !r.synced && !r.rejected && !r.originalPartNo) done.set(keyOf(r.dealerCode, r.partNo), (done.get(keyOf(r.dealerCode, r.partNo)) ?? 0) + 1)
    return { loaded, done }
  }
  // ---- Load trip ----
  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    void fetchDelivery(token, route, date).then(result => {
      if (!alive) return
      setLoading(false)
      if (result.status === 401) { onSessionExpired(); return }
      if (result.info) setInfo(result.info)
      else { setInfo(null); setError(deliveryErrors[result.error] ?? 'โหลดข้อมูลเที่ยวไม่สำเร็จ') }
      // Something from an earlier visit still waiting: send it now.
      if (result.info) void syncNow().then(() => syncQuest())
    })
    void loadQuest()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, reload])
  useEffect(() => {
    aliveRef.current = true
    // Drop sent items older than the oldest allowed trip date.
    const q = queueRef.current
    const keep = { checkins: q.checkins.filter(c => !c.synced || c.date >= minDate), rows: q.rows.filter(r => (!r.synced && !r.rejected) || r.date >= minDate) }
    if (keep.checkins.length !== q.checkins.length || keep.rows.length !== q.rows.length) writeQueue(keep)
    void prunePhotos(minDate).catch(() => undefined)
    const onHidden = () => { if (document.hidden) stopCamera() }
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      aliveRef.current = false
      document.removeEventListener('visibilitychange', onHidden)
      stopCamera()
      releaseWorker(workerRef.current)
      workerRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // ---- Send check-ins and deliveries of this trip ----
  async function syncNow() {
    if (syncBusy.current) { syncAgain.current = true; return }
    syncBusy.current = true
    setSyncing(true)
    try {
      for (let round = 0; round < 20; round++) {
        syncAgain.current = false
        const day = dateRef.current
        const q = queueRef.current
        const checkins = q.checkins.filter(c => !c.synced && c.route === route && c.date === day).slice(0, 50)
        const rows = q.rows.filter(r => !r.synced && !r.rejected && r.route === route && r.date === day).slice(0, 100)
        if (!checkins.length && !rows.length) break
        const res = await sendDelivery(token, route, day, checkins, rows)
        if (!aliveRef.current) return
        if (res.status === 401) { onSessionExpired(); return }
        if (!res.info) {
          setSyncMsg(`ส่งข้อมูลไม่สำเร็จ ข้อมูลยังอยู่ในเครื่อง${res.status === 0 ? ' (ไม่มีอินเทอร์เน็ต)' : ''}`)
          break
        }
        const okRows = new Set(res.acceptedIds), okCheckins = new Set(res.checkinIds)
        const refused = new Map(res.rejected.map(r => [r.id, r.reason]))
        const now = queueRef.current
        writeQueue({
          checkins: now.checkins.map(c => okCheckins.has(c.id) ? { ...c, synced: true } : c),
          rows: now.rows.map(r => okRows.has(r.id) ? { ...r, synced: true } : refused.has(r.id) ? { ...r, rejected: refused.get(r.id) } : r),
        })
        if (dateRef.current === day) { const next = res.info; setInfo(prev => ({ ...next, dcs: next.dcs.length ? next.dcs : prev?.dcs ?? [] })) } // V28.1: sync replies carry no DC list
        if (refused.size) {
          playSound('err')
          setSyncMsg(`ระบบไม่รับ ${refused.size} รายการ: ${rejectText[[...refused.values()][0]] ?? 'ระบบไม่รับ'}`)
        } else setSyncMsg('')
        if (!okRows.size && !okCheckins.size && !refused.size) { setSyncMsg('ระบบไม่ยืนยันรายการ ลองใหม่อีกครั้ง'); break }
      }
    } finally {
      syncBusy.current = false
      if (aliveRef.current) setSyncing(false)
    }
    if (syncAgain.current && aliveRef.current) void syncNow()
  }
  // ---- Check-in ----
  function addCheckin(c: Checkin) {
    const q = queueRef.current
    writeQueue({ ...q, checkins: [...q.checkins, c] })
  }
  function enterDealer(dealerCode: string, method: CheckinMethod, checkinId: string) {
    setHere({ dealerCode, checkinId, method, at: new Date().toISOString() })
    setNotice('')
    setStatus('')
    setMode('scan')
    const shot = questPhotos.some(p => p.dealerCode === dealerCode && p.date === dateRef.current && p.quest === 'arrival' && p.status !== 'refused')
    setQuestPop(shot ? 'mini' : 'open')
    if (!shot) { try { navigator.vibrate?.(60) } catch { /* not supported */ } }
  }
  // V28.1: drop at DC. Pieces of every dealer in the DC group can be scanned here.
  function enterDc(dcCode: string, method: CheckinMethod, checkinId: string) {
    const dc = infoRef.current?.dcs.find(x => x.dcCode === dcCode)
    setHere({ dealerCode: '', dcCode, dcName: dc?.name ?? '', dealers: dc?.dealers ?? [], checkinId, method, at: new Date().toISOString() })
    setNotice('')
    setStatus('')
    setMode('scan')
    // V28.3: one arrival quest for the DC itself (not for each dealer dropped here).
    const shot = questPhotos.some(p => p.dealerCode === dcCode && p.date === dateRef.current && p.quest === 'arrival' && p.status !== 'refused')
    setQuestPop(shot ? 'mini' : 'open')
    if (!shot) { try { navigator.vibrate?.(60) } catch { /* not supported */ } }
  }
  function onQrFoundDc(dcCode: string) {
    const id = crypto.randomUUID()
    const base: Checkin = { id, route, date, dealerCode: '', dcCode, method: 'QR', checkedAt: new Date().toISOString(), synced: false }
    enterDc(dcCode, 'QR', id)
    void getPosition(10000).then(pos => {
      addCheckin(pos.ok ? { ...base, lat: pos.lat, lng: pos.lng, accuracy: Math.round(pos.accuracy) } : base)
      void syncNow()
    })
  }
  // QR is the main check-in. GPS is recorded at the same time (not blocking) to measure accuracy.
  function onQrFound(dealerCode: string) {
    const id = crypto.randomUUID()
    const base: Checkin = { id, route, date, dealerCode, method: 'QR', checkedAt: new Date().toISOString(), synced: false }
    enterDealer(dealerCode, 'QR', id)
    void getPosition(10000).then(pos => {
      addCheckin(pos.ok ? { ...base, lat: pos.lat, lng: pos.lng, accuracy: Math.round(pos.accuracy) } : base)
      void syncNow()
    })
  }
  // Backup: phone GPS must be inside radius_m of a dealer in this trip (DEALER_MASTER).
  async function checkinByGps() {
    if (gpsBusy || !info) return
    unlockSounds()
    const withCoords = info.dealers.filter(d => d.lat !== null && d.lng !== null)
    const dcCoords = info.dcs.filter(d => d.lat !== null && d.lng !== null)
    if (!withCoords.length && !dcCoords.length) { setNotice('ร้านในเที่ยวนี้ยังไม่มีพิกัด ให้ใช้ QR ร้าน'); playSound('err'); return }
    setGpsBusy(true)
    setNotice('กำลังหาตำแหน่ง GPS…')
    const pos = await getPosition(15000)
    setGpsBusy(false)
    if (!aliveRef.current) return
    if (!pos.ok) { setNotice(gpsErrors[pos.error]); playSound('err'); return }
    const near = withCoords.map(d => ({ d, m: distanceM(pos.lat, pos.lng, d.lat as number, d.lng as number) })).sort((a, b) => a.m - b.m)[0]
    const accuracy = Math.round(pos.accuracy)
    const id = crypto.randomUUID()
    // V28.1: inside a DC geofence (and not closer inside a dealer's) = drop at DC.
    const dcHit = dcAt(dcCoords, pos.lat, pos.lng)
    if (dcHit && !(near && near.m <= near.d.radius && near.m < dcHit.distance)) {
      addCheckin({ id, route, date, dealerCode: '', dcCode: dcHit.dc.dcCode, method: 'GPS', checkedAt: new Date().toISOString(), lat: pos.lat, lng: pos.lng, accuracy, synced: false })
      void syncNow()
      playSound('ok')
      enterDc(dcHit.dc.dcCode, 'GPS', id)
      return
    }
    if (!near) { setNotice('ไม่อยู่ในพิกัด DC ที่กำหนด'); playSound('err'); return }
    const inside = near.m <= near.d.radius
    addCheckin({ id, route, date, dealerCode: near.d.dealerCode, method: inside ? 'GPS' : 'GPS_OUT', checkedAt: new Date().toISOString(), lat: pos.lat, lng: pos.lng, accuracy, synced: false })
    void syncNow()
    if (!inside) {
      playSound('err')
      setNotice('ไม่อยู่ในพิกัดที่กำหนด')
      return
    }
    playSound('ok')
    enterDealer(near.d.dealerCode, 'GPS', id)
  }
  // ---- Camera + OCR ----
  function signal(kind: Sound) {
    setFlash(kind)
    window.setTimeout(() => setFlash(''), 700)
    playSound(kind)
  }
  function stopCamera() {
    loopId.current += 1
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setScanning(false)
    setTorchAvailable(false)
    setTorchOn(false)
  }
  // One confirmed reading: must be this dealer, loaded on the truck, and not yet fully delivered.
  function handleReading(reading: Reading) {
    const h = hereRef.current
    if (!h) return
    const day = dateRef.current
    // V28.1: at a DC any dealer of this trip is accepted; outside the DC group it is recorded with a warning.
    const atDc = Boolean(h.dcCode)
    const outsideGroup = atDc && !(h.dealers ?? []).includes(reading.dealerCode)
    if (!atDc && reading.dealerCode !== h.dealerCode) {
      signal('err')
      setStatus(`✕ ของร้าน ${reading.dealerCode} ไม่ใช่ร้านนี้ (${h.dealerCode})`)
      return
    }
    const key = keyOf(reading.dealerCode, reading.partNo)
    const { loaded, done } = counts(infoRef.current, queueRef.current, day)
    const need = loaded.get(key) ?? 0, have = done.get(key) ?? 0
    if (!need) {
      const candidates = [...loaded].flatMap(([k, count]) => {
        const [dealer, part] = k.split('|')
        return dealer === reading.dealerCode && count > (done.get(k) ?? 0) && oneDifferent(part, reading.partNo) ? [part] : []
      }).sort()
      signal('err')
      // OCR correction needs a dealer check-in; at a DC only report it.
      if (candidates.length && !atDc) {
        stopCamera()
        setSimilar({ scanned: reading.partNo, candidates })
        setStatus('พบรายการใกล้เคียง กรุณาตรวจสอบฉลาก')
      } else setStatus(candidates.length ? `✕ ${reading.partNo} ไม่ตรงรายการ ใกล้เคียง ${candidates.join(', ')} ตรวจฉลาก` : `✕ ${reading.partNo} ไม่มีในรายการขึ้นรถ${atDc ? ` ของร้าน ${reading.dealerCode}` : 'ของร้านนี้'}`)
      return
    }
    if (have >= need) { signal('dup'); setStatus(`ส่งครบแล้ว ${reading.partNo} (${have}/${need})`); return }
    const row: DeliveryRow = { id: crypto.randomUUID(), route, date: day, dealerCode: reading.dealerCode, partNo: reading.partNo, deliveredAt: new Date().toISOString(), checkinId: h.checkinId, synced: false }
    const q = queueRef.current
    writeQueue({ ...q, rows: [...q.rows, row] })
    if (outsideGroup) {
      signal('dup')
      setStatus(`⚠ ${reading.dealerCode} ไม่อยู่ในกลุ่ม ${h.dcCode} · บันทึกแล้ว ${reading.partNo} (${have + 1}/${need})`)
    } else {
      signal('ok')
      setStatus(`✓ ส่งแล้ว${atDc ? ` ${reading.dealerCode}` : ''} ${reading.partNo} (${have + 1}/${need})`)
    }
    void syncNow()
  }
  // Same flow as the loading page: two frames must agree, and a label must leave the view before it counts again.
  async function runLoop(id: number) {
    const active = () => id === loopId.current
    const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms))
    let armed = true, emptyFrames = 0, lastKey = '', lastSeenAt = 0, pendingKey = ''
    // V26.1 plastic crates: same reading as the loading page (V24.3).
    let plasticArmed = true, plasticLast = '', plasticPrevious = '', plasticEmpty = 0, plasticPass = 0, plasticFrameTime = -1, plasticReset = resetEpoch.current, plasticWrong = ''
    let starting = false
    let startupError = ''
    if (scanModeRef.current === 'parts') setStatus('เล็งฉลากให้อยู่ในกรอบ')
    let exitGeneration = 0
    let appliedMode = modeEpoch.current
    let appliedReset = resetEpoch.current
    const monitorVideo = videoRef.current, monitorGuide = guideRef.current
    const stopExitMonitor = monitorVideo && monitorGuide
      ? startLabelExitMonitor(monitorVideo, monitorGuide, active, () => scanModeRef.current === 'parts' && appliedMode === modeEpoch.current && !armed && !focusBusy.current && appliedReset === resetEpoch.current, () => {
          armed = true; emptyFrames = 0; pendingKey = ''; exitGeneration++
        }) : () => undefined
    try {
    while (active()) {
      await sleep(50)
      const video = videoRef.current, guide = guideRef.current
      if (!active() || !video || !guide || video.readyState < 2) continue
        if (appliedMode !== modeEpoch.current) {
          appliedMode = modeEpoch.current
          pendingKey = ''; emptyFrames = 0
          // Mode changes must not unlock the last accepted parts label.
        }
        if (focusBusy.current) continue
        if (startupError) {
          setStatus(startupError)
          stopCamera()
          return
        }
        const worker = workerRef.current
        if (!worker) {
          if (!starting) {
            starting = true
            setStatus('กำลังโหลดตัวอ่าน…')
            void loadScannerWorker(createOcrWorker, releaseWorker).then((next: Worker) => {
              if (!active()) { releaseWorker(next); return }
              workerRef.current = next
              setStatus(scanModeRef.current === 'parts' ? 'เล็งฉลากให้อยู่ในกรอบ' : 'เล็งฉลากลังให้อยู่ในกรอบ')
            }, (error: unknown) => {
              if (!active()) return
              console.warn('[SCANEX] OCR startup failed', error)
              startupError = error instanceof Error && error.message === 'ocr-startup-timeout'
                ? 'โหลดตัวอ่านเกิน 25 วินาที ตรวจเน็ตแล้วกดเริ่มสแกนใหม่'
                : 'โหลดตัวอ่านไม่สำเร็จ ตรวจเน็ตแล้วกดเริ่มสแกนใหม่'
            })
          }
          continue
        }
        if (scanModeRef.current === 'plastic') {
          if (plasticReset !== resetEpoch.current) { plasticReset = resetEpoch.current; plasticArmed = true; plasticPrevious = ''; plasticEmpty = 0; plasticPass = 0 }
          const mode = modeEpoch.current, reset = resetEpoch.current
          const currentPlastic = () => active() && scanModeRef.current === 'plastic' && modeEpoch.current === mode && resetEpoch.current === reset
          if (video.currentTime === plasticFrameTime) continue
          plasticFrameTime = video.currentTime
          try {
            const labels = findPhotoLabels(cropLabel(video, guide))
            plasticEmpty = plasticLabelExitFrames(plasticEmpty, labels.length > 0)
            if (!labels.length) {
              plasticPrevious = ''; plasticPass = 0
              if (plasticEmpty >= 3) { plasticArmed = true; plasticWrong = '' }
              setStatus(plasticArmed ? 'เล็งฉลากลังให้อยู่ในกรอบ' : 'เลื่อนไปลังถัดไป')
              continue
            }
            const choices = labels.length * plasticDealerBounds.length
            const index = plasticPass % (choices * 2)
            const slot = index % choices
            const raw = stickerRegion(labels[slot % labels.length], plasticDealerBounds[Math.floor(slot / labels.length)], 348)
            const image = index >= choices ? contrastVariant(raw) ?? raw : raw
            if (plasticArmed) setStatus('กำลังอ่าน…')
            const { data } = await worker.recognize(image)
            if (!currentPlastic()) continue
            const code = parsePlasticDealer(data.text)
            if (!code || !Number.isFinite(data.confidence) || data.confidence < ocrRetryThreshold) { plasticPrevious = ''; plasticPass = (index + 1) % (choices * 2); continue }
            plasticPass = index
            if (!plasticArmed && code === plasticLast) { plasticPrevious = ''; continue }
            if ((!plasticArmed || data.confidence < 90) && plasticPrevious !== code) { plasticPrevious = code; setStatus('กำลังยืนยัน…'); continue }
            plasticPrevious = ''
            const h = hereRef.current
            if (!h) continue
            if (!h.dcCode && code !== h.dealerCode) {
              if (plasticWrong !== code) { plasticWrong = code; signal('err'); setStatus(`✕ ลังของร้าน ${code} ไม่ใช่ร้านนี้ (${h.dealerCode})`) }
              continue
            }
            const day = dateRef.current
            const key = keyOf(code, 'PLASTIC-CASE')
            const { loaded: ld, done: dn } = counts(infoRef.current, queueRef.current, day)
            const need = ld.get(key) ?? 0, have = dn.get(key) ?? 0
            plasticArmed = false; plasticLast = code; plasticEmpty = 0; plasticPass = 0
            if (!need) { signal('err'); setStatus('✕ ร้านนี้ไม่มีลังในรายการขึ้นรถ'); continue }
            if (have >= need) { signal('dup'); setStatus(`ลังครบแล้ว (${have}/${need})`); continue }
            const row: DeliveryRow = { id: crypto.randomUUID(), route, date: day, dealerCode: code, partNo: 'PLASTIC-CASE', deliveredAt: new Date().toISOString(), checkinId: h.checkinId, synced: false }
            const q = queueRef.current
            writeQueue({ ...q, rows: [...q.rows, row] })
            if (h.dcCode && !(h.dealers ?? []).includes(code)) { signal('dup'); setStatus(`⚠ ${code} ไม่อยู่ในกลุ่ม ${h.dcCode} · บันทึกลังแล้ว (${have + 1}/${need})`) }
            else { signal('ok'); setStatus(`✓ ส่งลังแล้ว ${code} (${have + 1}/${need}) · เลื่อนไปลังถัดไป`) }
            void syncNow()
          } catch {
            if (currentPlastic()) { plasticPrevious = ''; plasticEmpty = 0; setStatus('เล็งฉลากลังให้อยู่ในกรอบ') }
          }
          continue
        }
        if (appliedReset !== resetEpoch.current) {
          appliedReset = resetEpoch.current
          pendingKey = ''; emptyFrames = 0; exitGeneration++
          // Explicit operator request: re-arm once, then resume normal duplicate lock.
          armed = true; lastSeenAt = 0
        }
        const capturedReset = resetEpoch.current
        const capturedGeneration = exitGeneration
        const capturedMode = modeEpoch.current
        const currentRead = () => active() && capturedReset === resetEpoch.current && capturedMode === modeEpoch.current
      const frame = await readFrame(worker, video, guide, currentRead, () => {
        const go = armed || Date.now() - lastSeenAt >= 50
        if (go) setStatus('กำลังอ่าน…')
        return go
      })
      if (!active()) return
        if (!currentRead()) continue
        if (!frame) return
      if (capturedGeneration !== exitGeneration || !currentRead()) continue
      if (frame.kind === 'empty') {
        pendingKey = ''
        if (++emptyFrames >= 3) armed = true
        setStatus(armed ? 'เล็งฉลากให้อยู่ในกรอบ' : 'เลื่อนไปฉลากถัดไป')
        continue
      }
      emptyFrames = 0
      if (frame.kind === 'skip') continue
      const { reading, confirmed } = frame
      if (!reading || reading.conflict || !reading.dealerCode || !reading.partNo) { pendingKey = ''; continue }
      if (confirmed) pendingKey = ''
      const key = keyOf(reading.dealerCode, reading.partNo)
      if (!confirmed && (key !== lastKey || armed)) {
        if (pendingKey !== key) { pendingKey = key; setStatus('กำลังยืนยัน…'); continue }
        pendingKey = ''
      }
      if (key === lastKey && (!armed || Date.now() - lastSeenAt < sameLabelHoldMs)) { if (!armed) lastSeenAt = Date.now(); continue }
      armed = false
      lastKey = key
      lastSeenAt = Date.now()
      handleReading(reading)
    }
    } finally { stopExitMonitor() }
  }
  async function confirmCorrection(originalPartNo: string) {
    if (!similar || !here || correctionBusy.current || syncBusy.current || !navigator.onLine) return
    if (!similar.candidates.includes(originalPartNo) || !oneDifferent(originalPartNo,similar.scanned)) return
    correctionBusy.current=true; setCorrecting(true)
    try {
      const q=queueRef.current
      if(q.rows.some(r=>r.route===route && r.date===dateRef.current && !r.synced && !r.rejected)) {setStatus('กรุณาส่งข้อมูลที่ค้างก่อน');return}
      const row: DeliveryRow={id:crypto.randomUUID(),route,date:dateRef.current,dealerCode:here.dealerCode,partNo:similar.scanned,originalPartNo,deliveredAt:new Date().toISOString(),checkinId:here.checkinId,synced:false}
      writeQueue({...q,rows:[...q.rows,row]})
      setStatus('กำลังยืนยันการแก้ไข')
      await syncNow()
      const result=queueRef.current.rows.find(r=>r.id===row.id)
      if(result?.synced){setSimilar(null);signal('ok');setStatus('แก้ไขและส่งแล้ว '+row.partNo)}
      else if(result?.rejected){setSimilar(null);signal('err');setStatus('ไม่อนุญาตให้แก้ไขรายการนี้')}
      else {setSimilar(null);setStatus('รอยืนยันการแก้ไข กรุณาส่งข้อมูลอีกครั้ง')}
    } finally {correctionBusy.current=false;setCorrecting(false)}
  }
  async function startCamera() {
    if (streamRef.current || !here || similar || correctionBusy.current) return
    if(queueRef.current.rows.some(r=>r.route===route && r.date===dateRef.current && r.originalPartNo && !r.synced && !r.rejected)){setStatus('กรุณาส่งข้อมูลที่ค้างก่อน');void syncNow();return}
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { setStatus('ต้องเปิดผ่าน HTTPS'); return }
    unlockSounds()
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
      const track = stream.getVideoTracks()[0]
      const caps = (track?.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { focusMode?: string[]; torch?: boolean }
      if (caps.focusMode?.includes('continuous')) {
        void track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] } as unknown as MediaTrackConstraints).catch(() => undefined)
      }
      setTorchAvailable(Boolean(caps.torch))
      video.srcObject = stream
      setScanning(true)
      await video.play()
      void runLoop(id)
    } catch (err) {
      if (id !== loopId.current) return
      stopCamera()
      setStatus(cameraError(err))
    }
  }
  async function resetAndRefocus() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track || focusBusy.current || correctionBusy.current || finishBusy.current) return
    const id = loopId.current
    focusBusy.current = true; setRefocusing(true)
    resetEpoch.current++
    setFlash(''); setStatus('กำลังโฟกัสใหม่…')
    try {
      const caps = track.getCapabilities?.() as (MediaTrackCapabilities & { focusMode?: string[] }) | undefined
      const modes = caps?.focusMode ?? []
      if (modes.includes('single-shot')) {
        try { await track.applyConstraints({ ...track.getConstraints(), advanced: [{ focusMode: 'single-shot' }] } as unknown as MediaTrackConstraints) } catch { /* device may refuse */ }
        await new Promise(resolve => window.setTimeout(resolve, 250))
      }
      if (id === loopId.current && modes.includes('continuous')) {
        await track.applyConstraints({ ...track.getConstraints(), advanced: [{ focusMode: 'continuous' }] } as unknown as MediaTrackConstraints)
      }
    } catch { /* keep scanning on devices without focus control */ }
    finally {
      focusBusy.current = false; setRefocusing(false)
      if (id === loopId.current) setStatus('เล็งฉลากให้อยู่ในกรอบ')
    }
  }
  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const next = !torchOn
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] } as unknown as MediaTrackConstraints)
      setTorchOn(next)
    } catch { setTorchAvailable(false) }
  }
  // ยืนยันส่งครบร้านนี้: send everything, then check the sheet has every piece of this dealer.
  async function confirmShop() {
    const h = hereRef.current
    if (!h || shopConfirm === 'saving') return
    stopCamera()
    setShopConfirm('saving')
    setSyncMsg('')
    // Wait for a background send already running, then send what is left.
    for (let i = 0; i < 150 && syncBusy.current; i++) await new Promise(resolve => window.setTimeout(resolve, 200))
    await syncNow()
    if (!aliveRef.current) return
    const day = dateRef.current
    const left = queueRef.current.rows.filter(r => r.route === route && r.date === day && r.dealerCode === h.dealerCode && !r.synced && !r.rejected).length
    // Count from the sheet only (not this phone's queue).
    const sheet = counts(infoRef.current, { checkins: [], rows: [] }, day)
    let need = 0, have = 0
    sheet.loaded.forEach((n, k) => { if (k.startsWith(`${h.dealerCode}|`)) { need += n; have += Math.min(n, sheet.done.get(k) ?? 0) } })
    if (left || !need || have < need) {
      setShopConfirm('')
      playSound('err')
      setSyncMsg(left ? `ยังส่งข้อมูลไม่ครบ ${left} รายการ ตรวจอินเทอร์เน็ตแล้วกดยืนยันอีกครั้ง` : `ยังส่งไม่ครบ ${have}/${need} ชิ้น`)
      return
    }
    setShopConfirm('done')
    playSound('ok')
  }
  // ---- V26.0 quest photos ----
  async function loadQuest() {
    try { const list = await listPhotos(route, dateRef.current); if (aliveRef.current) setQuestPhotos(list) } catch { /* IndexedDB unavailable */ }
  }
  // Upload waiting photos of this trip. The check-in must reach the sheet first.
  async function syncQuest() {
    if (questBusy.current) return
    questBusy.current = true
    try {
      const day = dateRef.current
      for (const p of await listPhotos(route, day)) {
        if (p.status !== 'pending' || !aliveRef.current) continue
        if (!queueRef.current.checkins.some(c => c.id === p.checkinId && c.synced)) {
          await syncNow()
          if (!queueRef.current.checkins.some(c => c.id === p.checkinId && c.synced)) {
            if (p.reason !== 'checkin_pending') await putPhoto({ ...p, reason: 'checkin_pending' })
            continue
          }
        }
        setUploadingId(p.id)
        const res = await uploadPhoto(token, p).finally(() => { if (aliveRef.current) setUploadingId('') })
        if (res.status === 401) { onSessionExpired(); return }
        if (res.ok) {
          await putPhoto({ ...p, status: 'sent', points: res.points, image: '' })
          if (res.points > 0) { playSound('ok'); try { navigator.vibrate?.([40, 60, 40]) } catch { /* not supported */ } toast(res.points, 'เควสสำเร็จ!') }
          else toast(0, `ส่งรูป ${p.dealerCode} แล้ว`)
        } else if (res.status === 400 || res.status === 403) {
          await putPhoto({ ...p, status: 'refused', reason: res.error, image: '' })
          toast(0, 'ระบบไม่รับรูปนี้ ถ่ายใหม่ได้')
        } else {
          // Still waiting: remember why, so the screen can say it.
          await putPhoto({ ...p, reason: res.status === 0 ? 'offline' : res.error || 'server' })
          if (res.status === 0) break
        }
      }
    } catch { /* keep pending; retry later */ } finally {
      questBusy.current = false
      await loadQuest()
    }
  }
  function openQuest(kind: QuestKind = 'arrival') {
    if (!hereRef.current) return
    stopCamera()
    if (kind === 'arrival') setQuestPop('mini')
    setQuestKind(kind)
  }
  async function saveQuestPhoto(image: string, count?: number) {
    const h = hereRef.current, kind = questKind
    if (!h || !kind) { setQuestKind(null); return }
    const pos = await getPosition(8000)
    const photo: QuestPhoto = {
      id: crypto.randomUUID(), route, date: dateRef.current, dealerCode: h.dcCode || h.dealerCode, quest: kind, checkinId: h.checkinId,
      takenAt: new Date().toISOString(), ...(pos.ok ? { lat: pos.lat, lng: pos.lng, accuracy: Math.round(pos.accuracy) } : {}),
      ...(questNeedsCount(kind) && count ? { count } : {}),
      image, status: 'pending', points: 0,
    }
    try { await putPhoto(photo) } catch { toast(0, 'บันทึกรูปในเครื่องไม่ได้'); setQuestKind(null); return }
    setQuestKind(null)
    playSound('ok')
    if (kind === 'arrival') setQuestPop('mini')
    toast(0, 'บันทึกรูปแล้ว กำลังอัปโหลด…')
    await loadQuest()
    void syncQuest()
  }
  function leaveDealer() {
    setSimilar(null)
    stopCamera()
    setShopConfirm('')
    setHere(null)
    setMode('home')
    setStatus('')
    setQuestPop('')
    void syncNow().then(() => syncQuest())
  }
  // ---- View ----
  const { loaded, done } = counts(info, queue, date)
  let totalLoaded = 0, totalDone = 0
  loaded.forEach((n, k) => { totalLoaded += n; totalDone += Math.min(n, done.get(k) ?? 0) })
  const dealers = (info?.dealers ?? []).map(d => {
    const parts = [...loaded].filter(([k]) => k.startsWith(`${d.dealerCode}|`)).map(([k, n]) => ({ partNo: k.split('|')[1], need: n, have: Math.min(n, done.get(k) ?? 0) }))
    const need = parts.reduce((s, p) => s + p.need, 0), have = parts.reduce((s, p) => s + p.have, 0)
    return { ...d, parts, need, have }
  })
  const dealersDone = dealers.filter(d => d.need > 0 && d.have >= d.need).length
  const tripRows = queue.rows.filter(inTrip)
  const waiting = tripRows.filter(r => !r.synced && !r.rejected).length + queue.checkins.filter(c => inTrip(c) && !c.synced).length
  const refused = tripRows.filter(r => r.rejected)
  const percent = totalLoaded ? Math.round(totalDone * 100 / totalLoaded) : 0
  const canDeliver = info?.status === 'CONFIRMED' && totalLoaded > 0
  const allDone = Boolean(info?.completed)
  const readyFinish = totalLoaded > 0 && totalDone >= totalLoaded && !allDone
  async function finishDelivery() {
    if(finishBusy.current || correctionBusy.current || !readyFinish) return
    finishBusy.current=true;setFinishing(true);stopCamera()
    try {
      for(let i=0;i<150 && syncBusy.current;i++) await new Promise(resolve=>setTimeout(resolve,200))
      if(syncBusy.current) {setSyncMsg('กรุณารอส่งข้อมูล');return}
      await syncNow()
      if(queueRef.current.rows.some(r=>r.route===route && r.date===date && !r.synced && !r.rejected) || queueRef.current.checkins.some(c=>c.route===route && c.date===date && !c.synced)){setSyncMsg('ยังส่งข้อมูลไม่ครบ');return}
      const res=await fetch(`${apiBase}/api/delivery-finish`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify({route,date}),signal:AbortSignal.timeout(90000)})
      if(res.status===401){onSessionExpired();return}
      const data=await res.json();if(!res.ok || !data.completed){setSyncMsg('ยังยืนยันไม่ได้ กรุณาตรวจสอบรายการ');return}
      setInfo(data);setMode('home');setHere(null);setShopConfirm('');setSyncMsg('');signal('ok')
    }catch{setSyncMsg('ยังยืนยันไม่ได้ กรุณาลองใหม่')}finally{finishBusy.current=false;setFinishing(false)}
  }
  useEffect(()=>{if(mode==='scan' && here && dealers.some(d=>d.dealerCode===here.dealerCode && d.need>0 && d.have>=d.need)) stopCamera()},[mode,here,totalDone,totalLoaded])
  if (mode === 'qr') {
    return <DealerQrScanner allowed={dealers.filter(d => d.need > 0).map(d => d.dealerCode)} onCancel={() => setMode('home')} onFound={onQrFound}
      allowedDcs={(info?.dcs ?? []).map(x => x.dcCode)} onFoundDc={onQrFoundDc} />
  }
  if (questKind && mode === 'scan' && here) {
    const spot = here.dcCode ? `DC ${here.dcCode}` : here.dealerCode
    const dn = here.dcCode ? here.dcName ?? '' : dealers.find(x => x.dealerCode === here.dealerCode)?.name ?? ''
    return <QuestCamera title={`เควส${questTitle[questKind]} ${spot}`} hint={here.dcCode && questKind === 'arrival' ? 'ถ่ายหน้าทางเข้า DC ให้เห็นป้าย DC' : questHint[questKind]}
      stamp={[`SCANEX · ${questTitle[questKind]}`, `${spot}${dn ? ` ${dn}` : ''}`, `Route ${route}`]}
      countLabel={questNeedsCount(questKind) ? 'จำนวน' : undefined} countUnit={questUnit[questKind]}
      onCancel={() => setQuestKind(null)} onCapture={saveQuestPhoto} />
  }
  // V26.2 upload status of one quest photo.
  const reasonText: Record<string, string> = { offline: 'ไม่มีอินเทอร์เน็ต จะส่งให้อัตโนมัติ', checkin_pending: 'รอส่งเช็กอินร้านก่อน', not_confirmed: 'เที่ยวยังไม่ยืนยันขึ้นรถ',
    busy_retry: 'ระบบไม่ว่าง จะลองใหม่', server: 'เซิร์ฟเวอร์ไม่ตอบ จะลองใหม่', not_allowed: 'นอกเวลา/ไม่ตรงร้าน', invalid_photo: 'รูปไม่ถูกต้อง' }
  function photoStatus(p: QuestPhoto) {
    if (p.id === uploadingId) return { cls: 'is-up', text: '⬆️ กำลังอัปโหลด…' }
    if (p.status === 'sent') return { cls: 'is-ok', text: p.points > 0 ? `✓ อัปโหลดแล้ว +${p.points}` : '✓ อัปโหลดแล้ว' }
    if (p.status === 'refused') return { cls: 'is-bad', text: `✕ ระบบไม่รับ${p.reason && reasonText[p.reason] ? ` · ${reasonText[p.reason]}` : ''}` }
    return { cls: 'is-wait', text: `⏳ รออัปโหลด${p.reason ? ` · ${reasonText[p.reason] ?? 'จะลองใหม่'}` : ''}` }
  }
  const latestShot = (dealerCode: string, kind: QuestKind) => questPhotos.filter(p => p.dealerCode === dealerCode && p.quest === kind && p.status !== 'refused').sort((a, b) => b.takenAt.localeCompare(a.takenAt))[0]
  const flashStyle = flash === 'ok' ? { background: 'rgba(22,163,74,.55)', color: '#fff' }
    : flash === 'dup' ? { background: 'rgba(234,138,22,.55)', color: '#fff' }
      : flash === 'err' ? { background: 'rgba(220,38,38,.55)', color: '#fff' }
        : { background: 'rgba(0,0,0,0)', color: 'transparent' }
  // V28.1: drop at DC — one stop for many dealers; counts per dealer of the DC group.
  if (mode === 'scan' && here && here.dcCode) {
    const group = new Set(here.dealers ?? [])
    const inGroup = dealers.filter(x => group.has(x.dealerCode) && x.need > 0)
    const gNeed = inGroup.reduce((n, x) => n + x.need, 0), gHave = inGroup.reduce((n, x) => n + x.have, 0)
    const dcRefused = refused.filter(r => queue.checkins.some(c => c.id === r.checkinId && c.dcCode === here.dcCode))
    return (
      <main className="scanex-loading scanex-load" lang="th">
        <div className="scanex-load__top">
          <header className="scanex-load__bar">
            <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" disabled={finishing} onClick={leaveDealer}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
            <h1>ส่งที่ DC {here.dcCode}</h1>
            <span className="scanex-chip">{methodText[here.method]} · {thaiTime(here.at)}</span>
          </header>
          {here.dcName && <p className="scanex-deliver__name">{here.dcName}</p>}
          {(() => {
            // V28.3: arrival quest of the DC (same pop-up as a dealer).
            const shot = latestShot(here.dcCode ?? '', 'arrival')
            const state = !shot ? 'todo' : shot.status === 'pending' ? 'pending' : shot.points > 0 ? 'won' : 'sent'
            const uploading = shot?.id === uploadingId
            return <>
              {questPop === 'open' && state === 'todo' && !scanning && <div className="sx-quest-pop" role="dialog" aria-label="เควสใหม่">
                <div className="sx-quest-pop__head"><span className="sx-quest-pop__tag">🎯 เควสใหม่!</span><span className="sx-quest-pop__reward">+{questPoints.arrival} แต้ม ⭐</span></div>
                <strong className="sx-quest-pop__title">📍 ถ่ายหน้าทางเข้า DC</strong>
                <small className="sx-quest-pop__hint">ให้เห็นป้าย DC {here.dcCode}</small>
                <div className="sx-quest-pop__actions">
                  <button type="button" className="sx-quest-pop__go" disabled={finishing} onClick={() => openQuest('arrival')}>📷 ถ่ายเลย</button>
                  <button type="button" className="sx-quest-pop__later" onClick={() => setQuestPop('mini')}>ไว้ทีหลัง</button>
                </div>
                <i className="sx-quest-pop__timer" aria-hidden="true" />
              </div>}
              {questPop !== '' && !(questPop === 'open' && state === 'todo') && !scanning && <button type="button" className={`sx-quest-badge is-${state}`} disabled={state !== 'todo'} onClick={() => setQuestPop('open')}>
                {state === 'todo' ? `🎯 เควส +${questPoints.arrival}` : state === 'pending' ? (uploading ? '⬆️ กำลังอัปโหลด…' : '⏳ รออัปโหลด') : '✓ อัปโหลดแล้ว'}
              </button>}
            </>
          })()}
          {questToast && <div className={`sx-quest-toast${questToast.points > 0 ? ' is-win' : ''}`} role="status" aria-live="polite">
            {questToast.points > 0 ? <><span className="sx-quest-toast__stars" aria-hidden="true">✦ ✧ ✦</span><b>⭐ +{questToast.points} แต้ม!</b><small>{questToast.text}</small></> : <small>{questToast.text}</small>}
          </div>}
          <div className="scanex-camera-mode" hidden={!scanning}>
            <div className="scanex-loading__stage scanex-camera-mode__stage">
              <video ref={videoRef} autoPlay muted playsInline aria-label="กล้อง" />
              <div ref={guideRef} className="scanex-loading__guide" style={{ top: '50%', bottom: 'auto', aspectRatio: '2 / 1', transform: 'translateY(-50%)', boxSizing: 'border-box', borderColor: flash === 'ok' ? '#22c55e' : flash === 'dup' ? '#f59e0b' : undefined }} aria-hidden="true" />
              <div aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '3.5rem', fontWeight: 800, transition: 'background .15s', pointerEvents: 'none', ...flashStyle }}>{flash === 'dup' ? '⚠' : flash === 'err' ? '✕' : '✓'}</div>
              {scanning && <div className="scanex-camera-mode__overlay"><ScanModeSelector value={scanMode} onChange={selectScanMode} disabled={finishing || refocusing} /></div>}
            </div>
          </div>
          {(scanning || status) && <p className="scanex-load__status" role="status" aria-live="polite">{status}</p>}
          {scanning
            ? <div className="scanex-load__row" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 3fr) minmax(0, 1fr)', gap: 4 }}>
                <button type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, fontSize: 'clamp(10px, 3vw, 14px)', whiteSpace: 'nowrap', background: '#b91c1c', color: '#fff' }} onClick={stopCamera}>หยุดสแกน</button>
                <button type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, background: '#0284c7', color: '#fff' }} disabled={refocusing || finishing} onClick={() => void resetAndRefocus()}>{refocusing ? 'กำลังโฟกัส…' : 'ตรวจจับ'}</button>
                <button disabled={!torchAvailable} type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, background: '#facc15', color: '#111827', fontSize: 'clamp(10px, 3vw, 14px)', whiteSpace: 'nowrap' }} aria-pressed={torchOn} onClick={() => void toggleTorch()}>{torchOn ? 'ปิดไฟ' : 'เปิดไฟ'}</button>
              </div>
            : <button type="button" onClick={() => void startCamera()} style={qrStyle}>
                <CameraIcon />
                <span style={{ fontSize: '1.2rem' }}>เริ่มสแกน</span>
                <small style={{ margin: 0, color: '#0b3a52', fontWeight: 600 }}>สแกนของทุกร้านที่จะดรอปไว้ที่ DC</small>
              </button>}
        </div>
        <section className="scanex-load__body" aria-label="ร้านในกลุ่ม DC">
          <p style={{ margin: '4px 0', fontWeight: 700 }}>
            <span>กลุ่ม {here.dcCode} {gHave}/{gNeed} ชิ้น</span>
            <span style={{ color: '#b7c9df', fontWeight: 600 }}> · ทั้ง Route {totalDone}/{totalLoaded}</span>
          </p>
          <div className="scanex-deliver__bar" aria-hidden="true"><span style={{ width: `${gNeed ? Math.round(gHave * 100 / gNeed) : 0}%` }} /></div>
          <p className="sx-dcdrop__hint">ดรอปเฉพาะของที่จะฝากไว้ที่ DC ที่เหลือส่งตรงร้านได้ตามปกติ</p>
          {dcRefused.length > 0 && <p className="scanex-load__msg">ระบบไม่รับ {dcRefused.length} รายการ: {dcRefused.map(r => `${r.dealerCode} ${r.partNo} (${rejectText[r.rejected ?? ''] ?? r.rejected})`).join(', ')}</p>}
          {(() => {
            const shots = questPhotos.filter(p => p.dealerCode === here.dcCode).sort((a, b) => b.takenAt.localeCompare(a.takenAt))
            if (!shots.length) return null
            return <ul className="sx-qlist" aria-label="รูปเควสของ DC นี้">
              {shots.map(p => { const st = photoStatus(p); return <li key={p.id}>
                <span className="sx-qlist__name">📷 {questTitle[p.quest] ?? p.quest}{p.count ? ` · ${p.count} ${questUnit[p.quest] ?? ''}` : ''}<small>{thaiTime(p.takenAt)}</small></span>
                <span className={`sx-qlist__st ${st.cls}`}>{st.text}</span>
                {p.status === 'pending' && p.id !== uploadingId && <button type="button" className="sx-qlist__retry" onClick={() => void syncQuest()}>ส่งอีกครั้ง</button>}
              </li> })}
            </ul>
          })()}
          <ul className="sx-dcdrop__list">
            {inGroup.map(x => {
              const full = x.have >= x.need
              return <li key={x.dealerCode} className={full ? 'is-done' : ''}>
                <span className="sx-dcdrop__who"><b>{x.dealerCode}</b>{x.name && <small>{x.name}</small>}</span>
                <span className="scanex-group__count scanex-dg__count">{x.have}/{x.need}</span>
                <span className={full ? 'scanex-tag is-ok' : 'scanex-tag is-wait'}>{full ? 'ครบ' : `เหลือ ${x.need - x.have}`}</span>
              </li>
            })}
            {!inGroup.length && <li className="sx-dcdrop__empty">ไม่มีร้านในกลุ่ม DC นี้ที่อยู่ในเที่ยว · ถ้าสแกนจะบันทึกพร้อมคำเตือน</li>}
          </ul>
        </section>
        <footer className="scanex-load__foot">
          {syncMsg && <p className="scanex-load__msg" role="alert">{syncMsg}</p>}
          <button type="button" className="scanex-load__confirm" onClick={() => { stopCamera(); setQuestPop(''); setShopConfirm('done'); void syncNow() }}>เสร็จที่ DC</button>
          {(syncing || waiting > 0) && <small>{syncing ? 'กำลังส่งข้อมูล…' : `รอส่งข้อมูล ${waiting} รายการ`}</small>}
        </footer>
        {shopConfirm === 'done' && <div className="scanex-modal" role="dialog" aria-modal="true" aria-labelledby="scanex-dc-done" style={{ background: '#0a1424' }}>
          <div style={{ display: 'grid', justifyItems: 'center', gap: 12, width: 'min(100%, 420px)', textAlign: 'center', maxHeight: '94dvh', overflowY: 'auto' }}>
            <DoneMark />
            <strong id="scanex-dc-done" style={doneText}>ดรอปที่ DC แล้ว</strong>
            <span style={{ fontSize: '1.2rem', fontWeight: 700 }}>DC {here.dcCode}{here.dcName ? ` · ${here.dcName}` : ''}</span>
            <span style={{ color: '#b7c9df', fontWeight: 600 }}>กลุ่มนี้ {gHave}/{gNeed} ชิ้น</span>
            <div className="sx-qleave" role="group" aria-label="เควสก่อนออกจาก DC">
              <div className="sx-qleave__head"><span className="sx-quest-pop__tag">🎯 เควสก่อนออกจาก DC</span><small>ถ้าไม่มีข้ามได้</small></div>
              {(['unloaded', 'claim', 'empty_case'] as QuestKind[]).map(kind => {
                const shot = latestShot(here.dcCode ?? '', kind)
                const st = shot ? photoStatus(shot) : null
                return <div key={kind} className={`sx-qleave__item${shot ? ' is-shot' : ''}`}>
                  <span className="sx-qleave__copy">
                    <b>{kind === 'unloaded' ? '📦' : kind === 'claim' ? '🔧' : '🗃️'} {questTitle[kind]}</b>
                    {st ? <small className={`sx-qlist__st ${st.cls}`}>{shot?.count ? `${shot.count} ${questUnit[kind] ?? ''} · ` : ''}{st.text}</small>
                      : <small>{kind === 'unloaded' ? 'ถ่ายกองอะไหล่ที่ดรอปไว้ที่ DC' : `ถ่ายรูป + ระบุจำนวน${questUnit[kind] ?? ''}`}</small>}
                  </span>
                  <button type="button" className="sx-qleave__go" onClick={() => openQuest(kind)}>{shot ? 'ถ่ายใหม่' : `📷 +${questPoints[kind]}`}</button>
                </div>
              })}
            </div>
            <button type="button" className="scanex-load__confirm" style={{ width: '100%', marginTop: 12 }} onClick={leaveDealer}>กลับหน้ารวม</button>
            <button type="button" className="scanex-load__ghost" style={{ width: '100%' }} onClick={() => setShopConfirm('')}>สแกนต่อที่ DC</button>
          </div>
        </div>}
      </main>
    )
  }
  if (mode === 'scan' && here) {
    const d = dealers.find(x => x.dealerCode === here.dealerCode)
    const shopRefused = refused.filter(r => r.dealerCode === here.dealerCode)
    const shopDone = Boolean(d && d.need > 0 && d.have >= d.need)
    return (
      <main className="scanex-loading scanex-load" lang="th">
        <div className="scanex-load__top">
          <header className="scanex-load__bar">
            <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" disabled={correcting || finishing} onClick={leaveDealer}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
            <h1>ส่งร้าน {here.dealerCode}</h1>
            <span className="scanex-chip">{methodText[here.method]} · {thaiTime(here.at)}</span>
          </header>
          {d?.name && <p className="scanex-deliver__name">{d.name}</p>}
          {(() => {
            const shot = questPhotos.filter(p => p.dealerCode === here.dealerCode && p.quest === 'arrival' && p.status !== 'refused').sort((a, b) => b.takenAt.localeCompare(a.takenAt))[0]
            const state = !shot ? 'todo' : shot.status === 'pending' ? 'pending' : shot.points > 0 ? 'won' : 'sent'
            const uploading = shot?.id === uploadingId
            return <>
              {questPop === 'open' && state === 'todo' && !scanning && <div className="sx-quest-pop" role="dialog" aria-label="เควสใหม่">
                <div className="sx-quest-pop__head"><span className="sx-quest-pop__tag">🎯 เควสใหม่!</span><span className="sx-quest-pop__reward">+{questPoints.arrival} แต้ม ⭐</span></div>
                <strong className="sx-quest-pop__title">📍 ถ่ายหน้าทางเข้าร้าน</strong>
                <small className="sx-quest-pop__hint">ให้เห็นป้ายร้าน {here.dealerCode}</small>
                <div className="sx-quest-pop__actions">
                  <button type="button" className="sx-quest-pop__go" disabled={correcting || finishing || shopConfirm === 'saving'} onClick={() => openQuest('arrival')}>📷 ถ่ายเลย</button>
                  <button type="button" className="sx-quest-pop__later" onClick={() => setQuestPop('mini')}>ไว้ทีหลัง</button>
                </div>
                <i className="sx-quest-pop__timer" aria-hidden="true" />
              </div>}
              {questPop !== '' && !(questPop === 'open' && state === 'todo') && !scanning && <button type="button" className={`sx-quest-badge is-${state}`} disabled={state !== 'todo'} onClick={() => setQuestPop('open')}>
                {state === 'todo' ? `🎯 เควส +${questPoints.arrival}` : state === 'pending' ? (uploading ? '⬆️ กำลังอัปโหลด…' : '⏳ รออัปโหลด') : '✓ อัปโหลดแล้ว'}
              </button>}
            </>
          })()}
          {questToast && <div className={`sx-quest-toast${questToast.points > 0 ? ' is-win' : ''}`} role="status" aria-live="polite">
            {questToast.points > 0 ? <><span className="sx-quest-toast__stars" aria-hidden="true">✦ ✧ ✦</span><b>⭐ +{questToast.points} แต้ม!</b><small>{questToast.text}</small></> : <small>{questToast.text}</small>}
          </div>}
          <div className="scanex-camera-mode" hidden={!scanning}>
            <div className="scanex-loading__stage scanex-camera-mode__stage">
              <video ref={videoRef} autoPlay muted playsInline aria-label="กล้อง" />
              <div ref={guideRef} className="scanex-loading__guide" style={{ top: '50%', bottom: 'auto', aspectRatio: '2 / 1', transform: 'translateY(-50%)', boxSizing: 'border-box', borderColor: flash === 'ok' ? '#22c55e' : flash === 'dup' ? '#f59e0b' : undefined }} aria-hidden="true" />
              <div aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '3.5rem', fontWeight: 800, transition: 'background .15s', pointerEvents: 'none', ...flashStyle }}>{flash === 'dup' ? 'ครบ' : flash === 'err' ? '✕' : '✓'}</div>
              {!shopDone && scanning && <div className="scanex-camera-mode__overlay"><ScanModeSelector value={scanMode} onChange={selectScanMode} disabled={correcting || finishing || !!similar || refocusing} /></div>}
            </div>
          </div>
          {(scanning || status || shopDone) && <p className="scanex-load__status" role="status" aria-live="polite">{status || (shopDone ? 'ร้านนี้ส่งครบแล้ว' : '')}</p>}
          {scanning
            ? <div className="scanex-load__row" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 3fr) minmax(0, 1fr)', gap: 4 }}>
                <button type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, fontSize: 'clamp(10px, 3vw, 14px)', whiteSpace: 'nowrap', background: '#b91c1c', color: '#fff' }} onClick={stopCamera}>หยุดสแกน</button>
                  <button type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, background: '#0284c7', color: '#fff' }} disabled={refocusing || correcting || finishing} onClick={() => void resetAndRefocus()}>{refocusing ? 'กำลังโฟกัส…' : 'ตรวจจับ'}</button>
                {<button disabled={!torchAvailable} type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, background: '#facc15', color: '#111827', fontSize: 'clamp(10px, 3vw, 14px)', whiteSpace: 'nowrap' }} aria-pressed={torchOn} onClick={() => void toggleTorch()}>{torchOn ? 'ปิดไฟ' : 'เปิดไฟ'}</button>}
              </div>
            : !shopDone && <button type="button" onClick={() => void startCamera()} style={qrStyle}>
                <CameraIcon />
                <span style={{ fontSize: '1.2rem' }}>เริ่มสแกน</span>
                <small style={{ margin: 0, color: '#0b3a52', fontWeight: 600 }}>เล็งฉลากให้อยู่ในกรอบ</small>
              </button>}
        </div>
        <section className="scanex-load__body" aria-label="รายการของร้านนี้">
          <p style={{ margin: '4px 0', fontWeight: 700 }}>
            <span style={{ color: shopDone ? '#4ade80' : undefined }}>ร้านนี้ {d ? `${d.have}/${d.need}` : '–'} ชิ้น</span>
            <span style={{ color: '#b7c9df', fontWeight: 600 }}> · ทั้ง Route {totalDone}/{totalLoaded}</span>
          </p>
          <div className="scanex-deliver__bar" aria-hidden="true"><span style={{ width: `${d && d.need ? Math.round(d.have * 100 / d.need) : 0}%` }} /></div>
          {shopRefused.length > 0 && <p className="scanex-load__msg">ระบบไม่รับ {shopRefused.length} รายการ: {shopRefused.map(r => `${r.partNo} (${rejectText[r.rejected ?? ''] ?? r.rejected})`).join(', ')}</p>}
          {(() => {
            const shots = questPhotos.filter(p => p.dealerCode === here.dealerCode).sort((a, b) => b.takenAt.localeCompare(a.takenAt))
            if (!shots.length) return null
            return <ul className="sx-qlist" aria-label="รูปเควสของร้านนี้">
              {shots.map(p => { const st = photoStatus(p); return <li key={p.id}>
                <span className="sx-qlist__name">📷 {questTitle[p.quest] ?? p.quest}{p.count ? ` · ${p.count} ${questUnit[p.quest] ?? ''}` : ''}<small>{thaiTime(p.takenAt)}</small></span>
                <span className={`sx-qlist__st ${st.cls}`}>{st.text}</span>
                {p.status === 'pending' && p.id !== uploadingId && <button type="button" className="sx-qlist__retry" onClick={() => void syncQuest()}>ส่งอีกครั้ง</button>}
              </li> })}
            </ul>
          })()}
          <ul className="scanex-deliver__parts">
            {(d?.parts ?? []).map(p => <li key={p.partNo} className={p.have >= p.need ? 'is-done' : ''}>
              <span className="scanex-group__part scanex-dg__part">{p.partNo === 'PLASTIC-CASE' ? 'ลังพลาสติก' : p.partNo}</span>
              <span className="scanex-group__count scanex-dg__count">{p.have}/{p.need}</span>
              <span className={p.have >= p.need ? 'scanex-tag is-ok' : 'scanex-tag is-wait'}>{p.have >= p.need ? 'ครบ' : `เหลือ ${p.need - p.have}`}</span>
            </li>)}
          </ul>
        </section>
        <footer className="scanex-load__foot">
          {syncMsg && <p className="scanex-load__msg" role="alert">{syncMsg}</p>}
          {shopDone
            ? <button type="button" className="scanex-load__confirm" disabled={shopConfirm === 'saving'} onClick={() => void confirmShop()}>{shopConfirm === 'saving' ? 'กำลังยืนยัน…' : 'ยืนยันส่งครบร้านนี้'}</button>
            : <button type="button" className="scanex-load__ghost" onClick={leaveDealer}>ออกจากร้าน (ยังไม่ครบ)</button>}
          {(syncing || waiting > 0) && <small>{syncing ? 'กำลังส่งข้อมูล…' : `รอส่งข้อมูล ${waiting} รายการ`}</small>}
        </footer>
                  {similar && <div className="scanex-modal" role="dialog" aria-modal="true" aria-labelledby="scanex-similar" style={{ background: '#0a1424' }}>
            <div style={{ width: 'min(100%, 420px)', display: 'grid', gap: 12, color: '#f8fafc', background: '#172b43', padding: 16, borderRadius: 14, border: '2px solid #d97706', boxSizing: 'border-box', maxHeight: '85dvh', overflowY: 'auto' }}>
              <h2 id="scanex-similar" style={{ color: '#fbbf24', margin: 0 }}>พบรายการใกล้เคียง</h2>
              <span>สแกนได้: <b>{similar.scanned}</b></span>
              <span>รายการขึ้นรถที่ยังส่งไม่ครบ</span>
              {similar.candidates.map(part => <div key={part} style={{display:'grid',gap:8}}><b>{[...part].map((ch,i)=><span key={i} style={ch!==similar.scanned[i]?{color:"#fbbf24",textDecoration:"underline"}:undefined}>{ch}</span>)}</b><button type="button" disabled={correcting || syncing || !navigator.onLine} style={{background:'#166534',color:'#fff',minHeight:48,borderRadius:10}} onClick={()=>void confirmCorrection(part)}>{correcting ? "กำลังยืนยัน…" : "ยืนยันแก้ไขและส่ง"}</button></div>)}
              <p style={{ margin: 0 }}>ยังไม่ได้บันทึกการส่ง กรุณาตรวจสอบฉลาก</p>
              <button type="button" style={backButtonStyle} disabled={correcting} onClick={() => { setSimilar(null); setStatus('ตรวจสอบฉลากแล้วเริ่มสแกนใหม่') }}>กลับ</button>
            </div>
          </div>}
{shopConfirm === 'done' && <div className="scanex-modal" role="dialog" aria-modal="true" aria-labelledby="scanex-shop-done" style={{ background: '#0a1424' }}>
          <div style={{ display: 'grid', justifyItems: 'center', gap: 12, width: 'min(100%, 420px)', textAlign: 'center', maxHeight: '94dvh', overflowY: 'auto' }}>
            <DoneMark />
            <strong id="scanex-shop-done" style={doneText}>ส่งครบแล้ว</strong>
            <span style={{ fontSize: '1.2rem', fontWeight: 700 }}>{here.dealerCode}{d?.name ? ` · ${d.name}` : ''}</span>
            <div className="sx-qleave" role="group" aria-label="เควสก่อนออกจากร้าน">
              <div className="sx-qleave__head"><span className="sx-quest-pop__tag">🎯 เควสก่อนออกจากร้าน</span><small>ถ้าไม่มีข้ามได้</small></div>
              {(['unloaded', 'claim', 'empty_case'] as QuestKind[]).map(kind => {
                const shot = latestShot(here.dealerCode, kind)
                const st = shot ? photoStatus(shot) : null
                return <div key={kind} className={`sx-qleave__item${shot ? ' is-shot' : ''}`}>
                  <span className="sx-qleave__copy">
                    <b>{kind === 'unloaded' ? '📦' : kind === 'claim' ? '🔧' : '🗃️'} {questTitle[kind]}</b>
                    {st ? <small className={`sx-qlist__st ${st.cls}`}>{shot?.count ? `${shot.count} ${questUnit[kind] ?? ''} · ` : ''}{st.text}</small>
                      : <small>{kind === 'unloaded' ? 'ถ่ายกองอะไหล่ที่ลงไว้' : `ถ่ายรูป + ระบุจำนวน${questUnit[kind] ?? ''}`}</small>}
                  </span>
                  <button type="button" className="sx-qleave__go" onClick={() => openQuest(kind)}>{shot ? 'ถ่ายใหม่' : `📷 +${questPoints[kind]}`}</button>
                </div>
              })}
            </div>
            <button type="button" className="scanex-load__confirm" style={{ width: '100%', marginTop: 12, ...(allDone ? backButtonStyle : {}) }} onClick={leaveDealer}>{readyFinish || allDone ? 'กลับหน้ารวม' : 'ไปร้านถัดไป'}</button>
          </div>
        </div>}
      </main>
    )
  }
  // Every piece of the trip delivered: only a big "ส่งครบแล้ว" in the middle of the screen.
  if (allDone && totalLoaded > 0) {
    return (
      <main className="scanex-loading scanex-load" lang="th">
        <div className="scanex-load__top">
          <header className="scanex-load__bar">
            <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" onClick={onBack}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
            <h1>สแกนส่งอะไหล่</h1>
            <span className="scanex-chip">{route}{date !== today ? ` · ${thaiDate(date)}` : ''}</span>
          </header>
        </div>
        <section role="status" aria-live="polite" style={{ flex: 1, display: 'grid', placeContent: 'center', justifyItems: 'center', gap: 14, textAlign: 'center' }}>
          <DoneMark />
          <strong style={doneText}>ส่งครบแล้ว</strong>
          {info?.awarded && <span style={{ color: '#fbbf24', fontSize: '1.3rem', fontWeight: 800 }}>ได้รับ 5 แต้ม</span>}
          {waiting > 0 && <small style={{ color: '#f3c46b' }}>{syncing ? 'กำลังส่งข้อมูล…' : `รอส่งข้อมูล ${waiting} รายการ`}</small>}
        </section>
      </main>
    )
  }
  // Unfinished dealers first, finished ones (with a green check) at the bottom.
  const sortedDealers = [...dealers].sort((x, y) => {
    const dx = x.need > 0 && x.have >= x.need ? 1 : 0, dy = y.need > 0 && y.have >= y.need ? 1 : 0
    return dx - dy || x.dealerCode.localeCompare(y.dealerCode)
  })
  const notReady = !loading && info && info.status !== 'CONFIRMED'
  return (
    <main className="scanex-loading scanex-load scanex-delivery-home" lang="th">
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" onClick={onBack}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
          <h1>สแกนส่งอะไหล่</h1>
          <span className="scanex-chip scanex-dh__route">{route}</span>
        </header>
        <div className="scanex-load__row scanex-dh__date">
          <span>{thaiDate(date)}{loading ? ' · กำลังโหลด…' : ''}</span>
          <button type="button" className="scanex-load__link" aria-expanded={showDate} onClick={() => setShowDate(v => !v)}>{showDate ? 'ซ่อน' : 'เปลี่ยนวัน'}</button>
        </div>
        {showDate && <div className="scanex-load__row scanex-list__filter">
          <label htmlFor="scanex-deliver-date">เที่ยววันที่</label>
          <input id="scanex-deliver-date" type="date" value={date} min={minDate} max={today}
            onChange={(event: { currentTarget: HTMLInputElement }) => { const v = event.currentTarget.value; if (/^\d{4}-\d\d-\d\d$/.test(v) && v <= today && v >= minDate) setDate(v) }} />
        </div>}
      </div>
      <section className="scanex-load__body" aria-live="polite" aria-busy={loading}>
        {error && <p className="scanex-load__msg" role="alert">{error}</p>}
        {notReady && <p className="scanex-load__note">ยังไม่ได้ยืนยันขึ้นอะไหล่ครบ</p>}
        {info && info.status === 'CONFIRMED' && !totalLoaded && <p className="scanex-load__empty">ไม่มีรายการของ Route {route}</p>}
        {totalLoaded > 0 && <>
          <div className="scanex-dh__progress">
            <div className="scanex-dh__totals">
              <span>ส่งแล้ว {totalDone}/{totalLoaded} ชิ้น</span>
              <span>{dealersDone}/{dealers.length} ร้าน</span>
            </div>
            <div className="scanex-dh__track" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="ความคืบหน้าทั้งเที่ยว"><span style={{ width: `${percent}%` }} /></div>
            {waiting > 0 && <small className="scanex-dh__pending">รอส่งข้อมูล {waiting} รายการ</small>}
          </div>
        </>}
        {canDeliver && !readyFinish && <div className="scanex-dh__actions">
          <button type="button" className="scanex-dh__qr" onClick={() => { unlockSounds(); setNotice(''); setMode('qr') }}>
            <QrIcon />
            <span className="scanex-dh__qr-copy"><strong>{(info?.dcs.length ?? 0) > 0 ? 'สแกน QR ร้าน / DC' : 'สแกน QR ร้าน'}</strong><small>ถึงร้านหรือ DC แล้วสแกนก่อนส่ง</small></span>
          </button>
          <button type="button" className="scanex-dh__gps" disabled={gpsBusy} onClick={() => void checkinByGps()}>
            <LocationIcon /><span>{gpsBusy ? 'กำลังหาตำแหน่ง…' : 'ไม่มี QR / QR เสีย · ใช้ GPS'}</span>
          </button>
          {notice && <p className="scanex-deliver__notice" role="status">{notice}</p>}
        </div>}
        {syncMsg && <p className="scanex-load__msg" role="alert">{syncMsg}</p>}
        {refused.length > 0 && <p className="scanex-load__msg">ระบบไม่รับ {refused.length} รายการ</p>}
        {readyFinish && <button type="button" className="scanex-load__confirm" disabled={finishing || syncing} onClick={()=>void finishDelivery()}>{finishing ? "กำลังยืนยัน…" : "ยืนยันส่งครบทั้งเที่ยว"}</button>}
        {sortedDealers.length > 0 && <h2 className="scanex-dh__heading">ร้านในเที่ยวนี้</h2>}
        {sortedDealers.map(d => {
          const complete = d.need > 0 && d.have >= d.need
          const state = d.need <= 0 ? 'empty' : complete ? 'done' : d.have > 0 ? 'partial' : 'pending'
          const label = state === 'empty' ? 'ไม่มีรายการ' : state === 'done' ? '✓ ส่งครบ' : state === 'partial' ? 'ส่งบางส่วน' : 'ยังไม่ส่ง'
          return <details key={d.dealerCode} className="scanex-dh__dealer">
            <summary>
              <span className="scanex-dh__identity">
                <span className="scanex-dh__code">{d.dealerCode}</span>
                {d.name && <span className="scanex-dh__name">{d.name}</span>}
              </span>
              <span className="scanex-dh__result">
                <strong>{d.have}/{d.need} ชิ้น</strong>
                <span className={`scanex-dh__status is-${state}`}>{label}</span>
              </span>
              <svg className="scanex-dh__chevron" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            </summary>
            {(d.missing || d.lat === null) && <p className="scanex-deliver__warn">ใช้ได้เฉพาะ QR</p>}
            <ul className="scanex-dh__parts">
              {d.parts.map(p => <li key={p.partNo}>
                <span className="scanex-dh__part">{p.partNo}</span>
                <span className="scanex-dh__part-count">{p.have}/{p.need}</span>
              </li>)}
            </ul>
          </details>
        })}
      </section>
    </main>
  )
}

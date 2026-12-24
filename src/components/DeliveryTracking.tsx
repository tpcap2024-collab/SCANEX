import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchTracking, type DcStop, type TrackingInfo, type TrackingStation } from '../delivery'
import { bangkokDate, thaiDate } from '../trip'
import { fetchQuestImage, fetchQuestList, questTitle, questUnit, type QuestRecord } from '../questPhoto'
import { postApi } from '../session'
import './DeliveryTracking.css'
import './DeliveryTrackingQuest.css'

// V28.4: day + adminView let Admin open any Route/date from the route monitor (read-only).
type Props = { route: string; token: string; driverName: string; employeeId: string; onBack: () => void; onSessionExpired: () => void; day?: string; adminView?: boolean }

function parse(at: string) {
  const t = Date.parse(at)
  return Number.isFinite(t) ? t : null
}
function clock(at: string) {
  const t = parse(at)
  if (t === null) return at ? at : '--:--'
  return new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false }).format(t) + ' น.'
}
function minutes(from: string, to: string) {
  const a = parse(from), b = parse(to)
  if (a === null || b === null || b < a) return ''
  const m = Math.round((b - a) / 60000)
  return m < 60 ? `${m} นาที` : `${Math.floor(m / 60)} ชม. ${m % 60} นาที`
}
const methodText: Record<string, string> = { QR: 'QR Code', GPS: 'GPS', GPS_OUT: 'GPS (นอกรัศมี)' }

function Icon({ d }: { d: string }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>
}
const icons = {
  box: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10',
  truck: 'M2 6h12v10H2zM14 10h4l4 4v2h-8M6 19a2 2 0 1 0 0-.01M18 19a2 2 0 1 0 0-.01',
  done: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 12l3 3 5-6',
  user: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21a8 8 0 0 1 16 0',
  phone: 'M5 3h4l2 5-3 2a12 12 0 0 0 6 6l2-3 5 2v4a2 2 0 0 1-2 2A18 18 0 0 1 3 5a2 2 0 0 1 2-2z',
  back: 'M15 5l-7 7 7 7',
  photo: 'M4 6h4l2-2h4l2 2h4v13H4zM12 9a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  dc: 'M3 21V9l9-5 9 5v12M7 21v-7h10v7M7 17h10',
}

export default function DeliveryTracking({ route, token, driverName, employeeId, onBack, onSessionExpired, day, adminView = false }: Props) {
  const [info, setInfo] = useState<TrackingInfo | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [updatedAt, setUpdatedAt] = useState('')
  const [open, setOpen] = useState<string>('')
  const [photos, setPhotos] = useState<{ list: string[]; index: number } | null>(null)
  // V26.2: quest photos per dealer; images are fetched only when a dealer is opened.
  const [quests, setQuests] = useState<QuestRecord[]>([])
  const [images, setImages] = useState<Record<string, string>>({})
  const [viewer, setViewer] = useState<{ list: QuestRecord[]; index: number } | null>(null)
  const loadingImg = useRef(new Set<string>())
  const running = useRef(false)
  const date = day ?? bangkokDate()
  // V27.1: driver's own profile photo (set by Admin); cached for this browser session.
  const [avatar, setAvatar] = useState(() => { try { return sessionStorage.getItem(`scanex-avatar:${employeeId}`) ?? '' } catch { return '' } })
  // V27.2: phone saved by Admin → call button.
  const [phone, setPhone] = useState(() => { try { return sessionStorage.getItem(`scanex-phone:${employeeId}`) ?? '' } catch { return '' } })
  const telHref = phone.replace(/[^0-9]/g, '')
  useEffect(() => {
    // V28.4: /api/my-photo is the signed-in user's own photo — not the driver of this Route.
    if (adminView) return
    let alive = true
    postApi('/api/my-photo', {}, token).then(({ status, data }) => {
      const img = (data as { image?: unknown } | null)?.image
      const tel = (data as { phone?: unknown } | null)?.phone
      if (alive && status === 200 && typeof tel === 'string') {
        setPhone(tel)
        try { if (tel) sessionStorage.setItem(`scanex-phone:${employeeId}`, tel); else sessionStorage.removeItem(`scanex-phone:${employeeId}`) } catch { /* ignore */ }
      }
      if (!alive || status !== 200 || typeof img !== 'string') return
      setAvatar(img)
      try { if (img) sessionStorage.setItem(`scanex-avatar:${employeeId}`, img); else sessionStorage.removeItem(`scanex-avatar:${employeeId}`) } catch { /* storage full */ }
    }).catch(() => { /* keep icon */ })
    return () => { alive = false }
  }, [token, employeeId, adminView])

  const load = useCallback(async () => {
    if (running.current) return
    running.current = true; setBusy(true)
    try {
      const r = await fetchTracking(token, route, date)
      if (r.status === 401) { onSessionExpired(); return }
      if (!r.info) { setError('โหลดข้อมูลไม่สำเร็จ'); return }
      setInfo(r.info); setError(''); setUpdatedAt(new Date().toISOString())
      try { const q = await fetchQuestList(token, route, date); if (q.list) setQuests(q.list) } catch { /* keep last list */ }
    } catch {
      setError('เชื่อมต่อไม่ได้ แสดงข้อมูลล่าสุด')
    } finally { running.current = false; setBusy(false) }
  }, [token, route, date, onSessionExpired])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, 60000)
    const onShow = () => { if (!document.hidden) void load() }
    document.addEventListener('visibilitychange', onShow)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', onShow) }
  }, [load])

  const total = info?.stations.reduce((a, s) => a + s.loaded, 0) ?? 0
  const sent = info?.stations.reduce((a, s) => a + s.delivered, 0) ?? 0
  const plasticTotal = info?.stations.reduce((a, s) => a + s.plasticLoaded, 0) ?? 0
  const plasticSent = info?.stations.reduce((a, s) => a + s.plasticDelivered, 0) ?? 0
  const storesDone = info?.stations.filter(s => s.completed).length ?? 0
  const stores = info?.stations.length ?? 0
  const percent = total ? Math.floor((sent / total) * 100) : 0
  const step = !info || info.status !== 'CONFIRMED' ? 1 : info.completed ? 3 : 2
  const activeCode = info?.stations.find(s => !s.completed && (s.delivered > 0 || s.checkinAt))?.dealerCode ?? ''

  async function loadImage(photoId: string) {
    if (images[photoId] || loadingImg.current.has(photoId)) return
    loadingImg.current.add(photoId)
    try {
      const r = await fetchQuestImage(token, route, date, photoId)
      if (r.status === 401) { onSessionExpired(); return }
      if (r.src) setImages(m => ({ ...m, [photoId]: r.src }))
    } catch { /* show placeholder; tap again later */ } finally { loadingImg.current.delete(photoId) }
  }
  useEffect(() => {
    if (!open) return
    // V28.3: DC card key is 'dc:<code>'; DC quest photos are stored under the DC code.
    const code = open.startsWith('dc:') ? open.slice(3) : open
    for (const q of quests.filter(x => x.dealerCode === code)) void loadImage(q.photoId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, quests])
  const questLabel = (q: QuestRecord) => `${questTitle[q.quest] ?? q.quest}${q.count ? ` · ${q.count} ${questUnit[q.quest] ?? ''}` : ''}`
  // V28.2: DC stops sit among finished stops by time; dealers whose whole load was dropped at a DC appear only inside that DC card.
  type Entry = { kind: 'dc'; t: string; dc: DcStop } | { kind: 'dealer'; t: string; s: TrackingStation }
  const onlyViaDc = (s: TrackingStation) => s.viaDc > 0 && s.completed && s.viaDc >= s.delivered
  const finished: Entry[] = [
    ...(info?.dcStops ?? []).map(dc => ({ kind: 'dc' as const, t: dc.lastDeliveredAt || dc.checkinAt, dc })),
    ...(info?.stations ?? []).filter(s => s.completed && !onlyViaDc(s)).map(s => ({ kind: 'dealer' as const, t: s.lastDeliveredAt, s })),
  ].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
  const entries: Entry[] = [...finished, ...(info?.stations ?? []).filter(s => !s.completed).map(s => ({ kind: 'dealer' as const, t: '', s }))]
  const dcName = (code: string) => info?.dcStops.find(d => d.dcCode === code)?.name || code
  function stationState(s: TrackingStation) {
    if (s.completed) return 'done'
    if (s.dealerCode === activeCode) return 'active'
    return 'wait'
  }

  return <main className="sx-track" lang="th">
    {/* V26.3: header + status steps pinned together while scrolling. */}
    <div className="sx-track__pin">
    <header className="sx-track__head">
      <button type="button" data-scanex-back="true" className="sx-track__back scanex-back-icon" onClick={onBack} aria-label="กลับ"><Icon d={icons.back} /></button>
      <div><h1>ติดตามการจัดส่ง</h1><p>{route} · {thaiDate(date)}</p></div>
      <button type="button" className="sx-track__refresh" onClick={() => void load()} disabled={busy}>{busy ? 'กำลังโหลด…' : 'รีเฟรช'}</button>
    </header>

    <section className="sx-track__steps" aria-label="สถานะการจัดส่ง">
      {[['เข้ารับอะไหล่แล้ว', icons.box], ['อยู่ระหว่างการจัดส่ง', icons.truck], ['จัดส่งสำเร็จ', icons.done]].map(([label, d], i) => {
        const n = i + 1
        const cls = n < step || step === 3 ? 'is-done' : step === n ? 'is-active' : ''
        return <div key={label} className={`sx-track__step ${cls}`}>
          <span className="sx-track__dot"><Icon d={d} /></span><b>{label}</b>
          {n === 1 && info?.loadConfirmedAt && <small>{clock(info.loadConfirmedAt)}</small>}
          {n === 3 && info?.finishedAt && <small>{clock(info.finishedAt)}</small>}
        </div>
      })}
      <i className="sx-track__line"><i style={{ width: step >= 3 ? '100%' : step === 2 ? '50%' : '0%' }} /></i>
    </section>
    </div>

    <section className="sx-track__card sx-track__driver">
      <span className="sx-track__avatar" style={avatar ? { overflow: 'hidden', padding: 0 } : undefined}>{avatar ? <img src={`data:image/jpeg;base64,${avatar}`} alt={`รูป ${driverName}`} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', borderRadius: 'inherit' }} /> : <Icon d={icons.user} />}</span>
      <div><b>{driverName}</b><small>Driver · รหัส {employeeId}{phone ? ` · ${phone}` : ''}</small></div>
      {telHref.length >= 9
        ? <a className="sx-track__phone" href={`tel:${telHref}`} aria-label={`โทร ${phone}`} title={phone} style={{ display: 'grid', placeItems: 'center', textDecoration: 'none' }}><Icon d={icons.phone} /></a>
        : <button type="button" className="sx-track__phone" disabled aria-label="ยังไม่มีเบอร์โทรศัพท์" title="ยังไม่มีเบอร์โทรศัพท์"><Icon d={icons.phone} /></button>}
    </section>

    <section className="sx-track__card">
      <div className="sx-track__row"><b className="sx-track__status">{step === 3 ? 'จัดส่งสำเร็จ' : step === 2 ? 'อยู่ระหว่างการจัดส่ง' : 'รอยืนยันขึ้นอะไหล่'}</b><strong className="sx-track__pct">{percent}%</strong></div>
      <div className="sx-track__bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${percent}%` }} /></div>
      <div className="sx-track__stats">
        <div><b>{sent}/{total}</b><small>ชิ้นที่ส่งแล้ว</small></div>
        <div><b>{storesDone}/{stores}</b><small>{info?.dcStops.length ? 'ร้านที่ครบ (รวมฝาก DC)' : 'ร้านที่ส่งครบ'}</small></div>
        <div><b>{sent - plasticSent}/{total - plasticTotal}</b><small>อะไหล่</small></div>
        <div><b>{plasticSent}/{plasticTotal}</b><small>ลังพลาสติก</small></div>
      </div>
    </section>

    {error && <p className="sx-track__error" role="status">{error}</p>}
    {!info && !error && <p className="sx-track__muted">กำลังโหลดข้อมูล…</p>}

    {info && <section className="sx-track__card">
      <h2>รายละเอียดการจัดส่ง</h2>
      <ol className="sx-track__timeline">
        <li className={info.status === 'CONFIRMED' ? 'done' : 'active'}>
          <div className="sx-track__ev"><b>TPCAP · เข้ารับอะไหล่</b>
            <span className="sx-track__badge">{minutes(info.loadStartedAt, info.loadConfirmedAt) || '--'}</span></div>
          <small>เริ่ม {clock(info.loadStartedAt)} · จบ {info.loadConfirmedAt ? clock(info.loadConfirmedAt) : '--:--'}</small>
          <small>ทั้งหมด {info.loadedTotal} ชิ้น{info.plasticTotal ? ` · ลัง ${info.plasticTotal} ลัง` : ''}</small>
        </li>
        {entries.map(e => {
          if (e.kind === 'dc') {
            const dc = e.dc, key = `dc:${dc.dcCode}`, expanded = open === key
            return <li key={key} className="done sx-track__dcstop">
              <button type="button" className="sx-track__ev" aria-expanded={expanded} onClick={() => setOpen(expanded ? '' : key)}>
                <b><span className="sx-track__dctag"><Icon d={icons.dc} />DC</span>{dc.name || dc.dcCode}</b>
                <span className="sx-track__badge">{minutes(dc.checkinAt, dc.lastDeliveredAt) || 'ดรอปแล้ว'}</span>
              </button>
              <small>ดรอป {dc.pieces} ชิ้น · {dc.dealers.length} ร้าน{dc.plastic ? ` · ลัง ${dc.plastic} ลัง` : ''}</small>
              <small className="sx-track__inout">เข้า {dc.checkinAt ? clock(dc.checkinAt) : '--:--'} · ออก {dc.lastDeliveredAt ? clock(dc.lastDeliveredAt) : '--:--'}{minutes(dc.checkinAt, dc.lastDeliveredAt) ? ` · ${minutes(dc.checkinAt, dc.lastDeliveredAt)}` : ''}</small>
              {expanded && <div className="sx-track__detail">
                <div><span>รหัส DC</span><b>{dc.dcCode}</b></div>
                <div><span>ยืนยันสถานที่</span><b>{methodText[dc.checkinMethod] || '--'}</b></div>
                <ul className="sx-track__dclist">
                  {dc.dealers.map(x => {
                    const st = info.stations.find(s => s.dealerCode === x.dealerCode)
                    const label = st?.name ? `${x.dealerCode} | ${st.name}` : x.dealerCode
                      return <li key={x.dealerCode}>
                        <span className="sx-track__dcdealer" title={label}>{label}</span>
                        <b className="sx-track__dcqty">{x.count} ชิ้น</b>
                      </li>
                  })}
                </ul>
                {(() => {
                  const list = quests.filter(q => q.dealerCode === dc.dcCode)
                  if (!list.length) return null
                  return <div className="sx-track__qgrid" aria-label="รูปเควส DC">
                    {list.map((q, i) => <button type="button" key={q.photoId} className="sx-track__qthumb" onClick={() => setViewer({ list, index: i })}>
                      {images[q.photoId] ? <img src={images[q.photoId]} alt={questLabel(q)} /> : <span className="sx-track__qload">กำลังโหลด…</span>}
                      <small>{questLabel(q)} · {clock(q.takenAt)}</small>
                    </button>)}
                  </div>
                })()}
              </div>}
            </li>
          }
          const s = e.s
          const st = stationState(s)
          const expanded = open === s.dealerCode
          return <li key={s.dealerCode} className={st}>
            <button type="button" className="sx-track__ev" aria-expanded={expanded} onClick={() => setOpen(expanded ? '' : s.dealerCode)}>
              <b>{s.dealerCode}{s.name ? ` | ${s.name}` : ''}</b>
              <span className="sx-track__badge">{st === 'done' ? (minutes(s.checkinAt, s.lastDeliveredAt) || 'ส่งครบ') : st === 'active' ? 'กำลังส่ง' : 'รอส่ง'}</span>
            </button>
            <small>{st === 'wait' && !s.delivered ? `รอส่ง ${s.loaded} ชิ้น` : s.viaDc ? `ส่งตรง ${s.delivered - s.viaDc} · ฝาก DC ${s.viaDc} · รวม ${s.delivered}/${s.loaded} ชิ้น` : `ส่งแล้ว ${s.delivered}/${s.loaded} ชิ้น`}{s.plasticLoaded ? ` · ลัง ${s.plasticDelivered}/${s.plasticLoaded}` : ''}</small>
            {s.viaDc > 0 && <small className="sx-track__via">ฝากไว้ที่ {dcName(s.viaDcCode)} {s.viaDc} ชิ้น</small>}
            {(s.checkinAt || s.lastDeliveredAt) && <small className="sx-track__inout">เข้า {s.checkinAt ? clock(s.checkinAt) : '--:--'} · ออก {st === 'done' && s.lastDeliveredAt ? clock(s.lastDeliveredAt) : '--:--'}{st === 'done' && minutes(s.checkinAt, s.lastDeliveredAt) ? ` · ${minutes(s.checkinAt, s.lastDeliveredAt)}` : ''}</small>}
            {expanded && <div className="sx-track__detail">
              <div><span>เข้าร้าน</span><b>{s.checkinAt ? clock(s.checkinAt) : '--:--'}</b></div>
              <div><span>สแกนชิ้นสุดท้าย</span><b>{s.lastDeliveredAt ? clock(s.lastDeliveredAt) : '--:--'}</b></div>
              <div><span>เวลาที่ใช้</span><b>{minutes(s.checkinAt, s.lastDeliveredAt) || '--'}</b></div>
              <div><span>ยืนยันสถานที่</span><b>{methodText[s.checkinMethod] || '--'}</b></div>
              {(() => {
                const list = quests.filter(q => q.dealerCode === s.dealerCode)
                if (!list.length) return <p className="sx-track__muted sx-track__qnone">ยังไม่มีรูปเควส</p>
                return <div className="sx-track__qgrid" aria-label="รูปเควส">
                  {list.map((q, i) => <button type="button" key={q.photoId} className="sx-track__qthumb" onClick={() => setViewer({ list, index: i })}>
                    {images[q.photoId] ? <img src={images[q.photoId]} alt={questLabel(q)} /> : <span className="sx-track__qload">กำลังโหลด…</span>}
                    <small>{questLabel(q)} · {clock(q.takenAt)}</small>
                  </button>)}
                </div>
              })()}
              {s.photos.length > 0 && <button type="button" className="sx-track__photo" onClick={() => setPhotos({ list: s.photos, index: 0 })}><Icon d={icons.photo} /> ดูรูปภาพ ({s.photos.length})</button>}
            </div>}
          </li>
        })}
        <li className={info.completed ? 'done' : 'wait'}>
          <div className="sx-track__ev"><b>จบเที่ยวงาน</b><span className="sx-track__badge">{info.completed ? minutes(info.loadStartedAt, info.finishedAt) || 'สำเร็จ' : '--'}</span></div>
          <small>{info.completed ? `จบงาน ${clock(info.finishedAt)}` : 'รอส่งสินค้าครบทุกร้าน'}</small>
        </li>
      </ol>
      {updatedAt && <p className="sx-track__muted">อัปเดตล่าสุด {clock(updatedAt)}</p>}
    </section>}

    {photos && <div className="sx-track__viewer" role="dialog" aria-modal="true" aria-label="รูปภาพ" onClick={() => setPhotos(null)}>
      <img src={photos.list[photos.index]} alt={`รูปที่ ${photos.index + 1}`} onClick={e => e.stopPropagation()} />
      <div className="sx-track__viewer-bar" onClick={e => e.stopPropagation()}>
        <button type="button" disabled={photos.index === 0} onClick={() => setPhotos({ ...photos, index: photos.index - 1 })}>‹</button>
        <span>{photos.index + 1}/{photos.list.length}</span>
        <button type="button" disabled={photos.index >= photos.list.length - 1} onClick={() => setPhotos({ ...photos, index: photos.index + 1 })}>›</button>
        <button type="button" data-scanex-back="modal" onClick={() => setPhotos(null)}>ปิด</button>
      </div>
    </div>}
    {viewer && (() => {
      const q = viewer.list[viewer.index]
      return <div className="sx-track__viewer" role="dialog" aria-modal="true" aria-label="รูปเควส" onClick={() => setViewer(null)}>
        {images[q.photoId] ? <img src={images[q.photoId]} alt={questLabel(q)} onClick={e => e.stopPropagation()} /> : <p className="sx-track__muted">กำลังโหลด…</p>}
        <div className="sx-track__viewer-bar" onClick={e => e.stopPropagation()}>
          <button type="button" disabled={viewer.index === 0} onClick={() => setViewer({ ...viewer, index: viewer.index - 1 })}>‹</button>
          <span>{questLabel(q)} · {viewer.index + 1}/{viewer.list.length}</span>
          <button type="button" disabled={viewer.index >= viewer.list.length - 1} onClick={() => setViewer({ ...viewer, index: viewer.index + 1 })}>›</button>
          <button type="button" data-scanex-back="modal" onClick={() => setViewer(null)}>ปิด</button>
        </div>
      </div>
    })()}
  </main>
}

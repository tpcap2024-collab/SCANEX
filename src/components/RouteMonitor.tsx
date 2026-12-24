import { useCallback, useEffect, useRef, useState } from 'react'
import DeliveryTracking from './DeliveryTracking'
import { postApi } from '../session'
import { bangkokDate, thaiDate } from '../trip'
import './DeliveryTracking.css'
import './RouteMonitor.css'

// V28.4: Admin only — every Route that started work on a date (status only); tap a row for full tracking.
type RouteStatus = 'loading' | 'delivering' | 'done'
type RouteRow = { route: string; status: RouteStatus; startedAt: string; driverId: string; driverName: string }
const statusText: Record<RouteStatus, string> = { loading: 'กำลังขึ้นอะไหล่', delivering: 'กำลังจัดส่ง', done: 'จบเที่ยวแล้ว' }
// V28.5: matches the 7-day data retention (older work data is exported to CSV and deleted every night).
const BACK_DAYS = 7

function shiftDay(date: string, days: number) {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86400000
  return new Date(t).toISOString().slice(0, 10)
}

export default function RouteMonitor({ token, onBack, onSessionExpired }: { token: string; onBack: () => void; onSessionExpired: () => void }) {
  const today = bangkokDate()
  const minDay = shiftDay(today, -BACK_DAYS)
  const [date, setDate] = useState(today)
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<RouteRow[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<RouteRow | null>(null)
  const running = useRef(false)

  const load = useCallback(async () => {
    if (running.current) return
    running.current = true; setBusy(true)
    try {
      const { status, data } = await postApi('/api/admin-routes', { date }, token)
      if (status === 401) { onSessionExpired(); return }
      if (status === 403) { setError('เมนูนี้สำหรับ Admin เท่านั้น'); setRows([]); return }
      const list = (data as { routes?: unknown } | null)?.routes
      if (status !== 200 || !Array.isArray(list)) { setError('โหลดข้อมูลไม่สำเร็จ'); return }
      setRows(list as RouteRow[]); setError('')
    } catch {
      setError('เชื่อมต่อไม่ได้ แสดงข้อมูลล่าสุด')
    } finally { running.current = false; setBusy(false) }
  }, [date, token, onSessionExpired])

  useEffect(() => {
    if (open) return
    setRows(null)
    void load()
    // Today: refresh every minute while the table is shown.
    if (date !== today) return
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, 60000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, open])

  if (open) {
    return <DeliveryTracking route={open.route} day={date} adminView token={token}
      driverName={open.driverName || open.driverId || 'ไม่ทราบชื่อ'} employeeId={open.driverId || '-'}
      onBack={() => setOpen(null)} onSessionExpired={onSessionExpired} />
  }

  const q = query.normalize('NFKC').trim().toUpperCase()
  const shown = (rows ?? []).filter(r => !q || r.route.includes(q))

  return <main className="sx-track sx-rmon" lang="th">
    <header className="sx-track__head">
      <button type="button" data-scanex-back="true" className="sx-track__back scanex-back-icon" onClick={onBack} aria-label="กลับ">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
      </button>
      <div><h1>ติดตามทุก Route</h1><p>{thaiDate(date)}</p></div>
      <span className="sx-rmon__admin">ADMIN</span>
    </header>

    <label className="sx-rmon__search">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4" /></svg>
      <input type="search" inputMode="text" autoCapitalize="characters" placeholder="ค้นหารูท" aria-label="ค้นหารูท" value={query} maxLength={20}
        onChange={(e: { currentTarget: HTMLInputElement }) => setQuery(e.currentTarget.value)} />
    </label>

    <div className="sx-rmon__days">
      <button type="button" className={date === today ? 'is-on' : ''} onClick={() => setDate(today)}>วันนี้</button>
      <label className={date !== today ? 'is-on' : ''}>
        <span>ย้อนหลัง</span>
        <input type="date" value={date} min={minDay} max={today} aria-label="เลือกวันที่"
          onChange={(e: { currentTarget: HTMLInputElement }) => {
            const v = e.currentTarget.value
            if (!/^\d{4}-\d\d-\d\d$/.test(v) || v > today) return
            if (v < minDay) { setError(`นอกช่วงเก็บข้อมูล ดูย้อนหลังได้ ${BACK_DAYS} วัน`); return }
            setError(''); setDate(v)
          }} />
      </label>
      <button type="button" className="sx-rmon__refresh" onClick={() => void load()} disabled={busy}>{busy ? '…' : 'รีเฟรช'}</button>
    </div>
    <p className="sx-rmon__note">แสดงเฉพาะรูทที่เริ่มงานแล้ว · ย้อนหลังได้ {BACK_DAYS} วัน</p>

    {error && <p className="sx-track__error" role="status">{error}</p>}
    <section className="sx-rmon__table" aria-live="polite" aria-busy={busy}>
      <div className="sx-rmon__th"><span>รูท</span><span>สถานะ</span></div>
      {rows === null && <p className="sx-rmon__empty">กำลังโหลด…</p>}
      {rows !== null && !shown.length && <p className="sx-rmon__empty">{q ? `ไม่พบรูท "${q}"` : (date === today ? 'ยังไม่มีรูทที่เริ่มงานในวันนี้' : 'ไม่มีรูทที่เริ่มงานในวันที่เลือก')}</p>}
      {shown.map(r => <button type="button" key={r.route} className="sx-rmon__row" onClick={() => setOpen(r)} aria-label={`${r.route} ${statusText[r.status]}`}>
        <b>{r.route}</b>
        <span className={`sx-rmon__pill is-${r.status}`}>{statusText[r.status]}</span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
      </button>)}
    </section>
  </main>
}

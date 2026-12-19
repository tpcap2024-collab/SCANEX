import { useEffect, useState } from 'react'
import { queueKey } from '../session'
import { bangkokDate, countParts, fetchTrip, groupByDealer, thaiDate, thaiTime, tripErrors, type TripInfo } from '../trip'
import './LoadingScanner.css'

// Unsent rows on this phone for the Route + date (not in the sheet yet).
function localPending(route: string, date: string) {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => row && row.synced === false && row.route === route && typeof row.scannedAt === 'string' && bangkokDate(row.scannedAt) === date).length : 0
  } catch { return 0 }
}

export default function PartsList({ route, token, onBack, onSessionExpired }: { route: string; token: string; onBack: () => void; onSessionExpired: () => void }) {
  const today = bangkokDate()
  const [date, setDate] = useState(today)
  const [trip, setTrip] = useState<TripInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    void fetchTrip(token, route, date).then(result => {
      if (!alive) return
      setLoading(false)
      if (result.status === 401) { onSessionExpired(); return }
      if (result.trip) setTrip(result.trip)
      else { setTrip(null); setError(tripErrors[result.error] ?? 'โหลดรายการไม่สำเร็จ') }
    })
    return () => { alive = false }
    // Reload when the date changes or the user taps refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, reload])

  const items = trip?.items ?? []
  const groups = groupByDealer(items)
  const pending = localPending(route, date)

  return (
    <main className="scanex-loading scanex-load" lang="th">
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button type="button" className="scanex-load__back" onClick={onBack}>← เมนู</button>
          <h1>รายการอะไหล่</h1>
          <span className="scanex-chip">{route}</span>
        </header>
        <div className="scanex-load__row scanex-list__filter">
          <label htmlFor="scanex-list-date">วันที่</label>
          <input id="scanex-list-date" type="date" value={date} max={today}
            onChange={(event: { currentTarget: HTMLInputElement }) => { const v = event.currentTarget.value; if (/^\d{4}-\d\d-\d\d$/.test(v) && v <= today) setDate(v) }} />
          <button type="button" className="scanex-load__ghost" disabled={loading} onClick={() => setReload(n => n + 1)}>{loading ? 'กำลังโหลด…' : 'รีเฟรช'}</button>
        </div>
      </div>

      <section className="scanex-load__body" aria-live="polite" aria-busy={loading}>
        <p className="scanex-list__state">
          {thaiDate(date)} · {loading ? 'กำลังโหลด…' : !trip ? '' : trip.status === 'CONFIRMED'
            ? <span className="scanex-tag is-ok">ยืนยันครบแล้ว{trip.confirmedBy ? ` · ${trip.confirmedBy}` : ''}{trip.confirmedAt ? ` · ${thaiTime(trip.confirmedAt)}` : ''}</span>
            : <span className="scanex-tag is-wait">ยังไม่ยืนยัน</span>}
        </p>
        {error && <p className="scanex-load__msg" role="alert">{error}</p>}
        <div className="scanex-load__sum scanex-load__sum--two">
          <div><b>{loading ? '…' : items.length}</b><span>ชิ้น</span></div>
          <div><b>{loading ? '…' : groups.length}</b><span>ร้าน</span></div>
        </div>
        {pending > 0 && <p className="scanex-load__note">มี {pending} รายการในเครื่องนี้ยังไม่ได้ส่ง จึงยังไม่อยู่ในรายการนี้</p>}
        {!loading && trip && !items.length && <p className="scanex-load__empty">ไม่มีรายการของ Route {route} วันที่ {thaiDate(date)}</p>}
        {groups.map(group => <details key={group.dealerCode} className="scanex-group">
          <summary><span>{group.dealerCode}</span><span>{group.items.length} ชิ้น</span></summary>
          <ul>
            {countParts(group.items).map(part => <li key={part.partNo}>
              <span className="scanex-group__part">{part.partNo}</span>
              <span className="scanex-group__count">×{part.count}</span>
            </li>)}
          </ul>
        </details>)}
      </section>
    </main>
  )
}

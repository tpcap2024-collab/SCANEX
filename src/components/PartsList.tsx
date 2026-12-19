import { useEffect, useState } from 'react'
import { queueKey } from '../session'
import { fetchDelivery } from '../delivery'
import { bangkokDate, countParts, fetchTrip, groupByDealer, thaiDate, tripErrors, type TripInfo } from '../trip'
import './LoadingScanner.css'
import './DealerGroup.css'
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
  const [showDate, setShowDate] = useState(false)
  const [trip, setTrip] = useState<TripInfo | null>(null)
  const [names, setNames] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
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
    // Dealer names (recent trips only); the list still works without them.
    void fetchDelivery(token, route, date).then(result => {
      if (!alive || !result.info) return
      const map: Record<string, string> = {}
      for (const d of result.info.dealers) if (d.name) map[d.dealerCode] = d.name
      setNames(map)
    })
    return () => { alive = false }
    // Reload when the date changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])
  const items = trip?.items ?? []
  const groups = groupByDealer(items)
  const pending = localPending(route, date)
  return (
    <main className="scanex-loading scanex-load" lang="th">
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button type="button" className="scanex-load__back" onClick={onBack}>← กลับ</button>
          <h1>รายการอะไหล่</h1>
          <span className="scanex-chip">{route}</span>
        </header>
        <div className="scanex-load__row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <span>{thaiDate(date)}{loading ? ' · กำลังโหลด…' : !trip ? '' : trip.status === 'CONFIRMED'
            ? <span className="scanex-tag is-ok"> · ✓ ยืนยันแล้ว</span>
            : <span className="scanex-tag is-wait"> · ยังไม่ยืนยัน</span>}</span>
          <button type="button" className="scanex-load__link" style={{ flex: 'none' }} onClick={() => setShowDate(v => !v)}>{showDate ? 'ซ่อน' : 'เปลี่ยนวัน'}</button>
        </div>
        {showDate && <div className="scanex-load__row scanex-list__filter">
          <label htmlFor="scanex-list-date">วันที่</label>
          <input id="scanex-list-date" type="date" value={date} max={today}
            onChange={(event: { currentTarget: HTMLInputElement }) => { const v = event.currentTarget.value; if (/^\d{4}-\d\d-\d\d$/.test(v) && v <= today) setDate(v) }} />
        </div>}
      </div>
      <section className="scanex-load__body" aria-live="polite" aria-busy={loading}>
        {error && <p className="scanex-load__msg" role="alert">{error}</p>}
        {!loading && trip && <p style={{ margin: '4px 0 10px', fontWeight: 700 }}>{items.length} ชิ้น · {groups.length} ร้าน</p>}
        {pending > 0 && <p className="scanex-load__note">ยังไม่ได้ส่งจากเครื่องนี้ {pending} รายการ</p>}
        {!loading && trip && !items.length && <p className="scanex-load__empty">ไม่มีรายการ</p>}
        {groups.map(group => <details key={group.dealerCode} className="scanex-group scanex-dg">
          <summary>
            <span className="scanex-dg__head">
              <span className="scanex-dg__code">{group.dealerCode}</span>
              {names[group.dealerCode] && <span className="scanex-dg__name">{names[group.dealerCode]}</span>}
            </span>
            <span className="scanex-dg__qty">{group.items.length} ชิ้น</span>
          </summary>
          <ul>
            {countParts(group.items).map(part => <li key={part.partNo}>
              <span className="scanex-group__part scanex-dg__part">{part.partNo}</span>
              <span className="scanex-group__count scanex-dg__count">×{part.count}</span>
            </li>)}
          </ul>
        </details>)}
      </section>
    </main>
  )
}

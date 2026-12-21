import { useEffect, useState } from 'react'
import { queueKey } from '../session'
import { fetchDelivery } from '../delivery'
import { bangkokDate, countParts, fetchTrip, groupByDealer, thaiDate, tripErrors, type TripInfo } from '../trip'
import './LoadingScanner.css'
import './DealerGroup.css'
import './PartsList.css'
// Unsent rows on this phone for the Route + date (not in the sheet yet).
function localPending(route: string, date: string) {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => row && row.synced === false && row.route === route && typeof row.scannedAt === 'string' && bangkokDate(row.scannedAt) === date).length : 0
  } catch { return 0 }
}
const backButtonStyle = { minHeight: 44, minWidth: 64, paddingInline: 14, borderRadius: 10, border: '1px solid #bae6fd', background: '#e0f2fe', color: '#0f172a', fontWeight: 800, flexShrink: 0 } as const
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
    <main className="scanex-loading scanex-load scanex-parts-list" lang="th">
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button type="button" className="scanex-load__back" style={backButtonStyle} onClick={onBack}>กลับ</button>
          <h1>รายการอะไหล่</h1>
          <span className="scanex-chip scanex-pl__route">{route}</span>
        </header>
        <div className="scanex-load__row scanex-pl__date">
          <span>{thaiDate(date)}{loading ? ' · กำลังโหลด…' : !trip ? '' : trip.status === 'CONFIRMED'
            ? <span className="scanex-tag is-ok"> · ✓ ยืนยันแล้ว</span>
            : <span className="scanex-tag is-wait"> · ยังไม่ยืนยัน</span>}</span>
          <button type="button" className="scanex-load__link" aria-expanded={showDate} onClick={() => setShowDate(v => !v)}>{showDate ? 'ซ่อน' : 'เปลี่ยนวัน'}</button>
        </div>
        {showDate && <div className="scanex-load__row scanex-list__filter">
          <label htmlFor="scanex-list-date">วันที่</label>
          <input id="scanex-list-date" type="date" value={date} max={today}
            onChange={(event: { currentTarget: HTMLInputElement }) => { const v = event.currentTarget.value; if (/^\d{4}-\d\d-\d\d$/.test(v) && v <= today) setDate(v) }} />
        </div>}
      </div>
      <section className="scanex-load__body" aria-live="polite" aria-busy={loading}>
        {error && <p className="scanex-load__msg" role="alert">{error}</p>}
        {!loading && trip && <p className="scanex-pl__totals">{items.length} ชิ้น · {groups.length} ร้าน</p>}
        {pending > 0 && <p className="scanex-load__note">ยังไม่ได้ส่งจากเครื่องนี้ {pending} รายการ</p>}
        {!loading && trip && !items.length && <p className="scanex-load__empty">ไม่มีรายการ</p>}
        {groups.map(group => <details key={group.dealerCode} className="scanex-pl__dealer">
          <summary>
            <span className="scanex-pl__identity">
              <span className="scanex-pl__code">{group.dealerCode}</span>
              {names[group.dealerCode] && <span className="scanex-pl__name">{names[group.dealerCode]}</span>}
            </span>
            <span className="scanex-pl__qty">{group.items.length} ชิ้น</span>
            <svg className="scanex-pl__chevron" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
          </summary>
          <ul className="scanex-pl__parts">
            {countParts(group.items).map(part => <li key={part.partNo}>
              <span className="scanex-pl__part">{part.partNo}</span>
              <span className="scanex-pl__part-count">×{part.count}</span>
            </li>)}
          </ul>
        </details>)}
      </section>
    </main>
  )
}

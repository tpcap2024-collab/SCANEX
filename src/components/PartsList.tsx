import { useEffect, useState } from 'react'
import { queueKey } from '../session'
import { fetchDelivery, type DcInfo } from '../delivery'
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
export default function PartsList({ route, token, onBack, onSessionExpired }: { route: string; token: string; onBack: () => void; onSessionExpired: () => void }) {
  const today = bangkokDate()
  const [date, setDate] = useState(today)
  const [showDate, setShowDate] = useState(false)
  const [trip, setTrip] = useState<TripInfo | null>(null)
  const [names, setNames] = useState<Record<string, string>>({})
  // V28.3: DC groups (from DC_MEMBERS) to show dealers under their DC.
  const [dcs, setDcs] = useState<DcInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setDcs([])
    void fetchTrip(token, route, date).then(result => {
      if (!alive) return
      setLoading(false)
      if (result.status === 401) { onSessionExpired(); return }
      if (result.trip) setTrip(result.trip)
      else { setTrip(null); setError(tripErrors[result.error] ?? 'โหลดรายการไม่สำเร็จ') }
    })
    // Dealer names and DC groups (recent trips only); the list still works without them.
    void fetchDelivery(token, route, date).then(result => {
      if (!alive || !result.info) return
      const map: Record<string, string> = {}
      for (const d of result.info.dealers) if (d.name) map[d.dealerCode] = d.name
      setNames(map)
      setDcs(result.info.dcs ?? [])
    })
    return () => { alive = false }
    // Reload when the date changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])
  const items = trip?.items ?? []
  const groups = groupByDealer(items)
  const pending = localPending(route, date)
  // V28.3: each dealer goes under the first DC whose group lists it; others are direct.
  const owner = new Map<string, DcInfo>()
  for (const dc of dcs) for (const code of dc.dealers) if (!owner.has(code)) owner.set(code, dc)
  const dcGroups = dcs.map(dc => ({ dc, dealers: groups.filter(g => owner.get(g.dealerCode)?.dcCode === dc.dcCode) })).filter(x => x.dealers.length > 0)
  const direct = groups.filter(g => !owner.has(g.dealerCode))
  const dealerCard = (group: (typeof groups)[number], nested = false) => <details key={group.dealerCode} className={`scanex-pl__dealer${nested ? ' scanex-pl__dealer--in-dc' : ''}`}>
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
  </details>
  return (
    <main className="scanex-loading scanex-load scanex-parts-list" lang="th">
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" onClick={onBack}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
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
        {!loading && trip && <p className="scanex-pl__totals">{items.length} ชิ้น · {groups.length} ร้าน{dcGroups.length > 0 ? ` · ${dcGroups.length} DC` : ''}</p>}
        {pending > 0 && <p className="scanex-load__note">ยังไม่ได้ส่งจากเครื่องนี้ {pending} รายการ</p>}
        {!loading && trip && !items.length && <p className="scanex-load__empty">ไม่มีรายการ</p>}
        {dcGroups.map(({ dc, dealers }) => {
          const pieces = dealers.reduce((n, g) => n + g.items.length, 0)
          return <details key={`dc:${dc.dcCode}`} className="scanex-pl__dealer scanex-pl__dc">
            <summary>
              <span className="scanex-pl__identity">
                <span className="scanex-pl__dctag">DC</span>
                <span className="scanex-pl__dcname">
                  <b>{dc.name || dc.dcCode}</b>
                  <small>{dc.name ? `${dc.dcCode} · ` : ''}{dealers.length} ร้าน</small>
                </span>
              </span>
              <span className="scanex-pl__qty">{pieces} ชิ้น</span>
              <svg className="scanex-pl__chevron" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            </summary>
            <div className="scanex-pl__dcbody">{dealers.map(g => dealerCard(g, true))}</div>
          </details>
        })}
        {dcGroups.length > 0 && direct.length > 0 && <p className="scanex-pl__section">ส่งตรงร้าน · {direct.length} ร้าน</p>}
        {direct.map(g => dealerCard(g))}
      </section>
    </main>
  )
}

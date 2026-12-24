import { useEffect, useState } from 'react'
import { queueKey } from '../session'
import { fetchDelivery, fetchTracking, type DcInfo, type DcStop } from '../delivery'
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
// V28.6: a dealer goes under the DC where its pieces were actually dropped (DC check-in), otherwise under the DC
// whose group (Admin > DC) lists it. A dealer that dropped only part of its load also stays in the direct list
// with the remaining pieces.
type DealerGroup = { dealerCode: string; items: unknown[] }
type DcGroup<G> = { dcCode: string; name: string; dealers: { group: G; shown: number; total: number; dropped: boolean }[] }
function splitByDc<G extends DealerGroup>(groups: G[], dcs: DcInfo[], stops: DcStop[]) {
  const names = new Map<string, string>()
  const dropped = new Map<string, { dcCode: string; count: number }>()
  for (const stop of stops) {
    if (stop.name) names.set(stop.dcCode, stop.name)
    for (const x of stop.dealers) if (x.count > 0 && !dropped.has(x.dealerCode)) dropped.set(x.dealerCode, { dcCode: stop.dcCode, count: x.count })
  }
  const member = new Map<string, string>()
  for (const dc of dcs) {
    if (dc.name && !names.has(dc.dcCode)) names.set(dc.dcCode, dc.name)
    for (const code of dc.dealers) if (!member.has(code)) member.set(code, dc.dcCode)
  }
  const byDc = new Map<string, DcGroup<G>>()
  const direct: { group: G; remaining: number | null }[] = []
  for (const group of groups) {
    const total = group.items.length
    const drop = dropped.get(group.dealerCode)
    const dcCode = drop?.dcCode ?? member.get(group.dealerCode)
    if (!dcCode) { direct.push({ group, remaining: null }); continue }
    const shown = drop ? Math.min(drop.count, total) : total
    const entry = byDc.get(dcCode) ?? { dcCode, name: names.get(dcCode) || '', dealers: [] }
    entry.dealers.push({ group, shown, total, dropped: Boolean(drop) })
    byDc.set(dcCode, entry)
    if (drop && shown < total) direct.push({ group, remaining: total - shown })
  }
  return { dcGroups: [...byDc.values()].sort((a, b) => a.dcCode.localeCompare(b.dcCode)), direct }
}
export default function PartsList({ route, token, onBack, onSessionExpired }: { route: string; token: string; onBack: () => void; onSessionExpired: () => void }) {
  const today = bangkokDate()
  const [date, setDate] = useState(today)
  const [showDate, setShowDate] = useState(false)
  const [trip, setTrip] = useState<TripInfo | null>(null)
  const [names, setNames] = useState<Record<string, string>>({})
  // V28.3: DC groups (from DC_MEMBERS) to show dealers under their DC.
  const [dcs, setDcs] = useState<DcInfo[]>([])
  // V28.6: DC drops of this trip (where the pieces were really left).
  const [stops, setStops] = useState<DcStop[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setDcs([])
    setStops([])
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
      setNames(prev => ({ ...map, ...prev }))
      setDcs(result.info.dcs ?? [])
    }).catch(() => undefined)
    void fetchTracking(token, route, date).then(result => {
      if (!alive || !result.info) return
      const map: Record<string, string> = {}
      for (const st of result.info.stations) if (st.name) map[st.dealerCode] = st.name
      setNames(prev => ({ ...map, ...prev }))
      setStops(result.info.dcStops ?? [])
    }).catch(() => undefined)
    return () => { alive = false }
    // Reload when the date changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])
  const items = trip?.items ?? []
  const groups = groupByDealer(items)
  const pending = localPending(route, date)
  const { dcGroups, direct } = splitByDc(groups, dcs, stops)
  const dealerCard = (group: (typeof groups)[number], qty: string, nested = false) => <details key={group.dealerCode} className={`scanex-pl__dealer${nested ? ' scanex-pl__dealer--in-dc' : ''}`}>
    <summary>
      <span className="scanex-pl__identity">
        <span className="scanex-pl__code">{group.dealerCode}</span>
        {names[group.dealerCode] && <span className="scanex-pl__name">{names[group.dealerCode]}</span>}
      </span>
      <span className="scanex-pl__qty">{qty}</span>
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
        {dcGroups.map(dc => {
          const pieces = dc.dealers.reduce((n, d) => n + d.shown, 0)
          return <details key={`dc:${dc.dcCode}`} className="scanex-pl__dealer scanex-pl__dc">
            <summary>
              <span className="scanex-pl__identity">
                <span className="scanex-pl__dctag">DC</span>
                <span className="scanex-pl__dcname">
                  <b>{dc.name || dc.dcCode}</b>
                  <small>{dc.name ? `${dc.dcCode} · ` : ''}{dc.dealers.length} ร้าน</small>
                </span>
              </span>
              <span className="scanex-pl__qty">{pieces} ชิ้น</span>
              <svg className="scanex-pl__chevron" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            </summary>
            <div className="scanex-pl__dcbody">{dc.dealers.map(d => dealerCard(d.group, d.dropped && d.shown < d.total ? `ดรอป ${d.shown} จาก ${d.total} ชิ้น` : `${d.shown} ชิ้น`, true))}</div>
          </details>
        })}
        {dcGroups.length > 0 && direct.length > 0 && <p className="scanex-pl__section">ส่งตรงร้าน · {direct.length} ร้าน</p>}
        {direct.map(d => dealerCard(d.group, d.remaining === null ? `${d.group.items.length} ชิ้น` : `เหลือ ${d.remaining} ชิ้น`))}
      </section>
    </main>
  )
}

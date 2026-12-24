import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'

// V27.3: Admin → Geofence. Edits DEALER_MASTER (centre, radius, active) used by GPS check-in.
type Dealer = { dealerCode: string; name: string; lat: number | null; lng: number | null; radius: number; active: boolean; qr: number; gps: number; out: number }
type Point = { lat: number; lng: number; accuracy: number | null; method: string; at: string }
type Suggest = { lat: number; lng: number; count: number } | null
type GeoReply = { dealers?: Dealer[]; points?: Point[]; suggest?: Suggest }
type Filter = 'all' | 'nopos' | 'miss' | 'off'
type Form = { dealerCode: string; name: string; lat: string; lng: string; radius: string; active: boolean; isNew: boolean }
type Props = {
  callApi: (payload: Record<string, unknown>) => Promise<unknown>
  switcher: ReactNode
  onBack: () => void
}
const radiusPresets = [50, 100, 150, 300, 500]
const blank: Form = { dealerCode: '', name: '', lat: '', lng: '', radius: '150', active: true, isNew: true }
const DEALER = /^[0-9]{5}[A-Z]$/

function meters(lat0: number, lng0: number, lat: number, lng: number) {
  return { x: (lng - lng0) * Math.cos(lat0 * Math.PI / 180) * 111320, y: (lat - lat0) * 110540 }
}
function parseCoords(text: string): { lat: number; lng: number } | null {
  const m = text.match(/(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/)
  if (!m) return null
  const lat = Number(m[1]), lng = Number(m[2])
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null
}
const fix6 = (n: number) => String(Math.round(n * 1e6) / 1e6)
const when = (at: string) => {
  const t = Date.parse(at)
  return Number.isFinite(t) ? new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(t) : ''
}

function Plot({ lat, lng, radius, points }: { lat: number; lng: number; radius: number; points: Point[] }) {
  const pts = points.map(p => ({ ...p, ...meters(lat, lng, p.lat, p.lng) }))
  const far = Math.max(radius * 1.25, ...pts.map(p => Math.hypot(p.x, p.y) * 1.1))
  const extent = Math.min(far, Math.max(radius * 4, 400))
  const k = 130 / extent, r = radius * k
  const inside = pts.filter(p => Math.hypot(p.x, p.y) <= radius).length
  return <figure className="sx-geo__plot">
    <svg viewBox="-140 -140 280 280" role="img" aria-label={`วงรัศมี ${radius} เมตร และจุดเช็กอิน ${pts.length} จุด`}>
      <circle cx="0" cy="0" r={r} className="sx-geo__ring" />
      <line x1="-6" y1="0" x2="6" y2="0" className="sx-geo__cross" /><line x1="0" y1="-6" x2="0" y2="6" className="sx-geo__cross" />
      {pts.map((p, i) => {
        const x = Math.max(-136, Math.min(136, p.x * k)), y = Math.max(-136, Math.min(136, -p.y * k))
        const cls = Math.hypot(p.x, p.y) <= radius ? 'is-in' : 'is-out'
        return p.method === 'QR'
          ? <rect key={i} x={x - 4} y={y - 4} width="8" height="8" className={cls} />
          : <circle key={i} cx={x} cy={y} r="4.5" className={cls} />
      })}
      <text x="0" y={Math.min(132, r + 14)} textAnchor="middle" className="sx-geo__label">{radius} ม.</text>
    </svg>
    <figcaption>{pts.length
      ? <>เช็กอิน {pts.length} ครั้งล่าสุด · อยู่ในวง <b>{inside}</b> · นอกวง <b className="is-bad">{pts.length - inside}</b><br /><small>■ QR  ● GPS · สีเขียว = ในวง, สีแดง = นอกวง</small></>
      : 'ยังไม่มีประวัติเช็กอินที่มีพิกัด'}</figcaption>
  </figure>
}

export default function AdminGeofence({ callApi, switcher, onBack }: Props) {
  const call = async (payload: Record<string, unknown>) => (await callApi(payload)) as GeoReply
  const [screen, setScreen] = useState<'list' | 'edit'>('list')
  const [dealers, setDealers] = useState<Dealer[]>([])
  const [loaded, setLoaded] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [form, setForm] = useState<Form>(blank)
  const [points, setPoints] = useState<Point[]>([])
  const [suggest, setSuggest] = useState<Suggest>(null)
  const [paste, setPaste] = useState('')
  const [locating, setLocating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null)
  const [confirm, setConfirm] = useState<{ title: string; lines: string[]; action: string; run: () => void } | null>(null)
  const locked = useRef(false)

  useEffect(() => { if (!msg) return; const t = window.setTimeout(() => setMsg(null), 3500); return () => window.clearTimeout(t) }, [msg])
  async function run(job: () => Promise<void>) {
    if (locked.current) return
    locked.current = true; setBusy(true)
    try { await job() } catch (e) { setMsg({ text: e instanceof Error ? e.message : 'ทำรายการไม่สำเร็จ', ok: false }) }
    finally { locked.current = false; setBusy(false) }
  }
  async function load() { const d = await call({ op: 'geo_list' }); setDealers(d.dealers ?? []); setLoaded(true) }
  useEffect(() => { void run(load) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function openDealer(d: Dealer) {
    setForm({ dealerCode: d.dealerCode, name: d.name, lat: d.lat === null ? '' : String(d.lat), lng: d.lng === null ? '' : String(d.lng), radius: String(d.radius), active: d.active, isNew: false })
    setPoints([]); setSuggest(null); setPaste(''); setScreen('edit')
    void run(async () => { const r = await call({ op: 'geo_detail', dealerCode: d.dealerCode }); setPoints(r.points ?? []); setSuggest(r.suggest ?? null) })
  }
  function openNew() { setForm(blank); setPoints([]); setSuggest(null); setPaste(''); setScreen('edit') }
  function toList() { setScreen('list') }

  function usePaste() {
    const c = parseCoords(paste)
    if (!c) { setMsg({ text: /goo\.gl|maps\.app/.test(paste) ? 'ลิงก์ย่อใช้ไม่ได้ ให้กดค้างที่จุดใน Google Maps แล้วคัดลอกพิกัด' : 'ไม่พบพิกัด รูปแบบ เช่น 13.624391, 101.015322', ok: false }); return }
    setForm(f => ({ ...f, lat: fix6(c.lat), lng: fix6(c.lng) })); setPaste('')
    setMsg({ text: 'ใส่พิกัดแล้ว', ok: true })
  }
  function useHere() {
    if (!navigator.geolocation) { setMsg({ text: 'อุปกรณ์นี้ไม่รองรับ GPS', ok: false }); return }
    setLocating(true)
    navigator.geolocation.getCurrentPosition(p => {
      setLocating(false)
      setForm(f => ({ ...f, lat: fix6(p.coords.latitude), lng: fix6(p.coords.longitude) }))
      const acc = Math.round(p.coords.accuracy)
      setMsg({ text: acc > 50 ? `ใส่ตำแหน่งแล้ว แต่ความแม่นยำ ±${acc} ม. ควรลองใหม่กลางแจ้ง` : `ใส่ตำแหน่งปัจจุบันแล้ว (±${acc} ม.)`, ok: acc <= 50 })
    }, () => { setLocating(false); setMsg({ text: 'อ่านตำแหน่งไม่ได้ กรุณาเปิด GPS และอนุญาตตำแหน่ง', ok: false }) },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 })
  }

  const lat = form.lat.trim() === '' ? null : Number(form.lat), lng = form.lng.trim() === '' ? null : Number(form.lng)
  const radius = Number(form.radius)
  const coordsValid = lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)
  const suggestGap = suggest && coordsValid ? Math.round(Math.hypot(meters(lat!, lng!, suggest.lat, suggest.lng).x, meters(lat!, lng!, suggest.lat, suggest.lng).y)) : null

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const code = form.dealerCode.trim().toUpperCase()
    if (!DEALER.test(code)) { setMsg({ text: 'รหัส Dealer ต้องเป็นตัวเลข 5 หลัก + ตัวอักษร 1 ตัว เช่น 12345A', ok: false }); return }
    const empty = form.lat.trim() === '' && form.lng.trim() === ''
    if (!empty && !coordsValid) { setMsg({ text: 'พิกัดไม่ถูกต้อง', ok: false }); return }
    if (!Number.isInteger(radius) || radius < 20 || radius > 5000) { setMsg({ text: 'รัศมีต้องอยู่ระหว่าง 20–5,000 เมตร', ok: false }); return }
    const payload = { op: 'geo_save', dealerCode: code, dealerName: form.name.trim(), lat: empty ? null : lat, lng: empty ? null : lng, radius, active: form.active, isNew: form.isNew }
    const doSave = () => void run(async () => {
      await call(payload); await load()
      setMsg({ text: form.isNew ? `เพิ่ม ${code} แล้ว` : 'บันทึก Geofence แล้ว', ok: true })
      if (form.isNew) setForm(f => ({ ...f, dealerCode: code, isNew: false }))
    })
    const before = dealers.find(d => d.dealerCode === code)
    if (before?.active && !form.active) { setConfirm({ title: 'ปิดใช้งาน Dealer?', lines: [`${code} · ${form.name}`, 'คนขับจะเช็กอิน GPS ที่ร้านนี้ไม่ได้'], action: 'ปิดใช้งาน', run: doSave }); return }
    if (empty) { setConfirm({ title: 'บันทึกโดยไม่มีพิกัด?', lines: [`${code} · ${form.name}`, 'ร้านนี้จะเช็กอินได้ด้วย QR เท่านั้น'], action: 'บันทึก', run: doSave }); return }
    doSave()
  }

  const q = query.trim().toLowerCase()
  const counts = useMemo(() => ({ all: dealers.length, nopos: dealers.filter(d => d.lat === null).length, miss: dealers.filter(d => d.out > 0).length, off: dealers.filter(d => !d.active).length }), [dealers])
  const shown = dealers
    .filter(d => filter === 'all' || (filter === 'nopos' ? d.lat === null : filter === 'miss' ? d.out > 0 : !d.active))
    .filter(d => !q || `${d.dealerCode} ${d.name}`.toLowerCase().includes(q))
    .sort((a, b) => filter === 'miss' ? b.out - a.out : a.dealerCode.localeCompare(b.dealerCode))
  const labels: Record<Filter, string> = { all: 'ทั้งหมด', nopos: 'ไม่มีพิกัด', miss: 'หลุดวง', off: 'ปิดใช้งาน' }

  const back = (sub: boolean, onClick: () => void) => <button type="button" aria-label="กลับ" data-scanex-back={sub ? 'modal' : 'true'} className="sx-adm__back scanex-back-icon" onClick={onClick}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
  const pin = <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z" /><circle cx="12" cy="9.5" r="2.5" /></svg>

  return <>
    {screen === 'list' && <>
      <header className="sx-adm__bar">
        {back(false, onBack)}
        <div className="sx-adm__title"><h1>Admin</h1><small>Geofence ร้าน / Dealer</small></div>
        <button type="button" className="sx-adm__icon" aria-label="รีเฟรช" disabled={busy} onClick={() => void run(load)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" /></svg>
        </button>
      </header>
      {switcher}
      {!loaded && busy && <p className="sx-adm__muted">กำลังโหลด…</p>}
      {!loaded && !busy && <div className="sx-adm__empty"><p>{msg?.text ?? 'โหลดข้อมูลไม่สำเร็จ'}</p><button type="button" className="sx-adm__primary" onClick={() => void run(load)}>ลองใหม่</button></div>}
      {loaded && <>
        <div className="sx-adm__search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
          <input type="search" placeholder="ค้นหารหัสหรือชื่อ Dealer" aria-label="ค้นหา Dealer" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        <div className="sx-adm__chips" role="tablist" aria-label="กรอง Dealer">
          {(['all', 'nopos', 'miss', 'off'] as Filter[]).map(f => <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? 'is-on' : ''} onClick={() => setFilter(f)}>{labels[f]} <b>{counts[f]}</b></button>)}
        </div>
        <ul className="sx-adm__list" aria-busy={busy}>
          {shown.map(d => <li key={d.dealerCode}>
            <button type="button" className={`sx-adm__user${d.active ? '' : ' is-off'}`} onClick={() => openDealer(d)}>
              <span className={`sx-adm__avatar sx-geo__pin${d.lat === null ? ' is-warn' : ''}`} aria-hidden="true">{pin}</span>
              <span className="sx-adm__who"><b>{d.dealerCode}{d.name ? ` · ${d.name}` : ''}</b>
                <small>{d.lat === null ? 'ยังไม่มีพิกัด' : `รัศมี ${d.radius} ม.`} · QR {d.qr} · GPS {d.gps}{d.out ? ` · หลุดวง ${d.out}` : ''}</small></span>
              <span className="sx-adm__tags">
                {d.lat === null && <span className="sx-adm__tag is-warn">ไม่มีพิกัด</span>}
                {d.out > 0 && <span className="sx-adm__tag is-bad">หลุด {d.out}</span>}
                {!d.active && <span className="sx-adm__tag is-off">ปิด</span>}
              </span>
              <svg className="sx-adm__chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
            </button>
          </li>)}
          {!shown.length && <li className="sx-adm__muted">{dealers.length ? 'ไม่พบ Dealer ที่ค้นหา' : 'ยังไม่มี Dealer ในชีต DEALER_MASTER'}</li>}
        </ul>
        <p className="sx-adm__muted sx-geo__note">ตัวเลข QR / GPS / หลุดวง นับย้อนหลัง 60 วัน</p>
        <button type="button" className="sx-adm__fab" disabled={busy} onClick={openNew}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>เพิ่ม Dealer
        </button>
      </>}
    </>}

    {screen === 'edit' && <>
      <header className="sx-adm__bar">{back(true, toList)}
        <div className="sx-adm__title"><h1>{form.isNew ? 'เพิ่ม Dealer' : form.dealerCode}</h1><small>{form.isNew ? 'Geofence ใหม่' : form.name || 'Geofence'}</small></div></header>
      <form className="sx-adm__form" onSubmit={save}>
        <section className="sx-adm__card sx-adm__form">
          <label>รหัส Dealer<input required readOnly={!form.isNew} autoCapitalize="characters" maxLength={6} placeholder="เช่น 12345A" value={form.dealerCode} onChange={e => setForm({ ...form, dealerCode: e.target.value.toUpperCase() })} /></label>
          <label>ชื่อร้าน<input maxLength={120} placeholder="ชื่อที่แสดง" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
        </section>

        <section className="sx-adm__card sx-adm__form">
          <h2 className="sx-adm__h2">จุดศูนย์กลาง</h2>
          <button type="button" className="sx-adm__primary sx-geo__here" disabled={locating} onClick={useHere}>{pin}{locating ? 'กำลังอ่าน GPS…' : 'ใช้ตำแหน่งปัจจุบัน (ยืนอยู่ที่ร้าน)'}</button>
          {suggest && <div className="sx-geo__suggest">
            <span><b>ตำแหน่งจากเช็กอิน QR {suggest.count} ครั้ง</b><small>{fix6(suggest.lat)}, {fix6(suggest.lng)}{suggestGap !== null ? ` · ห่างจากค่าปัจจุบัน ${suggestGap} ม.` : ''}</small></span>
            <button type="button" className="sx-adm__ghost" onClick={() => setForm(f => ({ ...f, lat: fix6(suggest.lat), lng: fix6(suggest.lng) }))}>ใช้ค่านี้</button>
          </div>}
          <div className="sx-geo__paste">
            <input placeholder="วางพิกัด เช่น 13.624391, 101.015322" aria-label="วางพิกัดหรือลิงก์ Google Maps" value={paste} onChange={e => setPaste(e.target.value)} />
            <button type="button" className="sx-adm__ghost" disabled={!paste.trim()} onClick={usePaste}>ใช้</button>
          </div>
          <div className="sx-geo__two">
            <label>Latitude<input inputMode="decimal" placeholder="13.xxxxxx" value={form.lat} onChange={e => setForm({ ...form, lat: e.target.value })} /></label>
            <label>Longitude<input inputMode="decimal" placeholder="100.xxxxxx" value={form.lng} onChange={e => setForm({ ...form, lng: e.target.value })} /></label>
          </div>
          <div className="sx-geo__links">
            {coordsValid && <a className="sx-adm__ghost" href={`https://www.google.com/maps?q=${lat},${lng}`} target="_blank" rel="noopener noreferrer">เปิดใน Google Maps</a>}
            {(form.lat || form.lng) && <button type="button" className="sx-adm__ghost" onClick={() => setForm(f => ({ ...f, lat: '', lng: '' }))}>ล้างพิกัด</button>}
          </div>
        </section>

        <section className="sx-adm__card sx-adm__form">
          <h2 className="sx-adm__h2">รัศมีเช็กอิน GPS</h2>
          <div className="sx-adm__chips">{radiusPresets.map(r => <button key={r} type="button" className={form.radius === String(r) ? 'is-on' : ''} onClick={() => setForm({ ...form, radius: String(r) })}>{r} ม.</button>)}</div>
          <label>หรือระบุเอง (เมตร)<input type="number" inputMode="numeric" min={20} max={5000} step={1} value={form.radius} onChange={e => setForm({ ...form, radius: e.target.value })} /></label>
          {coordsValid && Number.isFinite(radius) && radius >= 20 && <Plot lat={lat!} lng={lng!} radius={Math.min(5000, Math.round(radius))} points={points} />}
          {!coordsValid && points.length > 0 && <p className="sx-adm__muted">ใส่พิกัดเพื่อดูวงรัศมีเทียบกับจุดเช็กอิน</p>}
          {points[0] && <small className="sx-geo__last">เช็กอินล่าสุด {when(points[0].at)} ({points[0].method}{points[0].accuracy !== null ? ` ±${points[0].accuracy} ม.` : ''})</small>}
        </section>

        <section className="sx-adm__card sx-adm__switch">
          <span><b>เปิดใช้งาน</b><small>{form.active ? 'คนขับเช็กอินที่ร้านนี้ได้' : 'ปิดอยู่ ไม่ใช้ในการเช็กอิน GPS'}</small></span>
          <button type="button" role="switch" aria-checked={form.active} aria-label="เปิดใช้งาน Dealer" className={form.active ? 'is-on' : ''} onClick={() => setForm({ ...form, active: !form.active })}><i /></button>
        </section>
        <button className="sx-adm__primary" disabled={busy} type="submit">{busy ? 'กำลังบันทึก…' : form.isNew ? 'เพิ่ม Dealer' : 'บันทึก Geofence'}</button>
      </form>
    </>}

    {msg && <div className={`sx-adm__toast${msg.ok ? ' is-ok' : ' is-bad'}`} role="status" aria-live="polite">{msg.text}</div>}
    {confirm && <div className="sx-adm__modal" role="dialog" aria-modal="true" aria-labelledby="sx-geo-confirm">
      <div className="sx-adm__sheet">
        <h2 id="sx-geo-confirm">{confirm.title}</h2>
        {confirm.lines.map((l, i) => <p key={i}>{l}</p>)}
        <div className="sx-adm__row">
          <button type="button" data-scanex-back="modal" className="sx-adm__ghost" onClick={() => setConfirm(null)}>ยกเลิก</button>
          <button type="button" className="sx-adm__danger" onClick={() => { const c = confirm; setConfirm(null); c.run() }}>{confirm.action}</button>
        </div>
      </div>
    </div>}
  </>
}

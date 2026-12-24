import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import GeofenceMap from './GeofenceMap'

// V27.5: Admin → DC. Manages DC_MASTER (code, name, centre, radius, active) with the same satellite map as Geofence.
// V27.6: dealer group per DC (DC_DEALER) — search the dealer list, add many at once, remove one by one.
type Dc = { dcCode: string; name: string; lat: number | null; lng: number | null; radius: number; active: boolean; updatedAt: string; updatedBy: string; dealerCount?: number }
type DealerOpt = { dealerCode: string; name: string; active: boolean; hasPos: boolean; dc: string }
type Form = { dcCode: string; name: string; lat: string; lng: string; radius: string; active: boolean; isNew: boolean }
type Props = { callApi: (payload: Record<string, unknown>) => Promise<unknown>; switcher: ReactNode; onBack: () => void }
const blank: Form = { dcCode: '', name: '', lat: '', lng: '', radius: '300', active: true, isNew: true }
const radiusPresets = [100, 200, 300, 500, 1000]
const CODE = /^[A-Z0-9-]{2,12}$/
const fix6 = (n: number) => String(Math.round(n * 1e6) / 1e6)
function parseCoords(text: string) {
  const m = text.match(/(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/)
  if (!m) return null
  const lat = Number(m[1]), lng = Number(m[2])
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null
}
const when = (at: string) => {
  const t = Date.parse(at)
  return Number.isFinite(t) ? new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(t) : ''
}

export default function AdminDC({ callApi, switcher, onBack }: Props) {
  const call = async (payload: Record<string, unknown>) => (await callApi(payload)) as { dcs?: Dc[]; dealers?: DealerOpt[] }
  const [screen, setScreen] = useState<'list' | 'edit'>('list')
  const [dcs, setDcs] = useState<Dc[]>([])
  const [loaded, setLoaded] = useState(false)
  const [form, setForm] = useState<Form>(blank)
  const [paste, setPaste] = useState('')
  const [locating, setLocating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null)
  const [confirm, setConfirm] = useState<{ title: string; lines: string[]; action: string; run: () => void } | null>(null)
  const [allDealers, setAllDealers] = useState<DealerOpt[]>([])
  const [membersLoaded, setMembersLoaded] = useState(false)
  const [picker, setPicker] = useState(false)
  const [pickQuery, setPickQuery] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [memberQuery, setMemberQuery] = useState('')
  const locked = useRef(false)

  useEffect(() => { if (!msg) return; const t = window.setTimeout(() => setMsg(null), 3500); return () => window.clearTimeout(t) }, [msg])
  async function run(job: () => Promise<void>) {
    if (locked.current) return
    locked.current = true; setBusy(true)
    try { await job() } catch (e) { setMsg({ text: e instanceof Error ? e.message : 'ทำรายการไม่สำเร็จ', ok: false }) }
    finally { locked.current = false; setBusy(false) }
  }
  async function load() { const d = await call({ op: 'dc_list' }); setDcs(d.dcs ?? []); setLoaded(true) }
  useEffect(() => { void run(load) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function openDc(d: Dc) {
    setForm({ dcCode: d.dcCode, name: d.name, lat: d.lat === null ? '' : String(d.lat), lng: d.lng === null ? '' : String(d.lng), radius: String(d.radius), active: d.active, isNew: false })
    setPaste(''); setScreen('edit')
    setAllDealers([]); setMembersLoaded(false); setMemberQuery('')
    void run(() => loadMembers(d.dcCode))
  }
  async function loadMembers(dcCode: string) {
    const r = await call({ op: 'dc_members', dcCode })
    setAllDealers(r.dealers ?? []); setMembersLoaded(true)
  }
  function openPicker() { setPickQuery(''); setPicked([]); setPicker(true) }
  function togglePick(code: string) { setPicked(p => p.includes(code) ? p.filter(x => x !== code) : [...p, code]) }
  function addPicked() {
    const dc = form.dcCode, codes = picked.slice()
    if (!codes.length) return
    const moving = allDealers.filter(d => codes.includes(d.dealerCode) && d.dc && d.dc !== dc)
    const doAdd = () => void run(async () => {
      await call({ op: 'dc_assign', dcCode: dc, add: codes, remove: [] })
      setPicker(false); setPicked([])
      await loadMembers(dc); await load()
      setMsg({ text: `เพิ่ม ${codes.length} ร้านเข้า ${dc} แล้ว`, ok: true })
    })
    if (moving.length) {
      setConfirm({ title: `ย้าย ${moving.length} ร้านจาก DC อื่น?`, lines: [moving.slice(0, 4).map(d => `${d.dealerCode} (${d.dc})`).join(', ') + (moving.length > 4 ? ` และอีก ${moving.length - 4} ร้าน` : ''), `ร้านเหล่านี้จะย้ายมาอยู่ ${dc}`], action: 'ย้ายมา DC นี้', run: doAdd })
      return
    }
    doAdd()
  }
  function removeMember(d: DealerOpt) {
    const dc = form.dcCode
    setConfirm({ title: 'เอาร้านออกจาก DC?', lines: [`${d.dealerCode}${d.name ? ` · ${d.name}` : ''}`, `ออกจากกลุ่ม ${dc} (ข้อมูลร้านไม่ถูกลบ)`], action: 'เอาออก',
      run: () => void run(async () => {
        await call({ op: 'dc_assign', dcCode: dc, add: [], remove: [d.dealerCode] })
        await loadMembers(dc); await load()
        setMsg({ text: `เอา ${d.dealerCode} ออกแล้ว`, ok: true })
      }) })
  }
  function openNew() { setForm(blank); setPaste(''); setScreen('edit') }

  function usePaste() {
    const c = parseCoords(paste)
    if (!c) { setMsg({ text: /goo\.gl|maps\.app/.test(paste) ? 'ลิงก์ย่อใช้ไม่ได้ ให้กดค้างที่จุดใน Google Maps แล้วคัดลอกพิกัด' : 'ไม่พบพิกัด รูปแบบ เช่น 13.624391, 101.015322', ok: false }); return }
    setForm(f => ({ ...f, lat: fix6(c.lat), lng: fix6(c.lng) })); setPaste(''); setMsg({ text: 'ใส่พิกัดแล้ว', ok: true })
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

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const code = form.dcCode.trim().toUpperCase(), name = form.name.trim()
    if (!CODE.test(code)) { setMsg({ text: 'รหัส DC ใช้ A–Z, 0–9 หรือ - ได้ 2–12 ตัว', ok: false }); return }
    if (!name) { setMsg({ text: 'กรุณาระบุชื่อ DC', ok: false }); return }
    const empty = form.lat.trim() === '' && form.lng.trim() === ''
    if (!empty && !coordsValid) { setMsg({ text: 'พิกัดไม่ถูกต้อง', ok: false }); return }
    if (!Number.isInteger(radius) || radius < 20 || radius > 5000) { setMsg({ text: 'รัศมีต้องอยู่ระหว่าง 20–5,000 เมตร', ok: false }); return }
    const doSave = () => void run(async () => {
      await call({ op: 'dc_save', dcCode: code, dcName: name, lat: empty ? null : lat, lng: empty ? null : lng, radius, active: form.active, isNew: form.isNew })
      await load()
      setMsg({ text: form.isNew ? `เพิ่ม DC ${code} แล้ว` : 'บันทึก DC แล้ว', ok: true })
      if (form.isNew) setForm(f => ({ ...f, dcCode: code, isNew: false }))
    })
    const before = dcs.find(d => d.dcCode === code)
    if (before?.active && !form.active) { setConfirm({ title: 'ปิดใช้งาน DC?', lines: [`${code} · ${name}`, 'ข้อมูลยังอยู่ครบ เปิดกลับได้ภายหลัง'], action: 'ปิดใช้งาน', run: doSave }); return }
    doSave()
  }

  const members = allDealers.filter(d => d.dc === form.dcCode).sort((a, b) => a.dealerCode.localeCompare(b.dealerCode))
  const mq = memberQuery.trim().toLowerCase()
  const shownMembers = members.filter(d => !mq || `${d.dealerCode} ${d.name}`.toLowerCase().includes(mq))
  const pq = pickQuery.trim().toLowerCase()
  const options = allDealers.filter(d => d.dc !== form.dcCode && (!pq || `${d.dealerCode} ${d.name}`.toLowerCase().includes(pq)))
    .sort((a, b) => (a.dc ? 1 : 0) - (b.dc ? 1 : 0) || a.dealerCode.localeCompare(b.dealerCode))
  const freeShown = options.filter(d => !d.dc && d.active).map(d => d.dealerCode)
  const LIMIT = 150

  const back = (sub: boolean, onClick: () => void) => <button type="button" aria-label="กลับ" data-scanex-back={sub ? 'modal' : 'true'} className="sx-adm__back scanex-back-icon" onClick={onClick}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
  const icon = <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 21V9l9-5 9 5v12" /><path d="M7 21v-7h10v7M7 17h10" /></svg>
  const pin = <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z" /><circle cx="12" cy="9.5" r="2.5" /></svg>

  return <>
    {screen === 'list' && <>
      <header className="sx-adm__bar">
        {back(false, onBack)}
        <div className="sx-adm__title"><h1>Admin</h1><small>ศูนย์กระจายสินค้า (DC)</small></div>
        <button type="button" className="sx-adm__icon" aria-label="รีเฟรช" disabled={busy} onClick={() => void run(load)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" /></svg>
        </button>
      </header>
      {switcher}
      {!loaded && busy && <p className="sx-adm__muted">กำลังโหลด…</p>}
      {!loaded && !busy && <div className="sx-adm__empty"><p>{msg?.text ?? 'โหลดข้อมูลไม่สำเร็จ'}</p><button type="button" className="sx-adm__primary" onClick={() => void run(load)}>ลองใหม่</button></div>}
      {loaded && <>
        <ul className="sx-adm__list" aria-busy={busy}>
          {dcs.map(d => <li key={d.dcCode}>
            <button type="button" className={`sx-adm__user${d.active ? '' : ' is-off'}`} onClick={() => openDc(d)}>
              <span className={`sx-adm__avatar sx-geo__pin${d.lat === null ? ' is-warn' : ''}`} aria-hidden="true">{icon}</span>
              <span className="sx-adm__who"><b>{d.dcCode} · {d.name}</b>
                <small>{d.dealerCount ?? 0} ร้าน · {d.lat === null ? 'ยังไม่มีพิกัด' : `รัศมี ${d.radius.toLocaleString('th-TH')} ม.`}{d.updatedAt ? ` · แก้ ${when(d.updatedAt)}` : ''}</small></span>
              <span className="sx-adm__tags">
                {d.lat === null && <span className="sx-adm__tag is-warn">ไม่มีพิกัด</span>}
                {!d.active && <span className="sx-adm__tag is-off">ปิด</span>}
              </span>
              <svg className="sx-adm__chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
            </button>
          </li>)}
          {!dcs.length && <li className="sx-adm__muted">ยังไม่มี DC กด “เพิ่ม DC” เพื่อเริ่ม</li>}
        </ul>
        <button type="button" className="sx-adm__fab" disabled={busy} onClick={openNew}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>เพิ่ม DC
        </button>
      </>}
    </>}

    {screen === 'edit' && <>
      <header className="sx-adm__bar">{back(true, () => setScreen('list'))}
        <div className="sx-adm__title"><h1>{form.isNew ? 'เพิ่ม DC' : form.dcCode}</h1><small>{form.isNew ? 'ศูนย์กระจายสินค้าใหม่' : form.name}</small></div></header>
      <form className="sx-adm__form" onSubmit={save}>
        <section className="sx-adm__card sx-adm__form">
          <label>รหัส DC<input required readOnly={!form.isNew} autoCapitalize="characters" maxLength={12} placeholder="เช่น TPCAP-LSP" value={form.dcCode} onChange={e => setForm({ ...form, dcCode: e.target.value.toUpperCase() })} /></label>
          <label>ชื่อ DC<input required maxLength={120} placeholder="ชื่อที่แสดง" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
        </section>

        <section className="sx-adm__card sx-adm__form">
          <h2 className="sx-adm__h2">ตำแหน่งและรัศมี</h2>
          <GeofenceMap key={form.dcCode || 'new'} lat={coordsValid ? lat : null} lng={coordsValid ? lng : null}
            radius={Number.isFinite(radius) && radius >= 20 ? Math.min(5000, Math.round(radius)) : 300} points={[]}
            fallback={{ lat: 13.7563, lng: 100.5018 }} onPick={(la, ln) => setForm(f => ({ ...f, lat: fix6(la), lng: fix6(ln) }))} />
          <button type="button" className="sx-adm__primary sx-geo__here" disabled={locating} onClick={useHere}>{pin}{locating ? 'กำลังอ่าน GPS…' : 'ใช้ตำแหน่งปัจจุบัน'}</button>
          <div className="sx-geo__paste">
            <input placeholder="วางพิกัด เช่น 13.624391, 101.015322" aria-label="วางพิกัดหรือลิงก์ Google Maps" value={paste} onChange={e => setPaste(e.target.value)} />
            <button type="button" className="sx-adm__ghost" disabled={!paste.trim()} onClick={usePaste}>ใช้</button>
          </div>
          <div className="sx-geo__two">
            <label>Latitude<input inputMode="decimal" placeholder="13.xxxxxx" value={form.lat} onChange={e => setForm({ ...form, lat: e.target.value })} /></label>
            <label>Longitude<input inputMode="decimal" placeholder="100.xxxxxx" value={form.lng} onChange={e => setForm({ ...form, lng: e.target.value })} /></label>
          </div>
          <div className="sx-adm__chips">{radiusPresets.map(r => <button key={r} type="button" className={form.radius === String(r) ? 'is-on' : ''} onClick={() => setForm({ ...form, radius: String(r) })}>{r.toLocaleString('th-TH')} ม.</button>)}</div>
          <label>รัศมี (เมตร)<input type="number" inputMode="numeric" min={20} max={5000} step={1} value={form.radius} onChange={e => setForm({ ...form, radius: e.target.value })} /></label>
          <div className="sx-geo__links">
            {coordsValid && <a className="sx-adm__ghost" href={`https://www.google.com/maps?q=${lat},${lng}`} target="_blank" rel="noopener noreferrer">เปิดใน Google Maps</a>}
            {(form.lat || form.lng) && <button type="button" className="sx-adm__ghost" onClick={() => setForm(f => ({ ...f, lat: '', lng: '' }))}>ล้างพิกัด</button>}
          </div>
        </section>

        <section className="sx-adm__card sx-adm__switch">
          <span><b>เปิดใช้งาน</b><small>{form.active ? 'ใช้งานอยู่' : 'ปิดอยู่'}</small></span>
          <button type="button" role="switch" aria-checked={form.active} aria-label="เปิดใช้งาน DC" className={form.active ? 'is-on' : ''} onClick={() => setForm({ ...form, active: !form.active })}><i /></button>
        </section>
        <button className="sx-adm__primary" disabled={busy} type="submit">{busy ? 'กำลังบันทึก…' : form.isNew ? 'เพิ่ม DC' : 'บันทึก DC'}</button>
      </form>
      {form.isNew
        ? <p className="sx-adm__card sx-adm__muted">บันทึก DC ก่อน แล้วจึงเพิ่ม Dealer เข้ากลุ่มได้</p>
        : <section className="sx-adm__card sx-adm__form">
          <div className="sx-dc__head">
            <h2 className="sx-adm__h2">Dealer ในกลุ่มนี้ <b>{members.length}</b></h2>
            <button type="button" className="sx-adm__ghost sx-dc__add" disabled={busy || !membersLoaded} onClick={openPicker}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>เพิ่ม Dealer</button>
          </div>
          {members.length > 8 && <div className="sx-adm__search">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
            <input type="search" placeholder="ค้นหาในกลุ่ม" aria-label="ค้นหา Dealer ในกลุ่ม" value={memberQuery} onChange={e => setMemberQuery(e.target.value)} />
          </div>}
          {!membersLoaded && <p className="sx-adm__muted">กำลังโหลดรายชื่อ…</p>}
          {membersLoaded && <ul className="sx-dc__members">
            {shownMembers.map(d => <li key={d.dealerCode}>
              <span className="sx-adm__who"><b>{d.dealerCode}{d.name ? ` · ${d.name}` : ''}</b>
                {(!d.hasPos || !d.active) && <small>{!d.active ? 'ปิดใช้งาน' : 'ยังไม่มีพิกัด'}</small>}</span>
              <button type="button" className="sx-dc__x" aria-label={`เอา ${d.dealerCode} ออก`} disabled={busy} onClick={() => removeMember(d)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
            </li>)}
            {!members.length && <li className="sx-adm__muted">ยังไม่มี Dealer ในกลุ่ม กด “เพิ่ม Dealer”</li>}
            {members.length > 0 && !shownMembers.length && <li className="sx-adm__muted">ไม่พบร้านที่ค้นหา</li>}
          </ul>}
        </section>}
    </>}

    {picker && <div className="sx-adm__modal" role="dialog" aria-modal="true" aria-labelledby="sx-dc-pick">
      <div className="sx-adm__sheet sx-dc__picker">
        <h2 id="sx-dc-pick">เพิ่ม Dealer เข้า {form.dcCode}</h2>
        <div className="sx-adm__search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
          <input type="search" autoFocus placeholder="ค้นหารหัสหรือชื่อร้าน" aria-label="ค้นหา Dealer" value={pickQuery} onChange={e => setPickQuery(e.target.value)} />
        </div>
        {freeShown.length > 1 && <button type="button" className="sx-adm__ghost" onClick={() => setPicked(p => [...new Set([...p, ...freeShown.slice(0, 500)])])}>
          เลือกร้านที่ยังไม่มี DC ทั้งหมด ({Math.min(freeShown.length, 500)})</button>}
        <ul className="sx-dc__options">
          {options.slice(0, LIMIT).map(d => {
            const on = picked.includes(d.dealerCode)
            return <li key={d.dealerCode}>
              <button type="button" role="checkbox" aria-checked={on} className={`sx-dc__opt${on ? ' is-on' : ''}`} onClick={() => togglePick(d.dealerCode)}>
                <i aria-hidden="true">{on && <svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10" /></svg>}</i>
                <span className="sx-adm__who"><b>{d.dealerCode}{d.name ? ` · ${d.name}` : ''}</b>
                  {(d.dc || !d.hasPos || !d.active) && <small>{[d.dc && `อยู่ DC ${d.dc}`, !d.active && 'ปิดใช้งาน', !d.hasPos && 'ไม่มีพิกัด'].filter(Boolean).join(' · ')}</small>}</span>
              </button>
            </li>
          })}
          {!options.length && <li className="sx-adm__muted">{allDealers.length ? 'ไม่พบร้านที่ค้นหา' : 'ยังไม่มี Dealer ใน DEALER_MASTER'}</li>}
          {options.length > LIMIT && <li className="sx-adm__muted">แสดง {LIMIT} จาก {options.length} ร้าน พิมพ์ค้นหาเพื่อกรอง</li>}
        </ul>
        <div className="sx-adm__row">
          <button type="button" data-scanex-back="modal" className="sx-adm__ghost" onClick={() => setPicker(false)}>ยกเลิก</button>
          <button type="button" className="sx-adm__primary" disabled={busy || !picked.length} onClick={addPicked}>{picked.length ? `เพิ่ม ${picked.length} ร้าน` : 'เลือกร้าน'}</button>
        </div>
      </div>
    </div>}
    {msg && <div className={`sx-adm__toast${msg.ok ? ' is-ok' : ' is-bad'}`} role="status" aria-live="polite">{msg.text}</div>}
    {confirm && <div className="sx-adm__modal" role="dialog" aria-modal="true" aria-labelledby="sx-dc-confirm">
      <div className="sx-adm__sheet">
        <h2 id="sx-dc-confirm">{confirm.title}</h2>
        {confirm.lines.map((l, i) => <p key={i}>{l}</p>)}
        <div className="sx-adm__row">
          <button type="button" data-scanex-back="modal" className="sx-adm__ghost" onClick={() => setConfirm(null)}>ยกเลิก</button>
          <button type="button" className="sx-adm__danger" onClick={() => { const c = confirm; setConfirm(null); c.run() }}>{confirm.action}</button>
        </div>
      </div>
    </div>}
  </>
}

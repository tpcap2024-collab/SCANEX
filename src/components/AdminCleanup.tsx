import { useEffect, useRef, useState, type ReactNode } from 'react'
import './AdminCleanup.css'

// V28.7: Admin > Cleanup. Preview (date + Route) first, then delete. Apps Script exports every day to CSV before deleting.
type Status = 'done' | 'delivering' | 'loading' | 'unknown' | ''
type RouteRow = { route: string; status: Status; rows: number; photos: number; tabs: Record<string, number> }
type Day = { date: string; rows: number; photos: number; routes: RouteRow[] }
type Preview = {
  protected?: boolean; newestAllowed?: string; range?: { from: string; to: string }; found?: number; unparsed?: number
  photos?: number; csvFiles?: number; unclosed?: number; tabs?: { tab: string; rows: number }[]; days?: Day[]; truncated?: boolean
}
type RunReply = { changed?: boolean; found?: number; deleted?: number; remaining?: number; partial?: boolean; photos?: number; csvFiles?: number; failed?: string[]; protected?: boolean }
type Props = { callApi: (payload: Record<string, unknown>) => Promise<unknown>; switcher: ReactNode; onBack: () => void }
type Scope = { mode: 'older'; days: number } | { mode: 'range'; from: string; to: string }

const tabLabel: Record<string, string> = {
  LOADING_OCR_TEST: 'สแกนขึ้น', DELIVERY: 'ส่งอะไหล่', DELIVERY_CHECKIN: 'เช็กอินร้าน', DC_CHECKIN: 'เช็กอิน DC', OCR_CORRECTION: 'แก้รหัส OCR',
  QUEST_PHOTO: 'รูปเควส', TRIPS: 'เที่ยว', DELIVERY_CONFIRM: 'ยืนยันจบเที่ยว', LOADING_DELETED: 'บันทึกการลบ',
}
const statusLabel: Record<string, string> = { done: 'จบเที่ยวแล้ว', delivering: 'ยังส่งไม่จบ', loading: 'ยังไม่ยืนยันขึ้นรถ', unknown: 'ไม่มีสถานะ' }
const MIN_DAYS = 2
const bangkokDay = (offset = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date(Date.now() + offset * 86400000))
const thaiDay = (date: string) => {
  const t = Date.parse(`${date}T12:00:00+07:00`)
  return Number.isFinite(t) ? new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', weekday: 'short', day: 'numeric', month: 'short', year: '2-digit' }).format(t) : date
}
const n = (v: number) => v.toLocaleString('th-TH')

export default function AdminCleanup({ callApi, switcher, onBack }: Props) {
  const newest = bangkokDay(-(MIN_DAYS + 1))
  const [mode, setMode] = useState<'older' | 'range'>('older')
  const [days, setDays] = useState('7')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [scope, setScope] = useState<Scope | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<{ deleted: number; total: number } | null>(null)
  const [result, setResult] = useState<{ deleted: number; photos: number; csvFiles: number; failed: string[]; remaining: number; stopped: boolean } | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null)
  const alive = useRef(true)
  const stop = useRef(false)

  useEffect(() => { alive.current = true; return () => { alive.current = false; stop.current = true } }, [])
  useEffect(() => { if (!msg) return; const t = window.setTimeout(() => setMsg(null), 4500); return () => window.clearTimeout(t) }, [msg])

  const call = async (payload: Record<string, unknown>) => (await callApi(payload)) as Record<string, unknown>
  const fail = (e: unknown) => { if (alive.current) setMsg({ text: e instanceof Error ? e.message : 'ทำรายการไม่สำเร็จ', ok: false }) }
  function resetResults() { setPreview(null); setScope(null); setResult(null); setProgress(null) }

  function readScope(): Scope | null {
    if (mode === 'older') {
      const d = Number(days)
      if (!Number.isInteger(d) || d < MIN_DAYS || d > 3650) { setMsg({ text: `ระบุจำนวนวันเป็นเลขเต็ม ตั้งแต่ ${MIN_DAYS} ขึ้นไป`, ok: false }); return null }
      return { mode: 'older', days: d }
    }
    if (!/^\d{4}-\d\d-\d\d$/.test(from) || !/^\d{4}-\d\d-\d\d$/.test(to)) { setMsg({ text: 'เลือกวันที่เริ่มและวันที่สิ้นสุด', ok: false }); return null }
    if (from > to) { setMsg({ text: 'วันที่เริ่มต้องไม่หลังวันที่สิ้นสุด', ok: false }); return null }
    if (to > newest) { setMsg({ text: `ลบได้ถึงวันที่ ${thaiDay(newest)} เท่านั้น`, ok: false }); return null }
    return { mode: 'range', from, to }
  }

  async function loadPreview() {
    const s = readScope()
    if (!s || busy) return
    setBusy(true); resetResults()
    try {
      const r = (await call({ op: 'cleanup_preview', ...s })) as Preview
      if (!alive.current) return
      if (r.protected) { setMsg({ text: `ลบได้ถึงวันที่ ${thaiDay(r.newestAllowed ?? newest)} เท่านั้น`, ok: false }); return }
      setPreview(r); setScope(s)
    } catch (e) { fail(e) } finally { if (alive.current) setBusy(false) }
  }

  async function runDelete() {
    if (!scope || !preview || busy) return
    const total = preview.found ?? 0
    setConfirmOpen(false); setTyped(''); setBusy(true); setResult(null); setProgress({ deleted: 0, total }); stop.current = false
    let deleted = 0, photos = 0, csvFiles = 0, remaining = total, resume = false, guard = 0
    const failed = new Set<string>()
    try {
      while (guard++ < 300 && alive.current) {
        const r = (await call({ op: 'cleanup_run', ...scope, ...(resume ? { resume: true } : { expect: total }) })) as RunReply
        if (r.protected) { setMsg({ text: 'ช่วงนี้อยู่ในช่วงที่ป้องกันไว้', ok: false }); break }
        if (r.changed) { setMsg({ text: 'ข้อมูลเปลี่ยนไประหว่างดูตัวอย่าง ยังไม่ได้ลบ กรุณาดูตัวอย่างใหม่', ok: false }); resetResults(); return }
        deleted += r.deleted ?? 0; photos += r.photos ?? 0; csvFiles += r.csvFiles ?? 0; remaining = r.remaining ?? 0
        ;(r.failed ?? []).forEach(t => failed.add(t))
        if (alive.current) setProgress({ deleted, total })
        if (!r.partial) break
        if (stop.current) break
        resume = true
      }
      if (!alive.current) return
      setResult({ deleted, photos, csvFiles, failed: [...failed], remaining, stopped: stop.current && remaining > 0 })
      setPreview(null)
    } catch (e) {
      fail(e)
      if (alive.current) { setResult({ deleted, photos, csvFiles, failed: [...failed], remaining, stopped: true }); setPreview(null) }
    } finally { if (alive.current) { setBusy(false); setProgress(null) } }
  }

  const back = <button type="button" aria-label="กลับ" data-scanex-back="true" className="sx-adm__back scanex-back-icon" onClick={onBack}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
  const found = preview?.found ?? 0

  return <>
    <header className="sx-adm__bar">
      {back}
      <div className="sx-adm__title"><h1>Admin</h1><small>ลบข้อมูลเก่า</small></div>
    </header>
    {switcher}

    <section className="sx-adm__card sx-adm__form">
      <h2 className="sx-adm__h2">ขอบเขตที่จะลบ</h2>
      <div className="sx-adm__chips" role="tablist" aria-label="วิธีเลือก">
        <button type="button" role="tab" aria-selected={mode === 'older'} className={mode === 'older' ? 'is-on' : ''} disabled={busy} onClick={() => { setMode('older'); resetResults() }}>เก่ากว่า … วัน</button>
        <button type="button" role="tab" aria-selected={mode === 'range'} className={mode === 'range' ? 'is-on' : ''} disabled={busy} onClick={() => { setMode('range'); resetResults() }}>เลือกช่วงวันที่</button>
      </div>
      {mode === 'older' ? <>
        <div className="sx-adm__chips">{[7, 14, 30].map(d => <button key={d} type="button" className={days === String(d) ? 'is-on' : ''} disabled={busy} onClick={() => { setDays(String(d)); resetResults() }}>{d} วัน</button>)}</div>
        <label>เก่ากว่า (วัน) <small>ขั้นต่ำ {MIN_DAYS}</small>
          <input type="number" inputMode="numeric" min={MIN_DAYS} max={3650} step={1} value={days} disabled={busy} onChange={e => { setDays(e.target.value); resetResults() }} />
        </label>
      </> : <div className="sx-cln__dates">
        <label>ตั้งแต่<input type="date" max={newest} value={from} disabled={busy} onChange={e => { setFrom(e.target.value); resetResults() }} /></label>
        <label>ถึง<input type="date" max={newest} value={to} disabled={busy} onChange={e => { setTo(e.target.value); resetResults() }} /></label>
      </div>}
      <p className="sx-cln__protect">ป้องกันไว้เสมอ: ข้อมูลตั้งแต่ <b>{thaiDay(bangkokDay(-MIN_DAYS))}</b> ถึงวันนี้ เพราะคนขับยังส่งของเที่ยวที่ขึ้นไว้ย้อนหลังได้ 2 วัน</p>
      <button type="button" className="sx-adm__primary" disabled={busy} onClick={() => void loadPreview()}>{busy && !progress ? 'กำลังตรวจสอบ…' : 'ดูตัวอย่างก่อนลบ'}</button>
    </section>

    <section className="sx-adm__card sx-cln__rules">
      <b>ระบบจะทำอย่างไร</b>
      <ul>
        <li>ส่งออกข้อมูลเป็นไฟล์ CSV รายวันลง Drive ก่อน แล้วอ่านกลับมาตรวจ ถ้าวันไหนส่งออกไม่สำเร็จ วันนั้นจะไม่ถูกลบ</li>
        <li>ไม่ลบแต้ม ผู้ใช้ รายชื่อ Dealer / DC และพิกัด</li>
        <li>รูปเควสของวันที่ลบจะย้ายไปถังขยะของ Drive กู้คืนได้ภายใน 30 วัน</li>
        <li>บันทึกผู้สั่งลบลงชีต ADMIN_AUDIT และ CLEANUP_LOG</li>
      </ul>
    </section>

    {progress && <section className="sx-adm__card sx-cln__progress" role="status" aria-live="polite">
      <b>กำลังลบ… {n(progress.deleted)} / {n(progress.total)} แถว</b>
      <div className="sx-cln__bar" aria-hidden="true"><i style={{ width: `${progress.total ? Math.min(100, Math.round(progress.deleted * 100 / progress.total)) : 0}%` }} /></div>
      <small>ระบบลบทีละช่วง อย่าปิดหน้านี้จนกว่าจะเสร็จ</small>
      <button type="button" className="sx-adm__ghost" onClick={() => { stop.current = true }}>หยุดหลังจบช่วงนี้</button>
    </section>}

    {result && <section className={`sx-adm__card sx-cln__result${result.remaining > 0 || result.failed.length ? ' is-warn' : ''}`} role="status">
      <b>{result.remaining > 0 ? (result.stopped ? 'หยุดก่อนเสร็จ' : 'ลบได้บางส่วน') : 'ลบเสร็จแล้ว'}</b>
      <p>ลบแล้ว {n(result.deleted)} แถว · ส่งออก CSV {n(result.csvFiles)} ไฟล์ · รูปเควสไปถังขยะ {n(result.photos)} รูป</p>
      {result.remaining > 0 && <p>ยังเหลือ {n(result.remaining)} แถว{result.failed.length ? '' : ' กด “ดูตัวอย่างก่อนลบ” แล้วลบต่อได้'}</p>}
      {result.failed.length > 0 && <p>ส่งออก CSV ไม่สำเร็จ จึงไม่ลบ: {result.failed.map(t => tabLabel[t] ?? t).join(', ')} ตรวจสิทธิ์ Drive แล้วลองใหม่</p>}
    </section>}

    {preview && !busy && <section className="sx-cln__preview" aria-live="polite">
      <div className="sx-cln__stats">
        <div><b>{n(found)}</b><small>แถวที่จะลบ</small></div>
        <div><b>{n(preview.days?.length ?? 0)}</b><small>วัน</small></div>
        <div><b>{n(preview.photos ?? 0)}</b><small>รูปเควส</small></div>
        <div><b>{n(preview.csvFiles ?? 0)}</b><small>ไฟล์ CSV ที่จะสร้าง</small></div>
      </div>
      {preview.range && <p className="sx-cln__range">{preview.range.from ? `${thaiDay(preview.range.from)} – ` : 'ตั้งแต่ต้น – '}{thaiDay(preview.range.to)}</p>}
      {(preview.unclosed ?? 0) > 0 && <p className="sx-cln__warn" role="alert">⚠ มี {n(preview.unclosed ?? 0)} เที่ยวที่ยังไม่จบอยู่ในรายการนี้ ตรวจสอบสถานะข้างล่างก่อนลบ</p>}
      {(preview.unparsed ?? 0) > 0 && <p className="sx-cln__note">มี {n(preview.unparsed ?? 0)} แถวที่อ่านวันที่ไม่ได้ จะไม่ถูกลบ</p>}
      {!found && <p className="sx-adm__card sx-adm__muted">ไม่มีข้อมูลในช่วงนี้</p>}
      {found > 0 && <ul className="sx-cln__days">
        {(preview.days ?? []).map(d => <li key={d.date}>
          <div className="sx-cln__dayhead"><b>{thaiDay(d.date)}</b><span>{n(d.rows)} แถว{d.photos ? ` · ${n(d.photos)} รูป` : ''}</span></div>
          <ul className="sx-cln__routes">
            {d.routes.map(r => <li key={`${d.date}-${r.route}`}>
              <div className="sx-cln__routehead">
                <b>{r.route || 'ไม่ระบุ Route'}</b>
                {r.status && <span className={`sx-adm__tag ${r.status === 'done' ? 'is-ok' : 'is-warn'}`}>{statusLabel[r.status] ?? r.status}</span>}
                <span className="sx-cln__count">{n(r.rows)} แถว{r.photos ? ` · ${n(r.photos)} รูป` : ''}</span>
              </div>
              <small>{Object.entries(r.tabs).map(([t, c]) => `${tabLabel[t] ?? t} ${n(c)}`).join(' · ')}</small>
            </li>)}
          </ul>
        </li>)}
      </ul>}
      {preview.truncated && <p className="sx-cln__note">แสดงรายละเอียดบางส่วน แต่การลบจะรวมทุกแถวในช่วงนี้</p>}
      {found > 0 && <button type="button" className="sx-adm__danger" onClick={() => { setTyped(''); setConfirmOpen(true) }}>ลบข้อมูลทั้งหมดนี้ ({n(found)} แถว)</button>}
    </section>}

    {msg && <div className={`sx-adm__toast${msg.ok ? ' is-ok' : ' is-bad'}`} role="status" aria-live="polite">{msg.text}</div>}
    {confirmOpen && preview && <div className="sx-adm__modal" role="dialog" aria-modal="true" aria-labelledby="sx-cln-confirm">
      <div className="sx-adm__sheet">
        <h2 id="sx-cln-confirm">ยืนยันลบข้อมูล</h2>
        <p>{preview.range?.from ? `${thaiDay(preview.range.from)} – ` : 'ตั้งแต่ต้น – '}{thaiDay(preview.range?.to ?? '')}</p>
        <p>{n(found)} แถว · {n(preview.days?.length ?? 0)} วัน · {n(preview.photos ?? 0)} รูปเควส</p>
        {(preview.unclosed ?? 0) > 0 && <p className="sx-cln__warn">⚠ รวม {n(preview.unclosed ?? 0)} เที่ยวที่ยังไม่จบ</p>}
        <p>ลบแล้วกู้จากไฟล์ CSV ใน Drive เท่านั้น พิมพ์คำว่า <b>ลบ</b> เพื่อยืนยัน</p>
        <input className="sx-cln__type" value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" aria-label="พิมพ์คำว่า ลบ" placeholder="ลบ" />
        <div className="sx-adm__row">
          <button type="button" data-scanex-back="modal" className="sx-adm__ghost" onClick={() => setConfirmOpen(false)}>ยกเลิก</button>
          <button type="button" className="sx-adm__danger" disabled={typed.trim() !== 'ลบ'} onClick={() => void runDelete()}>ลบ</button>
        </div>
      </div>
    </div>}
  </>
}

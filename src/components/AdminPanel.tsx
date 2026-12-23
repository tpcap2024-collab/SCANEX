import { useEffect, useRef, useState, type FormEvent } from 'react'
import { postApi } from '../session'
import './AdminPanel.css'

// V27.0a: Admin UI redesigned for phones — list → user detail (info / points) → add user, each its own screen.
type User = { employeeId: string; name: string; phone: string; active: boolean; role: 'ADMIN' | 'DRIVER' }
type Adjustment = { id: string; kind: 'deduct' | 'restore'; reason: string; actor: string; points: number; at: string; restored: boolean; ref?: string }
type Reply = { ok?: boolean; error?: string; users?: User[]; total?: number; adjustments?: Adjustment[] }
export async function adminCall(token: string, payload: Record<string, unknown>) {
  const { status, data } = await postApi('/api/admin', payload, token)
  return { status, data: (data ?? {}) as Reply }
}
type Screen = 'list' | 'add' | 'user'
type Filter = 'all' | 'active' | 'off'
type Confirm = { title: string; lines: string[]; action: string; danger?: boolean; run: () => void }
const blank: User = { employeeId: '', name: '', phone: '', active: true, role: 'DRIVER' }
const emptyDetail = { total: 0, adjustments: [] as Adjustment[] }
const reasonPresets = ['สแกนไม่ครบ', 'ส่งผิดร้าน', 'รูปเควสไม่ถูกต้อง', 'ไม่ยืนยันงาน']
const amountPresets = [1, 5, 10]
const errors: Record<string, string> = {
  conflict: 'รหัสพนักงานนี้มีอยู่แล้ว หรือรายการซ้ำ', invalid_admin_request: 'ข้อมูลไม่ถูกต้อง หรือแต้มไม่พอ',
  already_restored: 'รายการนี้คืนแต้มแล้ว', not_found: 'ไม่พบรายการ', busy_retry: 'ระบบกำลังทำงาน กรุณาลองใหม่',
}
const when = (at: string) => {
  const t = Date.parse(at)
  return Number.isFinite(t) ? new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(t) : at
}
const initials = (name: string, id: string) => (name.trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2) || id.slice(-2)).toUpperCase()

function Back({ onClick, sub }: { onClick: () => void; sub: boolean }) {
  return <button type="button" aria-label="กลับ" data-scanex-back={sub ? 'modal' : 'true'} className="sx-adm__back scanex-back-icon" onClick={onClick}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
  </button>
}

export default function AdminPanel({ token, theme, onBack, onExpired }: { token: string; theme: string; onBack: () => void; onExpired: () => void }) {
  const [screen, setScreen] = useState<Screen>('list')
  const [tab, setTab] = useState<'info' | 'points'>('info')
  const [users, setUsers] = useState<User[]>([])
  const [form, setForm] = useState<User>(blank)
  const [password, setPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [busy, setBusy] = useState(false)
  const [allowed, setAllowed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null)
  const [detail, setDetail] = useState(emptyDetail)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [reference, setReference] = useState('')
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const locked = useRef(false)
  const retry = useRef({ key: '', id: '' })

  useEffect(() => {
    if (!msg) return
    const t = window.setTimeout(() => setMsg(null), 3500)
    return () => window.clearTimeout(t)
  }, [msg])

  async function call(payload: Record<string, unknown>) {
    const r = await adminCall(token, payload)
    if (r.status === 401) { onExpired(); throw new Error('เซสชันหมดอายุ') }
    if (r.status === 403) { setAllowed(false); setUsers([]); setDetail(emptyDetail); setScreen('list'); throw new Error('ไม่มีสิทธิ์ Admin') }
    if (r.status !== 200 || !r.data.ok) throw new Error(errors[r.data.error ?? ''] ?? 'เชื่อมต่อไม่สำเร็จ กรุณาลองอีกครั้ง')
    return r.data
  }
  async function run(job: () => Promise<void>) {
    if (locked.current) return
    locked.current = true; setBusy(true)
    try { await job() } catch (e) { setMsg({ text: e instanceof Error ? e.message : 'ทำรายการไม่สำเร็จ', ok: false }) }
    finally { locked.current = false; setBusy(false) }
  }
  async function load() { const d = await call({ op: 'list' }); setUsers(d.users ?? []); setAllowed(true); setLoaded(true) }
  async function loadDetail(target: string) { const d = await call({ op: 'detail', target }); setDetail({ total: d.total ?? 0, adjustments: d.adjustments ?? [] }) }
  useEffect(() => { void run(load) }, [token]) // eslint-disable-line react-hooks/exhaustive-deps

  function resetPoints() { setAmount(''); setReason(''); setReference(''); retry.current = { key: '', id: '' } }
  function openUser(u: User) {
    setForm(u); setTab('info'); resetPoints(); setDetail(emptyDetail); setScreen('user')
    void run(() => loadDetail(u.employeeId))
  }
  function openAdd() { setForm(blank); setPassword(''); setShowPw(false); setScreen('add') }
  function toList() { setScreen('list'); setForm(blank); setPassword(''); resetPoints() }

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const creating = screen === 'add'
    const target = form.employeeId.trim().toUpperCase(), name = form.name.trim()
    const doSave = () => void run(async () => {
      await call({ op: creating ? 'create' : 'update', target, name, phone: form.phone.trim(), enabled: form.active, ...(creating ? { password } : {}) })
      await load()
      setMsg({ text: creating ? `เพิ่ม ${target} แล้ว` : 'บันทึกข้อมูลแล้ว', ok: true })
      if (creating) toList()
    })
    const before = users.find(u => u.employeeId === target)
    if (!creating && before?.active && !form.active) {
      setConfirm({ title: 'ปิดใช้งานบัญชี?', lines: [`${target} · ${name}`, 'จะเข้าสู่ระบบไม่ได้ แต่ประวัติและแต้มยังอยู่ครบ'], action: 'ปิดใช้งาน', danger: true, run: doSave })
      return
    }
    doSave()
  }

  function submitPoints(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const original = detail.adjustments.find(x => x.id === reference && x.kind === 'deduct' && !x.restored)
    const n = Number(amount)
    const delta = reference ? -(original?.points ?? 0) : -n
    if (!reason.trim()) { setMsg({ text: 'กรุณาระบุเหตุผล', ok: false }); return }
    if (!reference && (!Number.isInteger(n) || n < 1 || n > 10000)) { setMsg({ text: 'ระบุจำนวนแต้ม 1–10,000', ok: false }); return }
    if (!delta || detail.total + delta < 0) { setMsg({ text: 'แต้มไม่พอสำหรับการหัก', ok: false }); return }
    const payload = { op: reference ? 'restore' : 'deduct', target: form.employeeId, reference, amount: n, reason: reason.trim() }
    const key = JSON.stringify(payload)
    if (retry.current.key !== key) retry.current = { key, id: crypto.randomUUID() }
    setConfirm({
      title: reference ? 'ยืนยันคืนแต้ม' : 'ยืนยันหักแต้ม',
      lines: [`${form.name} (${form.employeeId})`, `${detail.total.toLocaleString('th-TH')} → ${(detail.total + delta).toLocaleString('th-TH')} แต้ม`, `เหตุผล: ${payload.reason}`],
      action: reference ? `คืน +${delta}` : `หัก ${delta}`, danger: !reference,
      run: () => void run(async () => {
        await call({ ...payload, requestId: retry.current.id })
        resetPoints(); await loadDetail(form.employeeId)
        setMsg({ text: reference ? 'คืนแต้มแล้ว' : 'หักแต้มแล้ว', ok: true })
      }),
    })
  }

  const q = query.trim().toLowerCase()
  const shown = users
    .filter(u => filter === 'all' || (filter === 'active' ? u.active : !u.active))
    .filter(u => !q || `${u.employeeId} ${u.name} ${u.phone}`.toLowerCase().includes(q))
  const counts = { all: users.length, active: users.filter(u => u.active).length, off: users.filter(u => !u.active).length }
  const editingAdmin = screen === 'user' && form.role === 'ADMIN'
  const restoring = detail.adjustments.find(x => x.id === reference)

  return <main className="sx-adm" data-scanex-theme={theme} lang="th">
    {screen === 'list' && <>
      <header className="sx-adm__bar">
        <Back sub={false} onClick={onBack} />
        <div className="sx-adm__title"><h1>Admin</h1><small>จัดการผู้ใช้และแต้ม</small></div>
        <button type="button" className="sx-adm__icon" aria-label="รีเฟรช" disabled={busy} onClick={() => void run(load)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" /></svg>
        </button>
      </header>
      {!allowed && loaded === false && busy && <p className="sx-adm__muted">กำลังโหลด…</p>}
      {!allowed && !busy && <div className="sx-adm__empty"><p>{msg?.text ?? 'โหลดข้อมูลไม่สำเร็จ'}</p><button type="button" className="sx-adm__primary" onClick={() => void run(load)}>ลองใหม่</button></div>}
      {allowed && <>
        <div className="sx-adm__search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
          <input type="search" placeholder="ค้นหารหัส ชื่อ หรือเบอร์โทร" aria-label="ค้นหาผู้ใช้" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        <div className="sx-adm__chips" role="tablist" aria-label="กรองสถานะ">
          {(['all', 'active', 'off'] as Filter[]).map(f => <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? 'is-on' : ''} onClick={() => setFilter(f)}>
            {f === 'all' ? 'ทั้งหมด' : f === 'active' ? 'ใช้งาน' : 'ปิดใช้งาน'} <b>{counts[f]}</b>
          </button>)}
        </div>
        <ul className="sx-adm__list" aria-busy={busy}>
          {shown.map(u => <li key={u.employeeId}>
            <button type="button" className={`sx-adm__user${u.active ? '' : ' is-off'}`} onClick={() => openUser(u)}>
              <span className={`sx-adm__avatar${u.role === 'ADMIN' ? ' is-admin' : ''}`} aria-hidden="true">{initials(u.name, u.employeeId)}</span>
              <span className="sx-adm__who"><b>{u.name || '–'}</b><small>{u.employeeId}{u.phone ? ` · ${u.phone}` : ''}</small></span>
              <span className="sx-adm__tags">
                {u.role === 'ADMIN' && <span className="sx-adm__tag is-admin">ADMIN</span>}
                <span className={`sx-adm__tag ${u.active ? 'is-ok' : 'is-off'}`}>{u.active ? 'ใช้งาน' : 'ปิด'}</span>
              </span>
              <svg className="sx-adm__chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
            </button>
          </li>)}
          {!shown.length && <li className="sx-adm__muted">{users.length ? 'ไม่พบผู้ใช้ที่ค้นหา' : 'ยังไม่มีผู้ใช้'}</li>}
        </ul>
        <button type="button" className="sx-adm__fab" disabled={busy} onClick={openAdd}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>เพิ่มผู้ใช้
        </button>
      </>}
    </>}

    {screen === 'add' && <>
      <header className="sx-adm__bar"><Back sub onClick={toList} /><div className="sx-adm__title"><h1>เพิ่มผู้ใช้</h1><small>บัญชีคนขับ (DRIVER)</small></div></header>
      <form className="sx-adm__card sx-adm__form" onSubmit={save}>
        <label>รหัสพนักงาน<input required autoFocus inputMode="text" autoCapitalize="characters" pattern="[A-Za-z0-9]{3,12}" title="ตัวอักษร/ตัวเลข 3–12 ตัว" placeholder="เช่น 100010" value={form.employeeId} onChange={e => setForm({ ...form, employeeId: e.target.value.toUpperCase() })} /></label>
        <label>ชื่อ–นามสกุล<input required maxLength={120} placeholder="ชื่อที่แสดงในระบบ" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
        <label>เบอร์โทร <small>(ไม่บังคับ)</small><input type="tel" inputMode="tel" maxLength={24} placeholder="08x-xxx-xxxx" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} /></label>
        <label>รหัสผ่านเริ่มต้น
          <span className="sx-adm__pw"><input required type={showPw ? 'text' : 'password'} autoComplete="new-password" minLength={10} maxLength={64} placeholder="อย่างน้อย 10 ตัว" value={password} onChange={e => setPassword(e.target.value)} />
            <button type="button" onClick={() => setShowPw(v => !v)}>{showPw ? 'ซ่อน' : 'แสดง'}</button></span>
          <small>แจ้งรหัสนี้ให้พนักงาน และให้เปลี่ยนรหัสหลังเข้าใช้ครั้งแรก</small>
        </label>
        <button className="sx-adm__primary" disabled={busy} type="submit">{busy ? 'กำลังบันทึก…' : 'เพิ่มผู้ใช้'}</button>
      </form>
    </>}

    {screen === 'user' && <>
      <header className="sx-adm__bar"><Back sub onClick={toList} /><div className="sx-adm__title"><h1>{form.name || form.employeeId}</h1><small>{form.employeeId} · {form.role}</small></div></header>
      <section className="sx-adm__hero">
        <span className={`sx-adm__avatar is-lg${form.role === 'ADMIN' ? ' is-admin' : ''}`} aria-hidden="true">{initials(form.name, form.employeeId)}</span>
        <div><small>แต้มสะสม</small><strong>{busy && !detail.adjustments.length && !detail.total ? '…' : detail.total.toLocaleString('th-TH')}</strong></div>
        <span className={`sx-adm__tag ${users.find(u => u.employeeId === form.employeeId)?.active ? 'is-ok' : 'is-off'}`}>{users.find(u => u.employeeId === form.employeeId)?.active ? 'ใช้งาน' : 'ปิดใช้งาน'}</span>
      </section>
      <div className="sx-adm__tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'info'} className={tab === 'info' ? 'is-on' : ''} onClick={() => setTab('info')}>ข้อมูลผู้ใช้</button>
        <button type="button" role="tab" aria-selected={tab === 'points'} className={tab === 'points' ? 'is-on' : ''} onClick={() => setTab('points')}>จัดการแต้ม</button>
      </div>

      {tab === 'info' && (editingAdmin
        ? <p className="sx-adm__card sx-adm__muted">บัญชี Admin แก้ไขได้ผ่านผู้ดูแลระบบ (Script Properties) เท่านั้น</p>
        : <form className="sx-adm__card sx-adm__form" onSubmit={save}>
          <label>ชื่อ–นามสกุล<input required maxLength={120} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
          <label>เบอร์โทร<input type="tel" inputMode="tel" maxLength={24} value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} /></label>
          <div className="sx-adm__switch">
            <span><b>สถานะบัญชี</b><small>{form.active ? 'เข้าสู่ระบบได้' : 'เข้าสู่ระบบไม่ได้ ประวัติยังอยู่'}</small></span>
            <button type="button" role="switch" aria-checked={form.active} aria-label="เปิดใช้งานบัญชี" className={form.active ? 'is-on' : ''} onClick={() => setForm({ ...form, active: !form.active })}><i /></button>
          </div>
          <button className="sx-adm__primary" disabled={busy} type="submit">{busy ? 'กำลังบันทึก…' : 'บันทึกการแก้ไข'}</button>
        </form>)}

      {tab === 'points' && <>
        <form className="sx-adm__card sx-adm__form" onSubmit={submitPoints}>
          {restoring
            ? <div className="sx-adm__restore"><span>คืนแต้ม <b>+{-restoring.points}</b><small>{restoring.reason} · {when(restoring.at)}</small></span><button type="button" onClick={resetPoints}>ยกเลิก</button></div>
            : <label>จำนวนแต้มที่จะหัก
              <div className="sx-adm__chips">{amountPresets.map(a => <button key={a} type="button" className={amount === String(a) ? 'is-on' : ''} onClick={() => setAmount(String(a))}>−{a}</button>)}</div>
              <input type="number" inputMode="numeric" min={1} max={10000} step={1} placeholder="หรือพิมพ์จำนวน" value={amount} onChange={e => setAmount(e.target.value)} />
            </label>}
          <label>เหตุผล
            <div className="sx-adm__chips">{reasonPresets.map(r => <button key={r} type="button" className={reason === r ? 'is-on' : ''} onClick={() => setReason(r)}>{r}</button>)}</div>
            <input required maxLength={200} placeholder="ระบุรายละเอียด" value={reason} onChange={e => setReason(e.target.value)} />
          </label>
          <button className={restoring ? 'sx-adm__primary' : 'sx-adm__danger'} disabled={busy} type="submit">{restoring ? 'ตรวจสอบและคืนแต้ม' : 'ตรวจสอบและหักแต้ม'}</button>
        </form>
        <h2 className="sx-adm__h2">ประวัติการปรับแต้ม</h2>
        <ul className="sx-adm__hist">
          {detail.adjustments.map(a => <li key={a.id}>
            <span className={`sx-adm__amt ${a.points < 0 ? 'is-neg' : 'is-pos'}`}>{a.points > 0 ? '+' : ''}{a.points}</span>
            <span className="sx-adm__who"><b>{a.reason}</b><small>{when(a.at)} · โดย {a.actor}{a.kind === 'restore' ? ' · คืนแต้ม' : ''}</small></span>
            {a.kind === 'deduct' && (a.restored
              ? <span className="sx-adm__tag is-off">คืนแล้ว</span>
              : <button type="button" className="sx-adm__ghost" disabled={busy} onClick={() => { setReference(a.id); setReason(''); setAmount('') }}>คืนแต้ม</button>)}
          </li>)}
          {!detail.adjustments.length && <li className="sx-adm__muted">ยังไม่มีการปรับแต้ม</li>}
        </ul>
      </>}
    </>}

    {msg && <div className={`sx-adm__toast${msg.ok ? ' is-ok' : ' is-bad'}`} role="status" aria-live="polite">{msg.text}</div>}
    {confirm && <div className="sx-adm__modal" role="dialog" aria-modal="true" aria-labelledby="sx-adm-confirm">
      <div className="sx-adm__sheet">
        <h2 id="sx-adm-confirm">{confirm.title}</h2>
        {confirm.lines.map((l, i) => <p key={i}>{l}</p>)}
        <div className="sx-adm__row">
          <button type="button" data-scanex-back="modal" className="sx-adm__ghost" onClick={() => setConfirm(null)}>ยกเลิก</button>
          <button type="button" className={confirm.danger ? 'sx-adm__danger' : 'sx-adm__primary'} onClick={() => { const c = confirm; setConfirm(null); c.run() }}>{confirm.action}</button>
        </div>
      </div>
    </div>}
  </main>
}

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { postApi } from '../session'
import AdminGeofence from './AdminGeofence'
import AdminDC from './AdminDC'
import AdminCleanup from './AdminCleanup'
import './AdminPanel.css'

// V27.0a: Admin UI redesigned for phones — list → user detail (info / points) → add user, each its own screen.
// V27.1: driver profile photo (Admin sets it: take / choose → crop → save) + light-theme colours.
type User = { employeeId: string; name: string; phone: string; active: boolean; role: 'ADMIN' | 'DRIVER'; photoAt?: string }
type Adjustment = { id: string; kind: 'deduct' | 'restore'; reason: string; actor: string; points: number; at: string; restored: boolean; ref?: string }
type Reply = { ok?: boolean; error?: string; users?: User[]; total?: number; adjustments?: Adjustment[]; image?: string; photoAt?: string }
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
  conflict: 'รหัสนี้มีอยู่แล้ว หรือรายการซ้ำ', invalid_admin_request: 'ข้อมูลไม่ถูกต้อง หรือแต้มไม่พอ',
  already_restored: 'รายการนี้คืนแต้มแล้ว', not_found: 'ไม่พบรายการ', busy_retry: 'ระบบกำลังทำงาน กรุณาลองใหม่',
}
const when = (at: string) => {
  const t = Date.parse(at)
  return Number.isFinite(t) ? new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(t) : at
}
const CROP = 260, OUT = 320
type Crop = { url: string; w: number; h: number; zoom: number; x: number; y: number }
function cropLimit(c: Crop) {
  const base = Math.max(CROP / c.w, CROP / c.h) * c.zoom
  return { s: base, mx: Math.max(0, (c.w * base - CROP) / 2), my: Math.max(0, (c.h * base - CROP) / 2) }
}
const clamp = (v: number, m: number) => Math.min(m, Math.max(-m, v))
// Render the visible circle area to a square JPEG; lower quality until it is under ~150 KB.
async function renderCrop(c: Crop): Promise<string> {
  const img = new Image(); img.src = c.url
  await img.decode()
  const { s } = cropLimit(c)
  const canvas = document.createElement('canvas'); canvas.width = OUT; canvas.height = OUT
  const g = canvas.getContext('2d'); if (!g) throw new Error('ย่อรูปไม่สำเร็จ')
  const k = OUT / CROP, dw = c.w * s * k, dh = c.h * s * k
  g.fillStyle = '#fff'; g.fillRect(0, 0, OUT, OUT)
  g.drawImage(img, (OUT - dw) / 2 + c.x * k, (OUT - dh) / 2 + c.y * k, dw, dh)
  for (const q of [0.85, 0.75, 0.6, 0.45]) {
    const b64 = canvas.toDataURL('image/jpeg', q).split(',')[1] ?? ''
    if (b64.length * 0.75 < 150000) return b64
  }
  throw new Error('รูปใหญ่เกินไป')
}
const initials = (name: string, id: string) => (name.trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2) || id.slice(-2)).toUpperCase()

function Back({ onClick, sub }: { onClick: () => void; sub: boolean }) {
  return <button type="button" aria-label="กลับ" data-scanex-back={sub ? 'modal' : 'true'} className="sx-adm__back scanex-back-icon" onClick={onClick}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
  </button>
}

function Avatar({ u, src, lg }: { u: User; src?: string; lg?: boolean }) {
  const cls = `sx-adm__avatar${lg ? ' is-lg' : ''}${u.role === 'ADMIN' ? ' is-admin' : ''}${src ? ' has-img' : ''}`
  return <span className={cls} aria-hidden="true">{src ? <img src={`data:image/jpeg;base64,${src}`} alt="" /> : initials(u.name, u.employeeId)}</span>
}

export default function AdminPanel({ token, theme, onBack, onExpired }: { token: string; theme: string; onBack: () => void; onExpired: () => void }) {
  const [screen, setScreen] = useState<Screen>('list')
  const [section, setSection] = useState<'users' | 'geo' | 'dc' | 'clean'>('users')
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
  const [pics, setPics] = useState<Record<string, string>>({})
  const [photoMenu, setPhotoMenu] = useState(false)
  const [crop, setCrop] = useState<Crop | null>(null)
  const drag = useRef<{ id: number; x: number; y: number; ox: number; oy: number } | null>(null)
  const camRef = useRef<HTMLInputElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const picWant = useRef(new Map<string, string>())
  const picBusy = useRef(false)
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

  // Photos load one at a time in the background (cached per employee + version), so the list stays fast.
  const picVer = useRef<Record<string, string>>({})
  async function pumpPics() {
    if (picBusy.current) return
    picBusy.current = true
    try {
      while (picWant.current.size) {
        const [id, ver] = picWant.current.entries().next().value as [string, string]
        picWant.current.delete(id)
        if (picVer.current[id] === ver) continue
        try {
          const r = await adminCall(token, { op: 'photo_get', target: id })
          if (r.status === 401) { onExpired(); return }
          if (r.status === 200 && r.data.ok) { picVer.current[id] = ver; setPics(p => ({ ...p, [id]: r.data.image ?? '' })) }
        } catch { /* show initials */ }
      }
    } finally { picBusy.current = false }
  }
  function wantPics(list: User[]) {
    let added = false
    for (const u of list) if (u.photoAt && picVer.current[u.employeeId] !== u.photoAt && !picWant.current.has(u.employeeId)) { picWant.current.set(u.employeeId, u.photoAt); added = true }
    if (added) void pumpPics()
  }

  function resetPoints() { setAmount(''); setReason(''); setReference(''); retry.current = { key: '', id: '' } }
  function openUser(u: User) {
    wantPics([u]); setPhotoMenu(false); setCrop(null)
    setForm(u); setTab('info'); resetPoints(); setDetail(emptyDetail); setScreen('user')
    void run(() => loadDetail(u.employeeId))
  }
  const pasteTarget = useRef<{ ok: boolean; open: (f: File) => void; pick: (data: DataTransfer | null) => File | null }>({ ok: false, open: () => undefined, pick: () => null })
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = pasteTarget.current
      if (!t.ok) return
      const file = t.pick(e.clipboardData)
      if (!file) return                       // plain text / nothing: the browser handles it as usual
      e.preventDefault(); t.open(file)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [])
  function openAdd() { setForm(blank); setPassword(''); setShowPw(false); setScreen('add') }
  function toList() { setScreen('list'); setForm(blank); setPassword(''); resetPoints() }

  function pickFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]; e.target.value = ''
    setPhotoMenu(false)
    if (!f) return
    openImageFile(f)
  }
  // V28.9: one entry for the file picker, the camera and Ctrl+V / paste button.
  function openImageFile(f: File) {
    if (!f.type.startsWith('image/')) { setMsg({ text: 'กรุณาเลือกไฟล์รูปภาพ', ok: false }); return }
    if (f.size > 15 * 1024 * 1024) { setMsg({ text: 'รูปใหญ่เกินไป (เกิน 15 MB)', ok: false }); return }
    if (crop) URL.revokeObjectURL(crop.url)
    const url = URL.createObjectURL(f), img = new Image()
    img.onload = () => setCrop({ url, w: img.naturalWidth, h: img.naturalHeight, zoom: 1, x: 0, y: 0 })
    img.onerror = () => { URL.revokeObjectURL(url); setMsg({ text: 'เปิดรูปนี้ไม่ได้ ลองรูปอื่น', ok: false }) }
    img.src = url
  }
  const imageFromClipboard = (data: DataTransfer | null) => {
    const item = [...(data?.items ?? [])].find(i => i.kind === 'file' && i.type.startsWith('image/'))
    return item?.getAsFile() ?? [...(data?.files ?? [])].find(f => f.type.startsWith('image/')) ?? null
  }
  // Paste button (works where Ctrl+V is not available). The browser may ask for clipboard permission.
  async function pasteFromClipboard() {
    setPhotoMenu(false)
    try {
      if (!navigator.clipboard?.read) throw new Error('unsupported')
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find(t => t.startsWith('image/'))
        if (type) { const blob = await item.getType(type); openImageFile(new File([blob], 'clipboard', { type })); return }
      }
      setMsg({ text: 'ไม่พบรูปในคลิปบอร์ด ลองคัดลอกรูปใหม่', ok: false })
    } catch {
      setMsg({ text: 'อ่านคลิปบอร์ดไม่ได้ ให้กด Ctrl+V ในหน้านี้แทน', ok: false })
    }
  }
  function closeCrop() { if (crop) URL.revokeObjectURL(crop.url); setCrop(null) }
  function setZoom(z: number) {
    setCrop(c => { if (!c) return c; const n = { ...c, zoom: z }; const l = cropLimit(n); return { ...n, x: clamp(n.x, l.mx), y: clamp(n.y, l.my) } })
  }
  function savePhoto() {
    const c = crop, target = form.employeeId
    if (!c) return
    void run(async () => {
      const image = await renderCrop(c)
      const d = await call({ op: 'photo_set', target, image })
      URL.revokeObjectURL(c.url); setCrop(null)
      picVer.current[target] = d.photoAt ?? ''
      setPics(p => ({ ...p, [target]: image }))
      setUsers(list => list.map(u => u.employeeId === target ? { ...u, photoAt: d.photoAt ?? '' } : u))
      setMsg({ text: 'บันทึกรูปแล้ว', ok: true })
    })
  }
  function clearPhoto() {
    const target = form.employeeId
    setPhotoMenu(false)
    setConfirm({ title: 'ลบรูปประจำตัว?', lines: [`${form.name} (${target})`, 'จะแสดงเป็นตัวอักษรย่อแทน'], action: 'ลบรูป', danger: true,
      run: () => void run(async () => {
        await call({ op: 'photo_clear', target })
        picVer.current[target] = ''
        setPics(p => ({ ...p, [target]: '' }))
        setUsers(list => list.map(u => u.employeeId === target ? { ...u, photoAt: '' } : u))
        setMsg({ text: 'ลบรูปแล้ว', ok: true })
      }) })
  }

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
  useEffect(() => { if (screen === 'list') wantPics(shown.slice(0, 40)) }) // eslint-disable-line react-hooks/exhaustive-deps
  const counts = { all: users.length, active: users.filter(u => u.active).length, off: users.filter(u => !u.active).length }
  const editingAdmin = screen === 'user' && form.role === 'ADMIN'
  const restoring = detail.adjustments.find(x => x.id === reference)
  // Ctrl+V is active only on a driver's user screen, while no other dialog is open.
  pasteTarget.current = { ok: section === 'users' && screen === 'user' && form.role === 'DRIVER' && !busy && !confirm && !crop && allowed, open: openImageFile, pick: imageFromClipboard }

  // V27.3: top-level switch between Users and Geofence (shown on list screens only).
  const switcher = <div className="sx-adm__tabs sx-adm__section" role="tablist" aria-label="เมนู Admin">
    <button type="button" role="tab" aria-selected={section === 'users'} className={section === 'users' ? 'is-on' : ''} onClick={() => setSection('users')}>ผู้ใช้</button>
    <button type="button" role="tab" aria-selected={section === 'geo'} className={section === 'geo' ? 'is-on' : ''} onClick={() => setSection('geo')}>Geofence</button>
    <button type="button" role="tab" aria-selected={section === 'dc'} className={section === 'dc' ? 'is-on' : ''} onClick={() => setSection('dc')}>DC</button>
    <button type="button" role="tab" aria-selected={section === 'clean'} className={section === 'clean' ? 'is-on' : ''} onClick={() => setSection('clean')}>ลบข้อมูล</button>
  </div>
  if (section === 'clean' && allowed) return <main className="sx-adm" data-scanex-theme={theme} lang="th">
    <AdminCleanup callApi={call} switcher={switcher} onBack={onBack} />
  </main>
  if (section === 'dc' && allowed) return <main className="sx-adm" data-scanex-theme={theme} lang="th">
    <AdminDC callApi={call} switcher={switcher} onBack={onBack} />
  </main>
  if (section === 'geo' && allowed) return <main className="sx-adm" data-scanex-theme={theme} lang="th">
    <AdminGeofence callApi={call} switcher={switcher} onBack={onBack} />
  </main>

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
        {switcher}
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
              <Avatar u={u} src={pics[u.employeeId]} />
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
        <button type="button" className="sx-adm__photo" aria-label="เปลี่ยนรูปประจำตัว" disabled={busy} onClick={() => setPhotoMenu(true)}>
          <Avatar u={form} src={pics[form.employeeId]} lg />
          <span className="sx-adm__cam"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg></span>
        </button>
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
    <input ref={camRef} type="file" accept="image/*" capture="environment" hidden onChange={pickFile} />
    <input ref={fileRef} type="file" accept="image/*" hidden onChange={pickFile} />
    {photoMenu && <div className="sx-adm__modal" role="dialog" aria-modal="true" aria-labelledby="sx-adm-photo" onClick={e => { if (e.target === e.currentTarget) setPhotoMenu(false) }}>
      <div className="sx-adm__sheet">
        <h2 id="sx-adm-photo">รูปประจำตัว</h2>
        <p>{form.name} ({form.employeeId})</p>
        <button type="button" className="sx-adm__menu" onClick={() => camRef.current?.click()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>ถ่ายรูป</button>
        <button type="button" className="sx-adm__menu" onClick={() => fileRef.current?.click()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M4 16l5-5 4 4 3-3 4 4" /></svg>เลือกจากคลังภาพ</button>
        <button type="button" className="sx-adm__menu" onClick={() => void pasteFromClipboard()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="12" height="16" rx="2" /><path d="M9 5V3h6v2M9 11h6M9 15h6" /></svg>วางรูปจากคลิปบอร์ด (Ctrl+V)</button>
        {pics[form.employeeId] && <button type="button" className="sx-adm__menu is-bad" onClick={clearPhoto}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg>ลบรูป</button>}
        <button type="button" data-scanex-back="modal" className="sx-adm__ghost" onClick={() => setPhotoMenu(false)}>ยกเลิก</button>
      </div>
    </div>}
    {crop && (() => { const l = cropLimit(crop); return <div className="sx-adm__modal is-center" role="dialog" aria-modal="true" aria-labelledby="sx-adm-crop">
      <div className="sx-adm__sheet">
        <h2 id="sx-adm-crop">จัดตำแหน่งรูป</h2>
        <p>ลากรูปให้ใบหน้าอยู่กลางวงกลม</p>
        <div className="sx-adm__crop" style={{ width: CROP, height: CROP }}
          onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: crop.x, oy: crop.y } }}
          onPointerMove={e => { const d = drag.current; if (!d || d.id !== e.pointerId) return; setCrop(c => c && { ...c, x: clamp(d.ox + e.clientX - d.x, l.mx), y: clamp(d.oy + e.clientY - d.y, l.my) }) }}
          onPointerUp={() => { drag.current = null }} onPointerCancel={() => { drag.current = null }}>
          <img src={crop.url} alt="" draggable={false} style={{ width: crop.w * l.s, height: crop.h * l.s, transform: `translate(-50%,-50%) translate(${crop.x}px,${crop.y}px)` }} />
          <i aria-hidden="true" />
        </div>
        <label className="sx-adm__zoom">ซูม
          <input type="range" min={1} max={3} step={0.01} value={crop.zoom} onChange={e => setZoom(Number(e.target.value))} />
        </label>
        <div className="sx-adm__row">
          <button type="button" data-scanex-back="modal" className="sx-adm__ghost" disabled={busy} onClick={closeCrop}>ยกเลิก</button>
          <button type="button" className="sx-adm__primary" disabled={busy} onClick={savePhoto}>{busy ? 'กำลังบันทึก…' : 'บันทึกรูป'}</button>
        </div>
      </div>
    </div> })()}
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

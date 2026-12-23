import { useEffect, useRef, useState, type FormEvent } from 'react'
import { postApi } from '../session'
import './AdminPanel.css'

type User = { employeeId: string; name: string; phone: string; active: boolean; role: 'ADMIN' | 'DRIVER' }
type Adjustment = { id: string; kind: 'deduct' | 'restore'; reason: string; actor: string; points: number; at: string; restored: boolean }
type Reply = { ok?: boolean; error?: string; users?: User[]; total?: number; adjustments?: Adjustment[] }
export async function adminCall(token: string, payload: Record<string, unknown>) {
  const { status, data } = await postApi('/api/admin', payload, token)
  return { status, data: (data ?? {}) as Reply }
}
const blank: User = { employeeId: '', name: '', phone: '', active: true, role: 'DRIVER' }
const initialDetail = { total: 0, adjustments: [] as Adjustment[] }
const errors: Record<string,string> = { conflict:'ข้อมูลซ้ำ กรุณารีเฟรชแล้วตรวจสอบ', invalid_admin_request:'ข้อมูลไม่ถูกต้อง หรือแต้มไม่พอ', already_restored:'รายการนี้คืนแต้มแล้ว', not_found:'ไม่พบรายการ', busy_retry:'ระบบกำลังทำงาน กรุณาลองใหม่' }
export default function AdminPanel({ token, theme, onBack, onExpired }: { token:string; theme:string; onBack:()=>void; onExpired:()=>void }) {
  const [users,setUsers] = useState<User[]>([])
  const [form,setForm] = useState<User>(blank)
  const [editing,setEditing] = useState(false)
  const [password,setPassword] = useState('')
  const [query,setQuery] = useState('')
  const [busy,setBusy] = useState(false)
  const [allowed,setAllowed] = useState(false)
  const [msg,setMsg] = useState('')
  const [detail,setDetail] = useState(initialDetail)
  const [amount,setAmount] = useState('')
  const [reason,setReason] = useState('')
  const [reference,setReference] = useState('')
  const locked = useRef(false)
  const retry = useRef({ key:'', id:'' })
  async function call(payload: Record<string, unknown>) {
    const r = await adminCall(token,payload)
    if (r.status === 401) { onExpired(); throw new Error('เซสชันหมดอายุ') }
    if (r.status === 403) { setAllowed(false); setUsers([]); setDetail(initialDetail); throw new Error('ไม่มีสิทธิ์สำหรับคำสั่งนี้') }
    if (r.status !== 200 || !r.data.ok) throw new Error(errors[r.data.error ?? ''] ?? 'เชื่อมต่อไม่สำเร็จ กรุณาตรวจสอบข้อมูลก่อนลองอีกครั้ง')
    return r.data
  }
  async function run(job:()=>Promise<void>) {
    if (locked.current) return
    locked.current=true; setBusy(true); setMsg('')
    try { await job() } catch (e) { setMsg(e instanceof Error ? e.message : 'ทำรายการไม่สำเร็จ') }
    finally { locked.current=false; setBusy(false) }
  }
  async function load() { const d = await call({op:'list'}); setUsers(d.users ?? []); setAllowed(true) }
  async function accountDetails(target:string) { const d=await call({op:'detail',target}); setDetail({total:d.total ?? 0,adjustments:d.adjustments ?? []}) }
  useEffect(() => { void run(load) }, [token])
  function select(u:User) {
    setForm(u); setEditing(true); setPassword(''); setAmount(''); setReason(''); setReference(''); setDetail(initialDetail)
    void run(() => accountDetails(u.employeeId))
  }
  function save(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const target=form.employeeId.trim().toUpperCase(), name=form.name.trim()
    if (editing && !form.active && users.find(u=>u.employeeId===target)?.active && !window.confirm(`ปิดใช้งานบัญชี ${target}? ประวัติและแต้มจะยังอยู่`)) return
    void run(async()=>{
      await call({op:editing?'update':'create',target,name,phone:form.phone,enabled:form.active,...(editing?{}:{password})})
      setPassword(''); setForm(blank); setEditing(false); setDetail(initialDetail); await load(); setMsg('บันทึกบัญชีแล้ว')
    })
  }
  function adjust(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const original=detail.adjustments.find(x=>x.id===reference && !x.restored && x.kind==='deduct')
    const delta=reference ? -(original?.points ?? 0) : -Number(amount)
    if (!Number.isInteger(delta)||!delta||detail.total+delta<0||!reason.trim()) {setMsg('ตรวจสอบจำนวนแต้มและเหตุผล');return}
    const payload={op:reference?'restore':'deduct',target:form.employeeId,reference,amount:Number(amount),reason:reason.trim()}
    if (!window.confirm(`${form.name} (${form.employeeId})\n${detail.total} → ${detail.total+delta} แต้ม\nเหตุผล: ${payload.reason}`)) return
    const key=JSON.stringify(payload)
    if (retry.current.key!==key) retry.current={key,id:crypto.randomUUID()}
    void run(async()=>{
      await call({...payload,requestId:retry.current.id})
      retry.current={key:'',id:''}; setAmount(''); setReason(''); setReference('')
      await accountDetails(form.employeeId); setMsg('บันทึกแต้มแล้ว')
    })
  }
  return <main className="scanex-home sx-admin" data-scanex-theme={theme} lang="th">
    <header><button type="button" aria-label="กลับ" data-scanex-back="true" className="scanex-back-icon" onClick={onBack}>‹</button><h1>Admin</h1></header>
    <p role="status">{busy ? 'กำลังโหลดหรือบันทึก…' : msg}</p>
    {!allowed && !busy && <button type="button" onClick={()=>void run(load)}>ลองใหม่</button>}
    {allowed && <>
      <section><h2>จัดการผู้ใช้</h2>
        <label>ค้นหารหัสหรือชื่อ <input value={query} onChange={e=>setQuery(e.target.value)} /></label>
        <button type="button" disabled={busy} onClick={()=>{setForm(blank);setPassword('');setEditing(false);setReference('');setDetail(initialDetail);setReason('');setAmount('')}}>เพิ่มผู้ใช้</button>
        <ul>{users.filter(u=>`${u.employeeId} ${u.name}`.toLowerCase().includes(query.trim().toLowerCase())).map(u=><li key={u.employeeId}><button type="button" disabled={busy} onClick={()=>select(u)}>{u.employeeId} · {u.name} · {u.role}{u.active?'':' · ปิดใช้งาน'}</button></li>)}</ul>
        {editing && form.role==='ADMIN' ? <p>แก้ไขบัญชี Admin ผ่านผู้ดูแลโปรเจกต์เท่านั้น</p> : <form onSubmit={save}>
          <h3>{editing?'แก้ไขผู้ใช้':'เพิ่มผู้ใช้'}</h3>
          <label>รหัสพนักงาน <input required pattern="[A-Za-z0-9]{3,12}" readOnly={editing} value={form.employeeId} onChange={e=>setForm({...form,employeeId:e.target.value})}/></label>
          <label>ชื่อ <input required maxLength={120} value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></label>
          <label>เบอร์โทร <input type="tel" maxLength={24} value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})}/></label>
          {!editing && <label>รหัสผ่านเริ่มต้น <input required type="password" autoComplete="new-password" minLength={10} maxLength={64} value={password} onChange={e=>setPassword(e.target.value)}/></label>}
          <label><input type="checkbox" checked={form.active} onChange={e=>setForm({...form,active:e.target.checked})}/> เปิดใช้งานบัญชี</label>
          <button disabled={busy} type="submit">บันทึกผู้ใช้</button>
        </form>}
      </section>
      {editing && <section><h2>จัดการแต้ม · {form.employeeId}</h2><p>ยอดสะสม <strong>{detail.total.toLocaleString('th-TH')}</strong> แต้ม</p>
        <form onSubmit={adjust}>
          {reference ? <p>คืนแต้มรายการที่เลือก <button type="button" onClick={()=>setReference('')}>ยกเลิกการคืน</button></p> : <label>จำนวนที่จะหัก <input required type="number" min={1} max={10000} step={1} value={amount} onChange={e=>setAmount(e.target.value)}/></label>}
          <label>เหตุผล <input required maxLength={200} value={reason} onChange={e=>setReason(e.target.value)}/></label>
          <button type="submit" disabled={busy}>{reference?'ตรวจสอบและคืนแต้ม':'ตรวจสอบและหักแต้ม'}</button>
        </form>
        <h3>ประวัติการปรับแต้ม</h3>
        <ul>{detail.adjustments.map(a=><li key={a.id}><span>{a.points>0?'+':''}{a.points} · {a.reason} · {a.actor} · {a.at}</span>{a.kind==='deduct' && !a.restored && <button type="button" disabled={busy} onClick={()=>{setReference(a.id);setReason('')}}>เลือกคืนแต้ม</button>}{a.kind==='deduct' && a.restored && <small> · คืนแล้ว</small>}</li>)}</ul>
      </section>}
    </>}
  </main>
}

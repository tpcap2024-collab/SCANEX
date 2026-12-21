import { useEffect, useState } from 'react'
import DeliveryScanner from './components/DeliveryScanner'
import LoadingScanner from './components/LoadingScanner'
import PartsList from './components/PartsList'
import RouteScanner from './components/RouteScanner'
import { deliveryPendingCount, fetchDelivery } from './delivery'
import { apiBase, clearRoute, clearSession, loadRoute, loadSession, pendingCount, postApi, saveRoute, saveSession, type Session } from './session'
import { unlockSounds } from './sound'
import { bangkokDate, thaiDate } from './trip'
import './App.css'
import { HOME_TTL, homeKey, readHome, writeHome, clearHome, expireHome } from './cache'
type View = 'home' | 'route' | 'load' | 'deliver' | 'list'
type Points = { total: number; trips: number; recent: { tripKey: string; points: number; awardedAt: string }[] }
const loginErrors: Record<string, string> = {
  invalid_login: 'รหัสพนักงานหรือรหัสผ่านไม่ถูกต้อง',
  locked: 'ใส่รหัสผิดหลายครั้ง กรุณารอ 15 นาทีแล้วลองใหม่',
  no_api: 'ยังไม่ได้ตั้งค่า VITE_SCANEX_API_URL',
  network: 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่',
}
// trip_key "2026-12-19 C02(1)" -> "C02(1) · 19 ธ.ค. 69"
function tripLabel(tripKey: string) {
  const [day, ...rest] = tripKey.split(' ')
  return /^\d{4}-\d\d-\d\d$/.test(day) && rest.length ? `${rest.join(' ')} · ${thaiDate(day)}` : tripKey
}
// Big green check over a finished menu (the button is also disabled).
function DoneMark() {
  return <span aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', borderRadius: 18, background: 'rgba(6, 40, 22, .72)', color: '#22c55e', fontSize: '6rem', fontWeight: 900, lineHeight: 1, pointerEvents: 'none' }}>✓</span>
}
// Person stacking boxes onto the back of a truck.
function LoadIcon() {
  return <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="30" y="14" width="30" height="30" rx="2" /><path d="M30 44h30M36 44v6M54 44v6" />
    <rect x="38" y="28" width="9" height="9" /><rect x="48" y="28" width="9" height="9" /><rect x="43" y="19" width="9" height="9" />
    <circle cx="12" cy="14" r="4" /><path d="M12 18v14l-5 14M12 32l5 14M12 22l10 4" /><rect x="19" y="21" width="8" height="8" />
  </svg>
}
// Person holding a clipboard, checking.
function CheckIcon() {
  return <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="20" cy="12" r="5" /><path d="M20 17v18l-6 18M20 35l6 18M20 23l12 6" />
    <rect x="32" y="16" width="22" height="30" rx="2" /><path d="M38 16v-3h10v3M37 26l3 3 5-6M37 37h12" />
  </svg>
}
function ListIcon() {
  return <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
    <rect x="10" y="10" width="44" height="44" rx="4" /><path d="M18 22h6M30 22h16M18 32h6M30 32h16M18 42h6M30 42h16" />
  </svg>
}
function ReportIcon() {
  return <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
    <path d="M10 54h44" /><rect x="16" y="34" width="8" height="16" /><rect x="28" y="24" width="8" height="26" /><rect x="40" y="14" width="8" height="36" />
  </svg>
}
function Login({ notice, onLogin }: { notice: string; onLogin: (session: Session) => void }) {
  const [employeeId, setEmployeeId] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: { preventDefault(): void }) {
    event.preventDefault()
    const id = employeeId.normalize('NFKC').trim().toUpperCase()
    if (!/^[A-Z0-9]{3,12}$/.test(id)) { setError('รหัสพนักงานต้องเป็นตัวอักษรหรือตัวเลข 3–12 ตัว'); return }
    if (password.length < 4) { setError('รหัสผ่านต้องมีอย่างน้อย 4 ตัว'); return }
    setBusy(true)
    setError('')
    const { status, data } = await postApi('/api/login', { employeeId: id, password })
    setBusy(false)
    if (status === 200 && typeof data.token === 'string' && typeof data.name === 'string' && typeof data.exp === 'number') {
      setPassword('')
      onLogin({ token: data.token, employeeId: id, name: data.name, exp: data.exp })
      return
    }
    const code = typeof data.error === 'string' ? data.error : ''
    setError(loginErrors[code] ?? (status === 429 ? loginErrors.locked : 'เข้าสู่ระบบไม่สำเร็จ กรุณาลองใหม่'))
  }
  return (
    <main className="scanex-home" lang="th">
      <header className="scanex-home__header">
        <img src={`${import.meta.env.BASE_URL}pwa-192x192.png`} alt="" width="56" height="56" />
        <div className="scanex-home__brand"><h1>SCANEX</h1><p>ระบบสแกนและตรวจสอบการส่งสินค้า</p></div>
      </header>
      <form className="scanex-login" onSubmit={submit} noValidate>
        <h2>เข้าสู่ระบบ</h2>
        {notice && <p className="scanex-login__notice" role="status">{notice}</p>}
        <label htmlFor="scanex-emp">รหัสพนักงาน</label>
        <input id="scanex-emp" value={employeeId} maxLength={12} autoComplete="username" autoCapitalize="characters"
          onChange={(event: { currentTarget: HTMLInputElement }) => setEmployeeId(event.currentTarget.value)} />
        <label htmlFor="scanex-pw">รหัสผ่าน</label>
        <input id="scanex-pw" type="password" value={password} maxLength={64} autoComplete="current-password"
          onChange={(event: { currentTarget: HTMLInputElement }) => setPassword(event.currentTarget.value)} />
        <p className="scanex-login__error" role="alert">{error}</p>
        <button type="submit" disabled={busy || !apiBase}>{busy ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบ'}</button>
        {!apiBase && <p className="scanex-login__error">ยังไม่ได้ตั้งค่า VITE_SCANEX_API_URL</p>}
      </form>
    </main>
  )
}
function Home({ session, route, onScanRoute, onOpenLoad, onOpenDeliver, onOpenList, onLogout, onExpired }: {
  session: Session; route: string; onScanRoute: () => void; onOpenLoad: () => void; onOpenDeliver: () => void; onOpenList: () => void; onLogout: () => void; onExpired: () => void
}) {
  const [day, setDay] = useState(bangkokDate())
  const pk = homeKey(session.employeeId, 'points')
  const dk = homeKey(session.employeeId, 'done', route, day)
  type Done = { load: boolean; deliver: boolean }
  const [points, setPoints] = useState<Points | null>(() => readHome<Points>(pk)?.value ?? null)
  const [pointsError, setPointsError] = useState('')
  const [pending] = useState(pendingCount)
  const [deliverPending] = useState(deliveryPendingCount)
  const [doneState, setDoneState] = useState<{ key: string; value: Done }>(() => ({ key: dk, value: readHome<Done>(dk)?.value ?? { load: false, deliver: false } }))
  const done = doneState.key === dk ? doneState.value : { load: false, deliver: false }
  const setDone = (value: Done) => setDoneState({ key: dk, value })
  useEffect(() => {
    let alive = true, busy = false
    let pointsAt = readHome<Points>(pk)?.at ?? 0
    let doneAt = readHome<Done>(dk)?.at ?? 0
    setDone(readHome<Done>(dk)?.value ?? { load: false, deliver: false })
    async function refresh() {
      if (!alive || busy || document.hidden) return
      const nowDay = bangkokDate()
      if (nowDay !== day) { setDay(nowDay); return }
      busy = true
      try {
        await Promise.all([
          route && Date.now() - doneAt >= HOME_TTL ? fetchDelivery(session.token, route, day).then(result => {
            if (!alive) return
            if (result.status === 401) { alive = false; onExpired(); return }
            if (result.info) {
              const value = { load: result.info.status === 'CONFIRMED', deliver: result.info.completed }
              writeHome(dk, value); doneAt = Date.now(); setDone(value)
            }
          }) : Promise.resolve(),
          Date.now() - pointsAt >= HOME_TTL ? postApi('/api/me', {}, session.token).then(({ status, data }) => {
            if (!alive) return
            if (status === 401) { alive = false; onExpired(); return }
            if (status === 200 && typeof data.total === 'number' && Number.isFinite(data.total) && typeof data.trips === 'number' && Number.isFinite(data.trips) && Array.isArray(data.recent)) {
              const recent = data.recent.filter((r): r is Points['recent'][number] => Boolean(r) && typeof r.tripKey === 'string' && typeof r.points === 'number' && typeof r.awardedAt === 'string')
              const value = { total: data.total, trips: data.trips, recent }
              writeHome(pk, value); pointsAt = Date.now(); setPoints(value); setPointsError('')
            } else setPointsError('โหลดแต้มไม่สำเร็จ')
          }) : Promise.resolve(),
        ])
      } finally { busy = false }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30000)
    const resume = () => void refresh()
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => { alive = false; window.clearInterval(timer); window.removeEventListener('online', resume); document.removeEventListener('visibilitychange', resume) }
  }, [route, day, session.token, pk, dk])
  const locked = !route || day !== bangkokDate()
  const canLoad = !locked && !done.load
  const canDeliver = !locked && done.load && !done.deliver
  const canList = !locked && done.load
  function guard(allowed: boolean, action: () => void) {
    if (allowed && day === bangkokDate() && session.exp * 1000 > Date.now()) action()
  }
  return (
    <main className="scanex-home" lang="th">
      <header className="scanex-user">
        <div>
          <strong>{session.name || session.employeeId}</strong>
          <small>รหัสพนักงาน {session.employeeId}</small>
        </div>
        <button type="button" className="scanex-ghost" onClick={onLogout}>ออกจากระบบ</button>
      </header>
      <section className="scanex-points" aria-labelledby="scanex-points-title" aria-live="polite">
        <h2 id="scanex-points-title">แต้มสะสมของฉัน</h2>
        <p className="scanex-points__big">{points ? points.total.toLocaleString('th-TH') : pointsError ? '–' : '…'}</p>
        {!points && pointsError && <p className="scanex-login__error">{pointsError}</p>}
        <p className="scanex-points__sub">{points ? `จบแล้ว ${points.trips.toLocaleString('th-TH')} เที่ยว · ` : ''}เที่ยวละ 5 แต้ม</p>
        {points && points.recent.length > 0 && <ul className="scanex-points__list">
          {points.recent.map((r, i) => <li key={`${r.tripKey}-${i}`}><span>{tripLabel(r.tripKey)}</span><b>+{r.points}</b></li>)}
        </ul>}
      </section>
      <section className="scanex-route" aria-labelledby="scanex-route-title">
        <div>
          <h2 id="scanex-route-title">Route</h2>
          <p className={route ? 'scanex-route__value' : 'scanex-route__empty'}>{route || 'ยังไม่มี Route'}</p>
        </div>
        <button type="button" onClick={onScanRoute}>{route ? 'เปลี่ยน Route' : 'สแกน Route'}</button>
      </section>
      {locked && <p className="scanex-route__hint" role="note">สแกน QR Route ก่อนเข้าเมนู</p>}
      <nav className="scanex-menu" aria-label="เมนู">
        <button type="button" disabled={!canLoad} onClick={() => guard(canLoad, onOpenLoad)} aria-label={done.load ? 'สแกนขึ้นอะไหล่ เสร็จแล้ว' : undefined}
          style={done.load ? { position: 'relative', overflow: 'hidden', opacity: 1 } : undefined}>
          <LoadIcon /><span>สแกนขึ้นอะไหล่</span>{!done.load && pending > 0 && <small>รอส่ง {pending}</small>}
          {done.load && !locked ? <DoneMark /> : locked ? <small aria-label="ล็อก">🔒</small> : null}
        </button>
        <button type="button" disabled={!canDeliver} onClick={() => guard(canDeliver, onOpenDeliver)} aria-label={done.deliver ? 'สแกนส่งอะไหล่ เสร็จแล้ว' : undefined}
          style={done.deliver ? { position: 'relative', overflow: 'hidden', opacity: 1 } : undefined}>
          <CheckIcon /><span>สแกนส่งอะไหล่</span>{!done.deliver && deliverPending > 0 && <small>รอส่ง {deliverPending}</small>}
          {done.deliver && done.load && !locked ? <DoneMark /> : !canDeliver ? <small aria-label="ล็อก">🔒</small> : null}
        </button>
        <button type="button" disabled={!canList} onClick={() => guard(canList, onOpenList)}><ListIcon /><span>รายการอะไหล่</span>{!canList && <small aria-label="ล็อก">🔒</small>}</button>
        <button type="button" disabled><ReportIcon /><span>รายงานความคืบหน้า</span><small className="scanex-soon">🔒 เร็ว ๆ นี้</small></button>
      </nav>
      <footer className="scanex-home__footer">Scan Smart. Deliver Right.</footer>
    </main>
  )
}
function App() {
  const [session, setSession] = useState(loadSession)
  const [route, setRoute] = useState(() => (loadSession() ? loadRoute() : ''))
  const [view, setView] = useState<View>('home')
  const [notice, setNotice] = useState('')
  function logout(message = '') {
    clearHome()
    clearSession()
    clearRoute()
    setSession(null)
    setRoute('')
    setView('home')
    setNotice(message)
  }
  // Sign out automatically when the 12-hour session ends.
  useEffect(() => {
    if (!session) return
    const timer = window.setInterval(() => {
      if (session.exp * 1000 <= Date.now()) logout('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่')
    }, 60000)
    return () => window.clearInterval(timer)
  }, [session])
  if (!session) {
    return <Login notice={notice} onLogin={next => {
      saveSession(next)
      clearRoute()
      setRoute('')
      setNotice('')
      setView('home')
      setSession(next)
    }} />
  }
  const expired = () => logout('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่')
  if (view === 'route') {
    return <RouteScanner onCancel={() => setView('home')} onFound={next => { saveRoute(next); setRoute(next); setView('home') }} />
  }
  if (view === 'load' && route) {
    return <LoadingScanner route={route} token={session.token} onBack={() => { expireHome(homeKey(session.employeeId, 'done', route, bangkokDate())); setView('home') }} onSessionExpired={expired} />
  }
  if (view === 'deliver' && route) {
    return <DeliveryScanner route={route} token={session.token} onBack={() => { expireHome(homeKey(session.employeeId, 'done', route, bangkokDate())); expireHome(homeKey(session.employeeId, 'points')); setView('home') }} onSessionExpired={expired} />
  }
  if (view === 'list' && route) {
    return <PartsList route={route} token={session.token} onBack={() => setView('home')} onSessionExpired={expired} />
  }
  return <Home key={`${session.employeeId}:${route}`} session={session} route={route}
    onScanRoute={() => { unlockSounds(); setView('route') }}
    onOpenLoad={() => setView('load')}
    onOpenDeliver={() => { unlockSounds(); setView('deliver') }}
    onOpenList={() => setView('list')}
    onLogout={() => { if (window.confirm('ออกจากระบบ?')) logout() }}
    onExpired={expired} />
}
export default App

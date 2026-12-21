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
function MenuIcon({ kind }: { kind: 'load' | 'deliver' | 'list' | 'report' }) {
  const paths = {
    load: 'M3 11l9-4 9 4v7l-9 4-9-4zM3 11l9 4 9-4m-9 4v7M12 2v5m-3-2 3-3 3 3',
    deliver: 'M21 8c0 3-4 7-4 7s-4-4-4-7a4 4 0 1 1 8 0zM17 8h.01M10 9l-7 3v6l7 3 6-3v-1M3 12l7 3 3-1.3M10 15v6',
    list: 'M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2H9zM8 12h1m3 0h4m-8 4h1m3 0h4',
    report: 'M3 4v15a2 2 0 0 0 2 2h16M8 17v-4m5 4V9m5 8V5',
  }
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[kind]} /></svg>
}
const statusTileStyle = { position: 'relative', overflow: 'hidden', opacity: 1 } as const
function StatusMark({ done }: { done: boolean }) {
  return <span aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', borderRadius: 'inherit', background: done ? 'rgba(6, 40, 22, .78)' : 'rgba(9, 20, 38, .82)', color: done ? '#4ade80' : '#fbbf24', pointerEvents: 'none' }}>
    <svg viewBox="0 0 64 64" style={{ width: 'min(5.5rem, 62%)', height: 'auto', maxHeight: '85%' }} fill="none" stroke="currentColor" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
      {done ? <path d="m12 34 14 14 26-32" /> : <><rect x="13" y="28" width="38" height="27" rx="7" /><path d="M21 28v-8a11 11 0 0 1 22 0v8m-11 12v5" /></>}
    </svg>
  </span>
}
function PointsHistory({ points, error, onBack }: { points: Points | null; error: string; onBack: () => void }) {
  const time = (value: string) => Date.parse(value) || 0
  const recent = [...(points?.recent ?? [])].sort((a, b) => time(b.awardedAt) - time(a.awardedAt) || b.tripKey.localeCompare(a.tripKey))
  return <main className="scanex-home" lang="th">
    <header className="scanex-user" style={{ flexWrap: 'wrap', justifyContent: 'flex-start', gap: 12 }}>
      <button type="button" className="scanex-ghost" autoFocus onClick={onBack}>กลับ</button>
      <h1 style={{ margin: 0, fontSize: '1.2rem' }}>ประวัติสะสมแต้ม</h1>
    </header>
    <section className="scanex-points" aria-live="polite">
      {recent.length > 0 ? <ul className="scanex-points__list">
        {recent.map((r, i) => <li key={`${r.tripKey}-${i}`}><span>{tripLabel(r.tripKey)}</span><b>+{r.points.toLocaleString('th-TH')}</b></li>)}
      </ul> : <p>{points ? 'ยังไม่มีประวัติสะสมแต้ม' : error || 'กำลังโหลด…'}</p>}
    </section>
  </main>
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
  const [showPointsHistory, setShowPointsHistory] = useState(false)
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
  const canList = !locked && done.load && done.deliver
  const loadFinished = !locked && done.load
  const deliverFinished = !locked && done.load && done.deliver
  function guard(allowed: boolean, action: () => void) {
    if (allowed && day === bangkokDate() && session.exp * 1000 > Date.now()) action()
  }
  if (showPointsHistory) return <PointsHistory points={points} error={pointsError} onBack={() => setShowPointsHistory(false)} />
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
        <button type="button" className="scanex-ghost" style={{ minHeight: 44, marginTop: 10 }} onClick={() => {
          if (session.exp * 1000 > Date.now()) setShowPointsHistory(true)
          else onExpired()
        }}>ดูประวัติสะสมแต้มย้อนหลัง</button>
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
        <button type="button" disabled={!canLoad} onClick={() => guard(canLoad, onOpenLoad)} aria-label={loadFinished ? 'สแกนขึ้นอะไหล่ เสร็จแล้ว' : !canLoad ? 'สแกนขึ้นอะไหล่ ล็อก' : undefined} style={!canLoad ? statusTileStyle : undefined}>
          <MenuIcon kind="load" /><span>สแกนขึ้นอะไหล่</span>{canLoad && pending > 0 && <small>รอส่ง {pending}</small>}
          {!canLoad && <StatusMark done={loadFinished} />}
        </button>
        <button type="button" disabled={!canDeliver} onClick={() => guard(canDeliver, onOpenDeliver)} aria-label={deliverFinished ? 'สแกนส่งอะไหล่ เสร็จแล้ว' : !canDeliver ? 'สแกนส่งอะไหล่ ล็อก' : undefined} style={!canDeliver ? statusTileStyle : undefined}>
          <MenuIcon kind="deliver" /><span>สแกนส่งอะไหล่</span>{canDeliver && deliverPending > 0 && <small>รอส่ง {deliverPending}</small>}
          {!canDeliver && <StatusMark done={deliverFinished} />}
        </button>
        <button type="button" disabled={!canList} onClick={() => guard(canList, onOpenList)} aria-label={!canList ? 'รายการอะไหล่ ล็อก' : undefined} style={!canList ? statusTileStyle : undefined}>
          <MenuIcon kind="list" /><span>รายการอะไหล่</span>
          {!canList && <StatusMark done={false} />}
        </button>
        <button type="button" disabled aria-label="รายงานความคืบหน้า ล็อก" style={statusTileStyle}>
          <MenuIcon kind="report" /><span>รายงานความคืบหน้า</span>
          <StatusMark done={false} />
        </button>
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

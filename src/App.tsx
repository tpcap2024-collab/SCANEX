import { useEffect, useState } from 'react'
import LoadingScanner from './components/LoadingScanner'
import './App.css'

const queueKey = 'scanex.loading.ocr-test.v1'
const syncConfigured = Boolean((import.meta as ImportMeta & { env?: { VITE_SCANEX_API_URL?: string } }).env?.VITE_SCANEX_API_URL?.trim())

function pendingCount(): number | null {
  try {
    const stored = localStorage.getItem(queueKey)
    if (stored === null) return 0
    const rows: unknown = JSON.parse(stored)
    if (!Array.isArray(rows)) return null
    return rows.filter(row => row && row.synced === false &&
      ['id', 'partNo', 'dealerCode', 'scannedAt'].every(key => typeof row[key] === 'string')).length
  } catch { return null }
}

const iconPaths = {
  up: 'M12 16V4m-5 5 5-5 5 5M4 15v5h16v-5',
  down: 'M12 4v12m-5-5 5 5 5-5M4 15v5h16v-5',
  box: 'm12 3 9 5v8l-9 5-9-5V8l9-5Zm0 18v-8m9-5-9 5-9-5',
  report: 'M4 19V5m0 14h16M8 14l4-4 3 2 5-6',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  sync: 'M20 11a8 8 0 0 0-14-4L3 10m0-5v5h5m-4 3a8 8 0 0 0 14 4l3-3m0 5v-5h-5',
} as const

function Icon({ name }: { name: keyof typeof iconPaths }) {
  return <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={iconPaths[name]} /></svg>
}

function App() {
  const [loadingScan, setLoadingScan] = useState(false)
  const [pending, setPending] = useState(pendingCount)
  useEffect(() => {
    if (loadingScan) return
    const refresh = () => setPending(pendingCount())
    refresh()
    window.addEventListener('storage', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('storage', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [loadingScan])

  if (loadingScan) return <LoadingScanner onBack={() => setLoadingScan(false)} />
  const canOpenSync = syncConfigured && pending !== null && pending > 0
  return (
    <main className="scanex-home" lang="th">
      <header className="scanex-home__header">
        <img src={`${import.meta.env.BASE_URL}pwa-192x192.png`} alt="" width="56" height="56" />
        <div className="scanex-home__brand"><h1>SCANEX</h1><p>ระบบสแกนและตรวจสอบการส่งสินค้า</p></div>
        <span className="scanex-home__badge">POC</span>
      </header>
      <section className="scanex-home__actions" aria-labelledby="scanex-start">
        <div className="scanex-home__intro"><h2 id="scanex-start">เริ่มงานสแกน</h2><p>เลือกขั้นตอนที่ต้องการทำงาน</p></div>
        <button type="button" className="scanex-home__card scanex-home__card--primary" onClick={() => setLoadingScan(true)}>
          <span className="scanex-home__icon"><Icon name="up" /></span>
          <span className="scanex-home__label"><strong>สแกนขึ้นรถ</strong><small>Loading Scan</small></span>
          <Icon name="arrow" />
        </button>
        <div className="scanex-home__card scanex-home__card--planned">
          <span className="scanex-home__icon"><Icon name="down" /></span>
          <span className="scanex-home__label"><strong>สแกนลงรถ</strong><small>Unloading Scan</small></span>
          <span className="scanex-home__soon">เร็ว ๆ นี้</span>
        </div>
      </section>
      <section className="scanex-home__card scanex-home__queue" aria-labelledby="scanex-queue">
        <span className="scanex-home__icon"><Icon name="box" /></span>
        <div className="scanex-home__label">
          <h2 id="scanex-queue">รายการรอส่ง</h2>
          <p aria-live="polite">{pending === null ? 'อ่านคิวไม่ได้' : <><strong>{pending.toLocaleString('th-TH')}</strong> รายการ</>}</p>
          {!syncConfigured && <small>ยังไม่ได้ตั้งค่า Sync API</small>}
        </div>
        <button type="button" className="scanex-home__sync" disabled={!canOpenSync} onClick={() => setLoadingScan(true)}>
          <Icon name="sync" /> ไปหน้าซิงก์
        </button>
      </section>
      <section className="scanex-home__card scanex-home__report" aria-labelledby="scanex-report">
        <span className="scanex-home__icon"><Icon name="report" /></span>
        <h2 className="scanex-home__label" id="scanex-report">ความคืบหน้าและรายงาน</h2>
        <span className="scanex-home__soon">เร็ว ๆ นี้</span>
      </section>
      <footer className="scanex-home__footer">Scan Smart. Deliver Right.</footer>
    </main>
  )
}

export default App

import { useState } from 'react'
import LoadingScanner from './components/LoadingScanner'
import './App.css'

const technologies = [
  ['BAR', 'Barcode Scanner', 'Sticker No. recognition'],
  ['OCR', 'On-Device OCR', 'Dealer Code recognition'],
  ['GPS', 'GPS Geofencing', 'Delivery location verification'],
]

function App() {
  const [loadingScan, setLoadingScan] = useState(false)

  if (loadingScan) return <LoadingScanner onBack={() => setLoadingScan(false)} />

  return (
    <main className="app-shell">
      <header className="app-header">
        <img src={`${import.meta.env.BASE_URL}pwa-192x192.png`} alt="SCANEX logo" width="64" height="64" />
        <div><h1>SCANEX</h1><p>Smart Scanning &amp; Delivery Verification System</p></div>
        <span className="badge">POC</span>
      </header>
      <section className="hero">
        <span className="eyebrow">Mobile Delivery Verification</span>
        <h2>Scan Smart.<br />Deliver Right.</h2>
        <p>Scan parts with a mobile phone to reduce manual counting and prevent wrong delivery.</p>
        <div className="flow" aria-label="Barcode, OCR and GPS">
          {technologies.map(([code, title]) => <div key={code}><strong>{code}</strong><span>{title}</span></div>)}
        </div>
      </section>
      <section className="operations">
        <span className="eyebrow">Select operation</span>
        <h2>Choose scan mode</h2>
        <div className="cards">
          <button type="button" onClick={() => setLoadingScan(true)}>
            <span className="card-icon" aria-hidden="true">UP</span><span><strong>Loading Scan</strong><small>Scan parts before loading onto the truck</small></span>
          </button>
          <button type="button" onClick={() => window.alert('Unloading Scan will be available in the next step.')}>
            <span className="card-icon" aria-hidden="true">DOWN</span><span><strong>Unloading Scan</strong><small>Verify parts and destination before unloading</small></span>
          </button>
        </div>
      </section>
      <section className="technology" aria-label="Planned capabilities">
        {technologies.map(([code, title, description]) => (
          <div key={code}><strong>{title}</strong><small>{description}</small><span className="badge">POC</span></div>
        ))}
      </section>
      <footer>SCANEX Mobile PWA | Phase 1: Mobile Scanner POC</footer>
    </main>
  )
}

export default App

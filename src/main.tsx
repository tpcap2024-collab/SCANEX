import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { pendingCount } from './session'
import { deliveryPendingCount } from './delivery'

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const sw = navigator.serviceWorker
  let controller = sw.controller
  let registration: ServiceWorkerRegistration | undefined
  let reloadPending = false
  let lastCheck = 0
  let checking = false
  let requested: ServiceWorker | null = null

  function applyWhenSafe() {
    if (document.visibilityState !== 'visible' || !navigator.onLine ||
        !document.querySelector('[data-scanex-update-safe]')) return
    try {
      if (pendingCount() !== 0 || deliveryPendingCount() !== 0) return
    } catch { return }
    if (reloadPending) {
      reloadPending = false
      window.location.reload()
      return
    }
    const waiting = registration?.waiting
    if (sw.controller && waiting && waiting !== requested) {
      waiting.postMessage({ type: 'SKIP_WAITING' })
      requested = waiting
    }
  }

  sw.addEventListener('controllerchange', () => {
    const next = sw.controller
    if (controller && next && next !== controller) reloadPending = true
    if (next) controller = next
    applyWhenSafe()
  })

  async function checkForUpdate() {
    applyWhenSafe()
    if (!registration || checking || !navigator.onLine ||
        document.visibilityState !== 'visible' || Date.now() - lastCheck < 30_000) return
    checking = true
    lastCheck = Date.now()
    try { await registration.update() } catch { /* Retry on the next check. */ }
    finally { checking = false }
    applyWhenSafe()
  }

  const script = new URL(`${import.meta.env.BASE_URL}sw.js`, document.baseURI)
  void sw.register(script, { updateViaCache: 'none' }).then(reg => {
    registration = reg
    void checkForUpdate()
    document.addEventListener('visibilitychange', checkForUpdate)
    window.addEventListener('online', checkForUpdate)
    window.setInterval(checkForUpdate, 5 * 60_000)
    window.setInterval(applyWhenSafe, 2_000)
  }).catch(() => { /* Keep the app usable if registration fails. */ })
}

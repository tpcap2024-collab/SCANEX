// Bound the wait without attaching a late worker to an expired camera session.
export function loadScannerWorker<T>(create: () => Promise<T>, release: (worker: T) => void, timeoutMs = 25000): Promise<T> {
  return new Promise((resolve, reject) => {
    let timedOut = false
    const timer = globalThis.setTimeout(() => {
      timedOut = true
      reject(new Error('ocr-startup-timeout'))
    }, timeoutMs)
    void Promise.resolve().then(create).then(worker => {
      globalThis.clearTimeout(timer)
      if (timedOut) release(worker)
      else resolve(worker)
    }, error => {
      globalThis.clearTimeout(timer)
      reject(error)
    })
  })
}

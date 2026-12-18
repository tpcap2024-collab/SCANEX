// Login session, Route and API helpers shared by all pages.
export type Session = { token: string; employeeId: string; name: string; exp: number }

const sessionKey = 'scanex.session.v1'
export const routeKey = 'scanex.loading.route.v1'
export const queueKey = 'scanex.loading.ocr-test.v1'
export const apiBase = ((import.meta as ImportMeta & { env?: { VITE_SCANEX_API_URL?: string } }).env?.VITE_SCANEX_API_URL ?? '').trim().replace(/\/+$/, '')

// Route names such as C31, CN2 or C01(1).
export const routePattern = /^[A-Z0-9][A-Z0-9()_-]{0,19}$/
export function cleanRoute(value: string) {
  return value.normalize('NFKC').toUpperCase().replace(/\s+/g, '')
}

export function loadSession(): Session | null {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(sessionKey) ?? 'null')
    if (!data || typeof data !== 'object') return null
    const s = data as Record<string, unknown>
    if (typeof s.token !== 'string' || typeof s.employeeId !== 'string' || typeof s.name !== 'string' || typeof s.exp !== 'number') return null
    return s.exp * 1000 > Date.now() ? { token: s.token, employeeId: s.employeeId, name: s.name, exp: s.exp } : null
  } catch { return null }
}
export function saveSession(session: Session) {
  localStorage.setItem(sessionKey, JSON.stringify(session))
}
export function clearSession() {
  try { localStorage.removeItem(sessionKey) } catch { /* optional */ }
}

export function loadRoute() {
  try { const saved = cleanRoute(localStorage.getItem(routeKey) ?? ''); return routePattern.test(saved) ? saved : '' } catch { return '' }
}
export function saveRoute(route: string) {
  try { localStorage.setItem(routeKey, route) } catch { /* optional */ }
}
export function clearRoute() {
  try { localStorage.removeItem(routeKey) } catch { /* optional */ }
}

export function pendingCount(): number {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => row && row.synced === false).length : 0
  } catch { return 0 }
}

// POST to the Render API. Network errors are returned as status 0.
export async function postApi(path: string, body: unknown, token?: string) {
  if (!apiBase) return { status: 0, data: { error: 'no_api' } as Record<string, unknown> }
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const response = await fetch(`${apiBase}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) })
    const data = await response.json().catch(() => ({})) as Record<string, unknown>
    return { status: response.status, data }
  } catch {
    return { status: 0, data: { error: 'network' } as Record<string, unknown> }
  }
}

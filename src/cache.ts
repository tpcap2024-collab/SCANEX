const prefix = 'scanex.home.v14:'
export const HOME_TTL = 300000
export type Entry<T> = { value: T; at: number }
export function homeKey(employee: string, kind: string, route = '', day = '') {
  return prefix + JSON.stringify([employee, kind, route, day])
}
export function readHome<T>(key: string): Entry<T> | null {
  try { const e = JSON.parse(localStorage.getItem(key) || 'null'); return e && Number.isFinite(e.at) && e.at <= Date.now() && e.value != null ? e : null } catch { return null }
}
export function writeHome<T>(key: string, value: T) {
  try { localStorage.setItem(key, JSON.stringify({ value, at: Date.now() })) } catch { /* Cache is optional. */ }
}
export function clearHome() {
  try { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(prefix)) localStorage.removeItem(k) } } catch { /* optional */ }
}
export function expireHome(key: string) {
  const e = readHome<unknown>(key)
  if (e) try { localStorage.setItem(key, JSON.stringify({ ...e, at: 0 })) } catch { /* optional */ }
}

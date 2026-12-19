import { createServer } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { validBatch } from './validate.mjs'
const { SCANEX_GAS_URL, SCANEX_GAS_SECRET, SCANEX_ORIGIN } = process.env
if (!SCANEX_GAS_URL || !SCANEX_GAS_SECRET || SCANEX_GAS_SECRET.length < 24 || !SCANEX_ORIGIN) {
  throw new Error('Configure SCANEX_GAS_URL, SCANEX_GAS_SECRET and SCANEX_ORIGIN')
}
const gasUrl = new URL(SCANEX_GAS_URL)
if (gasUrl.origin !== 'https://script.google.com' || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(gasUrl.pathname) || gasUrl.search || gasUrl.hash || gasUrl.username || gasUrl.password) throw new Error('Use the Apps Script /exec deployment URL')
const origin = new URL(SCANEX_ORIGIN).origin
// ---- Login sessions: signed token, valid 12 hours. Key derived from the existing secret. ----
const sessionSeconds = 12 * 60 * 60
const tokenKey = createHmac('sha256', SCANEX_GAS_SECRET).update('scanex-session-v1').digest()
const employeePattern = /^[A-Z0-9]{3,12}$/
function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${createHmac('sha256', tokenKey).update(body).digest('base64url')}`
}
function readToken(header) {
  const m = /^Bearer ([A-Za-z0-9_-]{10,600})\.([A-Za-z0-9_-]{43})$/.exec(header ?? '')
  if (!m) return null
  const expected = createHmac('sha256', tokenKey).update(m[1]).digest()
  const given = Buffer.from(m[2], 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    const p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'))
    if (typeof p.sub !== 'string' || !employeePattern.test(p.sub) || typeof p.exp !== 'number' || p.exp * 1000 <= Date.now()) return null
    return p
  } catch { return null }
}
// ---- Login rate limit (in memory): 5 failures per employee ID, 20 per IP, within 15 minutes. ----
const failures = new Map()
const windowMs = 15 * 60 * 1000
function blocked(key, max) { const f = failures.get(key); return Boolean(f && f.until > Date.now() && f.count >= max) }
function recordFailure(key) {
  const now = Date.now(), f = failures.get(key)
  if (!f || f.until <= now) failures.set(key, { count: 1, until: now + windowMs })
  else f.count++
  if (failures.size > 5000) for (const [k, v] of failures) if (v.until <= now) failures.delete(k)
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown'
}
// ---- Apps Script call: always authenticated with the shared secret. ----
async function callGas(payload) {
  const response = await fetch(gasUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, secret: SCANEX_GAS_SECRET }),
    redirect: 'follow', signal: AbortSignal.timeout(45000),
  })
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error(`gas_not_json:${response.status}`)
  return response.json()
}
function gasError(data) {
  const code = typeof data?.error === 'string' && /^[a-z_]{1,40}$/.test(data.error) ? data.error : 'invalid_response'
  const step = typeof data?.step === 'string' && /^[a-z_]{1,20}$/.test(data.step) ? `:${data.step}` : ''
  return new Error(code + step)
}
async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 65536) { req.resume(); return { tooLarge: true } }
    chunks.push(chunk)
  }
  try { return { body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } } catch { return { invalid: true } }
}
// ---- Trips: Route + date (Asia/Bangkok). ----
const routePattern = /^[A-Z0-9][A-Z0-9()_-]{0,19}$/
const datePattern = /^\d{4}-\d\d-\d\d$/
const bangkokDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' })
function bangkokDate(offsetDays = 0) { return bangkokDay.format(new Date(Date.now() + offsetDays * 86400000)) }
function tripParams(body) {
  const route = typeof body?.route === 'string' ? body.route.normalize('NFKC').trim().toUpperCase() : ''
  const date = typeof body?.date === 'string' ? body.date.trim() : ''
  if (!routePattern.test(route) || !datePattern.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return null
  return { route, date }
}
// Pass only the fields the app needs.
function tripReply(data) {
  const items = Array.isArray(data?.items) ? data.items.slice(0, 5000).map(i => ({
    dealerCode: String(i?.dealerCode ?? ''), partNo: String(i?.partNo ?? ''), scannedAt: String(i?.scannedAt ?? ''), scannedBy: String(i?.scannedBy ?? ''),
  })) : []
  return { status: data?.status === 'CONFIRMED' ? 'CONFIRMED' : 'OPEN', confirmedBy: String(data?.confirmedBy ?? ''), confirmedAt: String(data?.confirmedAt ?? ''), items }
}

const routes = new Set(['/api/login', '/api/me', '/api/loading-ocr-sync', '/api/trip', '/api/trip-confirm'])
let active = 0
createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(data))
  }
  if (req.url === '/health' && req.method === 'GET') return send(200, { ok: true })
  if (!routes.has(req.url)) return send(404, { error: 'not_found' })
  if (req.headers.origin !== origin) {
    console.error('Rejected origin', String(req.headers.origin ?? 'none').slice(0, 100), 'expected', origin)
    return send(403, { error: 'origin_not_allowed' })
  }
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Vary', 'Origin')
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' })
    return res.end()
  }
  if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' })
  if (active >= 5) return send(503, { error: 'busy_retry' })
  active++
  try {
    const { body, tooLarge, invalid } = await readBody(req)
    if (tooLarge) return send(413, { error: 'body_too_large' })
    if (invalid) return send(400, { error: 'invalid_json' })
    if (req.url === '/api/login') {
      const employeeId = typeof body?.employeeId === 'string' ? body.employeeId.normalize('NFKC').trim().toUpperCase() : ''
      const password = typeof body?.password === 'string' ? body.password : ''
      const ipKey = `ip:${clientIp(req)}`, idKey = `id:${employeeId}`
      if (blocked(ipKey, 20) || blocked(idKey, 5)) return send(429, { error: 'locked' })
      if (!employeePattern.test(employeeId) || password.length < 4 || password.length > 64) {
        recordFailure(ipKey)
        return send(401, { error: 'invalid_login' })
      }
      const data = await callGas({ action: 'login', employeeId, password })
      if (data?.ok !== true) {
        if (data?.error === 'invalid_login' || data?.error === 'locked') {
          recordFailure(ipKey); recordFailure(idKey)
          return send(data.error === 'locked' ? 429 : 401, { error: data.error })
        }
        throw gasError(data)
      }
      const name = typeof data.name === 'string' ? data.name.slice(0, 60) : ''
      const exp = Math.floor(Date.now() / 1000) + sessionSeconds
      return send(200, { ok: true, token: signToken({ sub: employeeId, name, exp }), employeeId, name, exp })
    }
    const session = readToken(req.headers.authorization)
    if (!session) return send(401, { error: 'unauthorized_session' })
    if (req.url === '/api/me') {
      const data = await callGas({ action: 'points', employeeId: session.sub })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        throw gasError(data)
      }
      return send(200, { ok: true, employeeId: session.sub, name: session.name, total: data.total, trips: data.trips, recent: data.recent })
    }
    // /api/trip: items already in the sheet for one Route + date (all phones) and the trip status.
    if (req.url === '/api/trip') {
      const p = tripParams(body)
      if (!p || p.date > bangkokDate()) return send(400, { error: 'invalid_trip' })
      const data = await callGas({ action: 'trip_items', employeeId: session.sub, ...p })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        if (data?.error === 'invalid_trip') return send(400, { error: 'invalid_trip' })
        throw gasError(data)
      }
      return send(200, { ok: true, ...tripReply(data) })
    }
    // /api/trip-confirm: lock today's (or yesterday's) trip after the user checked the count.
    if (req.url === '/api/trip-confirm') {
      const p = tripParams(body)
      const expected = body?.expected
      if (!p || (p.date !== bangkokDate() && p.date !== bangkokDate(-1)) || !Number.isInteger(expected) || expected < 1 || expected > 5000) return send(400, { error: 'invalid_trip' })
      const data = await callGas({ action: 'confirm_trip', employeeId: session.sub, expected, ...p })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        if (data?.error === 'trip_changed') return send(409, { error: 'trip_changed', ...tripReply(data) })
        if (data?.error === 'trip_empty' || data?.error === 'invalid_trip') return send(409, { error: data.error })
        if (data?.error === 'busy_retry') return send(503, { error: 'busy_retry' })
        throw gasError(data)
      }
      return send(200, { ok: true, ...tripReply(data) })
    }
    // /api/loading-ocr-sync: rows are validated, then stamped with the logged-in employee ID.
    if (!validBatch(body?.rows)) return send(400, { error: 'invalid_rows' })
    const rows = body.rows.map(row => ({ ...row, route: row.route ?? '', scannedBy: session.sub }))
    const data = await callGas({ rows })
    if (data?.ok !== true || !Array.isArray(data.acceptedIds)) {
      if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
      throw gasError(data)
    }
    const requested = new Set(rows.map(row => row.id))
    const acceptedIds = [...new Set(data.acceptedIds.filter(id => requested.has(id)))]
    // Rows of a confirmed (locked) trip are refused, not lost: the phone keeps them and shows "ถูกล็อก".
    const lockedIds = Array.isArray(data.lockedIds) ? [...new Set(data.lockedIds.filter(id => requested.has(id)))] : []
    return send(acceptedIds.length || lockedIds.length ? 200 : 409, { acceptedIds, lockedIds })
  } catch (error) {
    console.error('Request failed', req.url, error?.message ?? 'unknown')
    const detail = String(error?.message ?? 'unknown').replace(/[^a-z0-9_:]/gi, '').slice(0, 60)
    return send(502, { error: 'sheet_write_not_confirmed', detail })
  } finally { active-- }
}).listen(Number(process.env.PORT ?? 10000), '0.0.0.0')

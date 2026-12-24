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
async function readBody(req, limit = 65536) {
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) { req.resume(); return { tooLarge: true } }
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
// ---- Delivery ----
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const dealerPattern = /^[0-9]{5}[A-Z]$/
const dcPattern = /^[A-Z0-9-]{2,12}$/
const partPattern = /^[A-Z0-9]{5}-[A-Z0-9]{5}$/
const isoPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const questKinds = new Set(['arrival', 'unloaded', 'claim', 'empty_case'])
const isoOk = v => typeof v === 'string' && isoPattern.test(v) && Number.isFinite(Date.parse(v))
const optNum = (v, max) => v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max)
function validCheckins(list) {
  return Array.isArray(list) && list.length <= 50 && list.every(c => c && typeof c.id === 'string' && uuidPattern.test(c.id) &&
    // V28.1: dealer check-in (dealerCode) or DC check-in (dcCode).
    (c.dcCode !== undefined ? (typeof c.dcCode === 'string' && dcPattern.test(c.dcCode) && c.dealerCode === undefined)
      : (typeof c.dealerCode === 'string' && dealerPattern.test(c.dealerCode))) && ['QR', 'GPS', 'GPS_OUT'].includes(c.method) && isoOk(c.checkedAt) &&
    optNum(c.lat, 90) && optNum(c.lng, 180) && optNum(c.accuracy, 100000))
}
function validDeliveries(list) {
  return Array.isArray(list) && list.length <= 100 && list.every(r => r && typeof r.id === 'string' && uuidPattern.test(r.id) &&
    typeof r.dealerCode === 'string' && dealerPattern.test(r.dealerCode) && typeof r.partNo === 'string' && (partPattern.test(r.partNo) || r.partNo === 'PLASTIC-CASE') &&
    (r.originalPartNo === undefined || (r.partNo !== 'PLASTIC-CASE' && typeof r.originalPartNo === 'string' && partPattern.test(r.originalPartNo) && r.originalPartNo.length === r.partNo.length && [...r.originalPartNo].filter((ch,i)=>ch!==r.partNo[i]).length===1)) &&
    isoOk(r.deliveredAt) && (r.checkinId === undefined || r.checkinId === '' || (typeof r.checkinId === 'string' && uuidPattern.test(r.checkinId))))
}
// Delivery may finish after midnight: allow the loading date of today or the 2 days before.
const deliveryDateOk = date => date <= bangkokDate() && date >= bangkokDate(-2)
// V28.4: Admin may read (never write) older trips, up to 30 days back. Admin is checked by Apps Script.
const ADMIN_VIEW_DAYS = 30
const adminDateOk = date => date <= bangkokDate() && date >= bangkokDate(-ADMIN_VIEW_DAYS)
async function isAdmin(sub) {
  try { const d = await callGas({ action: 'admin_v27', employeeId: sub, op: 'access' }); return d?.ok === true } catch { return false }
}
async function viewDateOk(date, sub) {
  if (deliveryDateOk(date)) return true
  return adminDateOk(date) && await isAdmin(sub)
}
function countsReply(list) {
  return Array.isArray(list) ? list.slice(0, 5000).map(i => ({ dealerCode: String(i?.dealerCode ?? ''), partNo: String(i?.partNo ?? ''), count: Number(i?.count) || 0 })) : []
}
function deliveryReply(data) {
  const dealers = Array.isArray(data?.dealers) ? data.dealers.slice(0, 500).map(d => ({
    dealerCode: String(d?.dealerCode ?? ''), name: String(d?.name ?? ''),
    lat: typeof d?.lat === 'number' ? d.lat : null, lng: typeof d?.lng === 'number' ? d.lng : null,
    radius: typeof d?.radius === 'number' ? d.radius : 150, missing: d?.missing === true,
  })) : []
  return {
    status: data?.status === 'CONFIRMED' ? 'CONFIRMED' : 'OPEN', loaded: countsReply(data?.loaded), delivered: countsReply(data?.delivered),
    dealers, completed: data?.completed === true, awarded: data?.awarded === true,
    // V28.1: DCs that may receive this trip's goods (drop at DC).
    dcs: Array.isArray(data?.dcs) ? data.dcs.slice(0, 50).filter(d => typeof d?.dcCode === 'string' && dcPattern.test(d.dcCode)).map(d => ({
      dcCode: d.dcCode, name: String(d?.name ?? '').slice(0, 120),
      lat: typeof d?.lat === 'number' ? d.lat : null, lng: typeof d?.lng === 'number' ? d.lng : null,
      radius: typeof d?.radius === 'number' ? d.radius : 300,
      dealers: Array.isArray(d?.dealers) ? d.dealers.filter(x => typeof x === 'string' && dealerPattern.test(x)).slice(0, 500) : [],
    })) : [],
  }
}
const routes = new Set(['/api/login', '/api/me', '/api/change-password', '/api/loading-ocr-sync', '/api/loading-delete', '/api/loading-clear', '/api/trip', '/api/trip-confirm', '/api/delivery', '/api/delivery-sync', '/api/delivery-finish', '/api/delivery-tracking', '/api/quest-photo', '/api/quest-list', '/api/quest-image', '/api/admin', '/api/my-photo', '/api/admin-routes'])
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
    // V26.0: only the quest photo route accepts a larger body (one JPEG).
    const { body, tooLarge, invalid } = await readBody(req, req.url === '/api/quest-photo' ? 900000 : req.url === '/api/admin' ? 400000 : 65536)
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
      if (req.url === '/api/loading-clear') {
        const p = tripParams(body), ids = body?.scanIds
        if (!p || !deliveryDateOk(p.date) || !Array.isArray(ids) || !ids.length || ids.length > 1500 || !ids.every(x=>typeof x==='string' && uuidPattern.test(x))) return send(400,{error:'invalid_rows'})
        const data = await callGas({action:'loading_clear', employeeId:session.sub,...p,scanIds:ids})
        if (data?.ok === true) return send(200,{ok:true})
        return send(data?.error === 'user_inactive' ? 401 : data?.error === 'not_allowed' ? 403 : data?.error === 'trip_locked' ? 409 : 503,{error:data?.error ?? 'unknown'})
      }
    if (req.url === '/api/loading-delete') {
        const p = tripParams(body), scanId = body?.scanId
        if (!p || !deliveryDateOk(p.date) || typeof scanId !== 'string' || !uuidPattern.test(scanId)) return send(400,{error:'invalid_rows'})
        const data = await callGas({action:'loading_delete', employeeId:session.sub, ...p, scanId})
        if (data?.ok === true) return send(200,{ok:true})
        return send(data?.error === 'user_inactive' ? 401 : data?.error === 'not_allowed' ? 403 : data?.error === 'trip_locked' ? 409 : 503,{error:data?.error ?? 'unknown'})
      }
    if (req.url === '/api/change-password') {
      const currentPassword = body?.currentPassword, newPassword = body?.newPassword
      const ipKey = `change-ip:${clientIp(req)}`, idKey = `change-id:${session.sub}`
      if (blocked(ipKey, 20) || blocked(idKey, 5)) return send(429, { error: 'locked' })
      if (typeof currentPassword !== 'string' || currentPassword.length < 4 || currentPassword.length > 64 ||
          typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 64 ||
          !newPassword.trim() || currentPassword === newPassword) return send(400, { error: 'invalid_password' })
      // Identity is taken only from the verified session, never from the request body.
      let data
      try {
        data = await callGas({ action: 'change_password', employeeId: session.sub, currentPassword, newPassword })
      } catch {
        return send(502, { error: 'change_not_confirmed' })
      }
      if (data?.ok === true) { failures.delete(idKey); return send(200, { ok: true }) }
      if (data?.error === 'wrong_password') {
        recordFailure(ipKey); recordFailure(idKey)
        return send(403, { error: 'wrong_password' })
      }
      if (data?.error === 'locked') return send(429, { error: 'locked' })
      if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
      if (data?.error === 'invalid_password') return send(400, { error: 'invalid_password' })
      if (data?.error === 'reset_pending') return send(409, { error: 'reset_pending' })
      if (data?.error === 'busy_retry') return send(503, { error: 'busy_retry' })
      return send(502, { error: 'change_not_confirmed' })
    }
    if (req.url === '/api/admin') {
      if (!session?.sub) return send(401, { error: 'unauthorized' })
      const { op, target, name, phone, password, enabled, amount, reason, requestId, reference, image, dealerCode, dealerName, lat, lng, radius, active, isNew, dcCode, dcName, add, remove, mode, days, from, to, expect, resume } = body ?? {}
      if (!['access','list','detail','create','update','deduct','restore','photo_get','photo_set','photo_clear','geo_list','geo_detail','geo_save','dc_list','dc_save','dc_members','dc_assign','cleanup_preview','cleanup_run'].includes(op)) return send(400, { error: 'invalid_admin_request' })
      // V27.1: a driver photo is a small JPEG (base64), checked here and again in Apps Script.
      if (op === 'photo_set' && (typeof image !== 'string' || image.length > 300000 || !image.startsWith('/9j/') || !/^[A-Za-z0-9+/]+=*$/.test(image))) return send(400, { error: 'invalid_admin_request' })
      if (op !== 'photo_set' && image !== undefined) return send(400, { error: 'invalid_admin_request' })
      // V28.7: manual cleanup. 'older' = older than N days (N >= 2); 'range' = from..to dates. Apps Script re-checks everything.
      const dateOk = v => typeof v === 'string' && datePattern.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`))
      const isCleanup = op === 'cleanup_preview' || op === 'cleanup_run'
      if (isCleanup) {
        const scopeOk = mode === 'older' ? Number.isInteger(days) && days >= 2 && days <= 3650 && from === undefined && to === undefined
          : mode === 'range' ? dateOk(from) && dateOk(to) && from <= to && days === undefined : false
        const runOk = op === 'cleanup_preview' || resume === true || (Number.isInteger(expect) && expect >= 0 && expect <= 5000000)
        if (!scopeOk || !runOk) return send(400, { error: 'invalid_admin_request' })
      }
      // V27.3: geofence fields only for geo_* operations.
      const geo = op === 'geo_detail' || op === 'geo_save' ? { dealerCode, ...(op === 'geo_save' ? { dealerName, lat, lng, radius, active, isNew } : {}) }
        : op === 'dc_save' ? { dcCode, dcName, lat, lng, radius, active, isNew }
        : op === 'dc_members' ? { dcCode } : op === 'dc_assign' ? { dcCode, add, remove } : {}
      const cleanup = isCleanup ? { mode, ...(mode === 'older' ? { days } : { from, to }), ...(op === 'cleanup_run' ? (resume === true ? { resume: true } : { expect }) : {}) } : {}
      const data = await callGas({ action: 'admin_v27', employeeId: session.sub, op, target, name, phone, password, enabled, amount, reason, requestId, reference, ...(op === 'photo_set' ? { image } : {}), ...geo, ...cleanup })
      if (data?.ok === true) {
        if (op === 'photo_get' && (typeof data.image !== 'string' || data.image.length > 300000 || (data.image && !data.image.startsWith('/9j/')))) return send(502, { error: 'admin_unavailable' })
        return send(200, data)
      }
      const code = data?.error
      const allowed = { forbidden:403, invalid_admin_request:400, not_found:404, conflict:409, already_restored:409, busy_retry:503 }
      return send(Object.hasOwn(allowed, code) ? allowed[code] : 502, { error: Object.hasOwn(allowed, code) ? code : 'admin_unavailable' })
    }
    // V27.1: the signed-in user's own profile photo (read-only).
    if (req.url === '/api/my-photo') {
      if (!session?.sub) return send(401, { error: 'unauthorized' })
      const data = await callGas({ action: 'my_photo', employeeId: session.sub })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        return send(404, { error: 'not_found' })
      }
      if (typeof data.image !== 'string' || data.image.length > 300000 || (data.image && !data.image.startsWith('/9j/'))) return send(502, { error: 'invalid_response' })
      const phone = typeof data.phone === 'string' && /^[0-9 ()-]{0,24}$/.test(data.phone) ? data.phone : ''
      return send(200, { ok: true, image: data.image, photoAt: typeof data.photoAt === 'string' ? data.photoAt : '', phone })
    }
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
    // /api/delivery: loaded vs delivered counts, dealers (DEALER_MASTER) of this trip.
    if (req.url === '/api/delivery-finish') {
      const p=tripParams(body); if(!p || !deliveryDateOk(p.date)) return send(400,{error:'invalid_trip'})
      const data=await callGas({action:'delivery_finish',employeeId:session.sub,...p})
      if(data?.ok!==true) return send(data?.error==='user_inactive'?401:data?.error==='trip_changed'?409:503,{error:data?.error??'unknown'})
      return send(200,{ok:true,...deliveryReply(data)})
    }
    // V26.0 quest photo: one JPEG, stored by Apps Script in Google Drive; points are decided there.
    if (req.url === '/api/quest-photo') {
      const p = tripParams(body)
      if (!p || !deliveryDateOk(p.date)) return send(400, { error: 'invalid_trip' })
      const { photoId, quest, dealerCode, checkinId, takenAt, lat, lng, accuracy, count, image } = body ?? {}
      // V26.2: four quest kinds; claim / empty_case need a count of 1-999.
      const needsCount = quest === 'claim' || quest === 'empty_case'
      if (typeof photoId !== 'string' || !uuidPattern.test(photoId) || !questKinds.has(quest) ||
          (needsCount ? !(Number.isInteger(count) && count >= 1 && count <= 999) : !(count === undefined || count === null)) ||
          // V28.3: dealerCode may hold a DC code for a quest taken at the DC (one quest per DC stop).
          typeof dealerCode !== 'string' || !(dealerPattern.test(dealerCode) || dcPattern.test(dealerCode)) || typeof checkinId !== 'string' || !uuidPattern.test(checkinId) ||
          !isoOk(takenAt) || !optNum(lat, 90) || !optNum(lng, 180) || !optNum(accuracy, 100000) ||
          typeof image !== 'string' || image.length < 1000 || image.length > 800000 || !image.startsWith('/9j/') || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) return send(400, { error: 'invalid_photo' })
      const data = await callGas({ action: 'quest_photo', employeeId: session.sub, ...p, photoId, quest, dealerCode, checkinId, takenAt,
        lat: lat ?? null, lng: lng ?? null, accuracy: accuracy ?? null, count: needsCount ? count : null, image })
      if (data?.ok !== true) {
        const code = data?.error
        if (code === 'user_inactive') return send(401, { error: code })
        if (code === 'invalid_photo' || code === 'invalid_trip') return send(400, { error: code })
        if (code === 'not_allowed') return send(403, { error: code })
        if (code === 'checkin_pending' || code === 'not_confirmed') return send(409, { error: code })
        if (code === 'busy_retry') return send(503, { error: code })
        throw gasError(data)
      }
      return send(200, { ok: true, photoId, points: Number.isInteger(data.points) && data.points >= 0 ? data.points : 0 })
    }
    // V26.2 report: uploaded quest photos of one trip (no image data).
    if (req.url === '/api/quest-list') {
      const p = tripParams(body)
      if (!p || !(await viewDateOk(p.date, session.sub))) return send(400, { error: 'invalid_trip' })
      const data = await callGas({ action: 'quest_list', employeeId: session.sub, ...p })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        throw gasError(data)
      }
      const photos = Array.isArray(data.photos) ? data.photos.slice(0, 500).filter(x => typeof x?.photoId === 'string' && uuidPattern.test(x.photoId) && questKinds.has(x?.quest)).map(x => ({
        photoId: x.photoId, dealerCode: typeof x.dealerCode === 'string' && (dealerPattern.test(x.dealerCode) || dcPattern.test(x.dealerCode)) ? x.dealerCode : '', quest: x.quest,
        count: Number.isInteger(x.count) && x.count > 0 ? x.count : null, takenAt: isoOk(x.takenAt) ? x.takenAt : '', points: Number.isInteger(x.points) && x.points > 0 ? x.points : 0,
      })) : []
      return send(200, { ok: true, photos })
    }
    // V26.2 report: one quest photo as base64 JPEG (read from Drive by Apps Script).
    if (req.url === '/api/quest-image') {
      const p = tripParams(body)
      if (!p || !(await viewDateOk(p.date, session.sub))) return send(400, { error: 'invalid_trip' })
      if (typeof body?.photoId !== 'string' || !uuidPattern.test(body.photoId)) return send(400, { error: 'invalid_photo' })
      const data = await callGas({ action: 'quest_image', employeeId: session.sub, ...p, photoId: body.photoId })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        if (data?.error === 'not_found') return send(404, { error: 'not_found' })
        throw gasError(data)
      }
      if (typeof data.image !== 'string' || data.image.length > 900000 || !data.image.startsWith('/9j/')) return send(502, { error: 'invalid_response' })
      return send(200, { ok: true, image: data.image })
    }
    // V28.4: Admin route monitor — every Route that started loading on one date (status only).
    if (req.url === '/api/admin-routes') {
      const date = typeof body?.date === 'string' ? body.date.trim() : ''
      if (!datePattern.test(date) || !adminDateOk(date)) return send(400, { error: 'invalid_trip' })
      const data = await callGas({ action: 'admin_routes', employeeId: session.sub, date })
      if (data?.ok !== true) {
        if (data?.error === 'forbidden') return send(403, { error: 'forbidden' })
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        throw gasError(data)
      }
      const s = v => typeof v === 'string' ? v.slice(0, 40) : ''
      const routes = Array.isArray(data.routes) ? data.routes.slice(0, 300).filter(x => typeof x?.route === 'string' && routePattern.test(x.route)).map(x => ({
        route: x.route, status: ['loading', 'delivering', 'done'].includes(x.status) ? x.status : 'loading',
        startedAt: s(x.startedAt), driverId: s(x.driverId), driverName: typeof x.driverName === 'string' ? x.driverName.slice(0, 80) : '',
      })) : []
      return send(200, { ok: true, routes })
    }
    // V25.0 read-only tracking for one trip.
    if (req.url === '/api/delivery-tracking') {
      const p = tripParams(body)
      if (!p || !(await viewDateOk(p.date, session.sub))) return send(400, { error: 'invalid_trip' })
      const data = await callGas({ action: 'delivery_tracking', employeeId: session.sub, ...p })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        if (data?.error === 'invalid_trip') return send(400, { error: 'invalid_trip' })
        throw gasError(data)
      }
      const s = v => typeof v === 'string' ? v.slice(0, 40) : ''
      const n = v => Number.isInteger(v) && v >= 0 ? v : 0
      const stations = Array.isArray(data.stations) ? data.stations.slice(0, 500).map(x => ({
        dealerCode: s(x?.dealerCode), name: typeof x?.name === 'string' ? x.name.slice(0, 120) : '', loaded: n(x?.loaded), delivered: n(x?.delivered),
        plasticLoaded: n(x?.plasticLoaded), plasticDelivered: n(x?.plasticDelivered), checkinAt: s(x?.checkinAt), checkinMethod: s(x?.checkinMethod),
        lastDeliveredAt: s(x?.lastDeliveredAt), completed: x?.completed === true, photos: [],
        viaDc: n(x?.viaDc), viaDcCode: typeof x?.viaDcCode === 'string' && dcPattern.test(x.viaDcCode) ? x.viaDcCode : '',
      })) : []
      return send(200, { ok: true, status: data.status === 'CONFIRMED' ? 'CONFIRMED' : 'OPEN', loadStartedAt: s(data.loadStartedAt),
        loadConfirmedAt: s(data.loadConfirmedAt), loadedTotal: n(data.loadedTotal), plasticTotal: n(data.plasticTotal),
        finishedAt: s(data.finishedAt), completed: data.completed === true, stations,
        // V28.2: drop-at-DC stops of this trip.
        dcStops: Array.isArray(data.dcStops) ? data.dcStops.slice(0, 50).filter(d => typeof d?.dcCode === 'string' && dcPattern.test(d.dcCode)).map(d => ({
          dcCode: d.dcCode, name: typeof d.name === 'string' ? d.name.slice(0, 120) : '', checkinAt: s(d.checkinAt), checkinMethod: s(d.checkinMethod),
          lastDeliveredAt: s(d.lastDeliveredAt), pieces: n(d.pieces), plastic: n(d.plastic),
          dealers: Array.isArray(d.dealers) ? d.dealers.slice(0, 500).filter(x => typeof x?.dealerCode === 'string' && dealerPattern.test(x.dealerCode)).map(x => ({ dealerCode: x.dealerCode, count: n(x.count) })) : [],
        })) : [] })
    }
    if (req.url === '/api/delivery') {
      const p = tripParams(body)
      if (!p || !deliveryDateOk(p.date)) return send(400, { error: 'invalid_trip' })
      const data = await callGas({ action: 'delivery_info', employeeId: session.sub, ...p })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        if (data?.error === 'invalid_trip') return send(400, { error: 'invalid_trip' })
        throw gasError(data)
      }
      return send(200, { ok: true, ...deliveryReply(data) })
    }
    // /api/delivery-sync: check-ins + delivered pieces of one trip, stamped with the logged-in employee.
    if (req.url === '/api/delivery-sync') {
      const p = tripParams(body)
      if (!p || !deliveryDateOk(p.date)) return send(400, { error: 'invalid_trip' })
      if (!validCheckins(body?.checkins) || !validDeliveries(body?.rows)) return send(400, { error: 'invalid_rows' })
      const checkins = body.checkins.map(({ id, dealerCode, dcCode, method, checkedAt, lat, lng, accuracy }) => ({ id, ...(dcCode !== undefined ? { dcCode } : { dealerCode }), method, checkedAt, lat: lat ?? null, lng: lng ?? null, accuracy: accuracy ?? null }))
      const rows = body.rows.map(({ id, dealerCode, partNo, deliveredAt, checkinId, originalPartNo }) => ({ id, dealerCode, partNo, deliveredAt, checkinId: checkinId ?? '', originalPartNo }))
      const data = await callGas({ action: 'delivery_sync', employeeId: session.sub, ...p, checkins, rows })
      if (data?.ok !== true) {
        if (data?.error === 'user_inactive') return send(401, { error: 'user_inactive' })
        if (data?.error === 'busy_retry') return send(503, { error: 'busy_retry' })
        if (data?.error === 'invalid_rows') return send(400, { error: 'invalid_rows' })
        throw gasError(data)
      }
      const rowIds = new Set(rows.map(r => r.id)), checkinIdSet = new Set(checkins.map(c => c.id))
      const acceptedIds = Array.isArray(data.acceptedIds) ? data.acceptedIds.filter(id => rowIds.has(id)) : []
      const rejected = Array.isArray(data.rejected) ? data.rejected.filter(r => rowIds.has(r?.id)).map(r => ({ id: r.id, reason: ['not_confirmed', 'not_loaded', 'over'].includes(r.reason) ? r.reason : 'refused' })) : []
      const checkinIds = Array.isArray(data.checkinIds) ? data.checkinIds.filter(id => checkinIdSet.has(id)) : []
      return send(200, { ok: true, ...deliveryReply(data), acceptedIds, rejected, checkinIds })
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

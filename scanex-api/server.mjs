import { createServer } from 'node:http'
import { validBatch } from './validate.mjs'

const { SCANEX_GAS_URL, SCANEX_GAS_SECRET, SCANEX_ORIGIN } = process.env
if (!SCANEX_GAS_URL || !SCANEX_GAS_SECRET || SCANEX_GAS_SECRET.length < 24 || !SCANEX_ORIGIN) {
  throw new Error('Configure SCANEX_GAS_URL, SCANEX_GAS_SECRET and SCANEX_ORIGIN')
}
const gasUrl = new URL(SCANEX_GAS_URL)
if (gasUrl.origin !== 'https://script.google.com' || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(gasUrl.pathname) || gasUrl.search || gasUrl.hash || gasUrl.username || gasUrl.password) throw new Error('Use the Apps Script /exec deployment URL')
const origin = new URL(SCANEX_ORIGIN).origin
async function sync(rows) {
  const response = await fetch(gasUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: SCANEX_GAS_SECRET, rows: rows.map(row => ({ ...row, route: row.route ?? '' })) }),
    redirect: 'follow', signal: AbortSignal.timeout(45000),
  })
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error(`gas_not_json:${response.status}`)
  const data = await response.json()
  if (data.ok !== true || !Array.isArray(data.acceptedIds)) {
    const code = typeof data.error === 'string' && /^[a-z_]{1,40}$/.test(data.error) ? data.error : 'invalid_response'
    const step = typeof data.step === 'string' && /^[a-z_]{1,20}$/.test(data.step) ? `:${data.step}` : ''
    throw new Error(code + step)
  }
  const requested = new Set(rows.map(row => row.id))
  return { acceptedIds: [...new Set(data.acceptedIds.filter(id => requested.has(id)))] }
}
let active = 0
createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(data))
  }
  if (req.url === '/health' && req.method === 'GET') return send(200, { ok: true })
  if (req.url !== '/api/loading-ocr-sync') return send(404, { error: 'not_found' })
  if (req.headers.origin !== origin) {
    console.error('Rejected origin', String(req.headers.origin ?? 'none').slice(0, 100), 'expected', origin)
    return send(403, { error: 'origin_not_allowed' })
  }
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Vary', 'Origin')
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' })
    return res.end()
  }
  if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' })
  // Pilot: no sync key. Only the configured app origin is accepted; rows are strictly validated.
  if (active >= 5) return send(503, { error: 'busy_retry' })
  active++
  try {
    let size = 0
    const chunks = []
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > 65536) { req.resume(); return send(413, { error: 'body_too_large' }) }
      chunks.push(chunk)
    }
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return send(400, { error: 'invalid_json' }) }
    if (!validBatch(body?.rows)) return send(400, { error: 'invalid_rows' })
    const result = await sync(body.rows)
    return send(result.acceptedIds.length ? 200 : 409, result)
  } catch (error) {
    console.error('Loading sync failed', error?.message ?? 'unknown')
    const detail = String(error?.message ?? 'unknown').replace(/[^a-z0-9_:]/gi, '').slice(0, 60)
    return send(502, { error: 'sheet_write_not_confirmed', detail })
  } finally { active-- }
}).listen(Number(process.env.PORT ?? 10000), '0.0.0.0')

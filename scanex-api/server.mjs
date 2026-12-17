import { createServer } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { GoogleAuth } from 'google-auth-library'
import { makeSync, validBatch } from './sync.mjs'

const { SHEET_ID, GOOGLE_SERVICE_ACCOUNT_JSON, SCANEX_SYNC_KEY, SCANEX_ORIGIN } = process.env
if (!SHEET_ID || !/^[\w-]+$/.test(SHEET_ID) || !GOOGLE_SERVICE_ACCOUNT_JSON || !SCANEX_SYNC_KEY || SCANEX_SYNC_KEY.length < 24 || !SCANEX_ORIGIN) {
  throw new Error('Configure SHEET_ID, GOOGLE_SERVICE_ACCOUNT_JSON, SCANEX_SYNC_KEY (24+ characters), SCANEX_ORIGIN')
}
const origin = new URL(SCANEX_ORIGIN).origin
const credentials = JSON.parse(GOOGLE_SERVICE_ACCOUNT_JSON)
if (credentials.type !== 'service_account' || !credentials.client_email || !credentials.private_key) throw new Error('Invalid service account configuration')
const auth = new GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/spreadsheets'] })
const client = await auth.getClient()
const valuesUrl = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent('LOADING_OCR_TEST!A:D')}`
const sync = makeSync(
  async () => (await client.request({ url: valuesUrl, timeout: 20000, retry: false })).data.values ?? [],
  async values => {
    await client.request({ url: `${valuesUrl}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, method: 'POST', data: { values }, timeout: 20000, retry: false })
  },
)
const hash = value => createHash('sha256').update(value).digest()
const expected = hash(`Bearer ${SCANEX_SYNC_KEY}`)
let active = 0
createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(data))
  }
  if (req.url === '/health' && req.method === 'GET') return send(200, { ok: true })
  if (req.url !== '/api/loading-ocr-sync') return send(404, { error: 'not_found' })
  if (req.headers.origin !== origin) return send(403, { error: 'origin_not_allowed' })
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Vary', 'Origin')
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' })
    return res.end()
  }
  if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' })
  if (!timingSafeEqual(hash(req.headers.authorization ?? ''), expected)) return send(401, { error: 'unauthorized' })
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
    console.error('Loading sync failed', error?.response?.status ?? error?.name ?? 'unknown')
    return send(502, { error: 'sheet_write_not_confirmed' })
  } finally { active-- }
}).listen(Number(process.env.PORT ?? 10000), '0.0.0.0')

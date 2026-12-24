// Delivery: dealer check-in (QR main, GPS backup) and delivered pieces, kept on the phone until sent.
import { postApi } from './session'
export const deliveryQueueKey = 'scanex.delivery.v1'
export type DealerInfo = { dealerCode: string; name: string; lat: number | null; lng: number | null; radius: number; missing: boolean }
export type PartCount = { dealerCode: string; partNo: string; count: number }
// V28.1: a DC that may receive this trip's goods for the dealers in its group (drop at DC).
export type DcInfo = { dcCode: string; name: string; lat: number | null; lng: number | null; radius: number; dealers: string[] }
export type DeliveryInfo = { status: 'OPEN' | 'CONFIRMED'; loaded: PartCount[]; delivered: PartCount[]; dealers: DealerInfo[]; completed: boolean; awarded: boolean; dcs: DcInfo[] }
export type CheckinMethod = 'QR' | 'GPS' | 'GPS_OUT'
// V28.1: DC check-in = dcCode set and dealerCode ''.
export type Checkin = { id: string; route: string; date: string; dealerCode: string; dcCode?: string; method: CheckinMethod; checkedAt: string; lat?: number; lng?: number; accuracy?: number; synced: boolean }
export type DeliveryRow = { id: string; route: string; date: string; dealerCode: string; partNo: string; deliveredAt: string; checkinId: string; synced: boolean; rejected?: string; originalPartNo?: string }
export type DeliveryQueue = { checkins: Checkin[]; rows: DeliveryRow[] }
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object'
const isStr = (v: unknown): v is string => typeof v === 'string'
export function loadQueue(): DeliveryQueue {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(deliveryQueueKey) ?? 'null')
    if (!isObj(data)) return { checkins: [], rows: [] }
    const checkins = Array.isArray(data.checkins) ? data.checkins.filter((c): c is Checkin => isObj(c) &&
      ['id', 'route', 'date', 'dealerCode', 'method', 'checkedAt'].every(k => isStr(c[k])) && typeof c.synced === 'boolean') : []
    const rows = Array.isArray(data.rows) ? data.rows.filter((r): r is DeliveryRow => isObj(r) &&
      ['id', 'route', 'date', 'dealerCode', 'partNo', 'deliveredAt', 'checkinId'].every(k => isStr(r[k])) && typeof r.synced === 'boolean') : []
    return { checkins, rows }
  } catch { return { checkins: [], rows: [] } }
}
export function saveQueue(queue: DeliveryQueue) {
  localStorage.setItem(deliveryQueueKey, JSON.stringify(queue))
}
// Unsent deliveries on this phone (all trips).
export function deliveryPendingCount() {
  const q = loadQueue()
  return q.rows.filter(r => !r.synced && !r.rejected).length
}
function readCounts(v: unknown): PartCount[] {
  return Array.isArray(v) ? v.filter((c): c is PartCount => isObj(c) && isStr(c.dealerCode) && isStr(c.partNo) && typeof c.count === 'number') : []
}
function readInfo(data: Record<string, unknown>): DeliveryInfo | null {
  if ((data.status !== 'OPEN' && data.status !== 'CONFIRMED') || !Array.isArray(data.dealers)) return null
  const dealers = data.dealers.filter((d): d is DealerInfo => isObj(d) && isStr(d.dealerCode) && isStr(d.name) && typeof d.radius === 'number')
    .map(d => ({ ...d, lat: typeof d.lat === 'number' ? d.lat : null, lng: typeof d.lng === 'number' ? d.lng : null, missing: d.missing === true }))
  const dcs = Array.isArray(data.dcs) ? data.dcs.filter((x): x is Record<string, unknown> => isObj(x) && isStr(x.dcCode) && /^[A-Z0-9-]{2,12}$/.test(x.dcCode)).map(x => ({
    dcCode: x.dcCode as string, name: isStr(x.name) ? x.name : '', lat: typeof x.lat === 'number' ? x.lat : null, lng: typeof x.lng === 'number' ? x.lng : null,
    radius: typeof x.radius === 'number' ? x.radius : 300, dealers: Array.isArray(x.dealers) ? x.dealers.filter(isStr) : [] })) : []
  return { status: data.status, loaded: readCounts(data.loaded), delivered: readCounts(data.delivered), dealers, completed: data.completed === true, awarded: data.awarded === true, dcs }
}
export const deliveryErrors: Record<string, string> = {
  network: 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่',
  no_api: 'ยังไม่ได้ตั้งค่า VITE_SCANEX_API_URL',
  invalid_trip: 'Route หรือวันที่ไม่ถูกต้อง (ส่งได้เฉพาะเที่ยววันนี้หรือย้อนหลัง 2 วัน)',
  invalid_rows: 'ข้อมูลบางรายการไม่ถูกต้อง',
  busy_retry: 'ระบบไม่ว่าง ลองใหม่อีกครั้ง',
}
export const rejectText: Record<string, string> = {
  not_confirmed: 'เที่ยวนี้ยังไม่ยืนยันขึ้นอะไหล่ครบ',
  not_loaded: 'ไม่มีในรายการขึ้นรถ',
  over: 'ส่งครบแล้วจากเครื่องอื่น',
  refused: 'ระบบไม่รับ',
}
export async function fetchDelivery(token: string, route: string, date: string) {
  const { status, data } = await postApi('/api/delivery', { route, date }, token)
  const info = status === 200 ? readInfo(data) : null
  return { status, info, error: info ? '' : isStr(data.error) ? data.error : 'invalid_response' }
}
export type SyncReply = { status: number; info: DeliveryInfo | null; acceptedIds: string[]; rejected: { id: string; reason: string }[]; checkinIds: string[]; error: string }
export async function sendDelivery(token: string, route: string, date: string, checkins: Checkin[], rows: DeliveryRow[]): Promise<SyncReply> {
  const { status, data } = await postApi('/api/delivery-sync', {
    route, date,
    checkins: checkins.map(({ id, dealerCode, dcCode, method, checkedAt, lat, lng, accuracy }) => ({ id, ...(dcCode ? { dcCode } : { dealerCode }), method, checkedAt, lat: lat ?? null, lng: lng ?? null, accuracy: accuracy ?? null })),
    rows: rows.map(({ id, dealerCode, partNo, deliveredAt, checkinId, originalPartNo }) => ({ id, dealerCode, partNo, deliveredAt, checkinId, originalPartNo })),
  }, token)
  const info = status === 200 ? readInfo(data) : null
  const ids = (v: unknown) => Array.isArray(v) ? v.filter(isStr) : []
  const rejected = Array.isArray(data.rejected) ? data.rejected.filter((r): r is { id: string; reason: string } => isObj(r) && isStr(r.id) && isStr(r.reason)) : []
  const detail = isStr(data.detail) && data.detail ? data.detail : ''
  return { status, info, acceptedIds: ids(data.acceptedIds), rejected, checkinIds: ids(data.checkinIds), error: info ? '' : detail || (isStr(data.error) ? data.error : 'invalid_response') }
}
// Dealer QR: "SCANEX-DEALER:12146A" only. Plain codes are refused so a QR on a parts label is never taken as a dealer.
const dealerQrPrefix = 'SCANEX-DEALER:'
export function parseDealerQr(text: string) {
  const raw = text.normalize('NFKC').trim().toUpperCase().replace(/\s+/g, '')
  if (!raw.startsWith(dealerQrPrefix)) return ''
  const code = raw.slice(dealerQrPrefix.length)
  return /^[0-9]{5}[A-Z]$/.test(code) ? code : ''
}
// V28.1: DC QR "SCANEX-DC:<code>" (printed from Admin → DC).
const dcQrPrefix = 'SCANEX-DC:'
export function parseDcQr(text: string) {
  const raw = text.normalize('NFKC').trim().toUpperCase().replace(/\s+/g, '')
  if (!raw.startsWith(dcQrPrefix)) return ''
  const code = raw.slice(dcQrPrefix.length)
  return /^[A-Z0-9-]{2,12}$/.test(code) ? code : ''
}
// V28.1: the active DC whose geofence contains this position (nearest first), or null.
export function dcAt(dcs: DcInfo[], lat: number, lng: number) {
  const hits = dcs.filter(d => d.lat !== null && d.lng !== null).map(d => ({ d, m: distanceM(lat, lng, d.lat as number, d.lng as number) }))
    .filter(x => x.m <= x.d.radius).sort((a, b) => a.m - b.m)
  return hits.length ? { dc: hits[0].d, distance: Math.round(hits[0].m) } : null
}
export function distanceM(lat1: number, lng1: number, lat2: number, lng2: number) {
  const rad = Math.PI / 180
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)))
}
export type Position = { ok: true; lat: number; lng: number; accuracy: number } | { ok: false; error: 'unsupported' | 'denied' | 'unavailable' | 'timeout' }
export const gpsErrors: Record<string, string> = {
  unsupported: 'เครื่องนี้ใช้ GPS ผ่านเว็บไม่ได้ (ต้องเปิดผ่าน HTTPS)',
  denied: 'ยังไม่ได้อนุญาตตำแหน่ง ให้เปิดสิทธิ์ Location ของเว็บไซต์ แล้วลองใหม่',
  unavailable: 'หาตำแหน่งไม่ได้ ลองออกที่โล่งหรือเปิด GPS ของเครื่อง',
  timeout: 'หาตำแหน่งนานเกินไป ลองใหม่อีกครั้ง',
}
export function getPosition(timeoutMs: number): Promise<Position> {
  return new Promise(resolve => {
    if (!window.isSecureContext || !navigator.geolocation) { resolve({ ok: false, error: 'unsupported' }); return }
    navigator.geolocation.getCurrentPosition(
      p => resolve({ ok: true, lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      e => resolve({ ok: false, error: e.code === 1 ? 'denied' : e.code === 3 ? 'timeout' : 'unavailable' }),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 10000 },
    )
  })
}
// V25.0: read-only trip tracking. Times are ISO / sheet strings from the server; nothing is invented here.
export type TrackingStation = {
  dealerCode: string; name: string; loaded: number; delivered: number; plasticLoaded: number; plasticDelivered: number
  checkinAt: string; checkinMethod: string; lastDeliveredAt: string; completed: boolean; photos: string[]
  // V28.2: pieces of this dealer dropped at a DC (counted in delivered).
  viaDc: number; viaDcCode: string
}
// V28.2: one drop-at-DC stop on the timeline.
export type DcStop = { dcCode: string; name: string; checkinAt: string; checkinMethod: string; lastDeliveredAt: string; pieces: number; plastic: number; dealers: { dealerCode: string; count: number }[] }
export type TrackingInfo = {
  status: 'OPEN' | 'CONFIRMED'; loadStartedAt: string; loadConfirmedAt: string; loadedTotal: number; plasticTotal: number
  finishedAt: string; completed: boolean; stations: TrackingStation[]; dcStops: DcStop[]
}
const str = (v: unknown) => typeof v === 'string' ? v : ''
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
export async function fetchTracking(token: string, route: string, date: string): Promise<{ status: number; info: TrackingInfo | null; error: string }> {
  const { status, data } = await postApi('/api/delivery-tracking', { route, date }, token)
  if (status !== 200 || !data || data.ok !== true) return { status, info: null, error: str(data?.error) }
  const stations = Array.isArray(data.stations) ? data.stations.slice(0, 500).map((x: Record<string, unknown>) => ({
    dealerCode: str(x.dealerCode), name: str(x.name), loaded: num(x.loaded), delivered: num(x.delivered),
    plasticLoaded: num(x.plasticLoaded), plasticDelivered: num(x.plasticDelivered), checkinAt: str(x.checkinAt),
    checkinMethod: str(x.checkinMethod), lastDeliveredAt: str(x.lastDeliveredAt), completed: x.completed === true,
    photos: Array.isArray(x.photos) ? x.photos.filter((p): p is string => typeof p === 'string' && /^https:\/\//.test(p)).slice(0, 10) : [],
    viaDc: num(x.viaDc), viaDcCode: str(x.viaDcCode),
  })) : []
  return { status, error: '', info: {
    status: data.status === 'CONFIRMED' ? 'CONFIRMED' : 'OPEN', loadStartedAt: str(data.loadStartedAt), loadConfirmedAt: str(data.loadConfirmedAt),
    loadedTotal: num(data.loadedTotal), plasticTotal: num(data.plasticTotal), finishedAt: str(data.finishedAt), completed: data.completed === true, stations,
    dcStops: Array.isArray(data.dcStops) ? data.dcStops.slice(0, 50).map((x: Record<string, unknown>) => ({
      dcCode: str(x.dcCode), name: str(x.name), checkinAt: str(x.checkinAt), checkinMethod: str(x.checkinMethod), lastDeliveredAt: str(x.lastDeliveredAt),
      pieces: num(x.pieces), plastic: num(x.plastic),
      dealers: Array.isArray(x.dealers) ? x.dealers.slice(0, 500).map((y: Record<string, unknown>) => ({ dealerCode: str(y.dealerCode), count: num(y.count) })) : [],
    })).filter((x: DcStop) => x.dcCode) : [],
  } }
}

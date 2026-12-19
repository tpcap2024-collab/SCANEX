// Trip = Route + date (Asia/Bangkok). Shared by the loading page and the parts list.
import { postApi } from './session'

const timeZone = 'Asia/Bangkok'
const ymd = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })

// YYYY-MM-DD in Bangkok time.
export function bangkokDate(value: Date | string = new Date()) {
  const date = typeof value === 'string' ? new Date(value) : value
  return Number.isFinite(date.getTime()) ? ymd.format(date) : ''
}
// "18 ธ.ค. 69"
export function thaiDate(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  if (!y || !m || !d) return day
  return new Date(Date.UTC(y, m - 1, d, 5)).toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit', timeZone })
}
// "14:05"
export function thaiTime(iso: string) {
  const date = new Date(iso)
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone }) : ''
}

export type TripItem = { dealerCode: string; partNo: string; scannedAt: string; scannedBy: string }
export type TripInfo = { status: 'OPEN' | 'CONFIRMED'; confirmedBy: string; confirmedAt: string; items: TripItem[] }

function readTrip(data: Record<string, unknown>): TripInfo | null {
  if (!Array.isArray(data.items) || (data.status !== 'OPEN' && data.status !== 'CONFIRMED')) return null
  const items = data.items.filter((item): item is TripItem => Boolean(item) &&
    ['dealerCode', 'partNo', 'scannedAt', 'scannedBy'].every(key => typeof (item as Record<string, unknown>)[key] === 'string'))
  return {
    status: data.status,
    confirmedBy: typeof data.confirmedBy === 'string' ? data.confirmedBy : '',
    confirmedAt: typeof data.confirmedAt === 'string' ? data.confirmedAt : '',
    items,
  }
}

export const tripErrors: Record<string, string> = {
  network: 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่',
  no_api: 'ยังไม่ได้ตั้งค่า VITE_SCANEX_API_URL',
  trip_empty: 'ยังไม่มีรายการของเที่ยวนี้ในชีต',
  trip_changed: 'มีรายการเพิ่มจากเครื่องอื่น กรุณาตรวจจำนวนอีกครั้ง',
  invalid_trip: 'Route หรือวันที่ไม่ถูกต้อง',
  busy_retry: 'ระบบไม่ว่าง ลองใหม่อีกครั้ง',
}

// Items already in the sheet for this trip (all phones) and whether it is confirmed.
export async function fetchTrip(token: string, route: string, date: string) {
  const { status, data } = await postApi('/api/trip', { route, date }, token)
  const trip = status === 200 ? readTrip(data) : null
  return { status, trip, error: trip ? '' : typeof data.error === 'string' ? data.error : 'invalid_response' }
}

// Lock the trip. `expected` = item count the user reviewed; the server refuses if it changed.
export async function confirmTrip(token: string, route: string, date: string, expected: number) {
  const { status, data } = await postApi('/api/trip-confirm', { route, date, expected }, token)
  const trip = readTrip(data)
  return { status, trip, error: status === 200 && trip ? '' : typeof data.error === 'string' ? data.error : 'invalid_response' }
}

export type DealerGroup<T> = { dealerCode: string; items: T[] }
export function groupByDealer<T extends { dealerCode: string }>(items: T[]): DealerGroup<T>[] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const list = groups.get(item.dealerCode)
    if (list) list.push(item)
    else groups.set(item.dealerCode, [item])
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([dealerCode, list]) => ({ dealerCode, items: list }))
}
// Same Part No. within a dealer shown once with a count.
export function countParts(items: { partNo: string }[]) {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.partNo, (counts.get(item.partNo) ?? 0) + 1)
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([partNo, count]) => ({ partNo, count }))
}

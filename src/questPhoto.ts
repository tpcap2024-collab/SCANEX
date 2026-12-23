// V26.0 special quests: photos are kept in IndexedDB (not localStorage) so they never crowd out the delivery queue.
// V26.2: more quest kinds, count for claim/empty-case photos, watermark burned into the JPEG, report viewer helpers.
import { postApi } from './session'

export type QuestKind = 'arrival' | 'unloaded' | 'claim' | 'empty_case'
export type QuestPhoto = {
  id: string; route: string; date: string; dealerCode: string; quest: QuestKind; checkinId: string; takenAt: string
  lat?: number; lng?: number; accuracy?: number; count?: number
  image: string // base64 JPEG without prefix; cleared after upload
  status: 'pending' | 'sent' | 'refused'; points: number; reason?: string
}
export const questPoints: Record<QuestKind, number> = { arrival: 1, unloaded: 1, claim: 1, empty_case: 1 }
export const questTitle: Record<QuestKind, string> = { arrival: 'หน้าทางเข้าร้าน', unloaded: 'อะไหล่ที่ลงไว้', claim: 'อะไหล่เคลมคืน', empty_case: 'ลังเปล่าส่งคืน' }
export const questHint: Record<QuestKind, string> = {
  arrival: 'ถ่ายหน้าทางเข้าร้านให้เห็นป้ายร้าน', unloaded: 'ถ่ายกองอะไหล่ที่ลงไว้ให้เห็นครบ',
  claim: 'ถ่ายอะไหล่เคลมที่รับคืนทั้งหมด', empty_case: 'ถ่ายลังเปล่าที่รับคืนทั้งหมด',
}
export const questNeedsCount = (q: QuestKind) => q === 'claim' || q === 'empty_case'
export const questUnit: Partial<Record<QuestKind, string>> = { claim: 'ชิ้น', empty_case: 'ลัง' }

const DB = 'scanex-quest', STORE = 'photos'
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no_indexeddb')); return }
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'id' }) }
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}
async function run<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode)
      const req = work(t.objectStore(STORE))
      t.oncomplete = () => resolve(req.result)
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error)
    })
  } finally { db.close() }
}
export async function allPhotos(): Promise<QuestPhoto[]> {
  return (await run<QuestPhoto[]>('readonly', s => s.getAll() as IDBRequest<QuestPhoto[]>)) ?? []
}
export async function listPhotos(route: string, date: string) {
  return (await allPhotos()).filter(p => p.route === route && p.date === date)
}
export async function putPhoto(p: QuestPhoto) { await run('readwrite', s => s.put(p)) }
// Remove finished photos of trips older than the oldest allowed date. Pending ones are kept.
export async function prunePhotos(minDate: string) {
  for (const p of await allPhotos()) if (p.date < minDate && p.status !== 'pending') await run('readwrite', s => s.delete(p.id))
}

// Bangkok date + time for the watermark, e.g. "21 ธ.ค. 2569 · 14:32:05".
export function stampTime(at: Date = new Date()) {
  const d = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', year: 'numeric' }).format(at)
  const t = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(at)
  return `${d} · ${t}`
}
// Watermark: dark band at the bottom with one line per entry; first line is bold and yellow.
function drawStamp(ctx: CanvasRenderingContext2D, w: number, h: number, lines: string[]) {
  if (!lines.length) return
  const size = Math.max(14, Math.round(Math.min(w, h) * 0.042))
  const gap = Math.round(size * 0.35), pad = Math.round(size * 0.6)
  const band = pad * 2 + lines.length * size + (lines.length - 1) * gap
  ctx.fillStyle = 'rgba(0,0,0,0.55)'
  ctx.fillRect(0, h - band, w, band)
  ctx.textBaseline = 'top'
  lines.forEach((line, i) => {
    ctx.font = `${i === 0 ? 800 : 600} ${size}px system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif`
    ctx.fillStyle = i === 0 ? '#fbbf24' : '#ffffff'
    let text = line
    while (text.length > 4 && ctx.measureText(text).width > w - pad * 2) text = text.slice(0, -2)
    ctx.fillText(text === line ? line : `${text}…`, pad, h - band + pad + i * (size + gap))
  })
}
// In-app camera frame -> JPEG with watermark, longest side 1280 px, about 450 KB at most.
export function captureJpeg(video: HTMLVideoElement, stamp: string[] = []): string {
  const w = video.videoWidth, h = video.videoHeight
  if (!w || !h) return ''
  const canvas = document.createElement('canvas')
  for (const side of [1280, 960, 720]) {
    const scale = Math.min(1, side / Math.max(w, h))
    canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return ''
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    drawStamp(ctx, canvas.width, canvas.height, stamp)
    for (const q of [0.72, 0.6, 0.5]) {
      const data = canvas.toDataURL('image/jpeg', q).split(',')[1] ?? ''
      if (data && data.length <= 600000) return data
    }
  }
  return ''
}

export type UploadResult = { status: number; ok: boolean; points: number; error: string }
export async function uploadPhoto(token: string, p: QuestPhoto): Promise<UploadResult> {
  const { status, data } = await postApi('/api/quest-photo', {
    route: p.route, date: p.date, photoId: p.id, quest: p.quest, dealerCode: p.dealerCode, checkinId: p.checkinId,
    takenAt: p.takenAt, lat: p.lat ?? null, lng: p.lng ?? null, accuracy: p.accuracy ?? null, count: p.count ?? null, image: p.image,
  }, token)
  const d = (data ?? {}) as Record<string, unknown>
  const ok = status === 200 && d.ok === true
  return { status, ok, points: ok && typeof d.points === 'number' ? d.points : 0, error: typeof d.error === 'string' ? d.error : '' }
}

// ---- V26.2 report: list of uploaded photos of a trip, and one image on demand ----
export type QuestRecord = { photoId: string; dealerCode: string; quest: QuestKind; count: number | null; takenAt: string; points: number }
export async function fetchQuestList(token: string, route: string, date: string): Promise<{ status: number; list: QuestRecord[] | null }> {
  const { status, data } = await postApi('/api/quest-list', { route, date }, token)
  const d = (data ?? {}) as { ok?: boolean; photos?: unknown }
  if (status !== 200 || d.ok !== true || !Array.isArray(d.photos)) return { status, list: null }
  return { status, list: d.photos as QuestRecord[] }
}
export async function fetchQuestImage(token: string, route: string, date: string, photoId: string): Promise<{ status: number; src: string }> {
  const { status, data } = await postApi('/api/quest-image', { route, date, photoId }, token)
  const d = (data ?? {}) as { ok?: boolean; image?: unknown }
  return { status, src: status === 200 && d.ok === true && typeof d.image === 'string' ? `data:image/jpeg;base64,${d.image}` : '' }
}

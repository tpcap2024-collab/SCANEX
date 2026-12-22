// V26.0 special quests: photos are kept in IndexedDB (not localStorage) so they never crowd out the delivery queue.
import { postApi } from './session'

export type QuestKind = 'arrival'
export type QuestPhoto = {
  id: string; route: string; date: string; dealerCode: string; quest: QuestKind; checkinId: string; takenAt: string
  lat?: number; lng?: number; accuracy?: number
  image: string // base64 JPEG without prefix; cleared after upload
  status: 'pending' | 'sent' | 'refused'; points: number; reason?: string
}
export const questPoints: Record<QuestKind, number> = { arrival: 1 }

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

// In-app camera frame -> JPEG, longest side 1280 px, about 450 KB at most.
export function captureJpeg(video: HTMLVideoElement): string {
  const w = video.videoWidth, h = video.videoHeight
  if (!w || !h) return ''
  const canvas = document.createElement('canvas')
  for (const side of [1280, 960, 720]) {
    const scale = Math.min(1, side / Math.max(w, h))
    canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale)
    canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height)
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
    takenAt: p.takenAt, lat: p.lat ?? null, lng: p.lng ?? null, accuracy: p.accuracy ?? null, image: p.image,
  }, token)
  const d = (data ?? {}) as Record<string, unknown>
  const ok = status === 200 && d.ok === true
  return { status, ok, points: ok && typeof d.points === 'number' ? d.points : 0, error: typeof d.error === 'string' ? d.error : '' }
}

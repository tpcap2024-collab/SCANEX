export const header = ['scan_id', 'sticker_no', 'dealer_code', 'part_no', 'scanned_at', 'synced_at']
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export function validBatch(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 100 && rows.every(r => r &&
    typeof r.id === 'string' && uuid.test(r.id) && typeof r.stickerNo === 'string' && /^[!-~]{1,128}$/.test(r.stickerNo) &&
    typeof r.dealerCode === 'string' && /^[0-9]{5}[A-Z]$/.test(r.dealerCode) &&
    typeof r.partNo === 'string' && /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(r.partNo) &&
    typeof r.scannedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.scannedAt) && Number.isFinite(Date.parse(r.scannedAt)))
}
export function makeSync(read, append) {
  let tail = Promise.resolve()
  return function sync(rows) {
    const job = tail.then(async () => {
      const existing = await read()
      if (!header.every((name, i) => existing[0]?.[i] === name)) throw new Error('SCAN_ITEMS header mismatch')
      const byId = new Map(existing.slice(1).map(row => [row[0], row]))
      const bySticker = new Map(existing.slice(1).map(row => [row[1], row]))
      const acceptedIds = new Set(), writes = []
      const now = new Date().toISOString()
      for (const r of rows) {
        const old = byId.get(r.id) ?? bySticker.get(r.stickerNo)
        if (old) {
          if (old[1] === r.stickerNo && old[2] === r.dealerCode && old[3] === r.partNo) acceptedIds.add(r.id)
          continue
        }
        const row = [r.id, r.stickerNo, r.dealerCode, r.partNo, r.scannedAt, now]
        writes.push(row)
        byId.set(r.id, row)
        bySticker.set(r.stickerNo, row)
        acceptedIds.add(r.id)
      }
      if (writes.length) await append(writes)
      return { acceptedIds: [...acceptedIds], inserted: writes.length }
    })
    tail = job.catch(() => undefined)
    return job
  }
}

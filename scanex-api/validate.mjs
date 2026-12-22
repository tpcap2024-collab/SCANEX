const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export function validBatch(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 100 && rows.every(r => r &&
    typeof r.id === 'string' && uuid.test(r.id) &&
    typeof r.dealerCode === 'string' && /^[0-9]{5}[A-Z]$/.test(r.dealerCode) &&
    typeof r.partNo === 'string' && (/^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(r.partNo) || (r.partNo === 'PLASTIC-CASE' && (r.stickerNo === undefined || r.stickerNo === ''))) &&
    typeof r.scannedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.scannedAt) && Number.isFinite(Date.parse(r.scannedAt)) &&
    (r.route === undefined || (typeof r.route === 'string' && (r.route === '' || /^[A-Z0-9][A-Z0-9()_-]{0,19}$/.test(r.route)))) &&
    (r.stickerNo === undefined || (typeof r.stickerNo === 'string' && (r.stickerNo === '' || /^[A-Z0-9]{6,24}$/.test(r.stickerNo)))))
}

// Draws assets/rings/000.png … 100.png, the rings of what is left of each usage limit: Orca's panels take images only
// as PNG, JPEG or WebP files of the plugin. The colours read on both themes. Run with `npm run rings`.
import { mkdirSync, writeFileSync } from 'node:fs'
import { crc32, deflateSync } from 'node:zlib'

const SIZE = 78
const SAMPLES = 4
const RADIUS = 34
const HALF_STROKE = 4.5
const STEP = 2
const TRACK = [128, 136, 150, 0.28]
const colour = (left) => (left <= 5 ? [229, 72, 77, 1] : left <= 20 ? [221, 141, 36, 1] : [84, 137, 245, 1])

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

function ring(left) {
  const angle = (left / 100) * 2 * Math.PI
  const rows = Buffer.alloc(SIZE * (SIZE * 4 + 1))
  const cap = (x, y, at) => Math.hypot(x - Math.sin(at) * RADIUS, y + Math.cos(at) * RADIUS) <= HALF_STROKE
  for (let py = 0; py < SIZE; py++) {
    for (let px = 0; px < SIZE; px++) {
      const sum = [0, 0, 0, 0]
      for (let s = 0; s < SAMPLES * SAMPLES; s++) {
        const x = px + ((s % SAMPLES) + 0.5) / SAMPLES - SIZE / 2
        const y = py + (Math.floor(s / SAMPLES) + 0.5) / SAMPLES - SIZE / 2
        const on = Math.abs(Math.hypot(x, y) - RADIUS) <= HALF_STROKE
        const turn = (Math.atan2(x, -y) + 2 * Math.PI) % (2 * Math.PI)
        const filled = left > 0 && ((on && turn <= angle) || cap(x, y, 0) || cap(x, y, angle))
        const paint = filled ? colour(left) : on ? TRACK : undefined
        if (!paint) continue
        for (let c = 0; c < 3; c++) sum[c] += paint[c] * paint[3]
        sum[3] += paint[3]
      }
      const at = py * (SIZE * 4 + 1) + 1 + px * 4
      for (let c = 0; c < 3; c++) rows[at + c] = sum[3] ? Math.round(sum[c] / sum[3]) : 0
      rows[at + 3] = Math.round((sum[3] / (SAMPLES * SAMPLES)) * 255)
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(SIZE, 0)
  header.writeUInt32BE(SIZE, 4)
  header.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}

const dir = new URL('../assets/rings/', import.meta.url)
mkdirSync(dir, { recursive: true })
/** The fill of the bar of a job without an estimate: one grey pixel, which the panel stretches and cuts. */
function pixel([r, g, b]) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1, 0)
  header.writeUInt32BE(1, 4)
  header.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0, r, g, b, 255]))), chunk('IEND', Buffer.alloc(0))])
}

writeFileSync(new URL('../bar.png', dir), pixel(TRACK))
for (let left = 0; left <= 100; left += STEP) writeFileSync(new URL(`${String(left).padStart(3, '0')}.png`, dir), ring(left))

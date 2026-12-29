import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

/** One-off generator for the extension icon: a trust graph (three linked
 * nodes) on a rounded field. Deterministic; committed as a PNG asset.
 * node scripts/make-icon.mjs */

const SIZE = 128;
const px = Buffer.alloc(SIZE * SIZE * 4);

function setPx(x, y, [r, g, b, a]) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const i = (y * SIZE + x) * 4;
  px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
}
function inCircle(x, y, cx, cy, rad) {
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= rad * rad;
}
function inThickLine(x, y, x1, y1, x2, y2, w) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
  const cx = x1 + t * dx, cy = y1 + t * dy;
  return (x - cx) ** 2 + (y - cy) ** 2 <= w * w;
}

const BG = [38, 50, 56, 255]; // deep slate
const EDGE = [176, 190, 197, 255]; // muted link
const NODE = [38, 166, 154, 255]; // teal — you
const NODE2 = [255, 213, 79, 255]; // amber — vouched

for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
  // rounded square field
  const rx = Math.max(Math.abs(x - 64) - 48, 0), ry = Math.max(Math.abs(y - 64) - 48, 0);
  if (rx * rx + ry * ry > 16 * 16) continue; // corner radius 16
  setPx(x, y, BG);
  // edges: you (64,84) → two contacts (40,40), (88,44); a third edge between contacts (dashed feel skipped)
  if (inThickLine(x, y, 64, 84, 40, 40, 3)) setPx(x, y, EDGE);
  if (inThickLine(x, y, 64, 84, 88, 44, 3)) setPx(x, y, EDGE);
  if (inThickLine(x, y, 40, 40, 88, 44, 2)) setPx(x, y, [120, 130, 138, 255]);
}
for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
  if (inCircle(x, y, 64, 84, 14)) setPx(x, y, NODE);
  if (inCircle(x, y, 40, 40, 10)) setPx(x, y, NODE2);
  if (inCircle(x, y, 88, 44, 10)) setPx(x, y, NODE2);
}

// encode PNG (truecolor+alpha, no filtering: prepend 0 per scanline)
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  px.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const byte of b) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA

writeFileSync(
  new URL('../src/ui/icon.png', import.meta.url),
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
);
console.log('wrote src/ui/icon.png');

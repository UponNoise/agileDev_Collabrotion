import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

// Draws the mark in web/public/favicon.svg (32x32 view box) and writes assets/agiledev.ico.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
const from = [0x4f, 0x46, 0xff];
const to = [0x8b, 0x3d, 0xff];

function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function insideRoundedRect(x, y) {
  if (x < 1 || x > 31 || y < 1 || y > 31) return false;
  const cx = Math.min(Math.max(x, 9), 23), cy = Math.min(Math.max(y, 9), 23);
  return Math.hypot(x - cx, y - cy) <= 8;
}

function sample(x, y) {
  if (!insideRoundedRect(x, y)) return [0, 0, 0, 0];
  const t = Math.max(0, Math.min(1, (x - 1 + y - 1) / 60));
  let color = from.map((value, index) => value + (to[index] - value) * t);
  const white = alpha => { color = color.map(value => value + (255 - value) * alpha); };
  if (Math.min(segmentDistance(x, y, 9.6, 23.2, 16, 8.8), segmentDistance(x, y, 16, 8.8, 22.4, 23.2)) <= 1.3) white(1);
  if (segmentDistance(x, y, 12.4, 17.6, 19.6, 17.6) <= 0.8) white(0.55);
  if (Math.hypot(x - 16, y - 17.6) <= 2.3 || Math.hypot(x - 9.6, y - 23.2) <= 1.9 || Math.hypot(x - 22.4, y - 23.2) <= 1.9) white(1);
  return [...color, 255];
}

function render(size, grid = 8) {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = 32 / size;
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < grid; sy++) {
        for (let sx = 0; sx < grid; sx++) {
          const [cr, cg, cb, ca] = sample((column + (sx + 0.5) / grid) * scale, (row + (sy + 0.5) / grid) * scale);
          r += cr * ca; g += cg * ca; b += cb * ca; a += ca;
        }
      }
      const offset = (row * size + column) * 4;
      pixels[offset + 3] = Math.round(a / (grid * grid));
      if (a) {
        pixels[offset] = Math.round(r / a);
        pixels[offset + 1] = Math.round(g / a);
        pixels[offset + 2] = Math.round(b / a);
      }
    }
  }
  return pixels;
}

function png(size, pixels) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const check = Buffer.alloc(4); check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row++) pixels.copy(rows, row * (size * 4 + 1) + 1, row * size * 4, (row + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function dib(size, pixels) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); header.writeInt32LE(size, 4); header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12); header.writeUInt16LE(32, 14);
  const colors = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const source = (row * size + column) * 4, target = ((size - 1 - row) * size + column) * 4;
      colors[target] = pixels[source + 2]; colors[target + 1] = pixels[source + 1];
      colors[target + 2] = pixels[source]; colors[target + 3] = pixels[source + 3];
    }
  }
  const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
  return Buffer.concat([header, colors, mask]);
}

const images = sizes.map(size => {
  const pixels = render(size);
  return { size, data: size >= 256 ? png(size, pixels) : dib(size, pixels) };
});
const directory = Buffer.alloc(6 + images.length * 16);
directory.writeUInt16LE(1, 2); directory.writeUInt16LE(images.length, 4);
let offset = directory.length;
images.forEach(({ size, data }, index) => {
  const entry = 6 + index * 16;
  directory[entry] = size >= 256 ? 0 : size; directory[entry + 1] = size >= 256 ? 0 : size;
  directory.writeUInt16LE(1, entry + 4); directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(data.length, entry + 8); directory.writeUInt32LE(offset, entry + 12);
  offset += data.length;
});
const output = join(root, 'assets', 'agiledev.ico');
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, Buffer.concat([directory, ...images.map(image => image.data)]));
if (process.argv.includes('--preview')) writeFileSync(process.argv[process.argv.indexOf('--preview') + 1], png(256, render(256)));
console.log(`${output}: ${sizes.join(', ')}`);

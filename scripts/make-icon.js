/**
 * 生成扩展图标（128×128 PNG），零依赖：手搓 PNG 编码 + 4 倍超采样抗锯齿。
 * 用法：
 *   node scripts/make-icon.js
 *   node scripts/make-icon.js --background "#0d1117"
 *   node scripts/make-icon.js --background "#1f6feb" --out assets/icon-blue.png
 *
 * 图形语义：圆角底板 + 白色云朵 + 以背景色镂空的上箭头（同步到云端）。
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 128;
// 先按 4 倍分辨率绘制再降采样，等价于 4×4 抗锯齿
const SCALE = 4;
const DEFAULT_BACKGROUND = '#24292f';
const FOREGROUND = [255, 255, 255];
const BACKGROUND_RADIUS = 26;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function parseColor(value, fallback) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value || '').trim());
  if (!match) return fallback;
  const hex = match[1];
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

function createCanvas(width, height) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

function setPixel(canvas, x, y, color) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const offset = (y * canvas.width + x) * 4;
  canvas.data[offset] = color[0];
  canvas.data[offset + 1] = color[1];
  canvas.data[offset + 2] = color[2];
  canvas.data[offset + 3] = 255;
}

function fillCircle(canvas, cx, cy, radius, color) {
  const minX = Math.floor(cx - radius);
  const maxX = Math.ceil(cx + radius);
  const minY = Math.floor(cy - radius);
  const maxY = Math.ceil(cy + radius);
  const r2 = radius * radius;

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= r2) setPixel(canvas, x, y, color);
    }
  }
}

function fillRoundedRect(canvas, left, top, width, height, radius, color) {
  const right = left + width;
  const bottom = top + height;

  for (let y = Math.floor(top); y < Math.ceil(bottom); y += 1) {
    for (let x = Math.floor(left); x < Math.ceil(right); x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const anchorX = Math.min(Math.max(px, left + radius), right - radius);
      const anchorY = Math.min(Math.max(py, top + radius), bottom - radius);
      const dx = px - anchorX;
      const dy = py - anchorY;
      if (dx * dx + dy * dy <= radius * radius) setPixel(canvas, x, y, color);
    }
  }
}

function fillTriangle(canvas, points, color) {
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  const minX = Math.floor(Math.min(...xs));
  const maxX = Math.ceil(Math.max(...xs));
  const minY = Math.floor(Math.min(...ys));
  const maxY = Math.ceil(Math.max(...ys));

  const [a, b, c] = points;
  const edge = (p, q, x, y) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const w0 = edge(a, b, px, py);
      const w1 = edge(b, c, px, py);
      const w2 = edge(c, a, px, py);
      if ((w0 >= 0 && w1 >= 0 && w2 >= 0) || (w0 <= 0 && w1 <= 0 && w2 <= 0)) setPixel(canvas, x, y, color);
    }
  }
}

/** 4×4 盒式降采样，得到带抗锯齿边缘的 128×128 图像 */
function downsample(canvas, factor) {
  const width = canvas.width / factor;
  const height = canvas.height / factor;
  const out = createCanvas(width, height);
  const sum = [0, 0, 0, 0];

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      sum.fill(0);
      for (let sy = 0; sy < factor; sy += 1) {
        for (let sx = 0; sx < factor; sx += 1) {
          const offset = ((y * factor + sy) * canvas.width + (x * factor + sx)) * 4;
          sum[0] += canvas.data[offset];
          sum[1] += canvas.data[offset + 1];
          sum[2] += canvas.data[offset + 2];
          sum[3] += canvas.data[offset + 3];
        }
      }
      const total = factor * factor;
      const target = (y * width + x) * 4;
      out.data[target] = sum[0] / total;
      out.data[target + 1] = sum[1] / total;
      out.data[target + 2] = sum[2] / total;
      out.data[target + 3] = sum[3] / total;
    }
  }

  return out;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(canvas) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(canvas.width, 0);
  header.writeUInt32BE(canvas.height, 4);
  header[8] = 8; // 位深
  header[9] = 6; // 颜色类型：RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  // 每行前置一个 filter 字节（0 = None）
  const stride = canvas.width * 4;
  const raw = Buffer.alloc((stride + 1) * canvas.height);
  for (let y = 0; y < canvas.height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(canvas.data.buffer, y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function drawIcon(background) {
  const canvas = createCanvas(SIZE * SCALE, SIZE * SCALE);
  const scale = SCALE;
  const white = FOREGROUND;

  // 圆角底板
  fillRoundedRect(canvas, 0, 0, SIZE * scale, SIZE * scale, BACKGROUND_RADIUS * scale, background);

  // 云朵：三个圆 + 一条圆角底座
  fillCircle(canvas, 42 * scale, 72 * scale, 17 * scale, white);
  fillCircle(canvas, 66 * scale, 58 * scale, 21 * scale, white);
  fillCircle(canvas, 88 * scale, 72 * scale, 15 * scale, white);
  fillRoundedRect(canvas, 30 * scale, 70 * scale, 64 * scale, 22 * scale, 11 * scale, white);

  // 上箭头用背景色镂空，形成「同步到云端」
  fillTriangle(
    canvas,
    [
      [64 * scale, 43 * scale],
      [77 * scale, 59 * scale],
      [51 * scale, 59 * scale],
    ],
    background
  );
  fillRoundedRect(canvas, 58.5 * scale, 58 * scale, 11 * scale, 28 * scale, 3 * scale, background);

  return downsample(canvas, scale);
}

function parseArgs(argv) {
  const options = { background: DEFAULT_BACKGROUND, out: path.join('assets', 'icon.png') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--background' && argv[i + 1]) options.background = argv[++i];
    else if (arg === '--out' && argv[i + 1]) options.out = argv[++i];
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const background = parseColor(options.background, parseColor(DEFAULT_BACKGROUND, [36, 41, 47]));
  const png = encodePng(drawIcon(background));

  const target = path.resolve(__dirname, '..', options.out);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, png);
  console.log('已生成 ' + target + '（背景色 ' + options.background + '，' + png.length + ' 字节）');
}

main();

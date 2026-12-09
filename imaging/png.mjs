import { deflateSync, inflateSync } from 'node:zlib';

function crcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
}

const crc = crcTable();

function chunk(name, data) {
  const block = Buffer.alloc(data.length + 12);
  block.writeUInt32BE(data.length, 0);
  block.write(name, 4, 4, 'ascii');
  data.copy(block, 8);
  let sum = 0xffffffff;
  for (const b of block.subarray(4, block.length - 4)) {
    sum = (sum >>> 8) ^ crc[(sum ^ b) & 255];
  }
  block.writeUInt32BE((sum ^ 0xffffffff) >>> 0, block.length - 4);
  return block;
}

function filterRows(width, height, pixels) {
  const stride = width * 3;
  const bytes = Buffer.alloc((stride + 1) * height);
  const horizontal = Buffer.alloc(stride);
  const vertical = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    let subCost = 0;
    let upCost = 0;
    const offset = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const current = pixels[offset + x];
      const left = x >= 3 ? pixels[offset + x - 3] : 0;
      const up = y > 0 ? pixels[offset - stride + x] : 0;
      const sub = (current - left) & 255;
      const delta = (current - up) & 255;
      horizontal[x] = sub;
      vertical[x] = delta;
      subCost += Math.min(sub, 256 - sub);
      upCost += Math.min(delta, 256 - delta);
    }
    const out = y * (stride + 1);
    const useLeft = subCost <= upCost;
    bytes[out] = useLeft ? 1 : 2;
    (useLeft ? horizontal : vertical).copy(bytes, out + 1);
  }
  return bytes;
}

export function encodePng(width, height, pixels) {
  if (pixels.length !== width * height * 3) {
    throw new RangeError('RGB plane and image header disagree');
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const data = filterRows(width, height, pixels);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(data, { level: 6 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(png) {
  if (png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new TypeError('Not a PNG stream');
  }
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const name = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (name === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      const color = data[9];
      if (depth !== 8 || (color !== 2 && color !== 6) || data[12] !== 0) {
        throw new RangeError('Unsupported PNG layout: depth ' + depth + ', color ' + color);
      }
      channels = color === 6 ? 4 : 3;
    } else if (name === 'IDAT') {
      idat.push(data);
    } else if (name === 'IEND') {
      break;
    }
    offset += length + 12;
  }
  if (!width || !height || !channels || !idat.length) {
    throw new TypeError('PNG is missing image data');
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length !== (stride + 1) * height) {
    throw new RangeError('PNG pixel stream does not match the header');
  }
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    const out = y * stride;
    const filter = raw[row];
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? pixels[out + x - channels] : 0;
      const up = y ? pixels[out + x - stride] : 0;
      const corner = y && x >= channels ? pixels[out + x - stride - channels] : 0;
      let predictor;
      if (filter === 0) predictor = 0;
      else if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) predictor = paeth(left, up, corner);
      else throw new RangeError('Unknown PNG row filter: ' + filter);
      pixels[out + x] = (raw[row + 1 + x] + predictor) & 255;
    }
  }
  return { width, height, channels, pixels };
}

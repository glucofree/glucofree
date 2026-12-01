// SPDX-License-Identifier: GPL-3.0-only

const maxSide = 1600;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngChunks = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS']);
const startOfFrame = new Set([0xc0, 0xc1, 0xc2]);

function requirePhoto(condition) {
  if (!condition) throw new Error('Invalid photo');
}

function checkSize(width, height) {
  requirePhoto(width > 0 && width <= maxSide && height > 0 && height <= maxSide);
}

function cleanJpeg(photo) {
  const segments = [photo.subarray(0, 2)];
  let offset = 2;
  let hasFrame = false;
  let hasScan = false;
  while (offset + 2 <= photo.length) {
    requirePhoto(photo[offset] === 0xff);
    let marker = offset + 1;
    while (photo[marker] === 0xff) marker++;
    const code = photo[marker];
    if (code === 0xd9) {
      requirePhoto(hasFrame && hasScan && marker + 1 === photo.length);
      segments.push(photo.subarray(offset, marker + 1));
      return Buffer.concat(segments);
    }
    const lengthOffset = marker + 1;
    requirePhoto(lengthOffset + 2 <= photo.length && code >= 0xc0 && code !== 0xdc
      && (code < 0xd0 || code > 0xd8));
    const length = photo.readUInt16BE(lengthOffset);
    const next = lengthOffset + length;
    requirePhoto(length >= 2 && next <= photo.length);
    if (startOfFrame.has(code)) {
      requirePhoto(!hasFrame && length >= 8);
      checkSize(photo.readUInt16BE(lengthOffset + 5), photo.readUInt16BE(lengthOffset + 3));
      hasFrame = true;
    }
    if ((code < 0xe0 || code > 0xef) && code !== 0xfe) {
      segments.push(photo.subarray(offset, next));
    }
    offset = next;
    if (code !== 0xda) continue;
    requirePhoto(hasFrame);
    hasScan = true;
    let boundary = offset;
    while ((boundary = photo.indexOf(0xff, boundary)) !== -1) {
      const after = photo[boundary + 1];
      if (after === 0xff) {
        boundary++;
      } else if (after === 0 || (after >= 0xd0 && after <= 0xd7)) {
        boundary += 2;
      } else {
        break;
      }
    }
    requirePhoto(boundary !== -1);
    segments.push(photo.subarray(offset, boundary));
    offset = boundary;
  }
  throw new Error('Invalid JPEG');
}

function cleanPng(photo) {
  const chunks = [pngSignature];
  let offset = 8;
  let hasData = false;
  while (offset + 12 <= photo.length) {
    const length = photo.readUInt32BE(offset);
    const type = photo.toString('latin1', offset + 4, offset + 8);
    const next = offset + 12 + length;
    requirePhoto(next <= photo.length && /^[a-zA-Z]{4}$/.test(type));
    if (offset === 8) {
      requirePhoto(type === 'IHDR' && length === 13);
      checkSize(photo.readUInt32BE(offset + 8), photo.readUInt32BE(offset + 12));
    } else {
      requirePhoto(type !== 'IHDR' && type !== 'acTL' && type !== 'fdAT' && type !== 'fcTL');
    }
    if (pngChunks.has(type)) {
      chunks.push(photo.subarray(offset, next));
    } else {
      requirePhoto(type[0] === type[0].toLowerCase());
    }
    if (type === 'IDAT') hasData = true;
    if (type === 'IEND') {
      requirePhoto(hasData && length === 0 && next === photo.length);
      return Buffer.concat(chunks);
    }
    offset = next;
  }
  throw new Error('Invalid PNG');
}

function cleanWebp(photo) {
  requirePhoto(photo.length >= 20 && photo.readUInt32LE(4) + 8 === photo.length);
  const chunks = [];
  let offset = 12;
  let hasData = false;
  while (offset + 8 <= photo.length) {
    const type = photo.toString('latin1', offset, offset + 4);
    const length = photo.readUInt32LE(offset + 4);
    const data = offset + 8;
    const next = data + length + (length % 2);
    requirePhoto(next <= photo.length && type !== 'ANIM' && type !== 'ANMF');
    if (type === 'VP8X') {
      requirePhoto(offset === 12 && length === 10 && !(photo[data] & 0x02));
      checkSize(photo.readUIntLE(data + 4, 3) + 1, photo.readUIntLE(data + 7, 3) + 1);
      const chunk = Buffer.from(photo.subarray(offset, next));
      chunk[8] &= 0x10; // Alpha only. Drop ICC, XMP, and EXIF flags and their chunks.
      chunks.push(chunk);
    }
    if (type === 'ALPH') chunks.push(photo.subarray(offset, next));
    if (type === 'VP8 ' || type === 'VP8L') {
      requirePhoto(!hasData);
      if (type === 'VP8 ') {
        requirePhoto(length >= 10 && photo.readUIntBE(data + 3, 3) === 0x9d012a);
        checkSize(photo.readUInt16LE(data + 6) & 0x3fff, photo.readUInt16LE(data + 8) & 0x3fff);
      } else {
        requirePhoto(length >= 5 && photo[data] === 0x2f);
        const dimensions = photo.readUInt32LE(data + 1);
        checkSize((dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1);
      }
      hasData = true;
      chunks.push(photo.subarray(offset, next));
    }
    offset = next;
  }
  requirePhoto(hasData && offset === photo.length);
  const header = Buffer.from(photo.subarray(0, 12));
  header.writeUInt32LE(4 + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4);
  return Buffer.concat([header, ...chunks]);
}

export function cleanMealPhoto(photo) {
  if (photo[0] === 0xff && photo[1] === 0xd8) return cleanJpeg(photo);
  if (photo.subarray(0, 8).equals(pngSignature)) return cleanPng(photo);
  if (photo.toString('latin1', 0, 4) === 'RIFF' && photo.toString('latin1', 8, 12) === 'WEBP') {
    return cleanWebp(photo);
  }
  throw new Error('Unsupported photo');
}


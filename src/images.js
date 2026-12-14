// Photo gifts: type by signature, size limit, metadata stripped (pure) — see plan-impl.md §5.5
import { fail } from './errors.js';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// png chunks that carry text, dates or camera data; everything needed to draw the picture stays
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);
// jpeg app segments other than APP0 (JFIF) and APP14 (Adobe colour), plus comments: EXIF, XMP, IPTC, ...
const JPEG_KEEP_APP = new Set([0xe0, 0xee]);
const JPEG_COM = 0xfe;
// webp chunks with EXIF and XMP; the VP8X header flags for them are cleared to match
const WEBP_DROP = new Set(['EXIF', 'XMP ']);

function typeOf(bytes) {
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function stripPng(bytes) {
  const parts = [PNG_SIGNATURE];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + len;
    if (end > bytes.length) fail('UNSUPPORTED_IMAGE', 'That PNG file is damaged.');
    if (!PNG_DROP.has(type)) parts.push(bytes.subarray(pos, end));
    pos = end;
    if (type === 'IEND') return Buffer.concat(parts);
  }
  return fail('UNSUPPORTED_IMAGE', 'That PNG file is damaged.');
}

function stripJpeg(bytes) {
  const parts = [bytes.subarray(0, 2)];
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) fail('UNSUPPORTED_IMAGE', 'That JPEG file is damaged.');
    const marker = bytes[pos + 1];
    // start of scan: the compressed picture follows up to the end, copied as it is
    if (marker === 0xda) return Buffer.concat([...parts, bytes.subarray(pos)]);
    const end = pos + 2 + bytes.readUInt16BE(pos + 2);
    if (end > bytes.length) fail('UNSUPPORTED_IMAGE', 'That JPEG file is damaged.');
    const isApp = marker >= 0xe0 && marker <= 0xef;
    if (!(isApp && !JPEG_KEEP_APP.has(marker)) && marker !== JPEG_COM) parts.push(bytes.subarray(pos, end));
    pos = end;
  }
  return fail('UNSUPPORTED_IMAGE', 'That JPEG file is damaged.');
}

function stripWebp(bytes) {
  const parts = [];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const fourcc = bytes.toString('latin1', pos, pos + 4);
    const len = bytes.readUInt32LE(pos + 4);
    const end = pos + 8 + len + (len % 2); // chunks are padded to an even size
    if (end > bytes.length) fail('UNSUPPORTED_IMAGE', 'That WebP file is damaged.');
    if (!WEBP_DROP.has(fourcc)) {
      const chunk = Buffer.from(bytes.subarray(pos, end));
      if (fourcc === 'VP8X') chunk[8] &= ~0x0c; // the EXIF and XMP flags
      parts.push(chunk);
    }
    pos = end;
  }
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, body]);
}

const STRIP = Object.freeze({ 'image/png': stripPng, 'image/jpeg': stripJpeg, 'image/webp': stripWebp });

/**
 * Checks an uploaded photo by its bytes, never by its name or the browser's claim: PNG, JPEG or WebP,
 * at most 5 MB. Returns it without the metadata a camera or phone writes (location, device, dates).
 * @returns {{ type: string, bytes: Buffer }}
 */
export function parseImage(raw) {
  if (!Buffer.isBuffer(raw) || raw.length === 0) fail('UNSUPPORTED_IMAGE', 'Choose a photo to upload.');
  if (raw.length > MAX_IMAGE_BYTES) fail('IMAGE_TOO_LARGE');
  const type = typeOf(raw);
  if (!type) fail('UNSUPPORTED_IMAGE');
  return { type, bytes: STRIP[type](raw) };
}

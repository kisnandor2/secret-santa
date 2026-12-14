import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseImage, MAX_IMAGE_BYTES } from '../src/images.js';
import { AppError } from '../src/errors.js';

// assert.throws returns nothing; these tests look at the thrown AppError itself
function thrown(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof AppError, `expected an AppError, got ${err}`);
    return err;
  }
  return assert.fail('expected an error');
}

// png chunk: 4 bytes length + 4 bytes type + data + 4 bytes crc (we don't validate crc)
const pngChunk = (type, data) => {
  const buf = Buffer.alloc(12 + data.length);
  buf.writeUInt32BE(data.length, 0);
  buf.write(type, 4, 'latin1');
  data.copy(buf, 8);
  buf.writeUInt32BE(0, 8 + data.length);
  return buf;
};

const buildPng = () => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = pngChunk('IHDR', Buffer.alloc(13));
  const text = pngChunk('tEXt', Buffer.from('key\x00value'));
  const ztext = pngChunk('zTXt', Buffer.from('key\x00\x00data'));
  const itext = pngChunk('iTXt', Buffer.from('key\x00\x00\x00\x00\x00text'));
  const exif = pngChunk('eXIf', Buffer.from([0x49, 0x49, 0x2a, 0x00]));
  const time = pngChunk('tIME', Buffer.alloc(7));
  const idat = pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]));
  const iend = pngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, text, ztext, itext, exif, time, idat, iend]);
};

const jpegSegment = (marker, data) => {
  const buf = Buffer.alloc(4 + data.length);
  buf[0] = 0xff;
  buf[1] = marker;
  buf.writeUInt16BE(data.length + 2, 2);
  data.copy(buf, 4);
  return buf;
};

const buildJpeg = () => {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = jpegSegment(0xe0, Buffer.from('JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00'));
  const app1 = jpegSegment(0xe1, Buffer.from('Exif\x00\x00MM\x00*'));
  const app2 = jpegSegment(0xe2, Buffer.from('ICC_PROFILE'));
  const app13 = jpegSegment(0xed, Buffer.from('Photoshop'));
  const app14 = jpegSegment(0xee, Buffer.from('Adobe\x00d\x80\x00\x00'));
  const com = jpegSegment(0xfe, Buffer.from('Comment here'));
  const dqt = jpegSegment(0xdb, Buffer.alloc(67));
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00]);
  const scan = Buffer.alloc(32);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, app1, app2, app13, app14, com, dqt, sos, scan, eoi]);
};

const webpChunk = (fourcc, data) => {
  const len = data.length;
  const padded = len % 2 === 1;
  const buf = Buffer.alloc(8 + len + (padded ? 1 : 0));
  buf.write(fourcc, 0, 'latin1');
  buf.writeUInt32LE(len, 4);
  data.copy(buf, 8);
  if (padded) buf[buf.length - 1] = 0;
  return buf;
};

const buildWebp = () => {
  const vp8xData = Buffer.alloc(10);
  vp8xData[0] = 0x0c;
  const vp8x = webpChunk('VP8X', vp8xData);
  const iccp = webpChunk('ICCP', Buffer.from('ICC profile data'));
  const vp8Data = Buffer.alloc(13);
  const vp8 = webpChunk('VP8 ', vp8Data);
  const exif = webpChunk('EXIF', Buffer.from([0x49, 0x49, 0x2a, 0x00]));
  const xmp = webpChunk('XMP ', Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>'));
  const body = Buffer.concat([vp8x, iccp, vp8, exif, xmp]);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, body]);
};

describe('parseImage', () => {
  describe('type detection', () => {
    it('detects PNG by signature', () => {
      const png = buildPng();
      const result = parseImage(png);
      assert.equal(result.type, 'image/png');
    });

    it('detects JPEG by FFD8FF markers', () => {
      const jpeg = buildJpeg();
      const result = parseImage(jpeg);
      assert.equal(result.type, 'image/jpeg');
    });

    it('detects WebP by RIFF and WEBP signature', () => {
      const webp = buildWebp();
      const result = parseImage(webp);
      assert.equal(result.type, 'image/webp');
    });

    it('rejects GIF89a as UNSUPPORTED_IMAGE', () => {
      const gif = Buffer.from('GIF89a\x00\x01\x00\x01');
      assert.throws(() => parseImage(gif), { code: 'UNSUPPORTED_IMAGE' });
    });

    it('rejects random bytes as UNSUPPORTED_IMAGE', () => {
      const random = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      assert.throws(() => parseImage(random), { code: 'UNSUPPORTED_IMAGE' });
    });

    it('rejects 3-byte buffer as UNSUPPORTED_IMAGE', () => {
      const tiny = Buffer.from([0xff, 0xd8, 0xff]);
      assert.throws(() => parseImage(tiny), { code: 'UNSUPPORTED_IMAGE' });
    });
  });

  describe('input validation', () => {
    it('rejects empty buffer with specific message', () => {
      const err = thrown(() => parseImage(Buffer.alloc(0)));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.equal(err.message, 'Choose a photo to upload.');
    });

    it('rejects undefined with specific message', () => {
      const err = thrown(() => parseImage(undefined));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.equal(err.message, 'Choose a photo to upload.');
    });

    it('rejects string with specific message', () => {
      const err = thrown(() => parseImage('not a buffer'));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.equal(err.message, 'Choose a photo to upload.');
    });

    it('rejects plain Uint8Array that is not a Buffer', () => {
      const uint8 = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      const err = thrown(() => parseImage(uint8));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.equal(err.message, 'Choose a photo to upload.');
    });

    it('accepts image exactly at MAX_IMAGE_BYTES', () => {
      const jpeg = buildJpeg();
      const padding = Buffer.alloc(MAX_IMAGE_BYTES - jpeg.length);
      const withPadding = Buffer.concat([
        jpeg.subarray(0, jpeg.length - 2),
        padding,
        jpeg.subarray(jpeg.length - 2),
      ]);
      assert.equal(withPadding.length, MAX_IMAGE_BYTES);
      const result = parseImage(withPadding);
      assert.equal(result.type, 'image/jpeg');
    });

    it('rejects image over MAX_IMAGE_BYTES with status 413', () => {
      const jpeg = buildJpeg();
      const padding = Buffer.alloc(MAX_IMAGE_BYTES - jpeg.length + 1);
      const oversized = Buffer.concat([
        jpeg.subarray(0, jpeg.length - 2),
        padding,
        jpeg.subarray(jpeg.length - 2),
      ]);
      const err = thrown(() => parseImage(oversized));
      assert.equal(err.code, 'IMAGE_TOO_LARGE');
      assert.equal(err.status, 413);
    });
  });

  describe('PNG metadata stripping', () => {
    it('removes tEXt, zTXt, iTXt, eXIf, tIME chunks', () => {
      const png = buildPng();
      const result = parseImage(png);
      const stripped = result.bytes;
      const text = stripped.toString('latin1');
      assert.ok(!text.includes('tEXt'));
      assert.ok(!text.includes('zTXt'));
      assert.ok(!text.includes('iTXt'));
      assert.ok(!text.includes('eXIf'));
      assert.ok(!text.includes('tIME'));
    });

    it('keeps IHDR, IDAT, IEND chunks in order', () => {
      const png = buildPng();
      const result = parseImage(png);
      const stripped = result.bytes;
      const text = stripped.toString('latin1');
      const ihdrPos = text.indexOf('IHDR');
      const idatPos = text.indexOf('IDAT');
      const iendPos = text.indexOf('IEND');
      assert.ok(ihdrPos > 0);
      assert.ok(idatPos > ihdrPos);
      assert.ok(iendPos > idatPos);
    });

    it('rejects PNG with chunk length past end', () => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const badChunk = Buffer.alloc(12);
      badChunk.writeUInt32BE(1000, 0);
      badChunk.write('IDAT', 4, 'latin1');
      const damaged = Buffer.concat([sig, badChunk]);
      const err = thrown(() => parseImage(damaged));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.ok(err.message.includes('damaged'));
    });

    it('rejects PNG missing IEND', () => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = pngChunk('IHDR', Buffer.alloc(13));
      const idat = pngChunk('IDAT', Buffer.alloc(8));
      const noEnd = Buffer.concat([sig, ihdr, idat]);
      const err = thrown(() => parseImage(noEnd));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.ok(err.message.includes('damaged'));
    });
  });

  describe('JPEG metadata stripping', () => {
    it('removes APP1, APP2, APP13, COM segments', () => {
      const jpeg = buildJpeg();
      const result = parseImage(jpeg);
      const stripped = result.bytes;
      assert.ok(!stripped.includes(Buffer.from('Exif')));
      assert.ok(!stripped.includes(Buffer.from('ICC_PROFILE')));
      assert.ok(!stripped.includes(Buffer.from('Photoshop')));
      assert.ok(!stripped.includes(Buffer.from('Comment here')));
    });

    it('keeps APP0, APP14, DQT segments', () => {
      const jpeg = buildJpeg();
      const result = parseImage(jpeg);
      const stripped = result.bytes;
      assert.ok(stripped.includes(Buffer.from('JFIF')));
      assert.ok(stripped.includes(Buffer.from('Adobe')));
      const hasApp14 = stripped.some((v, i) => v === 0xff && stripped[i + 1] === 0xee);
      assert.ok(hasApp14);
    });

    it('copies everything from SOS to end unchanged', () => {
      const jpeg = buildJpeg();
      const sosIndex = jpeg.indexOf(Buffer.from([0xff, 0xda]));
      const result = parseImage(jpeg);
      const stripped = result.bytes;
      const strippedSosIndex = stripped.indexOf(Buffer.from([0xff, 0xda]));
      assert.ok(strippedSosIndex > 0);
      assert.deepEqual(stripped.subarray(strippedSosIndex), jpeg.subarray(sosIndex));
    });

    it('rejects JPEG with segment length past end', () => {
      const soi = Buffer.from([0xff, 0xd8]);
      const badSeg = Buffer.from([0xff, 0xe0, 0x03, 0xe8]);
      const damaged = Buffer.concat([soi, badSeg]);
      const err = thrown(() => parseImage(damaged));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.ok(err.message.includes('damaged'));
    });

    it('rejects JPEG with non-FF byte where marker expected', () => {
      // a real jpeg start and one good segment, then garbage where the next marker should be
      const soi = Buffer.from([0xff, 0xd8]);
      const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
      const invalid = Buffer.from([0xaa, 0xe0, 0x00, 0x04]);
      const damaged = Buffer.concat([soi, app0, invalid]);
      const err = thrown(() => parseImage(damaged));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.ok(err.message.includes('damaged'));
    });

    it('rejects JPEG with no SOS before end', () => {
      const soi = Buffer.from([0xff, 0xd8]);
      const app0 = jpegSegment(0xe0, Buffer.from('JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00'));
      const noSos = Buffer.concat([soi, app0]);
      const err = thrown(() => parseImage(noSos));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.ok(err.message.includes('damaged'));
    });
  });

  describe('WebP metadata stripping', () => {
    it('removes EXIF and XMP chunks', () => {
      const webp = buildWebp();
      const result = parseImage(webp);
      const stripped = result.bytes;
      const text = stripped.toString('latin1');
      assert.ok(!text.includes('EXIF'));
      assert.ok(!text.includes('XMP '));
    });

    it('clears EXIF and XMP flags in VP8X', () => {
      const webp = buildWebp();
      const result = parseImage(webp);
      const stripped = result.bytes;
      const vp8xPos = stripped.indexOf(Buffer.from('VP8X'));
      assert.ok(vp8xPos > 0);
      const flags = stripped[vp8xPos + 8];
      assert.equal(flags & 0x0c, 0);
    });

    it('keeps other VP8X flags unchanged', () => {
      const vp8xData = Buffer.alloc(10);
      vp8xData[0] = 0x1f;
      const vp8x = webpChunk('VP8X', vp8xData);
      const vp8Data = Buffer.alloc(13);
      const vp8 = webpChunk('VP8 ', vp8Data);
      const body = Buffer.concat([vp8x, vp8]);
      const header = Buffer.alloc(12);
      header.write('RIFF', 0, 'latin1');
      header.writeUInt32LE(body.length + 4, 4);
      header.write('WEBP', 8, 'latin1');
      const webp = Buffer.concat([header, body]);
      const result = parseImage(webp);
      const stripped = result.bytes;
      const vp8xPos = stripped.indexOf(Buffer.from('VP8X'));
      const flags = stripped[vp8xPos + 8];
      assert.equal(flags & 0xf3, 0x13);
    });

    it('preserves odd-length chunk padding', () => {
      const webp = buildWebp();
      const result = parseImage(webp);
      const stripped = result.bytes;
      const vp8Pos = stripped.indexOf(Buffer.from('VP8 '));
      assert.ok(vp8Pos > 0);
      const len = stripped.readUInt32LE(vp8Pos + 4);
      assert.equal(len % 2, 1);
      const chunkEnd = vp8Pos + 8 + len;
      assert.equal(stripped[chunkEnd], 0);
    });

    it('updates RIFF size field to match total length', () => {
      const webp = buildWebp();
      const result = parseImage(webp);
      const stripped = result.bytes;
      const riffSize = stripped.readUInt32LE(4);
      assert.equal(riffSize, stripped.length - 8);
    });

    it('rejects WebP with chunk length past end', () => {
      const header = Buffer.alloc(12);
      header.write('RIFF', 0, 'latin1');
      header.writeUInt32LE(100, 4);
      header.write('WEBP', 8, 'latin1');
      const badChunk = Buffer.alloc(8);
      badChunk.write('VP8X', 0, 'latin1');
      badChunk.writeUInt32LE(1000, 4);
      const damaged = Buffer.concat([header, badChunk]);
      const err = thrown(() => parseImage(damaged));
      assert.equal(err.code, 'UNSUPPORTED_IMAGE');
      assert.ok(err.message.includes('damaged'));
    });
  });
});

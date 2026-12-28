const tdUtf8 = new TextDecoder('utf-8');
const tdLatin1 = new TextDecoder('iso-8859-1');

function readU24BE(v, off) {
  return (v.getUint8(off) << 16) | (v.getUint8(off + 1) << 8) | v.getUint8(off + 2);
}

function readSyncSafe32(v, off) {
  return ((v.getUint8(off) & 0x7f) << 21) |
    ((v.getUint8(off + 1) & 0x7f) << 14) |
    ((v.getUint8(off + 2) & 0x7f) << 7) |
    (v.getUint8(off + 3) & 0x7f);
}

function decodeId3Text(bytes, encoding) {
  if (!bytes || bytes.length === 0) return '';
  try {
    if (encoding === 0) return tdLatin1.decode(bytes).replace(/\0+$/g, '').trim();
    if (encoding === 3) return tdUtf8.decode(bytes).replace(/\0+$/g, '').trim();
    if (encoding === 1) {
      if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(bytes.subarray(2)).replace(/\0+$/g, '').trim();
      }
      if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(bytes.subarray(2)).replace(/\0+$/g, '').trim();
      }
      return new TextDecoder('utf-16le').decode(bytes).replace(/\0+$/g, '').trim();
    }
    if (encoding === 2) {
      return new TextDecoder('utf-16be').decode(bytes).replace(/\0+$/g, '').trim();
    }
  } catch {}
  return tdUtf8.decode(bytes).replace(/\0+$/g, '').trim();
}

function parseFlac(buf) {
  const u8 = new Uint8Array(buf);
  const v = new DataView(buf);
  if (u8.length < 12 || u8[0] !== 0x66 || u8[1] !== 0x4c || u8[2] !== 0x61 || u8[3] !== 0x43) return null;
  const meta = { codec: 'FLAC', sampleRate: 0, bitDepth: 0 };
  let off = 4;
  while (off + 4 <= u8.length) {
    const hdr = u8[off];
    const isLast = (hdr & 0x80) !== 0;
    const type = hdr & 0x7f;
    const len = readU24BE(v, off + 1);
    off += 4;
    if (off + len > u8.length) break;

    if (type === 0 && len >= 18) {
      // STREAMINFO: bytes 10..17 hold sampleRate(20b), ch(3b), bps(5b), totalSamples(36b)
      const b10 = u8[off + 10], b11 = u8[off + 11], b12 = u8[off + 12], b13 = u8[off + 13];
      meta.sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
      meta.bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;
    } else if (type === 4) {
      // VORBIS_COMMENT
      let p = off;
      const vendorLen = v.getUint32(p, true);
      p += 4 + vendorLen;
      if (p + 4 <= off + len) {
        const count = v.getUint32(p, true);
        p += 4;
        for (let i = 0; i < count && p + 4 <= off + len; i++) {
          const cLen = v.getUint32(p, true);
          p += 4;
          if (p + cLen > off + len) break;
          const str = tdUtf8.decode(u8.subarray(p, p + cLen));
          p += cLen;
          const eq = str.indexOf('=');
          if (eq > 0) {
            const key = str.slice(0, eq).toUpperCase();
            const val = str.slice(eq + 1).trim();
            if (key === 'TITLE' && !meta.title) meta.title = val;
            else if (key === 'ARTIST' && !meta.artist) meta.artist = val;
            else if (key === 'ALBUM' && !meta.album) meta.album = val;
            else if (key === 'TRACKNUMBER' && !meta.trackNumber) meta.trackNumber = parseInt(val, 10) || 0;
            else if (key === 'DISCNUMBER' && !meta.discNumber) meta.discNumber = parseInt(val, 10) || 1;
          }
        }
      }
    } else if (type === 6 && !meta.coverBlob && len > 32) {
      // PICTURE block
      let p = off + 4; // skip picture type
      const mimeLen = v.getUint32(p, false); p += 4;
      const mime = tdLatin1.decode(u8.subarray(p, p + mimeLen)) || 'image/jpeg'; p += mimeLen;
      const descLen = v.getUint32(p, false); p += 4 + descLen;
      p += 16; // width, height, depth, colors
      if (p + 4 <= off + len) {
        const imgLen = v.getUint32(p, false); p += 4;
        if (imgLen > 0 && p + imgLen <= off + len) {
          meta.coverBlob = new Blob([u8.subarray(p, p + imgLen)], { type: mime });
        }
      }
    }
    off += len;
    if (isLast) break;
  }
  return meta;
}

function parseId3v2(buf) {
  const u8 = new Uint8Array(buf);
  const v = new DataView(buf);
  if (u8.length < 10 || u8[0] !== 0x49 || u8[1] !== 0x44 || u8[2] !== 0x33) return null;
  const ver = u8[3];
  const tagSize = readSyncSafe32(v, 6);
  const limit = Math.min(u8.length, 10 + tagSize);
  const meta = {};
  let off = 10;
  if ((u8[5] & 0x40) !== 0 && off + 4 <= limit) {
    off += (ver === 4 ? readSyncSafe32(v, off) : v.getUint32(off, false) + 4);
  }

  while (off + 10 <= limit) {
    if (u8[off] === 0) break;
    const id = tdLatin1.decode(u8.subarray(off, off + 4));
    const size = ver === 4 ? readSyncSafe32(v, off + 4) : v.getUint32(off + 4, false);
    off += 10;
    if (size <= 0 || off + size > limit) break;

    if (id === 'TIT2' || id === 'TPE1' || id === 'TALB' || id === 'TRCK' || id === 'TPOS') {
      const enc = u8[off];
      const text = decodeId3Text(u8.subarray(off + 1, off + size), enc);
      if (id === 'TIT2') meta.title = text;
      else if (id === 'TPE1') meta.artist = text;
      else if (id === 'TALB') meta.album = text;
      else if (id === 'TRCK') meta.trackNumber = parseInt(text, 10) || 0;
      else if (id === 'TPOS') meta.discNumber = parseInt(text, 10) || 1;
    } else if (id === 'APIC' && !meta.coverBlob) {
      const enc = u8[off];
      let p = off + 1;
      let mimeEnd = p;
      while (mimeEnd < off + size && u8[mimeEnd] !== 0) mimeEnd++;
      const mime = tdLatin1.decode(u8.subarray(p, mimeEnd)) || 'image/jpeg';
      p = mimeEnd + 2; // skip null + pic type
      if (enc === 1 || enc === 2) {
        while (p + 1 < off + size && !(u8[p] === 0 && u8[p + 1] === 0)) p += 2;
        p += 2;
      } else {
        while (p < off + size && u8[p] !== 0) p++;
        p += 1;
      }
      if (p < off + size) {
        meta.coverBlob = new Blob([u8.subarray(p, off + size)], { type: mime.includes('/') ? mime : 'image/jpeg' });
      }
    }
    off += size;
  }
  return meta;
}

function guessFromFilename(filename) {
  const noExt = filename.replace(/\.[^/.]+$/, '');
  const ext = (filename.split('.').pop() || 'AUDIO').toUpperCase();
  const cleaned = noExt.replace(/^\s*(?:[a-d]\d+|\d{1,3})\s*[.\-_)]\s*/i, '');
  const dash = cleaned.indexOf(' - ');
  if (dash > 0) {
    return {
      artist: cleaned.slice(0, dash).trim(),
      title: cleaned.slice(dash + 3).trim(),
      album: 'Local Library',
      codec: ext
    };
  }
  return {
    title: cleaned.trim() || noExt,
    artist: 'Unknown Artist',
    album: 'Local Library',
    codec: ext
  };
}

export async function parseAudioMetadata(file) {
  const fallback = guessFromFilename(file.name);
  let parsed = null;
  try {
    // Read first 4 MB slice (enough for FLAC STREAMINFO + VORBIS_COMMENT + embedded album cover!)
    const headBuf = await file.slice(0, Math.min(file.size, 4 * 1024 * 1024)).arrayBuffer();
    parsed = parseFlac(headBuf) || parseId3v2(headBuf);
  } catch {}

  const coverUrl = parsed?.coverBlob ? URL.createObjectURL(parsed.coverBlob) : null;
  return {
    title: parsed?.title || fallback.title,
    artist: parsed?.artist || fallback.artist,
    album: parsed?.album || fallback.album,
    trackNumber: parsed?.trackNumber || 0,
    discNumber: parsed?.discNumber || 1,
    codec: parsed?.codec || fallback.codec,
    sampleRate: parsed?.sampleRate || 0,
    bitDepth: parsed?.bitDepth || 0,
    coverUrl
  };
}

export function extractDominantColorFromImage(imgUrl) {
  return new Promise((resolve) => {
    if (!imgUrl) {
      resolve({ h: 205, s: 72, l: 64 });
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = 24;
        c.height = 24;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 24, 24);
        const data = ctx.getImageData(0, 0, 24, 24).data;
        let bestScore = -1;
        let bestHsl = { h: 205, s: 72, l: 64 };
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
          const max = Math.max(r, g, b), min = Math.min(r, g, b);
          const l = (max + min) / 2;
          const d = max - min;
          if (d < 0.08 || l < 0.14 || l > 0.88) continue;
          const s = d / (1 - Math.abs(2 * l - 1));
          let h = 0;
          if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
          else if (max === g) h = ((b - r) / d + 2) * 60;
          else h = ((r - g) / d + 4) * 60;
          const score = s * (1 - Math.abs(l - 0.52));
          if (score > bestScore) {
            bestScore = score;
            bestHsl = { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
          }
        }
        resolve(bestHsl);
      } catch {
        resolve({ h: 205, s: 72, l: 64 });
      }
    };
    img.onerror = () => resolve({ h: 205, s: 72, l: 64 });
    img.src = imgUrl;
  });
}

export function parseLrc(text) {
  const lines = [];
  const regex = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const raw of text.split(/\r?\n/)) {
    let m;
    const stamps = [];
    while ((m = regex.exec(raw)) !== null) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      const frac = m[3] ? parseInt(m[3].padEnd(3, '0').slice(0, 3), 10) : 0;
      stamps.push((min * 60 + sec) * 1000 + frac);
    }
    const cleanText = raw.replace(regex, '').trim();
    if (stamps.length > 0 && cleanText) {
      for (const t of stamps) lines.push({ timeMs: t, text: cleanText });
    }
  }
  lines.sort((a, b) => a.timeMs - b.timeMs);
  return lines;
}

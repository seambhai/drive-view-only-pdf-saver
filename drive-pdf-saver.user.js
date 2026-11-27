// ==UserScript==
// @name         Drive View-Only PDF Saver
// @namespace    https://github.com/seambhai/drive-view-only-pdf-saver
// @version      1.0.0
// @description  Collects the page images Google Drive's viewer has already loaded and saves them as one PDF. Lossless, zero dependencies.
// @author       seambhai
// @license      MIT
// @homepageURL  https://github.com/seambhai/drive-view-only-pdf-saver
// @supportURL   https://github.com/seambhai/drive-view-only-pdf-saver/issues
// @downloadURL  https://raw.githubusercontent.com/seambhai/drive-view-only-pdf-saver/main/drive-pdf-saver.user.js
// @updateURL    https://raw.githubusercontent.com/seambhai/drive-view-only-pdf-saver/main/drive-pdf-saver.user.js
// @match        https://drive.google.com/file/*
// @grant        none
// @noframes
// @run-at       document-start
// ==/UserScript==

/*
 * Drive View-Only PDF Saver  v1.0.0
 * https://github.com/seambhai/drive-view-only-pdf-saver
 *
 * MIT License - Copyright (c) 2026 seambhai
 * Keep this notice (and the LICENSE file) in copies or substantial portions of the code.
 *
 * HOW TO USE
 *   1. Open the PDF in Drive's viewer (Preview -> three dots -> "Open in new window").
 *   2. For the sharpest result: zoom in first (viewer zoom and/or browser Ctrl +),
 *      reload, then scroll through the whole document so every page loads.
 *   3. Run this file - install it as a userscript (Tampermonkey / Violentmonkey),
 *      or paste it into the DevTools console (Chrome: type `allow pasting` first).
 *   4. Click the small "PDF" button, check page count / resolution, then Save PDF.
 *
 * QUALITY
 *   - JPEG pages, and most PNG pages, are embedded byte-for-byte (nothing re-encoded).
 *   - Anything else (WebP, PNG with transparency, ...) is decoded and stored as
 *     lossless pixels - or completely uncompressed if you tick "Uncompressed pixels".
 *   - A PDF can never be sharper than the images Drive serves; that depends on zoom.
 *
 * No external libraries are loaded (no jsPDF, no CDN).
 *
 * The script also remembers the data behind blob: image URLs as the page creates them (this works
 * best as a userscript, which runs before Drive's own code). That keeps the original JPEG/PNG bytes
 * reachable even where fetch() on blob: URLs is blocked. If that isn't possible it falls back to
 * decoding the picture from the page, which is still lossless, only larger.
 */
(function () {
  'use strict';

  const VERSION = '1.0.0';
  const CONFIG = {
    autoOpen: false,     // true = open the panel immediately; false = small "PDF" button
    minSide: 200,        // ignore blob images smaller than this many px (icons, avatars)
    a4LongSidePt: 842,   // normalised page long side in points (A4 = 842)
    maxPagePt: 14400,    // PDF viewers choke on pages larger than 200 inches
    debounceMs: 400,     // delay before re-scanning after the page changes
  };
  const PRODUCER = 'Drive View-Only PDF Saver ' + VERSION;

  /* ═════════════════════════ pure helpers (no DOM) ═════════════════════════ */

  const enc = new TextEncoder();
  const sleep0 = () => new Promise((r) => setTimeout(r, 0));
  const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

  /** Make a string safe as a Windows/macOS/Linux file name. */
  function sanitizeName(s) {
    let t = String(s || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')
      .slice(0, 150)
      .replace(/[. ]+$/, '');
    if (WIN_RESERVED.test(t.split('.')[0])) t = '_' + t;
    return t;
  }

  /** "1-5, 8, 12-"  ->  { pages: [1,2,3,4,5,8,12,...] }  or  { error } */
  function parseRange(text, total) {
    const s = String(text || '').replace(/[\u2013\u2014]/g, '-').replace(/\s*-\s*/g, '-').trim();
    if (!s || /^all$/i.test(s)) return { pages: Array.from({ length: total }, (_, i) => i + 1) };
    const keep = new Set();
    for (const part of s.split(/[,\s]+/).filter(Boolean)) {
      const m = /^(\d*)-(\d*)$/.exec(part);
      if (m && (m[1] || m[2])) {
        const a = m[1] ? +m[1] : 1;
        const b = m[2] ? +m[2] : total;
        if (a < 1 || a > b) return { error: `Bad range "${part}".` };
        if (a > total) return { error: `Page ${a} is out of range (1-${total}).` };
        for (let p = a; p <= Math.min(b, total); p++) keep.add(p);
      } else if (/^\d+$/.test(part)) {
        const p = +part;
        if (p < 1 || p > total) return { error: `Page ${p} is out of range (1-${total}).` };
        keep.add(p);
      } else {
        return { error: `Can't read "${part}". Try: 1-5, 8, 12-` };
      }
    }
    return { pages: [...keep].sort((x, y) => x - y) };
  }

  /** Identify an image format from its first bytes. */
  function sniff(u) {
    if (u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return 'jpeg';
    if (u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47) return 'png';
    if (u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 &&
        u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50) return 'webp';
    if (u[0] === 0x47 && u[1] === 0x49 && u[2] === 0x46) return 'gif';
    return 'unknown';
  }

  /** PDF /DecodeParms for data that carries PNG-style row filters. */
  const predParms = (colors, width, bpc = 8) =>
    `<< /Predictor 15 /Colors ${colors} /BitsPerComponent ${bpc} /Columns ${width} >>`;

  /* ---------- JPEG ---------- */

  /** Read size/components from the first SOFn marker of a JPEG. */
  function jpegInfo(u) {
    if (u[0] !== 0xff || u[1] !== 0xd8) return null;
    let i = 2;
    while (i + 4 <= u.length) {
      if (u[i] !== 0xff) { i++; continue; }
      const m = u[i + 1];
      if (m === 0xff) { i++; continue; }                                  // fill byte
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // no payload
      if (m === 0xd9 || m === 0xda) return null;                          // EOI / SOS before SOF
      const len = (u[i + 2] << 8) | u[i + 3];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return {
          sof: m,
          precision: u[i + 4],
          height: (u[i + 5] << 8) | u[i + 6],
          width: (u[i + 7] << 8) | u[i + 8],
          comps: u[i + 9],
        };
      }
      i += 2 + len;
    }
    return null;
  }

  /** If the JPEG can go into a PDF untouched, return an image descriptor; else null. */
  function jpegPassthrough(bytes, expectW, expectH) {
    const j = jpegInfo(bytes);
    if (!j) return null;
    const okSof = j.sof === 0xc0 || j.sof === 0xc1 || j.sof === 0xc2;   // baseline / extended / progressive
    if (!okSof || j.precision !== 8 || (j.comps !== 1 && j.comps !== 3)) return null;
    if (!j.width || !j.height || j.width !== expectW || j.height !== expectH) return null;
    return {
      width: j.width,
      height: j.height,
      colorSpace: j.comps === 1 ? '/DeviceGray' : '/DeviceRGB',
      filter: 'DCTDecode',
      data: bytes,
      asIs: true,
    };
  }

  /* ---------- PNG ---------- */

  const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  /** Walk the chunks of a PNG file. */
  function pngInfo(u) {
    for (let i = 0; i < 8; i++) if (u[i] !== PNG_SIG[i]) return null;
    const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    const info = { idat: [], plte: null, trns: false, iccp: false, chrm: false, gama: false, srgb: false };
    let p = 8;
    while (p + 12 <= u.length) {
      const len = dv.getUint32(p);
      const type = String.fromCharCode(u[p + 4], u[p + 5], u[p + 6], u[p + 7]);
      const d = p + 8;
      if (d + len + 4 > u.length) return null;
      switch (type) {
        case 'IHDR':
          if (len < 13) return null;
          info.width = dv.getUint32(d);
          info.height = dv.getUint32(d + 4);
          info.depth = u[d + 8];
          info.colorType = u[d + 9];
          info.interlace = u[d + 12];
          break;
        case 'PLTE': info.plte = u.subarray(d, d + len); break;
        case 'tRNS': info.trns = true; break;
        case 'iCCP': info.iccp = true; break;
        case 'cHRM': info.chrm = true; break;
        case 'gAMA': info.gama = true; break;
        case 'sRGB': info.srgb = true; break;
        case 'IDAT': info.idat.push(u.subarray(d, d + len)); break;
        default: break;
      }
      if (type === 'IEND') break;
      p = d + len + 4;
    }
    return info.width && info.idat.length ? info : null;
  }

  /**
   * A PNG's IDAT data is already a zlib stream with PNG row filters - exactly what a PDF
   * FlateDecode + Predictor 15 image expects. So simple PNGs can be embedded untouched.
   * Anything else (alpha, interlaced, 16-bit, colour-managed) returns null -> decoded instead.
   */
  function pngPassthrough(u, expectW, expectH) {
    const n = pngInfo(u);
    if (!n || n.width !== expectW || n.height !== expectH || n.interlace !== 0 || n.trns) return null;
    if (n.iccp || n.chrm || (n.gama && !n.srgb)) return null;
    const lowDepths = [1, 2, 4, 8];
    let colorSpace, colors;
    if (n.colorType === 0 && lowDepths.includes(n.depth)) {
      colorSpace = '/DeviceGray'; colors = 1;
    } else if (n.colorType === 2 && n.depth === 8) {
      colorSpace = '/DeviceRGB'; colors = 3;
    } else if (n.colorType === 3 && lowDepths.includes(n.depth) && n.plte && n.plte.length >= 3) {
      const count = Math.min(Math.floor(n.plte.length / 3), 1 << n.depth);
      let hex = '';
      for (let i = 0; i < count * 3; i++) hex += n.plte[i].toString(16).padStart(2, '0');
      colorSpace = `[/Indexed /DeviceRGB ${count - 1} <${hex}>]`; colors = 1;
    } else {
      return null;
    }
    let data = n.idat[0];
    if (n.idat.length > 1) {
      data = new Uint8Array(n.idat.reduce((a, c) => a + c.length, 0));
      let o = 0;
      for (const c of n.idat) { data.set(c, o); o += c.length; }
    }
    return {
      width: n.width, height: n.height, colorSpace, bpc: n.depth,
      filter: 'FlateDecode', parms: predParms(colors, n.width, n.depth), data, asIs: true,
    };
  }

  /**
   * Apply PNG row filters (None / Sub / Up, picked per row by the usual
   * "smallest sum of absolute values" rule). Lossless; makes Flate work far better.
   */
  function pngPredict(raw, w, h, bpp) {
    const stride = w * bpp;
    const out = new Uint8Array((stride + 1) * h);
    const sub = new Uint8Array(stride), up = new Uint8Array(stride);
    for (let y = 0; y < h; y++) {
      const r = y * stride, o = y * (stride + 1) + 1;
      let s0 = 0, s1 = 0, s2 = 0;
      for (let x = 0; x < stride; x++) {
        const v = raw[r + x];
        const d1 = (v - (x >= bpp ? raw[r + x - bpp] : 0)) & 255;
        const d2 = (v - (y ? raw[r - stride + x] : 0)) & 255;
        sub[x] = d1; up[x] = d2;
        s0 += v < 128 ? v : 256 - v;
        s1 += d1 < 128 ? d1 : 256 - d1;
        s2 += d2 < 128 ? d2 : 256 - d2;
      }
      let t = 0, best = s0;
      if (s1 < best) { t = 1; best = s1; }
      if (s2 < best) { t = 2; }
      out[o - 1] = t;
      out.set(t === 0 ? raw.subarray(r, r + stride) : (t === 1 ? sub : up), o);
    }
    return out;
  }

  /* ---------- pixels -> PDF image ---------- */

  /** Lossless zlib/Flate (what PDF's FlateDecode expects). */
  async function deflate(u8) {
    const cs = new CompressionStream('deflate');
    const w = cs.writable.getWriter();
    w.write(u8).catch(() => {});
    w.close().catch(() => {});
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  }

  /**
   * RGBA -> 1 or 3 channel pixels (+ a separate alpha plane only if some pixel is not opaque).
   * Pixels with R=G=B everywhere are stored as DeviceGray: exactly the same values, a third of the data.
   */
  function splitRgba(data, w, h) {
    const n = w * h;
    let alpha = null, gray = true;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      if (gray && (data[j] !== data[j + 1] || data[j] !== data[j + 2])) gray = false;
      if (data[j + 3] !== 255) {
        if (!alpha) alpha = new Uint8Array(n).fill(255);
        alpha[i] = data[j + 3];
      }
    }
    const px = new Uint8Array(gray ? n : n * 3);
    if (gray) {
      for (let i = 0, j = 0; i < n; i++, j += 4) px[i] = data[j];
    } else {
      for (let i = 0, j = 0, k = 0; i < n; i++, j += 4, k += 3) {
        px[k] = data[j]; px[k + 1] = data[j + 1]; px[k + 2] = data[j + 2];
      }
    }
    return { px, channels: gray ? 1 : 3, alpha };
  }

  /** Decoded RGBA pixels -> PDF image descriptor (lossless). */
  async function encodePixels(rgba, w, h, rawPixels) {
    const { px, channels, alpha } = splitRgba(rgba, w, h);
    const out = { width: w, height: h, colorSpace: channels === 1 ? '/DeviceGray' : '/DeviceRGB' };
    if (rawPixels || typeof CompressionStream === 'undefined') {
      out.data = px;
      if (alpha) out.smask = { data: alpha };
      return out;
    }
    out.filter = 'FlateDecode';
    out.parms = predParms(channels, w);
    out.data = await deflate(pngPredict(px, w, h, channels));
    if (alpha) out.smask = { filter: 'FlateDecode', parms: predParms(1, w), data: await deflate(pngPredict(alpha, w, h, 1)) };
    return out;
  }

  /* ---------- PDF writer ---------- */

  /** PDF text string: plain ASCII in parentheses, otherwise UTF-16BE hex. */
  function pdfString(s) {
    if (/^[\x20-\x7e]*$/.test(s)) return '(' + s.replace(/[\\()]/g, '\\$&') + ')';
    let hex = 'FEFF';
    for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0');
    return '<' + hex + '>';
  }

  const fmtNum = (x) => String(Math.round(x * 100) / 100);
  const filterEntries = (x) => (x.filter ? ` /Filter /${x.filter}` : '') + (x.parms ? ` /DecodeParms ${x.parms}` : '');

  /**
   * Minimal PDF writer: one full-bleed image per page.
   * With a `sink` (anything with write(Blob)), finished pages are streamed out via flush()
   * instead of being kept in memory.
   */
  class PdfWriter {
    constructor(sink) {
      this.sink = sink || null;
      this.chunks = [];
      this.size = 0;
      this.offsets = new Map();
      this.nextId = 4;      // 1 = catalog, 2 = page tree, 3 = info (written last)
      this.pageIds = [];
      // "%PDF-1.4\n%âãÏÓ\n"  (the high bytes mark the file as binary)
      this._put(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    }
    get pageCount() { return this.pageIds.length; }
    _put(d) {
      if (typeof d === 'string') d = enc.encode(d);
      this.chunks.push(d);
      this.size += d.length;
    }
    _begin(id) { this.offsets.set(id, this.size); this._put(`${id} 0 obj\n`); }
    _object(id, body) { this._begin(id); this._put(body + '\nendobj\n'); }
    _stream(id, dict, data) {
      this._begin(id);
      this._put(`<< ${dict} /Length ${data.length} >>\nstream\n`);
      this._put(data);
      this._put('\nendstream\nendobj\n');
    }
    _image(img) {
      const id = this.nextId++;
      const common = `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height}`;
      let dict = `${common} /BitsPerComponent ${img.bpc || 8} /ColorSpace ${img.colorSpace}` + filterEntries(img);
      if (img.smask) {
        const sid = this.nextId++;
        this._stream(sid, `${common} /BitsPerComponent 8 /ColorSpace /DeviceGray` + filterEntries(img.smask), img.smask.data);
        dict += ` /SMask ${sid} 0 R`;
      }
      this._stream(id, dict, img.data);
      return id;
    }
    addPage(img, wPt, hPt) {
      const imgId = this._image(img);
      const contentId = this.nextId++;
      const pageId = this.nextId++;
      this._stream(contentId, '', enc.encode(`q ${fmtNum(wPt)} 0 0 ${fmtNum(hPt)} 0 0 cm /Im0 Do Q`));
      this._object(pageId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmtNum(wPt)} ${fmtNum(hPt)}] ` +
        `/Resources << /XObject << /Im0 ${imgId} 0 R >> /ProcSet [/PDF /ImageB /ImageC /ImageI] >> /Contents ${contentId} 0 R >>`);
      this.pageIds.push(pageId);
    }
    /** Streaming mode: hand everything produced so far to the sink and forget it. */
    async flush() {
      if (!this.sink || !this.chunks.length) return;
      const parts = this.chunks;
      this.chunks = [];
      await this.sink.write(new Blob(parts));
    }
    /** Writes the trailer. Returns a Blob, or null in streaming mode (call flush() afterwards). */
    finish({ title, producer }) {
      this._object(2, `<< /Type /Pages /Kids [${this.pageIds.map((i) => i + ' 0 R').join(' ')}] /Count ${this.pageIds.length} >>`);
      this._object(1, '<< /Type /Catalog /Pages 2 0 R >>');
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const date = `D:${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
      this._object(3, `<< /Title ${pdfString(title)} /Producer ${pdfString(producer)} /Creator ${pdfString(producer)} /CreationDate (${date}) >>`);
      const xrefAt = this.size;
      let x = `xref\n0 ${this.nextId}\n0000000000 65535 f \n`;
      for (let id = 1; id < this.nextId; id++) x += `${String(this.offsets.get(id)).padStart(10, '0')} 00000 n \n`;
      x += `trailer\n<< /Size ${this.nextId} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
      this._put(x);
      return this.sink ? null : new Blob(this.chunks, { type: 'application/pdf' });
    }
  }

  /** Page size in points. Default: long side = A4 long side. Native: 96 dpi like the original script. */
  function pageSizePt(w, h, native) {
    let s = native ? 0.75 : CONFIG.a4LongSidePt / Math.max(w, h);
    const long = Math.max(w, h) * s;
    if (long > CONFIG.maxPagePt) s *= CONFIG.maxPagePt / long;
    return [w * s, h * s];
  }

  // Allow headless testing in Node.
  if (typeof document === 'undefined') {
    if (typeof module === 'object' && module.exports) {
      module.exports = {
        PdfWriter, sniff, jpegInfo, jpegPassthrough, pngInfo, pngPassthrough, pngPredict,
        encodePixels, deflate, splitRgba, parseRange, sanitizeName, pdfString, pageSizePt, predParms,
      };
    }
    return;
  }

  /* ═════════════════════════ page capture (needs DOM) ═════════════════════════ */

  // Re-running replaces the previous instance (and restores the page's own URL.createObjectURL first).
  if (typeof window.__drivePdfSaverCleanup === 'function') {
    try { window.__drivePdfSaverCleanup(); } catch (_) { /* ignore */ }
  }

  /** Draw a bitmap / <img> to a canvas and return its RGBA pixels. */
  async function decodePixels(blob, imgEl) {
    let bmp = null;
    if (blob) { try { bmp = await createImageBitmap(blob); } catch (_) { /* fall back to the <img> */ } }
    const src = bmp || imgEl;
    const w = bmp ? bmp.width : imgEl.naturalWidth;
    const h = bmp ? bmp.height : imgEl.naturalHeight;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(src, 0, 0);
    const data = ctx.getImageData(0, 0, w, h).data;
    if (bmp && bmp.close) bmp.close();
    c.width = c.height = 0;     // release the backing store
    return { w, h, data };
  }

  // Remember the Blob behind every blob: URL the page creates. As a userscript (document-start) this
  // sees Drive's page images being made, so their original bytes stay reachable even if Drive's
  // security policy forbids fetch() on blob: URLs or the URL is revoked. Calls straight through.
  const blobStore = new Map();   // url -> { blob, t }
  const nativeCreate = URL.createObjectURL;
  const hookedCreate = function (obj) {
    const url = nativeCreate.apply(this, arguments);
    try { if (obj instanceof Blob) blobStore.set(url, { blob: obj, t: Date.now() }); } catch (_) { /* never break the page */ }
    return url;
  };
  URL.createObjectURL = hookedCreate;

  let unmount = null;   // set once the panel exists
  function cleanup() {
    if (unmount) unmount();
    if (URL.createObjectURL === hookedCreate) URL.createObjectURL = nativeCreate;
    blobStore.clear();
    delete window.__drivePdfSaverCleanup;
  }
  window.__drivePdfSaverCleanup = cleanup;

  /** The page image's original Blob: captured at creation, else fetched, else null (use the element). */
  async function blobFor(src) {
    const hit = blobStore.get(src);
    if (hit) return hit.blob;
    try { return await (await fetch(src)).blob(); } catch (_) { return null; }
  }

  /** Turn one detected page into a PDF image descriptor, with as little processing as possible. */
  async function prepareImage(entry, opts) {
    const imgEl = entry.img;
    const blob = await blobFor(entry.src);

    if (blob) {
      const kind = sniff(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
      if (kind === 'jpeg' || kind === 'png') {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const direct = kind === 'jpeg'
          ? jpegPassthrough(bytes, imgEl.naturalWidth, imgEl.naturalHeight)
          : pngPassthrough(bytes, imgEl.naturalWidth, imgEl.naturalHeight);
        if (direct) return direct;                          // untouched original bytes
      }
    }
    const { w, h, data } = await decodePixels(blob, imgEl);
    return encodePixels(data, w, h, opts.rawPixels);
  }

  const abortSink = async (sink) => { if (sink) { try { await sink.abort(); } catch (_) { /* ignore */ } } };

  async function buildPdf(queue, opts, title, sink, onProgress, isCancelled) {
    const pdf = new PdfWriter(sink);
    const skipped = [];
    let asIs = 0, recoded = 0;
    try {
      for (let i = 0; i < queue.length; i++) {
        if (isCancelled()) { await abortSink(sink); return null; }
        const { n, entry } = queue[i];
        onProgress(i, queue.length, n);
        try {
          const img = await prepareImage(entry, opts);
          const [wPt, hPt] = pageSizePt(img.width, img.height, opts.nativeSize);
          pdf.addPage(img, wPt, hPt);
          if (img.asIs) asIs++; else recoded++;
        } catch (e) {
          console.warn('[Drive PDF Saver] page', n, 'failed:', e);
          skipped.push(n);
        }
        await pdf.flush();                                  // no-op unless streaming to disk
        await sleep0();                                     // keep the UI responsive
      }
      if (!pdf.pageCount) throw new Error('No page could be read.');
      onProgress(queue.length, queue.length, null);
      const blob = pdf.finish({ title, producer: PRODUCER });
      if (sink) { await pdf.flush(); await sink.close(); }
      return { blob, size: pdf.size, pages: pdf.pageCount, skipped, asIs, recoded };
    } catch (e) {
      await abortSink(sink);
      throw e;
    }
  }

  function saveBlob(blob, name) {
    const url = nativeCreate.call(URL, blob);           // not the hooked version: don't keep the PDF in the store
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function scanImages() {
    const seen = new Set();
    const pages = [];
    let loading = 0;
    for (const img of document.images) {
      const src = img.currentSrc || img.src;
      if (!src || !src.startsWith('blob:') || seen.has(src)) continue;
      seen.add(src);
      if (!img.complete) { loading++; continue; }
      const w = img.naturalWidth, h = img.naturalHeight;
      if (Math.min(w, h) < CONFIG.minSide) continue;
      pages.push({ img, src, w, h });
    }
    return { pages, loading, live: seen };
  }

  /** Best effort: look for a "3 / 24" style page counter in the viewer. */
  function viewerPageTotal() {
    const re = /^\s*(\d{1,4})\s*(?:\/|of)\s*(\d{1,4})\s*$/i;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let total = 0, node;
    while ((node = walker.nextNode())) {
      const t = node.nodeValue;
      if (!t || t.length > 16) continue;
      const m = re.exec(t);
      if (m && +m[1] <= +m[2] && +m[2] > total) total = +m[2];
    }
    return total;
  }

  const guessName = () => sanitizeName(
    (document.querySelector('meta[itemprop="name"]')?.content || document.title || '')
      .replace(/\s+-\s+Google Drive\s*$/i, '')
      .replace(/\.pdf$/i, '')
  ) || 'document';

  /** Build the panel and start watching the page. */
  function mountUI() {
    /* ═════════════════════════════ panel UI ═════════════════════════════ */

    const C = { bg: '#171a1f', panel: '#1f2329', border: '#3a3f47', text: '#e8eaed', muted: '#9aa0a6', accent: '#8ab4f8', ok: '#81c995', warn: '#fdd663', err: '#f28b82' };
    const FONT = '13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

    // Everything is styled through the CSSOM (no inline <style>, no innerHTML) so it
    // works under Drive's CSP / Trusted Types.
    function h(tag, style, props, ...kids) {
      const e = document.createElement(tag);
      if (style) Object.assign(e.style, style);
      if (props) Object.assign(e, props);
      for (const k of kids) if (k != null) e.append(k);
      return e;
    }
    const button = (label, primary, onclick, title) => h('button', {
      font: FONT, cursor: 'pointer', padding: '7px 12px', borderRadius: '8px', fontWeight: '600',
      border: `1px solid ${primary ? C.accent : C.border}`,
      background: primary ? C.accent : 'transparent', color: primary ? '#0b1b33' : C.text,
    }, { type: 'button', textContent: label, onclick, title: title || '' });
    const iconButton = (label, onclick, title) => {
      const b = button(label, false, onclick, title);
      Object.assign(b.style, { padding: '1px 9px', lineHeight: '1.4' });
      return b;
    };
    const textInput = (value, placeholder) => h('input', {
      font: FONT, boxSizing: 'border-box', width: '100%', padding: '6px 8px', borderRadius: '6px',
      border: `1px solid ${C.border}`, background: C.bg, color: C.text, outline: 'none',
    }, { type: 'text', value, placeholder, spellcheck: false });
    const checkRow = (label, title) => {
      const cb = h('input', { margin: '0 8px 0 0' }, { type: 'checkbox' });
      return { cb, row: h('label', { display: 'flex', alignItems: 'center', cursor: 'pointer' }, { title }, cb, label) };
    };
    const line = (color) => h('div', { color: color || C.text });
    const caption = (t) => h('div', { color: C.muted, fontSize: '11.5px', margin: '8px 0 3px' }, { textContent: t });

    const host = h('div', { all: 'initial', position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483647' }, { id: 'drive-pdf-saver' });
    const root = host.attachShadow({ mode: 'open' });
    // Keep Drive's keyboard shortcuts from firing while typing in the panel.
    for (const t of ['keydown', 'keyup', 'keypress']) host.addEventListener(t, (e) => e.stopPropagation());

    const canPick = typeof window.showSaveFilePicker === 'function';
    let moved = false;   // set by makeDraggable so a drag on the button isn't treated as a click

    const ui = {
      count: line(), size: line(C.muted), fmt: line(C.muted), viewer: line(C.warn),
      name: textInput(guessName(), 'file name'),
      range: textInput('', 'all  (or e.g. 1-5, 8, 12-)'),
      bar: h('div', { height: '100%', width: '0%', background: C.accent, transition: 'width .15s' }),
      status: h('div', { margin: '8px 0 0', minHeight: '18px', wordBreak: 'break-word' }),
      head: h('strong', { flex: '1', fontSize: '14px', cursor: 'move', userSelect: 'none', padding: '2px 0' },
        { textContent: 'Drive PDF Saver', title: 'Drag to move' }),
    };
    const askOpt = checkRow('Ask where to save (streams to disk)',
      'Writes the PDF straight to the file you pick, page by page, so very large files do not fill memory. Chromium browsers only.');
    const nativeOpt = checkRow('Native pixel page size',
      'Off: pages are scaled to an A4-like size (same pixels). On: 1 px = 0.75 pt, like the original script.');
    const rawOpt = checkRow('Uncompressed pixels',
      'Only affects pages that have to be re-stored (not untouched JPEG/PNG). Skips even lossless Flate: identical quality, much larger file.');
    askOpt.cb.checked = canPick;
    ui.name.addEventListener('input', () => { nameDirty = true; });
    ui.btnScan = button('Rescan', false, () => rescan());
    ui.btnGo = button('Save PDF', true, () => onSave());
    ui.pill = button('PDF', true, () => { if (!moved) setOpen(true); }, 'Open Drive PDF Saver (drag to move)');
    Object.assign(ui.pill.style, { borderRadius: '999px', boxShadow: '0 4px 16px rgba(0,0,0,.4)', display: 'none', touchAction: 'none' });
    ui.head.style.touchAction = 'none';

    const card = h('div', {
      font: FONT, color: C.text, background: C.panel, border: `1px solid ${C.border}`, borderRadius: '12px',
      boxShadow: '0 8px 30px rgba(0,0,0,.45)', width: '330px', padding: '12px 14px', boxSizing: 'border-box',
    },
    null,
    h('div', { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px' }, null,
      ui.head,
      iconButton('\u2013', () => setOpen(false), 'Minimize'),
      iconButton('\u00d7', () => cleanup(), 'Close (reload the page to bring it back)')),
    ui.count, ui.size, ui.fmt, ui.viewer,
    caption('File name'), ui.name,
    caption('Pages'), ui.range,
    h('div', { margin: '10px 0 2px', display: 'grid', gap: '4px' }, null,
      ...(canPick ? [askOpt.row] : []), nativeOpt.row, rawOpt.row),
    h('div', { height: '6px', background: C.bg, borderRadius: '4px', overflow: 'hidden', margin: '10px 0 0' }, null, ui.bar),
    ui.status,
    h('div', { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '10px' }, null, ui.btnScan, ui.btnGo),
    h('div', { color: C.muted, fontSize: '11.5px', marginTop: '10px' }, {
      textContent: 'Resolution follows zoom: zoom in (viewer zoom or Ctrl +), reload, scroll through every page, then Rescan and check the pixel size above.',
    }));

    root.append(card, ui.pill);
    document.documentElement.append(host);

    /** Drag the whole widget by `handle`; a tiny movement still counts as a click. */
    function makeDraggable(handle) {
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const r = host.getBoundingClientRect();
        const dx = e.clientX - r.left, dy = e.clientY - r.top, sx = e.clientX, sy = e.clientY;
        moved = false;
        handle.setPointerCapture(e.pointerId);
        const move = (ev) => {
          if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
          moved = true;
          const x = Math.max(0, Math.min(window.innerWidth - host.offsetWidth, ev.clientX - dx));
          const y = Math.max(0, Math.min(window.innerHeight - host.offsetHeight, ev.clientY - dy));
          Object.assign(host.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
        };
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
    }
    makeDraggable(ui.head);
    makeDraggable(ui.pill);

    /* ─────────────── state & rendering ─────────────── */

    let pages = [], loading = 0, viewerTotal = 0;
    let busy = false, cancelled = false, ackLoading = false, nameDirty = false;
    const fmts = new Map();   // blob src -> 'jpeg' | 'png' | ...
    let timer = 0;

    function setStatus(text, kind) {
      ui.status.textContent = text || '';
      ui.status.style.color = kind === 'err' ? C.err : kind === 'ok' ? C.ok : kind === 'warn' ? C.warn : C.muted;
    }
    const setProgress = (f) => { ui.bar.style.width = Math.max(0, Math.min(1, f)) * 100 + '%'; };
    function setOpen(open) {
      card.style.display = open ? 'block' : 'none';
      ui.pill.style.display = open ? 'none' : 'inline-block';
    }
    function setBusyUI(b) {
      ui.btnGo.textContent = b ? 'Cancel' : 'Save PDF';
      ui.btnScan.disabled = b;
      ui.btnScan.style.opacity = b ? '0.5' : '1';
    }

    function render() {
      ui.pill.textContent = pages.length ? `PDF \u00b7 ${pages.length}` : 'PDF';
      ui.count.textContent = `${pages.length} page${pages.length === 1 ? '' : 's'} detected` + (loading ? ` \u00b7 ${loading} still loading` : '');
      ui.count.style.color = pages.length ? C.text : C.warn;

      if (pages.length) {
        const span = (k) => { const a = pages.map((p) => p[k]); const lo = Math.min(...a), hi = Math.max(...a); return lo === hi ? `${lo}` : `${lo}-${hi}`; };
        const mixed = new Set(pages.map((p) => p.w + 'x' + p.h)).size > 1;
        ui.size.textContent = `Source: ${span('w')} \u00d7 ${span('h')} px` + (mixed ? ' (mixed sizes)' : '');
        const counts = {};
        let unknown = 0;
        for (const p of pages) { const f = fmts.get(p.src); if (f) counts[f] = (counts[f] || 0) + 1; else unknown++; }
        const parts = Object.entries(counts).map(([f, n]) => `${f.toUpperCase()} \u00d7${n}`);
        if (unknown) parts.push(`checking \u00d7${unknown}\u2026`);
        ui.fmt.textContent = `Format: ${parts.join(', ')}` + (counts.jpeg || counts.png ? '  (JPEG/PNG kept untouched when possible)' : '');
      } else {
        ui.size.textContent = 'Scroll through the document so its pages load, then Rescan.';
        ui.fmt.textContent = '';
      }

      if (viewerTotal) {
        const gap = viewerTotal - pages.length;
        ui.viewer.style.display = 'block';
        ui.viewer.style.color = gap > 0 ? C.warn : C.muted;
        ui.viewer.textContent = `Viewer page counter: ${viewerTotal}` + (gap > 0 ? ` - ${gap} not loaded yet?` : '');
      } else {
        ui.viewer.style.display = 'none';
      }
    }

    let sniffing = false, sniffAgain = false;
    async function sniffAll() {
      if (sniffing) { sniffAgain = true; return; }
      sniffing = true;
      try {
        do {
          sniffAgain = false;
          for (const p of pages) {
            if (fmts.has(p.src)) continue;
            try {
              const b = await blobFor(p.src);
              fmts.set(p.src, b ? sniff(new Uint8Array(await b.slice(0, 16).arrayBuffer())) : 'unknown');
            } catch (_) { fmts.set(p.src, 'unknown'); }
          }
          render();
        } while (sniffAgain);
      } finally { sniffing = false; }
    }

    function rescan() {
      if (busy) return;
      let live;
      ({ pages, loading, live } = scanImages());
      if (!loading) ackLoading = false;
      const now = Date.now();                              // drop captured blobs the page no longer shows
      for (const [u, v] of blobStore) if (now - v.t > 60000 && !live.has(u)) blobStore.delete(u);
      if (!nameDirty) ui.name.value = guessName();         // the title may not exist yet at document-start
      viewerTotal = viewerPageTotal();
      render();
      sniffAll();
    }
    const schedule = () => { clearTimeout(timer); timer = setTimeout(rescan, CONFIG.debounceMs); };

    /* ─────────────── saving ─────────────── */

    async function onSave() {
      if (busy) { cancelled = true; setStatus('Cancelling\u2026', 'warn'); return; }
      rescan();
      const sel = parseRange(ui.range.value, pages.length);
      if (sel.error) return setStatus(sel.error, 'err');
      if (!sel.pages.length) return setStatus('No pages found yet - scroll through the document first.', 'warn');
      if (loading && !ackLoading) {
        ackLoading = true;
        return setStatus(`${loading} image(s) are still loading and would be left out. Click Save PDF again to continue anyway, or wait and Rescan.`, 'warn');
      }
      ackLoading = false;

      const base = sanitizeName(ui.name.value).replace(/\.pdf$/i, '') || 'document';
      const name = base + '.pdf';
      const queue = sel.pages.map((n) => ({ n, entry: pages[n - 1] }));
      const opts = { nativeSize: nativeOpt.cb.checked, rawPixels: rawOpt.cb.checked };

      // Choose the destination first: the file picker needs this click's user gesture.
      let handle = null, sink = null;
      if (canPick && askOpt.cb.checked) {
        try {
          handle = await window.showSaveFilePicker({
            suggestedName: name,
            types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }],
          });
          sink = await handle.createWritable();
        } catch (e) {
          if (e && e.name === 'AbortError') return setStatus('Cancelled.', 'warn');
          console.warn('[Drive PDF Saver] file picker unavailable, using a normal download instead:', e);
          handle = sink = null;
        }
      }

      busy = true; cancelled = false;
      setBusyUI(true);
      setProgress(0);
      try {
        const res = await buildPdf(queue, opts, base, sink, (i, total, n) => {
          setProgress(i / total);
          setStatus(n ? `Reading page ${n}  (${i + 1}/${total})\u2026` : 'Writing file\u2026');
        }, () => cancelled);
        if (!res) {
          setProgress(0);
          setStatus('Cancelled.', 'warn');
        } else {
          if (!sink) saveBlob(res.blob, name);
          const shown = (handle && handle.name) || name;
          const mb = (res.size / 1048576).toFixed(1);
          const how = [res.asIs && `${res.asIs} untouched`, res.recoded && `${res.recoded} stored lossless`].filter(Boolean).join(', ');
          setStatus(`Saved ${shown} - ${res.pages} pages, ${mb} MB (${how}).` +
            (res.skipped.length ? ` Skipped unreadable page(s): ${res.skipped.join(', ')}.` : ''), res.skipped.length ? 'warn' : 'ok');
          setProgress(1);
        }
      } catch (e) {
        console.error('[Drive PDF Saver]', e);
        setProgress(0);
        setStatus(String((e && e.message) || e), 'err');
      } finally {
        busy = false; cancelled = false;
        setBusyUI(false);
        schedule();
      }
    }

    /* ─────────────── lifecycle ─────────────── */

    const mo = new MutationObserver(schedule);
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    document.addEventListener('load', schedule, true);   // <img> load events don't bubble

    unmount = () => {
      clearTimeout(timer);
      mo.disconnect();
      document.removeEventListener('load', schedule, true);
      host.remove();
    };

    setOpen(CONFIG.autoOpen);
    rescan();
    console.log(`[Drive PDF Saver] v${VERSION} ready - ${pages.length} page image(s) found so far. Click the PDF button in the corner.`);
  }

  if (document.documentElement) {
    mountUI();
  } else {
    // Injected before the page even has a root element: wait for it (the blob hook above is already active).
    const wait = new MutationObserver(() => { if (document.documentElement) { wait.disconnect(); mountUI(); } });
    wait.observe(document, { childList: true });
  }
})();

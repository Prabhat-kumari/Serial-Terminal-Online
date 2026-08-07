/* ============================================================================
   SERIAL BACKEND ENGINE
   Real Web Serial I/O + storage/render layer built to hold and chart
   millions of samples without the tab falling over.

   Requires Chrome/Edge, served over HTTPS or http://localhost (Web Serial
   is blocked in insecure contexts and in sandboxed iframes — this file must
   run in a real top-level page, e.g. the downloaded HTML opened directly).

   Architecture, and why:

   1. WebSerialConnection
      Thin wrapper over navigator.serial. Streams raw bytes out to whatever
      parser you attach (line-based text, or the binary frame protocol) —
      it never buffers the whole session in memory itself.

   2. BinaryFrameParser
      Stateful chunk parser for a compact 12-byte frame carrying 8 digital
      + 2 analog channels. Stateful means a frame split across two USB
      reads (which WILL happen) is handled correctly instead of dropped.

   3. RingBuffer + LODChannel  <-- the part that makes "millions of points"
      actually work
      A logic analyzer running for an hour at a few hundred samples/sec is
      already millions of points per channel. Keeping every raw point in a
      JS array (or even a flat typed array) either exhausts memory or makes
      every redraw O(n). Real DAQ/monitoring tools (RRDtool, Prometheus,
      oscilloscope "roll mode") solve this with cascaded downsampling:
        level 0: raw samples, fixed-size ring buffer (e.g. 20k points)
        level 1: every 16 level-0 points collapsed to (min,max,avg) -> ring
        level 2: every 16 level-1 points collapsed again -> ring
        level 3: ...
      Memory per channel stays constant (a handful of ring buffers, not an
      ever-growing array) while the *effective* time range covered grows
      geometrically with each level. A chart asking for ~1500 pixels of
      data picks whichever level already has close to that many points
      instead of pulling millions of raw samples just to throw most away.

   4. LTTB decimation
      Even within one level, "give me ~1500 points from this range" needs
      a decimation step. Largest-Triangle-Three-Buckets picks the point in
      each bucket that best preserves the visual shape of the line (peaks
      and troughs survive, unlike naive every-Nth-point striding).

   5. I2C / SPI edge decoders
      Decode straight from the digital ring buffers using the same edge
      events already stored for the logic analyzer view — no separate
      capture path needed.

   6. Streaming CSV/text export
      Uses a JS generator so rows are produced lazily and written straight
      to disk via the File System Access API in ~256KB chunks. Millions of
      rows never exist as one giant string in memory; export doesn't block
      the UI thread for more than one chunk at a time.

   Everything is exposed under the global `SerialBackend` namespace.
============================================================================ */

(function (global) {
"use strict";

/* ============================================================
   1. WEB SERIAL CONNECTION
============================================================ */
class WebSerialConnection extends EventTarget {
  constructor() {
    super();
    this.port = null;
    this.reader = null;
    this.keepReading = false;
    this.writer = null;
    this.encoder = new TextEncoder();
  }

  static isSupported() {
    return typeof navigator !== "undefined" && "serial" in navigator;
  }

  /**
   * Must be called from a user gesture (click handler).
   * Pass an already-authorised port to skip the browser picker.
   *
   * A WritableStream allows exactly one active writer, so this takes the
   * single lock on port.writable at open time and every send goes through
   * it. (Piping a TextEncoderStream in here instead would lock the same
   * stream, and any later getWriter() would throw "Cannot create writer
   * when WritableStream is locked".) Text is encoded on the way in rather
   * than by a stream in the middle.
   */
  async connect(serialOptions = { baudRate: 115200 }, existingPort = null) {
    if (!WebSerialConnection.isSupported()) {
      throw new Error(
        "Web Serial API not available. Use Chrome or Edge, over HTTPS or " +
        "localhost, and open this page directly (not inside an embedded iframe)."
      );
    }
    this.port = existingPort || (await navigator.serial.requestPort());
    await this.port.open(serialOptions);

    this.writer = this.port.writable ? this.port.writable.getWriter() : null;

    this.keepReading = true;
    this._readLoop(); // fire and forget
    this.dispatchEvent(new Event("connect"));
  }

  async _readLoop() {
    while (this.port && this.port.readable && this.keepReading) {
      this.reader = this.port.readable.getReader();
      try {
        while (true) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value && value.length) {
            // Raw Uint8Array — caller decides text-line vs binary-frame parsing.
            this.dispatchEvent(new CustomEvent("data", { detail: value }));
          }
        }
      } catch (err) {
        this.dispatchEvent(new CustomEvent("error", { detail: err }));
      } finally {
        try { this.reader.releaseLock(); } catch (e) {}
      }
    }
  }

  /** Send a text string (terminal TX). */
  async writeText(text) {
    await this.writeBytes(this.encoder.encode(text));
  }

  /** Send raw bytes (e.g. a command in the custom binary protocol). */
  async writeBytes(uint8arr) {
    if (!this.writer) throw new Error("port is not open for writing");
    await this.writer.write(uint8arr);
  }

  async disconnect() {
    this.keepReading = false;
    try { if (this.reader) await this.reader.cancel(); } catch (e) {}
    // port.close() rejects while readable or writable is still locked, so
    // both locks have to be handed back first. releaseLock() rather than
    // close(): closing the stream would also close the underlying sink,
    // which is port.close()'s job.
    try { if (this.writer) this.writer.releaseLock(); } catch (e) {}
    this.writer = null;
    try { if (this.port) await this.port.close(); } catch (e) {}
    this.dispatchEvent(new Event("disconnect"));
  }
}

/* ============================================================
   2. TEXT LINE SPLITTER  (for "data1=10,data2=10.5" telemetry)
============================================================ */
class LineSplitter {
  constructor(onLine) {
    this.onLine = onLine;
    this.decoder = new TextDecoder();
    this.carry = "";
  }
  push(uint8chunk) {
    this.carry += this.decoder.decode(uint8chunk, { stream: true });
    let idx;
    while ((idx = this.carry.indexOf("\n")) >= 0) {
      const line = this.carry.slice(0, idx).replace(/\r$/, "");
      this.carry = this.carry.slice(idx + 1);
      if (line.length) this.onLine(line);
    }
  }
}

/** Parses "data1=10,data2=10.5,foo=3" -> {data1:10, data2:10.5, foo:3} */
function parseTelemetryLine(line) {
  const out = {};
  for (const part of line.split(",")) {
    const m = part.trim().match(/^([A-Za-z_]\w*)\s*=\s*(-?\d+(?:\.\d+)?)$/);
    if (m) out[m[1]] = parseFloat(m[2]);
  }
  return out;
}

/* ============================================================
   3. CUSTOM BINARY FRAME PROTOCOL (8 digital + 2 analog channels)
   Frame layout (12 bytes, little-endian):
     [0]     0xAA sync
     [1]     frame type (0x01 = sample)
     [2..5]  uint32 device timestamp (ms)
     [6]     digital bitmask, bit N = channel DN
     [7..8]  uint16 analog channel A0 (0-4095)
     [9..10] uint16 analog channel A1 (0-4095)
     [11]    checksum = XOR of bytes 0..10
============================================================ */
const FRAME_LEN = 12;
const FRAME_SYNC = 0xaa;

class BinaryFrameParser {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buf = new Uint8Array(0);
  }
  /** Feed raw bytes from the serial port. Handles frames split across chunks. */
  push(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);

    let i = 0;
    while (i + FRAME_LEN <= merged.length) {
      if (merged[i] !== FRAME_SYNC) { i++; continue; }
      const frame = merged.subarray(i, i + FRAME_LEN);
      let chk = 0;
      for (let k = 0; k < FRAME_LEN - 1; k++) chk ^= frame[k];
      if (chk !== frame[FRAME_LEN - 1]) { i++; continue; } // resync, drop 1 byte

      const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      this.onFrame({
        ts: dv.getUint32(2, true),
        digital: frame[6],
        a0: dv.getUint16(7, true),
        a1: dv.getUint16(9, true),
      });
      i += FRAME_LEN;
    }
    this.buf = merged.subarray(i); // keep any trailing partial frame
  }

  /** Build a frame the same way device firmware should, for reference/testing. */
  static encode({ ts, digital, a0, a1 }) {
    const buf = new Uint8Array(FRAME_LEN);
    const dv = new DataView(buf.buffer);
    buf[0] = FRAME_SYNC;
    buf[1] = 0x01;
    dv.setUint32(2, ts >>> 0, true);
    buf[6] = digital & 0xff;
    dv.setUint16(7, a0 & 0xfff, true);
    dv.setUint16(9, a1 & 0xfff, true);
    let chk = 0;
    for (let k = 0; k < FRAME_LEN - 1; k++) chk ^= buf[k];
    buf[11] = chk;
    return buf;
  }
}

/* ============================================================
   4. RING BUFFER  (fixed memory, O(1) push, binary-searchable by time)
============================================================ */
class RingBuffer {
  constructor(capacity) {
    this.capacity = capacity;
    this.t = new Float64Array(capacity);
    this.min = new Float32Array(capacity);
    this.max = new Float32Array(capacity);
    this.avg = new Float32Array(capacity);
    this.writeIndex = 0;
    this.count = 0;
  }
  push(t, mn, mx, av) {
    this.t[this.writeIndex] = t;
    this.min[this.writeIndex] = mn;
    this.max[this.writeIndex] = mx;
    this.avg[this.writeIndex] = av;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
  }
  /** Maps a logical index (0 = oldest) to its physical array slot. */
  physicalIndex(logical) {
    return (this.writeIndex - this.count + logical + 2 * this.capacity) % this.capacity;
  }
  getT(logical) { return this.t[this.physicalIndex(logical)]; }
  /** First logical index with timestamp >= target (binary search, O(log n)). */
  lowerBound(target) {
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.getT(mid) < target) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  range(tStart, tEnd) {
    if (this.count === 0) return { start: 0, end: 0 };
    return { start: this.lowerBound(tStart), end: this.lowerBound(tEnd) };
  }
}

/* ============================================================
   5. LOD CHANNEL  (cascaded ring buffers = bounded memory, unbounded history)
============================================================ */
class LODChannel {
  constructor({ levels = 4, capacityPerLevel = 20000, factor = 16 } = {}) {
    this.factor = factor;
    this.levels = [];
    for (let i = 0; i < levels; i++) this.levels.push(new RingBuffer(capacityPerLevel));
    this._buckets = [];
    for (let i = 0; i < levels - 1; i++) {
      this._buckets.push({ count: 0, sum: 0, min: Infinity, max: -Infinity, tSum: 0 });
    }
    this.totalCount = 0;
  }

  push(t, v) {
    this.levels[0].push(t, v, v, v);
    this.totalCount++;
    this._feed(0, t, v);
  }

  _feed(levelIdx, t, v) {
    if (levelIdx >= this._buckets.length) return;
    const b = this._buckets[levelIdx];
    b.count++; b.sum += v; b.tSum += t;
    if (v < b.min) b.min = v;
    if (v > b.max) b.max = v;
    if (b.count >= this.factor) {
      const avgT = b.tSum / b.count, avgV = b.sum / b.count;
      this.levels[levelIdx + 1].push(avgT, b.min, b.max, avgV);
      this._feed(levelIdx + 1, avgT, avgV);
      b.count = 0; b.sum = 0; b.min = Infinity; b.max = -Infinity; b.tSum = 0;
    }
  }

  /**
   * Returns up to ~maxPoints points covering [tStart, tEnd].
   * Picks the coarsest level that still has enough resolution, so a
   * "zoomed out" chart never has to touch raw data at all.
   * result.raw === true means min===max===avg (untouched samples);
   * false means each point is an aggregated (min,max,avg) envelope —
   * draw a shaded min/max band plus the avg line for these, oscilloscope-style.
   */
  query(tStart, tEnd, maxPoints) {
    // Walk coarse -> fine and stop at the first level that still carries at
    // least `maxPoints` samples across the range: that is the cheapest level
    // which is not under-resolved for the pixels about to be filled. Note
    // the test is ">= maxPoints", not "<= maxPoints" — a level with *fewer*
    // points than requested is too coarse, and picking it would draw a
    // smooth signal as a handful of straight segments.
    //
    // If no level is that dense (a short capture, or a deep zoom), fall
    // through to the finest level that has any data at all. Levels are
    // checked in order rather than jumping straight to level 0 because
    // level 0's ring is the shortest in wall-clock terms: for a range old
    // enough to have rolled out of it, a coarser level is all that is left.
    let best = null;
    for (let li = this.levels.length - 1; li >= 0; li--) {
      const lvl = this.levels[li];
      const { start, end } = lvl.range(tStart, tEnd);
      const n = end - start;
      if (n === 0) continue;
      best = { lvl, start, end, li };
      if (n >= maxPoints) break;
    }
    if (!best) return { t: [], min: [], max: [], avg: [], raw: true };
    return this._extract(best.lvl, best.start, best.end, maxPoints, best.li === 0);
  }

  _extract(lvl, start, end, maxPoints, isRaw) {
    const n = end - start;
    if (n <= maxPoints) {
      const t = [], mn = [], mx = [], av = [];
      for (let i = start; i < end; i++) {
        const p = lvl.physicalIndex(i);
        t.push(lvl.t[p]); mn.push(lvl.min[p]); mx.push(lvl.max[p]); av.push(lvl.avg[p]);
      }
      return { t, min: mn, max: mx, avg: av, raw: isRaw };
    }
    return lttbDecimate(lvl, start, end, maxPoints, isRaw);
  }
}

/** Largest-Triangle-Three-Buckets decimation over a RingBuffer range. */
function lttbDecimate(lvl, start, end, threshold, isRaw) {
  const n = end - start;
  const emit = (out, i) => {
    const p = lvl.physicalIndex(i);
    out.t.push(lvl.t[p]); out.min.push(lvl.min[p]); out.max.push(lvl.max[p]); out.avg.push(lvl.avg[p]);
  };
  if (threshold >= n || threshold <= 2) {
    const out = { t: [], min: [], max: [], avg: [], raw: isRaw };
    for (let i = start; i < end; i++) emit(out, i);
    return out;
  }
  const out = { t: [], min: [], max: [], avg: [], raw: isRaw };
  const bucketSize = (n - 2) / (threshold - 2);
  let a = start;
  emit(out, a);
  for (let i = 0; i < threshold - 2; i++) {
    const rangeStart = Math.floor(i * bucketSize) + start + 1;
    const rangeEnd = Math.min(Math.floor((i + 1) * bucketSize) + start + 1, end);
    const nextStart = Math.floor((i + 1) * bucketSize) + start + 1;
    const nextEnd = Math.min(Math.floor((i + 2) * bucketSize) + start + 1, end);

    let avgT = 0, avgV = 0, cnt = 0;
    for (let j = nextStart; j < nextEnd; j++) {
      const p = lvl.physicalIndex(j);
      avgT += lvl.t[p]; avgV += lvl.avg[p]; cnt++;
    }
    if (cnt === 0) {
      const p = lvl.physicalIndex(Math.min(nextStart, end - 1));
      avgT = lvl.t[p]; avgV = lvl.avg[p]; cnt = 1;
    }
    avgT /= cnt; avgV /= cnt;

    const pa = lvl.physicalIndex(a);
    let maxArea = -1, maxIdx = rangeStart;
    for (let j = rangeStart; j < rangeEnd; j++) {
      const p = lvl.physicalIndex(j);
      const area = Math.abs(
        (lvl.t[pa] - avgT) * (lvl.avg[p] - lvl.avg[pa]) -
        (lvl.t[pa] - lvl.t[p]) * (avgV - lvl.avg[pa])
      );
      if (area > maxArea) { maxArea = area; maxIdx = j; }
    }
    emit(out, maxIdx);
    a = maxIdx;
  }
  emit(out, end - 1);
  return out;
}

/* ============================================================
   6. MULTI-CHANNEL STORE  (one LODChannel per named/numbered channel)
============================================================ */
class MultiChannelStore {
  constructor(names, lodOptions) {
    this.channels = {};
    names.forEach((n) => (this.channels[n] = new LODChannel(lodOptions)));
  }
  push(name, t, v) {
    if (!this.channels[name]) this.channels[name] = new LODChannel();
    this.channels[name].push(t, v);
  }
  query(name, tStart, tEnd, maxPoints) {
    const ch = this.channels[name];
    return ch ? ch.query(tStart, tEnd, maxPoints) : { t: [], min: [], max: [], avg: [], raw: true };
  }
  totalPoints() {
    return Object.values(this.channels).reduce((s, c) => s + c.totalCount, 0);
  }
}

/* ============================================================
   7. PROTOCOL DECODERS — I2C / SPI, decoded straight from the
      digital LOD channels' edge events (no separate capture path)
============================================================ */
function extractRawEvents(lodChannel, tStart, tEnd) {
  const lvl = lodChannel.levels[0];
  const { start, end } = lvl.range(tStart, tEnd);
  const out = [];
  for (let i = start; i < end; i++) {
    const p = lvl.physicalIndex(i);
    out.push({ t: lvl.t[p], v: lvl.avg[p] });
  }
  return out;
}

/**
 * Same as extractRawEvents, but also includes the last event *before*
 * tStart. Drawing a step waveform needs it: without the preceding edge
 * you don't know what level the trace was sitting at when the visible
 * window opened, and the first pixel column would be wrong.
 */
function extractRawEventsWithLead(lodChannel, tStart, tEnd) {
  const lvl = lodChannel.levels[0];
  const { start, end } = lvl.range(tStart, tEnd);
  const from = start > 0 ? start - 1 : 0;
  const out = [];
  for (let i = from; i < end; i++) {
    const p = lvl.physicalIndex(i);
    out.push({ t: lvl.t[p], v: lvl.avg[p] });
  }
  return out;
}

/** Most recent stored value at or before time t, or null when empty. */
function lastValueAt(lodChannel, t) {
  const lvl = lodChannel.levels[0];
  if (lvl.count === 0) return null;
  const idx = Math.min(lvl.lowerBound(t), lvl.count) - 1;
  if (idx < 0) return null;
  return lvl.avg[lvl.physicalIndex(idx)];
}

function decodeI2C(sclChannel, sdaChannel, tStart, tEnd) {
  const events = extractRawEvents(sclChannel, tStart, tEnd).map((e) => ({ t: e.t, v: e.v, src: "scl" }))
    .concat(extractRawEvents(sdaChannel, tStart, tEnd).map((e) => ({ t: e.t, v: e.v, src: "sda" })))
    .sort((a, b) => a.t - b.t);

  let scl = 1, sda = 1, active = false;
  let bits = [], bitCount = 0, waitingAck = false, bytes = [], startT = 0;
  const transactions = [];

  for (const e of events) {
    if (e.src === "sda") {
      if (scl === 1) {
        if (sda === 1 && e.v === 0) { // START: SDA falls while SCL high
          active = true; bits = []; bitCount = 0; waitingAck = false; bytes = []; startT = e.t;
        } else if (sda === 0 && e.v === 1 && active) { // STOP: SDA rises while SCL high
          if (bytes.length) transactions.push({ t: startT, bytes: bytes.slice() });
          active = false;
        }
      }
      sda = e.v;
    } else {
      if (e.v === 1 && active) { // SCL rising edge: sample SDA
        if (!waitingAck) {
          bits.push(sda); bitCount++;
          if (bitCount === 8) {
            const val = bits.reduce((a, b) => (a << 1) | b, 0);
            bytes.push({ val, ack: null }); waitingAck = true; bits = [];
          }
        } else {
          bytes[bytes.length - 1].ack = sda === 0; // ACK = SDA held low
          waitingAck = false; bitCount = 0;
        }
      }
      scl = e.v;
    }
  }

  return transactions.map((tr) => {
    const first = tr.bytes[0];
    const addr = first ? first.val >> 1 : 0;
    const rw = first && (first.val & 1) ? "Read" : "Write";
    return {
      t: tr.t,
      addr: "0x" + addr.toString(16).padStart(2, "0").toUpperCase(),
      rw,
      data: tr.bytes.slice(1).map((b) => "0x" + b.val.toString(16).padStart(2, "0").toUpperCase()).join(" "),
      ack: tr.bytes.every((b) => b.ack),
      nbytes: tr.bytes.length,
    };
  });
}

function makeSampler(lodChannel, tStart, tEnd) {
  const events = extractRawEvents(lodChannel, tStart, tEnd);
  let idx = 0;
  return function (t) {
    while (idx + 1 < events.length && events[idx + 1].t <= t) idx++;
    return events.length ? events[idx].v : 0;
  };
}

/** SPI mode 0: sample MOSI/MISO on SCLK rising edge, framed by CS active-low. */
function decodeSPI(sclkChannel, mosiChannel, misoChannel, csChannel, tStart, tEnd) {
  const sclkEv = extractRawEvents(sclkChannel, tStart, tEnd);
  const csEv = extractRawEvents(csChannel, tStart, tEnd);
  const mosiSample = makeSampler(mosiChannel, tStart, tEnd);
  const misoSample = makeSampler(misoChannel, tStart, tEnd);

  let csActive = false, csIdx = 0, curStartT = tStart;
  let mosiBits = [], misoBits = [], mosiBytes = [], misoBytes = [];
  const transactions = [];

  const flush = (t) => {
    if (mosiBytes.length || misoBytes.length) {
      transactions.push({
        t: curStartT, cs: "CS0",
        mosi: mosiBytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" "),
        miso: misoBytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" "),
        nbytes: Math.max(mosiBytes.length, misoBytes.length),
      });
    }
    mosiBytes = []; misoBytes = []; mosiBits = []; misoBits = [];
  };

  for (const e of sclkEv) {
    while (csIdx < csEv.length && csEv[csIdx].t <= e.t) {
      const wasActive = csActive;
      csActive = csEv[csIdx].v === 0; // active low
      if (wasActive && !csActive) flush(e.t);
      if (!wasActive && csActive) curStartT = csEv[csIdx].t;
      csIdx++;
    }
    if (!csActive || e.v !== 1) continue; // only rising edges while selected
    mosiBits.push(mosiSample(e.t));
    misoBits.push(misoSample(e.t));
    if (mosiBits.length === 8) {
      mosiBytes.push(mosiBits.reduce((a, b) => (a << 1) | b, 0));
      misoBytes.push(misoBits.reduce((a, b) => (a << 1) | b, 0));
      mosiBits = []; misoBits = [];
    }
  }
  flush(tEnd);
  return transactions;
}

/* ============================================================
   8. STREAMING EXPORT  (generator-driven, chunked disk writes)
============================================================ */

/** Lazily yields CSV rows for a set of named LODChannels — never
 *  materializes the whole dataset as one array/string. */
function* csvRowsFromChannels(store, names) {
  yield ["timestamp_ms", ...names].join(",");
  const lvl0s = names.map((n) => store.channels[n] && store.channels[n].levels[0]);
  const maxCount = Math.max(0, ...lvl0s.map((l) => (l ? l.count : 0)));
  for (let i = 0; i < maxCount; i++) {
    let t = "";
    const row = lvl0s.map((l, ci) => {
      if (!l || i >= l.count) return "";
      const p = l.physicalIndex(i);
      if (ci === 0) t = l.t[p];
      return l.avg[p];
    });
    yield [t, ...row].join(",");
  }
}

/** Lazily yields terminal log lines. `buffer` is an array of {ts,dir,text}. */
function* textRowsFromLog(buffer, showTimestamps) {
  for (const e of buffer) {
    const prefix = showTimestamps ? `[${e.ts}] ` : "";
    yield `${prefix}${e.dir.toUpperCase()}  ${e.text.replace(/\r?\n$/, "")}`;
  }
}

/**
 * Streams a row generator to disk. Uses the File System Access API when
 * available (true streaming, no memory ceiling); falls back to a chunked
 * Blob + download link otherwise (still avoids O(n^2) string concatenation).
 */
async function streamExport(rowGenerator, filename, mimeType = "text/csv") {
  const CHUNK = 256 * 1024; // flush every ~256KB so the UI thread stays responsive

  if ("showSaveFilePicker" in window) {
    const handle = await window.showSaveFilePicker({
      suggestedName: filename,
      types: [{ description: "Data file", accept: { [mimeType]: ["." + filename.split(".").pop()] } }],
    });
    const writable = await handle.createWritable();
    let buf = "";
    for (const row of rowGenerator) {
      buf += row + "\n";
      if (buf.length > CHUNK) { await writable.write(buf); buf = ""; }
    }
    if (buf) await writable.write(buf);
    await writable.close();
    return { method: "filesystem-stream" };
  }

  const parts = [];
  let buf = "";
  for (const row of rowGenerator) {
    buf += row + "\n";
    if (buf.length > CHUNK) { parts.push(buf); buf = ""; }
  }
  if (buf) parts.push(buf);
  const blob = new Blob(parts, { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 3000);
  return { method: "blob-download" };
}

/* ============================================================
   EXPORTS
============================================================ */
global.SerialBackend = {
  WebSerialConnection,
  LineSplitter,
  parseTelemetryLine,
  BinaryFrameParser,
  RingBuffer,
  LODChannel,
  MultiChannelStore,
  extractRawEvents,
  extractRawEventsWithLead,
  lastValueAt,
  decodeI2C,
  decodeSPI,
  FRAME_LEN,
  FRAME_SYNC,
  csvRowsFromChannels,
  textRowsFromLog,
  streamExport,
};

})(typeof window !== "undefined" ? window : globalThis);

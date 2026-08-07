/* ============================================================================
   app.js — UI controller.

   Owns everything the user touches; owns no storage algorithms. Sample
   storage, decoding and streaming export all live in script.js
   (SerialBackend); defaults live in config.js.

   Data flow, one direction only:

     source (real port | simulator)
        -> bytes
        -> HybridParser        splits binary frames out of the text stream
        -> handlers            terminal ring / graph LOD / logic LOD / UART ring
        -> render loop (rAF)   redraws only the visible view, fps-capped

   Both sources emit plain bytes, so simulator mode exercises exactly the
   same parse and storage path as a physical device.
============================================================================ */

(function () {
"use strict";

const CFG = window.APP_CONFIG;
const SB  = window.SerialBackend;

/* ============================================================
   DOM HELPERS
============================================================ */
const $  = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function pad(n, w) { return String(n).padStart(w, "0"); }
function fillSelect(node, values, labels) {
  if (!node) return;
  node.innerHTML = "";
  values.forEach((v, i) => {
    const o = document.createElement("option");
    o.value = String(v);
    o.textContent = labels ? labels[i] : String(v);
    node.appendChild(o);
  });
}
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
function fmtBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  return (n / 1048576).toFixed(2) + " MB";
}
function fmtDuration(ms) {
  if (Math.abs(ms) < 1) return (ms * 1000).toFixed(0) + " µs";
  if (Math.abs(ms) < 1000) return ms.toFixed(2) + " ms";
  return (ms / 1000).toFixed(3) + " s";
}
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

let toastTimer = 0;
function toast(msg, kind) {
  const wrap = $("#toast-wrap");
  const t = el("div", "toast" + (kind ? " " + kind : ""), msg);
  wrap.appendChild(t);
  setTimeout(() => {
    t.style.opacity = "0";
    setTimeout(() => t.remove(), 260);
  }, CFG.ui.toastMs);
  // keep the stack short if something goes wrong in a loop
  while (wrap.children.length > 4) wrap.firstChild.remove();
  clearTimeout(toastTimer);
}

/* ============================================================
   PREFERENCES  (config defaults + persisted user overrides)
============================================================ */
/** Factory, not a literal, so "Reset all configuration" can rebuild the
 *  whole preference set from config.js without reloading the page. */
function defaultPrefs() {
  return {
    theme: CFG.ui.theme,
    showGrid: CFG.ui.showGrid,
    autoscroll: CFG.ui.autoscroll,
    showTimestamps: CFG.terminal.timestamp !== "none",
    tsFormat: CFG.terminal.timestamp,
    echoTx: CFG.terminal.echoTx,
    localEcho: CFG.terminal.localEcho,
    maxLines: CFG.terminal.maxLines,
    parseMode: CFG.parsing.mode,
    positional: CFG.parsing.telemetry.acceptPositional,
    lineEnding: CFG.terminal.defaultLineEnding,
    hexSend: false,
    source: "device",
    simMode: "mixed",
    serial: Object.assign({}, CFG.serial.defaults),
    graphWindow: CFG.graph.defaultWindowMs,
    graphAutoscale: CFG.graph.autoscale,
    graphNormalize: false,
    logicTimebase: CFG.logic.defaultTimebaseMs,
    analogTimebase: CFG.logic.defaultTimebaseMs,
    i2c: Object.assign({}, CFG.protocol.i2c),
    spi: Object.assign({}, CFG.protocol.spi),
    autoDecodeMs: CFG.protocol.autoDecodeMs,
    macros: CFG.terminal.macros.map((m) => Object.assign({}, m)),
  };
}

const prefs = defaultPrefs();

function loadPrefs() {
  try {
    const raw = localStorage.getItem(CFG.storage.key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    Object.keys(saved).forEach((k) => {
      if (!(k in prefs)) return;
      if (prefs[k] && typeof prefs[k] === "object" && !Array.isArray(prefs[k])) {
        Object.assign(prefs[k], saved[k]);
      } else {
        prefs[k] = saved[k];
      }
    });
  } catch (e) { /* corrupt prefs are not worth crashing over */ }
}
function savePrefs() {
  try { localStorage.setItem(CFG.storage.key, JSON.stringify(prefs)); } catch (e) {}
}

/* ------------------------------------------------------------------
   config.txt — the portable form of everything above.

   Precedence, deliberately simple so nothing silently overrides
   anything else:

     config.js defaults  <  config.txt (first run only)  <  localStorage

   localStorage is the live store: every change the user makes is written
   there immediately, which is what makes settings survive a reload.
   config.txt is the file you can read, hand-edit, copy between machines
   and check into source control. It seeds a browser that has no saved
   settings yet; after that, Load / Apply edits pull it in explicitly.
   Hand-editing without touching a file is available in the same dialog.
------------------------------------------------------------------ */
const CONFIG_FILENAME = "config.txt";

function configPayload() {
  return {
    _comment:
      "Serial Debug Assistant configuration. Plain JSON. Keep this file beside " +
      "serial_debug_assistant.html to seed a fresh browser, or load it from " +
      "Settings > Load configuration. Unknown keys are ignored.",
    app: CFG.app.name,
    version: CFG.app.version,
    savedAt: new Date().toISOString(),
    prefs: JSON.parse(JSON.stringify(prefs)),
  };
}
function configJson() { return JSON.stringify(configPayload(), null, 2); }

/** Accepts either a full payload or a bare prefs object. Throws on junk. */
function applyConfigObject(obj) {
  const incoming = obj && typeof obj === "object" && obj.prefs ? obj.prefs : obj;
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    throw new Error("that is not a configuration object");
  }
  let applied = 0, ignored = [];
  Object.keys(incoming).forEach((k) => {
    if (!(k in prefs)) { ignored.push(k); return; }
    const cur = prefs[k], val = incoming[k];
    if (Array.isArray(cur)) {
      if (Array.isArray(val)) { prefs[k] = val; applied++; }
    } else if (cur && typeof cur === "object") {
      if (val && typeof val === "object") { Object.assign(cur, val); applied++; }
    } else if (val !== undefined) {
      prefs[k] = val; applied++;
    }
  });
  if (!applied) throw new Error("no recognised settings in that file");
  return { applied, ignored };
}

/** Pushes the current prefs back out to every control and view. */
function applyPrefsToUI() {
  applyTheme(prefs.theme);
  syncToolbarFromPrefs();
  syncMenuChecks();
  buildMacroBar();
  if (term.lines.cap !== prefs.maxLines) term.lines.resize(prefs.maxLines);
  graph.view.span = prefs.graphWindow;
  logic.view.span = prefs.logicTimebase;
  logic.timingView.span = prefs.logicTimebase;
  logic.analogView.span = prefs.analogTimebase;
  renderTerminal(true);
  state.dirty = true;
}

/** First-run seed from a config.txt sitting next to the page. */
async function seedFromConfigFile() {
  let hasSaved = false;
  try { hasSaved = !!localStorage.getItem(CFG.storage.key); } catch (e) {}
  try {
    const res = await fetch(CONFIG_FILENAME, { cache: "no-store" });
    if (!res.ok) return;
    const parsed = JSON.parse(await res.text());
    state.configFileFound = true;
    if (hasSaved) return;                 // saved settings win; see note above
    applyConfigObject(parsed);
    state.configSource = CONFIG_FILENAME;
  } catch (e) {
    // Absent file, or a file:// page where fetch is blocked — both fine.
  }
}

function downloadConfigFile() {
  const blob = new Blob([configJson()], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = el("a");
  a.href = url; a.download = CONFIG_FILENAME;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
  toast("Saved " + CONFIG_FILENAME + " — put it beside the page to seed a fresh browser", "ok");
}

function importConfigText(text, label) {
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (e) { throw new Error("invalid JSON: " + e.message); }
  const { applied, ignored } = applyConfigObject(parsed);
  savePrefs();
  applyPrefsToUI();
  state.configSource = label;
  toast(`Applied ${applied} setting${applied === 1 ? "" : "s"} from ${label}` +
        (ignored.length ? ` (${ignored.length} unknown key${ignored.length === 1 ? "" : "s"} ignored)` : ""), "ok");
}

function resetAllConfig() {
  try { localStorage.removeItem(CFG.storage.key); } catch (e) {}
  Object.assign(prefs, defaultPrefs());
  savePrefs();
  applyPrefsToUI();
  state.configSource = "config.js defaults";
  toast("All configuration reset to defaults" +
        (state.configFileFound ? " — config.txt on disk was not modified" : ""), "ok");
}

function openConfigModal() {
  $("#configText").value = configJson();
  $("#configText").classList.remove("bad");
  $("#configError").textContent = "";
  $("#configSource").textContent =
    "Live settings, as they would be written to " + CONFIG_FILENAME + ". Source: " +
    (state.configSource || "saved settings in this browser") +
    ". Edit below and press Apply edits to change them in place.";
  openModal("overlayConfig");
}

/* ============================================================
   RUNTIME STATE
============================================================ */
const CH_VARS = ["--ch1", "--ch2", "--ch3", "--ch4", "--ch5", "--ch6", "--ch7", "--ch8"];

const state = {
  connected: false,
  frozen: false,          // display held; acquisition continues
  source: null,            // active DataSource
  portList: [],            // SerialPort objects we already have permission for
  portIndex: -1,
  t0: 0,                   // performance.now() at connect
  wallOffset: 0,           // Date.now() - performance.now() at connect
  deviceT0: null,          // first device timestamp seen in a binary frame
  hostT0: 0,               // host time matching deviceT0
  rxBytes: 0, txBytes: 0,
  rxRateWindow: [],
  activeL1: "terminal",
  activeL2: { terminal: "Text", graph: "Line Chart", logic: "Digital", protocol: "UART" },
  dirty: true,
  lastFrameAt: 0,
  lastDecodeAt: 0,
  logicFrozen: false,
  triggerArmed: false,
  cursors: { a: null, b: null },
  txHistory: [], txHistoryIdx: -1,
  find: { query: "", hits: [], idx: -1, active: false },
  configSource: "", configFileFound: false,
};

/* ---- terminal line ring (O(1) push, no array shifting) ---- */
class LineRing {
  constructor(capacity) { this.cap = capacity; this.buf = new Array(capacity); this.head = 0; this.count = 0; }
  push(v) {
    this.buf[(this.head + this.count) % this.cap] = v;
    if (this.count < this.cap) this.count++;
    else this.head = (this.head + 1) % this.cap;
  }
  get(i) { return this.buf[(this.head + i) % this.cap]; }
  clear() { this.head = 0; this.count = 0; this.buf = new Array(this.cap); }
  resize(cap) { const old = this.toArray(); this.cap = cap; this.clear(); old.slice(-cap).forEach((v) => this.push(v)); }
  toArray() { const out = []; for (let i = 0; i < this.count; i++) out.push(this.get(i)); return out; }
}

const term = {
  lines: new LineRing(prefs.maxLines),
  viewStart: 0,
  renderedEnd: 0,
  following: true,
  /* rolling raw byte window powering the hex dump */
  hex: new Uint8Array(CFG.terminal.hexRingBytes),
  hexDir: new Uint8Array(CFG.terminal.hexRingBytes),
  hexHead: 0, hexCount: 0, hexBase: 0,
};

function hexPush(bytes, dir) {
  const cap = term.hex.length;
  for (let i = 0; i < bytes.length; i++) {
    const slot = (term.hexHead + term.hexCount) % cap;
    term.hex[slot] = bytes[i];
    term.hexDir[slot] = dir;
    if (term.hexCount < cap) term.hexCount++;
    else { term.hexHead = (term.hexHead + 1) % cap; term.hexBase++; }
  }
}
function hexGet(i) { return term.hex[(term.hexHead + i) % term.hex.length]; }

/* ---- graph channels ---- */
const graph = {
  store: new SB.MultiChannelStore([], CFG.graph.lod),
  names: [],
  meta: {},                                   // name -> {enabled, color, last, min, max}
  view: { span: prefs.graphWindow, end: 0, follow: true },
  measure: null,                              // shift-drag measurement
  xyPinned: false,                            // user chose the XY axes by hand
};

function ensureChannel(name) {
  if (graph.meta[name]) return;
  if (graph.names.length >= CFG.parsing.telemetry.maxChannels) return;
  graph.names.push(name);
  graph.meta[name] = {
    enabled: true,
    colorVar: CH_VARS[(graph.names.length - 1) % CH_VARS.length],
    last: NaN, min: Infinity, max: -Infinity, count: 0,
  };
  graph.store.channels[name] = new SB.LODChannel(CFG.graph.lod);
  rebuildGraphSide();
  rebuildXYSelects();
}

/* ---- logic channels ---- */
const logic = {
  digital: [], analog: [],
  levels: new Array(CFG.logic.digitalChannels).fill(0),
  view: { span: prefs.logicTimebase, end: 0, follow: true },
  analogView: { span: prefs.analogTimebase, end: 0, follow: true },
  timingView: { span: prefs.logicTimebase, end: 0, follow: true },
  lastAnalog: [0, 0],
  hasData: false,
};
for (let i = 0; i < CFG.logic.digitalChannels; i++) logic.digital.push(new SB.LODChannel(CFG.logic.lod));
for (let i = 0; i < CFG.logic.analogChannels; i++) logic.analog.push(new SB.LODChannel(CFG.logic.lod));

/* ---- protocol tables ---- */
const proto = {
  uart: new LineRing(CFG.protocol.maxRows),
  i2c: [], spi: [],
  lastByteT: null,
};

/* ============================================================
   TIME FORMATTING
============================================================ */
function stamp(t) {
  if (prefs.tsFormat === "none" || !prefs.showTimestamps) return "";
  if (prefs.tsFormat === "elapsed") {
    const ms = t - state.t0;
    return (ms / 1000).toFixed(3).padStart(9, " ");
  }
  const d = new Date(state.wallOffset + t);
  return pad(d.getHours(), 2) + ":" + pad(d.getMinutes(), 2) + ":" +
         pad(d.getSeconds(), 2) + "." + pad(d.getMilliseconds(), 3);
}

/* Maps a device-reported frame timestamp onto our host timeline so that
   sub-tick timing inside a burst of frames is preserved. */
function hostTimeFor(deviceTs, arrivalT) {
  if (state.deviceT0 == null) { state.deviceT0 = deviceTs; state.hostT0 = arrivalT; }
  let t = state.hostT0 + (deviceTs - state.deviceT0);
  if (t > arrivalT + 1000 || t < arrivalT - 60000) {   // device clock rolled or drifted badly
    state.deviceT0 = deviceTs; state.hostT0 = arrivalT; t = arrivalT;
  }
  return t;
}

/* ============================================================
   INGEST PIPELINE
============================================================ */

/**
 * Splits a byte stream into binary frames and text.
 *
 * A valid frame is 0xAA + 11 bytes whose XOR checksum matches, which is
 * specific enough that false positives in ASCII traffic are negligible —
 * so text and frames can share one stream without any escaping.
 */
class HybridParser {
  constructor(onFrame, onText) {
    this.onFrame = onFrame;
    this.onText = onText;
    this.carry = new Uint8Array(0);
    this.decoder = new TextDecoder("utf-8", { fatal: false });
  }
  push(chunk, mode) {
    if (mode === "text" || mode === "raw") { this.onText(chunk); return; }

    const merged = new Uint8Array(this.carry.length + chunk.length);
    merged.set(this.carry, 0);
    merged.set(chunk, this.carry.length);

    const LEN = SB.FRAME_LEN, SYNC = SB.FRAME_SYNC;
    let textRun = [];
    let i = 0;
    const flushText = () => {
      if (textRun.length) { this.onText(Uint8Array.from(textRun)); textRun = []; }
    };

    while (i < merged.length) {
      if (merged[i] === SYNC && i + LEN <= merged.length) {
        let chk = 0;
        for (let k = 0; k < LEN - 1; k++) chk ^= merged[i + k];
        if (chk === merged[i + LEN - 1]) {
          flushText();
          const f = merged.subarray(i, i + LEN);
          const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
          this.onFrame({
            ts: dv.getUint32(2, true),
            digital: f[6],
            a0: dv.getUint16(7, true),
            a1: dv.getUint16(9, true),
          });
          i += LEN;
          continue;
        }
      }
      // Not enough bytes left to rule a frame in or out — hold them back.
      if (merged[i] === SYNC && merged.length - i < LEN) break;
      if (mode !== "binary") textRun.push(merged[i]);
      i++;
    }
    flushText();
    this.carry = merged.slice(i);
    if (this.carry.length > 4096) this.carry = this.carry.slice(-LEN); // never grow unbounded
  }
  reset() { this.carry = new Uint8Array(0); }
}

const lineSplitter = new SB.LineSplitter(onTextLine);
const parser = new HybridParser(onBinaryFrame, (bytes) => lineSplitter.push(bytes));

const pairRe = new RegExp(CFG.parsing.telemetry.pairPattern);
const sepRe = new RegExp("[" + CFG.parsing.telemetry.separators.join("") + "]");

function onBytes(bytes, dir) {
  const t = performance.now();
  if (dir === "rx") {
    state.rxBytes += bytes.length;
    state.rxRateWindow.push({ t, n: bytes.length });
  } else {
    state.txBytes += bytes.length;
  }
  hexPush(bytes, dir === "rx" ? 0 : 1);
  pushUartBytes(bytes, dir, t);
  if (dir === "rx") parser.push(bytes, prefs.parseMode);
  state.dirty = true;
}

function onTextLine(line) {
  const t = performance.now();
  pushLine("rx", line, t);
  if (prefs.parseMode === "raw") return;

  let matched = 0;
  const parts = line.split(sepRe);
  for (const part of parts) {
    const m = part.trim().match(pairRe);
    if (m) { pushSample(m[1], t, parseFloat(m[2])); matched++; }
  }
  if (matched === 0 && prefs.positional) {
    const nums = parts.map((p) => p.trim()).filter((p) => p !== "" && !isNaN(Number(p)));
    if (nums.length && nums.length === parts.length) {
      nums.forEach((v, i) => pushSample(CFG.parsing.telemetry.positionalPrefix + i, t, Number(v)));
    }
  }
}

function pushSample(name, t, value) {
  if (!isFinite(value)) return;
  ensureChannel(name);
  const meta = graph.meta[name];
  if (!meta) return;
  graph.store.push(name, t, value);
  meta.last = value; meta.count++;
  if (value < meta.min) meta.min = value;
  if (value > meta.max) meta.max = value;
}

function onBinaryFrame(f) {
  const arrival = performance.now();
  const t = hostTimeFor(f.ts, arrival);
  logic.hasData = true;

  for (let ch = 0; ch < CFG.logic.digitalChannels; ch++) {
    const lvl = (f.digital >> ch) & 1;
    if (lvl !== logic.levels[ch] || logic.digital[ch].totalCount === 0) {
      logic.digital[ch].push(t, lvl);
      if (lvl !== logic.levels[ch]) checkTrigger(ch, logic.levels[ch], lvl, t);
      logic.levels[ch] = lvl;
    }
  }
  logic.analog[0].push(t, f.a0); logic.lastAnalog[0] = f.a0;
  logic.analog[1].push(t, f.a1); logic.lastAnalog[1] = f.a1;
}

function checkTrigger(ch, from, to, t) {
  if (!state.triggerArmed) return;
  if (ch !== Number($("#trigChannel").value)) return;
  const edge = $("#trigEdge").value;
  const rising = from === 0 && to === 1;
  const falling = from === 1 && to === 0;
  if ((edge === "rising" && !rising) || (edge === "falling" && !falling)) return;
  state.triggerArmed = false;
  state.logicFrozen = true;
  logic.view.follow = false;
  logic.view.end = t + logic.view.span * 0.25;   // put the trigger point at 75%
  // No per-tab resume button any more: the global Live button goes dim while
  // this hold is in effect, and pressing it releases the capture.
  $("#logicHint").textContent = "Triggered at " + stamp(t) + " — held. Press Live to resume.";
  updateLiveButton();
  toast("Trigger fired on D" + ch + " — capture held", "ok");
}

function pushLine(dir, text, t) {
  term.lines.push({ t: t == null ? performance.now() : t, dir, text });
  if (state.find.active) recomputeFind();
}

function pushUartBytes(bytes, dir, t) {
  const limit = Math.min(bytes.length, 512);   // don't let a huge burst stall the UI
  for (let i = 0; i < limit; i++) {
    // null only for the very first byte — a genuine 0 gap means "same read
    // chunk", which is exactly what makes chunk boundaries stand out.
    const dt = proto.lastByteT == null ? null : t - proto.lastByteT;
    proto.uart.push({ t, dir, b: bytes[i], dt });
    proto.lastByteT = t;
  }
}

/* ============================================================
   DATA SOURCES
============================================================ */
class SerialSource {
  constructor() { this.conn = new SB.WebSerialConnection(); }

  async start(port) {
    const opts = {
      baudRate: Number(prefs.serial.baudRate),
      dataBits: Number(prefs.serial.dataBits),
      stopBits: Number(prefs.serial.stopBits),
      parity: prefs.serial.parity,
      flowControl: prefs.serial.flowControl,
      bufferSize: Number(prefs.serial.bufferSize) || 65536,
    };
    this.conn.addEventListener("data", (e) => onBytes(e.detail, "rx"));
    this.conn.addEventListener("error", (e) => {
      const msg = (e.detail && e.detail.message) || String(e.detail);
      toast("Serial read error: " + msg, "err");
      pushLine("sys", "read error: " + msg);
      disconnect(true);
    });

    // With no port, connect() opens the browser picker.
    await this.conn.connect(opts, port);
    return this.conn.port;
  }
  async stop() { await this.conn.disconnect(); }
  async writeBytes(u8) { await this.conn.writeBytes(u8); }
}

/** Emits bytes exactly as a device would, through the same parser. */
class SimulatorSource {
  constructor() { this.handle = null; this.phase = 0; this.devT = 0; this.startedAt = 0; this.nextBurstAt = 0; }

  start() {
    this.devT = 0;
    this.startedAt = performance.now();
    this.nextBurstAt = 0;
    this.handle = setInterval(() => this.tick(), CFG.simulator.tickMs);
  }

  /** Milliseconds of wall time since the simulator started. */
  elapsed() { return performance.now() - this.startedAt; }

  /**
   * Bit-level bursts (I2C/SPI) need far more sample points than a 40 ms
   * tick's worth of 1 ms device timestamps can carry, so a burst is emitted
   * only once its whole duration has elapsed in real time. That keeps the
   * device clock in step with the host clock — otherwise device time races
   * ahead, the drift guard resyncs mid-transaction, and the decoder sees a
   * truncated frame.
   */
  burstReady() {
    const now = this.elapsed();
    if (now < this.nextBurstAt) return false;
    this.devT = Math.max(this.devT + 1, Math.floor(now));
    return true;
  }
  stop() { clearInterval(this.handle); this.handle = null; }
  async writeBytes(u8) {
    // Loop a plausible acknowledgement back so the terminal round-trip is testable.
    if (!u8.length) return;
    const printable = Array.from(u8).every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127));
    let reply;
    if (printable) {
      const txt = new TextDecoder().decode(u8).trim();
      if (!txt) return;
      reply = txt.endsWith("?") ? "OK " + txt.slice(0, -1) + "=1" : "ACK " + txt;
    } else {
      // Binary payload — echo it as hex rather than as decoded mojibake.
      reply = "ACK " + Array.from(u8).map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
    }
    setTimeout(() => this.emit(new TextEncoder().encode(reply + "\r\n")), 25);
  }
  emit(u8) { onBytes(u8, "rx"); }

  tick() {
    const mode = prefs.simMode;
    this.phase++;
    if (mode === "telemetry" || mode === "mixed") this.emitTelemetry();
    if (mode === "binary" || mode === "mixed") this.emitFrames();
    if (mode === "i2c") this.emitI2C();
    if (mode === "spi") this.emitSPI();
  }

  emitTelemetry() {
    const now = this.phase * CFG.simulator.tickMs;
    const parts = CFG.simulator.telemetryChannels.map((c) => {
      const v = c.base + c.amp * Math.sin((2 * Math.PI * now) / c.periodMs) +
                (Math.random() * 2 - 1) * c.noise;
      const dp = Math.abs(c.amp) < 10 ? 3 : 2;
      return c.name + "=" + v.toFixed(dp);
    });
    this.emit(new TextEncoder().encode(parts.join(",") + "\r\n"));
  }

  /** Square waves of differing periods + two analog sines, as real frames. */
  emitFrames() {
    const out = [];
    const STEP = 4;                                  // ms between samples
    const n = Math.floor(CFG.simulator.tickMs / STEP);
    // Re-anchor if timer throttling has let the device clock fall behind.
    this.devT = Math.max(this.devT, Math.floor(this.elapsed()) - CFG.simulator.tickMs);
    for (let k = 0; k < n; k++) {
      this.devT += STEP;
      let mask = 0;
      for (let ch = 0; ch < 8; ch++) {
        const period = 20 * Math.pow(1.7, ch);       // 20ms .. ~1.2s
        if ((this.devT % period) < period / 2) mask |= 1 << ch;
      }
      const a0 = Math.round(2048 + 1800 * Math.sin(this.devT / 900));
      const a1 = Math.round(2048 + 900 * Math.sin(this.devT / 400 + 2.1) + (Math.random() * 100 - 50));
      out.push(SB.BinaryFrameParser.encode({ ts: this.devT, digital: mask, a0, a1 }));
    }
    this.emitFrameList(out);
  }

  emitFrameList(frames) {
    const total = frames.reduce((s, f) => s + f.length, 0);
    const buf = new Uint8Array(total);
    let o = 0;
    frames.forEach((f) => { buf.set(f, o); o += f.length; });
    this.emit(buf);
  }

  /* Generates a genuine I²C transaction (START, address+RW, ACKs, data,
     STOP) at bit level so the real decoder in script.js has something
     honest to chew on. */
  emitI2C() {
    if (!this.burstReady()) return;
    const scl = prefs.i2c.scl, sda = prefs.i2c.sda;
    const frames = [];
    let mask = (1 << scl) | (1 << sda);              // bus idle = both high
    const step = 1;                                   // device timestamps are integer ms
    const put = () => {
      this.devT += step;
      frames.push(SB.BinaryFrameParser.encode({ ts: this.devT, digital: mask, a0: 2048, a1: 2048 }));
    };
    const setBit = (b, v) => { if (v) mask |= 1 << b; else mask &= ~(1 << b); };

    put();
    setBit(sda, 0); put();                            // START: SDA low while SCL high
    setBit(scl, 0); put();

    const addr = 0x3c, rw = this.phase % 3 === 0 ? 1 : 0;
    const payload = [(addr << 1) | rw, 0x00, 0x40 + (this.phase & 0x1f), 0xa5];
    payload.forEach((byte) => {
      for (let i = 7; i >= 0; i--) {
        setBit(sda, (byte >> i) & 1); put();          // data changes while SCL low
        setBit(scl, 1); put();                        // rising edge — decoder samples here
        setBit(scl, 0); put();
      }
      setBit(sda, 0); put();                          // ACK from the slave
      setBit(scl, 1); put();
      setBit(scl, 0); put();
    });

    setBit(sda, 0); put();
    setBit(scl, 1); put();
    setBit(sda, 1); put();                            // STOP: SDA rises while SCL high
    this.nextBurstAt = this.devT + 30;                // idle gap before the next one
    this.emitFrameList(frames);
  }

  /** SPI mode 0 burst framed by an active-low chip select. */
  emitSPI() {
    if (!this.burstReady()) return;
    const { sclk, mosi, miso, cs } = prefs.spi;
    const frames = [];
    let mask = 1 << cs;                               // CS idle high
    const step = 1;
    const put = () => {
      this.devT += step;
      frames.push(SB.BinaryFrameParser.encode({ ts: this.devT, digital: mask, a0: 2048, a1: 2048 }));
    };
    const setBit = (b, v) => { if (v) mask |= 1 << b; else mask &= ~(1 << b); };

    put();
    setBit(cs, 0); put();                             // select
    const tx = [0x9f, 0x01, 0x20 + (this.phase & 0x0f)];
    const rx = [0xef, 0x40, 0x18];
    tx.forEach((byte, bi) => {
      for (let i = 7; i >= 0; i--) {
        setBit(mosi, (byte >> i) & 1);
        setBit(miso, (rx[bi] >> i) & 1);
        put();                                        // set up while clock low
        setBit(sclk, 1); put();                       // sample edge
        setBit(sclk, 0); put();
      }
    });
    setBit(cs, 1); put();                             // deselect
    this.nextBurstAt = this.devT + 30;
    this.emitFrameList(frames);
  }
}

/* ============================================================
   CONNECT / DISCONNECT
============================================================ */
async function refreshPorts(selectLast) {
  const sel = $("#selPort");
  if (!SB.WebSerialConnection.isSupported()) {
    sel.innerHTML = "<option>unsupported</option>";
    sel.disabled = true;
    return;
  }
  state.portList = await navigator.serial.getPorts();
  sel.innerHTML = "";
  if (!state.portList.length) {
    const o = document.createElement("option");
    o.textContent = "— press ＋ to add —";
    o.value = "-1";
    sel.appendChild(o);
  }
  state.portList.forEach((p, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = portLabel(p, i);
    sel.appendChild(o);
  });
  if (selectLast && state.portList.length) sel.value = String(state.portList.length - 1);
  state.portIndex = Number(sel.value);
  updateStatusBar();
}

function portLabel(port, i) {
  const info = port.getInfo ? port.getInfo() : {};
  const vendor = CFG.serial.vendorNames[info.usbVendorId];
  const id = info.usbVendorId != null
    ? " (" + (vendor || "0x" + info.usbVendorId.toString(16).padStart(4, "0")) + ")"
    : "";
  return "Port " + (i + 1) + id;
}

async function connect() {
  if (state.connected) return;
  state.t0 = performance.now();
  state.wallOffset = Date.now() - state.t0;
  state.deviceT0 = null;
  parser.reset();

  try {
    if (prefs.source === "sim") {
      state.source = new SimulatorSource();
      state.source.start();
      pushLine("sys", "simulator started — mode: " + prefs.simMode);
    } else {
      if (!SB.WebSerialConnection.isSupported()) {
        toast("Web Serial is unavailable here. Switch to Simulator mode.", "err");
        return;
      }
      const src = new SerialSource();
      const idx = Number($("#selPort").value);
      const port = idx >= 0 ? state.portList[idx] : null;
      await src.start(port);
      state.source = src;
      await refreshPorts(false);
      pushLine("sys", "connected at " + prefs.serial.baudRate + " baud");
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (/No port selected|cancelled/i.test(msg)) return;      // user dismissed the picker
    toast("Connect failed: " + msg, "err");
    pushLine("sys", "connect failed: " + msg);
    state.source = null;
    return;
  }

  state.connected = true;
  setConnectedUI(true);
  state.dirty = true;
}

async function disconnect(silent) {
  if (!state.connected) return;
  try { if (state.source) await state.source.stop(); } catch (e) {}
  state.source = null;
  state.connected = false;
  setConnectedUI(false);
  if (!silent) { toast("Disconnected"); pushLine("sys", "disconnected"); }
  state.dirty = true;
}

function setConnectedUI(on) {
  const led = $("#connLed");
  led.classList.toggle("on", on && prefs.source === "device");
  led.classList.toggle("sim", on && prefs.source === "sim");
  $("#connText").textContent = on ? (prefs.source === "sim" ? "Simulating" : "Connected") : "Disconnected";
  const b = $("#btnConnect");
  b.textContent = on ? "■ Disconnect" : "▶ Connect";
  b.classList.toggle("primary", !on);
  b.classList.toggle("danger", on);
  // Tooltips track state: a button labelled "Disconnect" explaining how to
  // connect would be worse than no tooltip at all.
  b.title = on
    ? (prefs.source === "sim"
        ? "Stop the simulator. Captured data is kept — use Clear All to discard it. (Ctrl+Enter)"
        : "Close the port and stop reading. Captured data is kept. (Ctrl+Enter)")
    : (prefs.source === "sim"
        ? "Start the simulator and begin generating data (Ctrl+Enter)"
        : "Open the selected port and start reading (Ctrl+Enter)");
  $("#connChip").title = on
    ? (prefs.source === "sim" ? "Simulator is running — this is generated data, not a real device"
                              : "Port is open and being read")
    : "Nothing is open. Pick a source and press Connect.";
  $("#brandDot").classList.toggle("live", on);
  updateLiveButton();
  $("#sbMode").textContent = on ? (prefs.source === "sim" ? "SIMULATION" : "LIVE") : "IDLE";
  ["selBaud", "selPort", "btnRequestPort", "btnPortSettings"].forEach((id) => {
    const n = document.getElementById(id);
    if (n) n.disabled = on;
  });
  $$("#sourceSeg button").forEach((n) => (n.disabled = on));
}

/* ============================================================
   TRANSMIT
============================================================ */
function parseHexInput(s) {
  const tokens = s.trim().split(/[\s,]+/).filter(Boolean);
  const out = new Uint8Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const v = parseInt(tokens[i].replace(/^0x/i, ""), 16);
    if (isNaN(v) || v < 0 || v > 255) return null;
    out[i] = v;
  }
  return out;
}

/**
 * Transmits one payload. `hex` is passed in rather than read from prefs so a
 * quick-send button can fire a hex payload without flipping the HEX checkbox
 * the user composes with — otherwise one macro click leaves plain text being
 * parsed as hex from then on, and it persists.
 * Returns true only if the bytes actually went out.
 */
async function sendPayload(raw, hex, inputEl) {
  if (!raw) return false;
  if (!state.connected) { toast("Not connected", "warn"); return false; }

  let bytes, display;
  if (hex) {
    bytes = parseHexInput(raw);
    if (!bytes) {
      if (inputEl) inputEl.classList.add("bad");
      toast("Invalid hex — use e.g. 01 A5 FF", "err");
      return false;
    }
    display = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
  } else {
    bytes = new TextEncoder().encode(raw + prefs.lineEnding);
    display = raw;
  }
  if (inputEl) inputEl.classList.remove("bad");

  try {
    await state.source.writeBytes(bytes);
  } catch (err) {
    toast("Write failed: " + (err.message || err), "err");
    return false;
  }
  state.txBytes += bytes.length;
  hexPush(bytes, 1);
  pushUartBytes(bytes, "tx", performance.now());
  if (prefs.echoTx) pushLine("tx", display);
  state.dirty = true;
  return true;
}

async function sendTx() {
  const input = $("#txInput");
  const raw = input.value;
  if (!(await sendPayload(raw, prefs.hexSend, input))) return;

  state.txHistory.push(raw);
  if (state.txHistory.length > CFG.terminal.historySize) state.txHistory.shift();
  state.txHistoryIdx = state.txHistory.length;
  input.value = "";
}

/* ============================================================
   TERMINAL RENDERING
============================================================ */
function termModeIsHex() { return state.activeL2.terminal === "Hex"; }

function renderTerminal(force) {
  const scroll = $("#termScroll");
  $("#termEmpty").classList.toggle("hidden", term.lines.count > 0 || term.hexCount > 0);

  if (termModeIsHex()) { renderHexDump(scroll); renderTermSide(); return; }
  if (scroll.dataset.mode !== "lines" || force) {
    scroll.dataset.mode = "lines";
    scroll.innerHTML = "";
    term.renderedEnd = term.viewStart;
  }

  const maxDom = CFG.terminal.maxDomLines;
  if (term.following) term.viewStart = Math.max(0, term.lines.count - maxDom);

  // A jump backwards (find, clear, mode change) needs a full rebuild.
  if (term.renderedEnd < term.viewStart || term.renderedEnd > term.lines.count) {
    scroll.innerHTML = "";
    term.renderedEnd = term.viewStart;
  }

  const end = Math.min(term.lines.count, term.viewStart + maxDom);
  const frag = document.createDocumentFragment();
  for (let i = term.renderedEnd; i < end; i++) frag.appendChild(lineNode(term.lines.get(i), i));
  if (frag.childNodes.length) scroll.appendChild(frag);
  term.renderedEnd = end;

  while (scroll.childElementCount > maxDom) scroll.firstElementChild.remove();

  if (term.following && prefs.autoscroll) scroll.scrollTop = scroll.scrollHeight;
  renderTermSide();
}

function lineNode(e, index) {
  const row = el("div", "term-line " + e.dir);
  row.dataset.i = String(index);
  const ts = stamp(e.t);
  if (ts) row.appendChild(el("span", "ts", ts));
  row.appendChild(el("span", "dir", e.dir === "rx" ? "RX" : e.dir === "tx" ? "TX" : "··"));

  const payload = el("span", "payload");
  const text = decodeForView(e.text);
  if (state.find.query && state.find.hits.includes(index)) {
    payload.innerHTML = highlight(text, state.find.query, $("#findCase").checked);
    row.classList.toggle("hit", state.find.hits[state.find.idx] === index);
  } else {
    payload.textContent = text;
  }
  row.appendChild(payload);
  return row;
}

function decodeForView(text) {
  if (state.activeL2.terminal !== "ASCII") return text;
  // ASCII view makes control characters visible instead of silently eating them.
  return text.replace(/[\x00-\x1f\x7f]/g, (c) => {
    const code = c.charCodeAt(0);
    const names = { 0: "<NUL>", 7: "<BEL>", 8: "<BS>", 9: "<TAB>", 10: "<LF>", 13: "<CR>", 27: "<ESC>" };
    return names[code] || "<" + code.toString(16).padStart(2, "0").toUpperCase() + ">";
  });
}

function highlight(text, query, caseSensitive) {
  const safe = escapeHtml(text);
  let re;
  try {
    re = regexFromQuery(query, caseSensitive, true);
  } catch (e) { return safe; }
  return safe.replace(re, (m) => "<mark>" + m + "</mark>");
}

function regexFromQuery(query, caseSensitive, global) {
  const flags = (caseSensitive ? "" : "i") + (global ? "g" : "");
  const m = query.match(/^\/(.*)\/([a-z]*)$/);
  if (m) return new RegExp(m[1], flags + (m[2].includes("m") ? "m" : ""));
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
}

function renderHexDump(scroll) {
  const per = CFG.terminal.hexBytesPerRow;
  const rows = Math.min(400, Math.ceil(term.hexCount / per));
  const startByte = Math.max(0, term.hexCount - rows * per);
  const out = [];
  for (let r = 0; r < rows; r++) {
    const base = startByte + r * per;
    if (base >= term.hexCount) break;
    const n = Math.min(per, term.hexCount - base);
    let hex = "", ascii = "";
    for (let i = 0; i < per; i++) {
      if (i < n) {
        const b = hexGet(base + i);
        hex += b.toString(16).padStart(2, "0") + " ";
        ascii += b >= 32 && b < 127 ? String.fromCharCode(b) : ".";
      } else { hex += "   "; ascii += " "; }
      if (i === per / 2 - 1) hex += " ";
    }
    const off = (term.hexBase + base).toString(16).padStart(8, "0");
    out.push(`<span class="off">${off}</span>  ${escapeHtml(hex)} |${escapeHtml(ascii)}|`);
  }
  if (scroll.dataset.mode !== "hex") { scroll.dataset.mode = "hex"; scroll.innerHTML = ""; }
  scroll.innerHTML = '<div class="hexdump">' + out.join("\n") + "</div>";
  if (term.following && prefs.autoscroll) scroll.scrollTop = scroll.scrollHeight;
}

function renderTermSide() {
  const side = $("#termSide");
  const rate = currentRxRate();
  const fill = Math.round((term.lines.count / prefs.maxLines) * 100);
  side.innerHTML = `
    <div class="stat-card"><div class="stat-label">Bytes received</div>
      <div class="stat-value">${fmtBytes(state.rxBytes)}</div>
      <div class="stat-label" style="margin:6px 0 0">${rate.toFixed(0)} B/s</div></div>
    <div class="stat-card"><div class="stat-label">Bytes sent</div>
      <div class="stat-value">${fmtBytes(state.txBytes)}</div></div>
    <div class="stat-card"><div class="stat-label">Lines buffered</div>
      <div class="stat-value small">${term.lines.count.toLocaleString()} / ${prefs.maxLines.toLocaleString()}</div>
      <div class="meter"><i style="width:${Math.min(100, fill)}%"></i></div></div>
    <div class="stat-card"><div class="stat-label">Telemetry channels</div>
      <div class="stat-value small">${graph.names.length}</div></div>
    <div class="stat-card"><div class="stat-label">Stored samples</div>
      <div class="stat-value small">${totalSamples().toLocaleString()}</div></div>`;
}

function currentRxRate() {
  const now = performance.now();
  while (state.rxRateWindow.length && state.rxRateWindow[0].t < now - 1000) state.rxRateWindow.shift();
  return state.rxRateWindow.reduce((s, e) => s + e.n, 0);
}
function totalSamples() {
  let n = graph.store.totalPoints();
  logic.digital.forEach((c) => (n += c.totalCount));
  logic.analog.forEach((c) => (n += c.totalCount));
  return n;
}

/* ---- find ---- */
function recomputeFind() {
  const q = state.find.query;
  state.find.hits = [];
  if (!q) { $("#findCount").textContent = "—"; return; }
  let re;
  try { re = regexFromQuery(q, $("#findCase").checked, false); }
  catch (e) { $("#findCount").textContent = "bad regex"; return; }
  for (let i = 0; i < term.lines.count; i++) {
    if (re.test(term.lines.get(i).text)) state.find.hits.push(i);
  }
  if (state.find.idx >= state.find.hits.length) state.find.idx = state.find.hits.length - 1;
  $("#findCount").textContent = state.find.hits.length
    ? (state.find.idx + 1) + " / " + state.find.hits.length
    : "no match";
}

function gotoHit(delta) {
  if (!state.find.hits.length) return;
  state.find.idx = (state.find.idx + delta + state.find.hits.length) % state.find.hits.length;
  const target = state.find.hits[state.find.idx];
  term.following = false;
  term.viewStart = Math.max(0, target - Math.floor(CFG.terminal.maxDomLines / 2));
  renderTerminal(true);
  const node = $(`.term-line[data-i="${target}"]`, $("#termScroll"));
  if (node) node.scrollIntoView({ block: "center" });
  $("#findCount").textContent = (state.find.idx + 1) + " / " + state.find.hits.length;
  $("#scrollPill").classList.remove("hidden");
}

/* ============================================================
   CANVAS PLUMBING
============================================================ */
function fitCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  return { ctx, w: rect.width, h: rect.height };
}

const PAD = { l: 54, r: 12, t: 10, b: 22 };

function viewRange(v) {
  const end = v.follow ? performance.now() : v.end;
  return { t0: end - v.span, t1: end };
}

function drawGrid(ctx, x0, y0, x1, y1, rows, cols) {
  if (!prefs.showGrid) return;
  ctx.save();
  ctx.strokeStyle = cssVar("--grid");
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i <= rows; i++) { const y = y0 + ((y1 - y0) * i) / rows; ctx.moveTo(x0, y); ctx.lineTo(x1, y); }
  for (let i = 0; i <= cols; i++) { const x = x0 + ((x1 - x0) * i) / cols; ctx.moveTo(x, y0); ctx.lineTo(x, y1); }
  ctx.stroke();
  ctx.restore();
}

function drawTimeAxis(ctx, x0, x1, y, t0, t1, view) {
  ctx.save();
  ctx.fillStyle = cssVar("--text-dim");
  ctx.font = "10px 'IBM Plex Mono', monospace";
  ctx.textAlign = "center";
  const steps = 6;
  const live = !view || view.follow;
  for (let i = 0; i <= steps; i++) {
    const x = x0 + ((x1 - x0) * i) / steps;
    const t = t0 + ((t1 - t0) * i) / steps;
    const rel = (t - t1) / 1000;
    // The right edge is "now" only while the view is actually following.
    ctx.fillText(rel === 0 ? (live ? "now" : stamp(t1)) : rel.toFixed(2) + "s", x, y + 14);
  }
  if (!live) {
    ctx.fillStyle = cssVar("--warn");
    ctx.textAlign = "left";
    ctx.fillText("⏸ frozen view", x0 + 4, y + 14);
  }
  ctx.restore();
}

function drawYAxis(ctx, x, y0, y1, min, max, unit) {
  ctx.save();
  ctx.fillStyle = cssVar("--text-dim");
  ctx.font = "10px 'IBM Plex Mono', monospace";
  ctx.textAlign = "right";
  const steps = 5;
  for (let i = 0; i <= steps; i++) {
    const y = y1 - ((y1 - y0) * i) / steps;
    const v = min + ((max - min) * i) / steps;
    const label = Math.abs(v) >= 1000 || (Math.abs(v) < 0.01 && v !== 0) ? v.toExponential(1) : v.toFixed(2);
    ctx.fillText(label + (unit || ""), x - 6, y + 3);
  }
  ctx.restore();
}

function emptyMessage(ctx, w, h, msg) {
  ctx.save();
  ctx.fillStyle = cssVar("--text-dim");
  ctx.font = "12px 'IBM Plex Sans', sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(msg, w / 2, h / 2);
  ctx.restore();
}

/** Wheel-zoom / drag-pan / shift-drag-measure on a time-domain canvas. */
function attachTimeInteraction(canvas, view, opts) {
  opts = opts || {};
  let dragging = false, dragX = 0, dragEnd = 0;

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left - PAD.l) / (rect.width - PAD.l - PAD.r)));
    const { t1 } = viewRange(view);
    const factor = e.deltaY > 0 ? 1.25 : 0.8;
    const newSpan = Math.min(600000, Math.max(2, view.span * factor));
    const anchor = t1 - view.span * (1 - frac);
    view.end = anchor + newSpan * (1 - frac);
    view.span = newSpan;
    view.follow = false;
    state.dirty = true;
  }, { passive: false });

  canvas.addEventListener("pointerdown", (e) => {
    const rect = canvas.getBoundingClientRect();
    if (e.shiftKey && opts.measurable) {
      graph.measure = { x0: e.clientX - rect.left, x1: e.clientX - rect.left };
      dragging = "measure";
    } else {
      dragging = "pan";
      dragX = e.clientX;
      dragEnd = viewRange(view).t1;
      view.follow = false;
    }
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener("pointermove", (e) => {
    const rect = canvas.getBoundingClientRect();
    if (dragging === "pan") {
      const plotW = rect.width - PAD.l - PAD.r;
      view.end = dragEnd - ((e.clientX - dragX) / plotW) * view.span;
      state.dirty = true;
    } else if (dragging === "measure") {
      graph.measure.x1 = e.clientX - rect.left;
      state.dirty = true;
    } else if (opts.onHover) {
      opts.onHover(e.clientX - rect.left, e.clientY - rect.top, rect);
    }
  });

  const endDrag = () => {
    if (dragging === "measure") setTimeout(() => (graph.measure = null), 2500);
    dragging = false;
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("pointerleave", () => { if (opts.onLeave) opts.onLeave(); });
  canvas.addEventListener("dblclick", () => { view.follow = true; state.dirty = true; });
}

/* ============================================================
   GRAPH RENDERING
============================================================ */
function renderGraph() {
  const fit = fitCanvas($("#graphCanvas"));
  if (!fit) return;
  const { ctx, w, h } = fit;
  const x0 = PAD.l, x1 = w - PAD.r, y0 = PAD.t, y1 = h - PAD.b;

  if (!graph.names.length) {
    emptyMessage(ctx, w, h, "No telemetry channels yet — send lines like  temp=25.4,rpm=1200");
    return;
  }
  const { t0, t1 } = viewRange(graph.view);
  drawGrid(ctx, x0, y0, x1, y1, 5, 6);

  const normalize = prefs.graphNormalize;
  const series = [];
  let min = Infinity, max = -Infinity;
  graph.names.forEach((name) => {
    if (!graph.meta[name].enabled) return;
    const d = graph.store.query(name, t0, t1, CFG.graph.maxPointsPerSeries);
    if (!d.t.length) return;
    // Per-channel extent, needed for normalised mode and for the legend.
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < d.t.length; i++) {
      if (d.min[i] < lo) lo = d.min[i];
      if (d.max[i] > hi) hi = d.max[i];
    }
    if (lo === hi) { lo -= 0.5; hi += 0.5; }
    series.push({ name, d, lo, hi });
    if (lo < min) min = lo;
    if (hi > max) max = hi;
  });

  if (!series.length) {
    drawTimeAxis(ctx, x0, x1, y1, t0, t1, graph.view);
    emptyMessage(ctx, w, h, "No samples in this time window");
    return;
  }
  if (normalize) { min = 0; max = 1; }
  else {
    if (!prefs.graphAutoscale && graph.fixed) { min = graph.fixed.min; max = graph.fixed.max; }
    if (min === max) { min -= 1; max += 1; }
    const padY = (max - min) * (CFG.graph.autoscalePaddingPct / 100);
    min -= padY; max += padY;
    if (prefs.graphAutoscale) graph.fixed = { min, max };
  }

  const X = (t) => x0 + ((t - t0) / (t1 - t0)) * (x1 - x0);
  const Y = (v) => y1 - ((v - min) / (max - min)) * (y1 - y0);

  series.forEach(({ name, d, lo, hi }) => {
    const color = cssVar(graph.meta[name].colorVar);
    // In normalised mode every channel is mapped onto 0..1 by its own
    // visible extent, so shapes stay comparable regardless of magnitude.
    const N = normalize ? (v) => 0.05 + 0.9 * ((v - lo) / (hi - lo)) : (v) => v;
    // Aggregated levels carry a min/max envelope; shade it so spikes that
    // fall between plotted points are still visible.
    if (!d.raw) {
      ctx.save();
      ctx.globalAlpha = CFG.graph.bandOpacity;
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let i = 0; i < d.t.length; i++) ctx.lineTo(X(d.t[i]), Y(N(d.max[i])));
      for (let i = d.t.length - 1; i >= 0; i--) ctx.lineTo(X(d.t[i]), Y(N(d.min[i])));
      ctx.closePath(); ctx.fill();
      ctx.restore();
    }
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = CFG.graph.lineWidth;
    ctx.lineJoin = "round";
    for (let i = 0; i < d.t.length; i++) {
      const px = X(d.t[i]), py = Y(N(d.avg[i]));
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
  });

  if (normalize) {
    ctx.save();
    ctx.fillStyle = cssVar("--text-dim");
    ctx.font = "10px 'IBM Plex Mono', monospace";
    ctx.textAlign = "right";
    series.forEach(({ name, lo, hi }, i) => {
      ctx.fillStyle = cssVar(graph.meta[name].colorVar);
      ctx.fillText(`${name} ${lo.toFixed(1)}…${hi.toFixed(1)}`, x1 - 6, y0 + 12 + i * 12);
    });
    ctx.restore();
  } else {
    drawYAxis(ctx, x0, y0, y1, min, max);
  }
  drawTimeAxis(ctx, x0, x1, y1, t0, t1, graph.view);

  if (graph.measure) {
    const { x0: mx0, x1: mx1 } = graph.measure;
    const plotW = x1 - x0;
    const tA = t0 + ((mx0 - x0) / plotW) * (t1 - t0);
    const tB = t0 + ((mx1 - x0) / plotW) * (t1 - t0);
    ctx.save();
    ctx.fillStyle = cssVar("--accent-soft");
    ctx.fillRect(Math.min(mx0, mx1), y0, Math.abs(mx1 - mx0), y1 - y0);
    ctx.strokeStyle = cssVar("--accent");
    ctx.setLineDash([4, 3]);
    [mx0, mx1].forEach((x) => { ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke(); });
    ctx.setLineDash([]);
    ctx.fillStyle = cssVar("--accent");
    ctx.font = "11px 'IBM Plex Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText("Δt " + fmtDuration(Math.abs(tB - tA)), (mx0 + mx1) / 2, y0 + 14);
    ctx.restore();
  }

  updateGraphLegendValues();
}

function renderStacked() {
  const fit = fitCanvas($("#stackCanvas"));
  if (!fit) return;
  const { ctx, w, h } = fit;
  const active = graph.names.filter((n) => graph.meta[n].enabled);
  if (!active.length) { emptyMessage(ctx, w, h, "No channels enabled"); return; }

  const { t0, t1 } = viewRange(graph.view);
  const rowH = (h - PAD.t - PAD.b) / active.length;
  const x0 = PAD.l, x1 = w - PAD.r;

  active.forEach((name, idx) => {
    const yTop = PAD.t + idx * rowH, yBot = yTop + rowH - 4;
    drawGrid(ctx, x0, yTop, x1, yBot, 2, 6);
    const d = graph.store.query(name, t0, t1, CFG.graph.maxPointsPerSeries);
    const color = cssVar(graph.meta[name].colorVar);
    ctx.save();
    ctx.fillStyle = color;
    ctx.font = "11px 'IBM Plex Mono', monospace";
    ctx.textAlign = "left";
    ctx.fillText(name, x0 + 6, yTop + 12);
    ctx.restore();
    if (!d.t.length) return;

    let min = Infinity, max = -Infinity;
    for (let i = 0; i < d.t.length; i++) { if (d.min[i] < min) min = d.min[i]; if (d.max[i] > max) max = d.max[i]; }
    if (min === max) { min -= 1; max += 1; }
    const p = (max - min) * 0.15; min -= p; max += p;

    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    for (let i = 0; i < d.t.length; i++) {
      const px = x0 + ((d.t[i] - t0) / (t1 - t0)) * (x1 - x0);
      const py = yBot - ((d.avg[i] - min) / (max - min)) * (yBot - yTop);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();

    ctx.save();
    ctx.fillStyle = cssVar("--text-dim");
    ctx.font = "9.5px 'IBM Plex Mono', monospace";
    ctx.textAlign = "right";
    ctx.fillText(max.toFixed(1), x0 - 6, yTop + 9);
    ctx.fillText(min.toFixed(1), x0 - 6, yBot);
    ctx.restore();
  });
  drawTimeAxis(ctx, x0, x1, h - PAD.b, t0, t1, graph.view);
}

function renderXY() {
  const fit = fitCanvas($("#xyCanvas"));
  if (!fit) return;
  const { ctx, w, h } = fit;
  const xn = $("#xyX").value, yn = $("#xyY").value;
  if (!xn || !yn || !graph.meta[xn] || !graph.meta[yn]) {
    emptyMessage(ctx, w, h, "Pick an X and a Y channel"); return;
  }
  const { t0, t1 } = viewRange(graph.view);
  const dx = graph.store.query(xn, t0, t1, 2000);
  const dy = graph.store.query(yn, t0, t1, 2000);
  const n = Math.min(dx.t.length, dy.t.length);
  if (n < 2) { emptyMessage(ctx, w, h, "Not enough samples in this window"); return; }

  const x0 = PAD.l, x1 = w - PAD.r, y0 = PAD.t, y1 = h - PAD.b;
  drawGrid(ctx, x0, y0, x1, y1, 6, 6);

  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (let i = 0; i < n; i++) {
    xmin = Math.min(xmin, dx.avg[i]); xmax = Math.max(xmax, dx.avg[i]);
    ymin = Math.min(ymin, dy.avg[i]); ymax = Math.max(ymax, dy.avg[i]);
  }
  if (xmin === xmax) { xmin -= 1; xmax += 1; }
  if (ymin === ymax) { ymin -= 1; ymax += 1; }

  const X = (v) => x0 + ((v - xmin) / (xmax - xmin)) * (x1 - x0);
  const Y = (v) => y1 - ((v - ymin) / (ymax - ymin)) * (y1 - y0);

  ctx.beginPath();
  ctx.strokeStyle = cssVar(graph.meta[xn].colorVar);
  ctx.lineWidth = 1.3;
  ctx.globalAlpha = 0.85;
  for (let i = 0; i < n; i++) {
    const px = X(dx.avg[i]), py = Y(dy.avg[i]);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = cssVar(graph.meta[yn].colorVar);
  ctx.beginPath();
  ctx.arc(X(dx.avg[n - 1]), Y(dy.avg[n - 1]), 4, 0, Math.PI * 2);
  ctx.fill();

  drawYAxis(ctx, x0, y0, y1, ymin, ymax);
  ctx.save();
  ctx.fillStyle = cssVar("--text-dim");
  ctx.font = "10px 'IBM Plex Mono', monospace";
  ctx.textAlign = "center";
  ctx.fillText(xn + " →", (x0 + x1) / 2, h - 4);
  ctx.restore();
}

function rebuildGraphSide() {
  ["graphSide", "stackSide"].forEach((id) => {
    const side = document.getElementById(id);
    if (!side) return;
    let html = '<div class="side-title">Channels</div>';
    if (!graph.names.length) html += '<div class="hint">Discovered automatically from incoming <code>name=value</code> data.</div>';
    graph.names.forEach((name) => {
      const m = graph.meta[name];
      html += `<div class="legend-row ${m.enabled ? "" : "off"}" data-ch="${escapeHtml(name)}">
        <span class="legend-swatch" style="background:var(${m.colorVar})"></span>
        <span class="legend-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
        <span class="legend-val" data-val="${escapeHtml(name)}">—</span></div>`;
    });
    html += `<div class="side-title">Statistics</div><div id="${id}Stats"></div>`;
    side.innerHTML = html;
    $$(".legend-row", side).forEach((row) => {
      row.addEventListener("click", () => {
        const ch = row.dataset.ch;
        graph.meta[ch].enabled = !graph.meta[ch].enabled;
        row.classList.toggle("off", !graph.meta[ch].enabled);
        state.dirty = true;
      });
    });
  });
}

function updateGraphLegendValues() {
  graph.names.forEach((name) => {
    const m = graph.meta[name];
    const text = isFinite(m.last) ? m.last.toFixed(2) : "—";
    $$(`[data-val="${CSS.escape(name)}"]`).forEach((n) => (n.textContent = text));
  });
  const stats = $("#graphSideStats");
  if (!stats) return;
  const enabled = graph.names.filter((n) => graph.meta[n].enabled);
  stats.innerHTML = enabled.slice(0, 6).map((n) => {
    const m = graph.meta[n];
    return `<div class="side-row"><span>${escapeHtml(n)}</span>
      <span class="mono">${isFinite(m.min) ? m.min.toFixed(1) : "—"} … ${isFinite(m.max) ? m.max.toFixed(1) : "—"}</span></div>`;
  }).join("");
}

function rebuildXYSelects() {
  const x = $("#xyX"), y = $("#xyY");
  if (!x || !y) return;
  const keepX = x.value, keepY = y.value;
  fillSelect(x, graph.names);
  fillSelect(y, graph.names);
  // Until the user picks explicitly, keep the axes on two *different*
  // channels — plotting a channel against itself is just a diagonal line.
  if (graph.xyPinned) {
    x.value = graph.names.includes(keepX) ? keepX : graph.names[0] || "";
    y.value = graph.names.includes(keepY) ? keepY : graph.names[0] || "";
  } else {
    x.value = graph.names[0] || "";
    y.value = graph.names[1] || graph.names[0] || "";
  }
}

/* ============================================================
   LOGIC ANALYZER RENDERING
============================================================ */
function renderLogicDigital() {
  renderLedStrip();
  const fit = fitCanvas($("#logicCanvas"));
  if (!fit) return;
  const { ctx, w, h } = fit;
  if (!logic.hasData) {
    emptyMessage(ctx, w, h, "No digital samples — send 12-byte binary frames, or use Simulator ▸ Binary frames");
    return;
  }
  const { t0, t1 } = viewRange(logic.view);
  const x0 = PAD.l, x1 = w - PAD.r, y0 = PAD.t, y1 = h - PAD.b;
  const n = CFG.logic.digitalChannels;
  const rowH = (y1 - y0) / n;
  drawGrid(ctx, x0, y0, x1, y1, n, 10);

  for (let ch = 0; ch < n; ch++) {
    drawDigitalTrace(ctx, logic.digital[ch], ch, x0, x1, y0 + ch * rowH, rowH, t0, t1);
  }
  drawTimeAxis(ctx, x0, x1, y1, t0, t1, logic.view);
}

function drawDigitalTrace(ctx, chan, idx, x0, x1, yTop, rowH, t0, t1) {
  const color = cssVar(CH_VARS[idx % CH_VARS.length]);
  const amp = rowH * 0.55, base = yTop + rowH * 0.8;
  const X = (t) => x0 + ((t - t0) / (t1 - t0)) * (x1 - x0);

  const events = SB.extractRawEventsWithLead(chan, t0, t1);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  let level = events.length ? events[0].v : 0;
  ctx.moveTo(x0, base - level * amp);
  for (const e of events) {
    const x = Math.max(x0, Math.min(x1, X(e.t)));
    ctx.lineTo(x, base - level * amp);   // hold
    ctx.lineTo(x, base - e.v * amp);     // transition
    level = e.v;
  }
  ctx.lineTo(x1, base - level * amp);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.fillStyle = cssVar("--text-dim");
  ctx.font = "10.5px 'IBM Plex Mono', monospace";
  ctx.textAlign = "right";
  ctx.fillText(CFG.logic.channelNames[idx] || "D" + idx, x0 - 6, yTop + rowH * 0.5);
  ctx.restore();
}

function renderLedStrip() {
  const strip = $("#ledStrip");
  const parts = [];
  for (let i = 0; i < CFG.logic.digitalChannels; i++) {
    const on = logic.levels[i];
    const c = cssVar(CH_VARS[i % CH_VARS.length]);
    parts.push(`<div class="chled"><span class="dot ${on ? "hi" : ""}"
      style="${on ? `background:${c};color:${c};border-color:${c};` : ""}"></span>
      <span class="lbl">${CFG.logic.channelNames[i] || "D" + i}</span></div>`);
  }
  for (let i = 0; i < CFG.logic.analogChannels; i++) {
    const v = logic.lastAnalog[i];
    parts.push(`<div class="chled" style="margin-left:${i === 0 ? 12 : 0}px">
      <span class="dot hi" style="background:var(${CH_VARS[i]});color:var(${CH_VARS[i]})"></span>
      <span class="lbl">${CFG.logic.analogNames[i]} ${v}</span></div>`);
  }
  strip.innerHTML = parts.join("");
}

function renderAnalog() {
  const fit = fitCanvas($("#analogCanvas"));
  if (!fit) return;
  const { ctx, w, h } = fit;
  const volts = $("#analogVolts").checked;
  if (!logic.analog.some((c) => c.totalCount > 0)) {
    emptyMessage(ctx, w, h, "No analog samples yet");
    return;
  }
  const { t0, t1 } = viewRange(logic.analogView);
  const x0 = PAD.l, x1 = w - PAD.r, y0 = PAD.t, y1 = h - PAD.b;
  drawGrid(ctx, x0, y0, x1, y1, 5, 8);

  const scale = volts ? 3.3 / CFG.logic.analogFullScale : 1;
  const max = volts ? 3.3 : CFG.logic.analogFullScale;

  logic.analog.forEach((chan, i) => {
    const d = chan.query(t0, t1, CFG.graph.maxPointsPerSeries);
    if (!d.t.length) return;
    ctx.beginPath();
    ctx.strokeStyle = cssVar(CH_VARS[i]);
    ctx.lineWidth = 1.5;
    for (let k = 0; k < d.t.length; k++) {
      const px = x0 + ((d.t[k] - t0) / (t1 - t0)) * (x1 - x0);
      const py = y1 - ((d.avg[k] * scale) / max) * (y1 - y0);
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
  });

  drawYAxis(ctx, x0, y0, y1, 0, max, volts ? " V" : "");
  drawTimeAxis(ctx, x0, x1, y1, t0, t1, logic.analogView);
  $("#analogLegend").innerHTML = CFG.logic.analogNames.map((n, i) =>
    `<span style="color:var(${CH_VARS[i]})">${n} = ${logic.lastAnalog[i]}${volts ? " (" + (logic.lastAnalog[i] * scale).toFixed(2) + " V)" : ""}</span>`
  ).join(" &nbsp; ");
}

function renderTiming() {
  const fit = fitCanvas($("#timingCanvas"));
  if (!fit) return;
  const { ctx, w, h } = fit;
  if (!logic.hasData) { emptyMessage(ctx, w, h, "No digital samples to measure"); return; }

  const { t0, t1 } = viewRange(logic.timingView);
  const x0 = PAD.l, x1 = w - PAD.r, y0 = PAD.t, y1 = h - PAD.b;
  const n = CFG.logic.digitalChannels;
  const rowH = (y1 - y0) / n;
  drawGrid(ctx, x0, y0, x1, y1, n, 10);
  for (let ch = 0; ch < n; ch++) {
    drawDigitalTrace(ctx, logic.digital[ch], ch, x0, x1, y0 + ch * rowH, rowH, t0, t1);
  }
  drawTimeAxis(ctx, x0, x1, y1, t0, t1, logic.timingView);

  const colors = { a: cssVar("--ch2"), b: cssVar("--ch4") };
  ["a", "b"].forEach((k) => {
    const t = state.cursors[k];
    if (t == null) return;
    const x = x0 + ((t - t0) / (t1 - t0)) * (x1 - x0);
    if (x < x0 || x > x1) return;
    ctx.save();
    ctx.strokeStyle = colors[k];
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = colors[k];
    ctx.font = "10px 'IBM Plex Mono', monospace";
    ctx.fillText(k.toUpperCase(), x + 3, y0 + 10);
    ctx.restore();
  });
}

function updateCursorReadout() {
  const { a, b } = state.cursors;
  $("#cursorAVal").textContent = a == null ? "—" : stamp(a);
  $("#cursorBVal").textContent = b == null ? "—" : stamp(b);
  if (a != null && b != null) {
    const dt = Math.abs(b - a);
    $("#cursorDeltaVal").textContent = fmtDuration(dt);
    $("#cursorFreqVal").textContent = dt > 0 ? (1000 / dt).toFixed(2) + " Hz" : "—";
  } else {
    $("#cursorDeltaVal").textContent = "—";
    $("#cursorFreqVal").textContent = "—";
  }
}

/* ============================================================
   PROTOCOL RENDERING
============================================================ */
function renderUart() {
  const body = $("#uartBody");
  const onlyRx = $("#uartOnlyRx").checked;
  const rows = [];
  const start = Math.max(0, proto.uart.count - 300);
  for (let i = start; i < proto.uart.count; i++) {
    const f = proto.uart.get(i);
    if (onlyRx && f.dir !== "rx") continue;
    const ascii = f.b >= 32 && f.b < 127 ? String.fromCharCode(f.b) : "·";
    rows.push(`<tr><td>${stamp(f.t)}</td>
      <td><span class="tag ${f.dir === "rx" ? "info" : "warn"}">${f.dir.toUpperCase()}</span></td>
      <td>0x${f.b.toString(16).padStart(2, "0").toUpperCase()}</td>
      <td>${f.b}</td><td>${f.b.toString(2).padStart(8, "0")}</td>
      <td>${escapeHtml(ascii)}</td>
      <td>${f.dt == null ? "—" : fmtDuration(f.dt)}</td></tr>`);
  }
  body.innerHTML = rows.length ? rows.join("")
    : '<tr class="empty"><td colspan="7">No bytes captured yet</td></tr>';
  $("#uartFrameCount").textContent = proto.uart.count.toLocaleString() + " bytes";
  const wrap = body.closest(".proto-table-wrap");
  if (prefs.autoscroll && !state.frozen) wrap.scrollTop = wrap.scrollHeight;
}

function decodeI2CWindow() {
  const { t0, t1 } = viewRange(logic.view);
  const scl = logic.digital[prefs.i2c.scl], sda = logic.digital[prefs.i2c.sda];
  if (!scl || !sda) return;
  try {
    proto.i2c = SB.decodeI2C(scl, sda, t0, t1).slice(-CFG.protocol.maxRows);
  } catch (e) { proto.i2c = []; }
}

function renderI2C() {
  const filter = $("#i2cFilter").value.trim().toLowerCase();
  const rows = proto.i2c
    .filter((f) => !filter || f.addr.toLowerCase().includes(filter.replace(/^0x/, "").padStart(2, "0")) || f.addr.toLowerCase() === filter)
    .slice(-300)
    .map((f) => `<tr><td>${stamp(f.t)}</td><td>${f.addr}</td>
      <td><span class="tag info">${f.rw}</span></td>
      <td class="wrap">${f.data || "—"}</td>
      <td>${f.ack ? '<span class="tag ok">ACK</span>' : '<span class="tag err">NACK</span>'}</td>
      <td>${f.nbytes}</td></tr>`);
  $("#i2cBody").innerHTML = rows.length ? rows.join("")
    : `<tr class="empty"><td colspan="6">No I²C traffic decoded on ${CFG.logic.channelNames[prefs.i2c.scl]}/${CFG.logic.channelNames[prefs.i2c.sda]} in this window</td></tr>`;
  $("#i2cFrameCount").textContent = proto.i2c.length + " transactions";
}

function decodeSPIWindow() {
  const { t0, t1 } = viewRange(logic.view);
  const { sclk, mosi, miso, cs } = prefs.spi;
  try {
    proto.spi = SB.decodeSPI(logic.digital[sclk], logic.digital[mosi], logic.digital[miso],
                             logic.digital[cs], t0, t1).slice(-CFG.protocol.maxRows);
  } catch (e) { proto.spi = []; }
}

function renderSPI() {
  const rows = proto.spi.slice(-300).map((f) => `<tr><td>${stamp(f.t)}</td><td>${f.cs}</td>
    <td class="wrap">${f.mosi || "—"}</td><td class="wrap">${f.miso || "—"}</td><td>${f.nbytes}</td></tr>`);
  $("#spiBody").innerHTML = rows.length ? rows.join("")
    : '<tr class="empty"><td colspan="5">No SPI traffic decoded in this window</td></tr>';
  $("#spiFrameCount").textContent = proto.spi.length + " transactions";
}

/* ============================================================
   RENDER LOOP
============================================================ */
function renderActive() {
  const l1 = state.activeL1, l2 = state.activeL2[l1];
  if (l1 === "terminal") renderTerminal(false);
  else if (l1 === "graph") {
    if (l2 === "Line Chart") renderGraph();
    else if (l2 === "Stacked") renderStacked();
    else renderXY();
  } else if (l1 === "logic") {
    if (l2 === "Digital") renderLogicDigital();
    else if (l2 === "Analog") renderAnalog();
    else { renderTiming(); updateCursorReadout(); }
  } else if (l1 === "protocol") {
    if (l2 === "UART") renderUart();
    else if (l2 === "I2C") renderI2C();
    else renderSPI();
  }
}

function loop() {
  requestAnimationFrame(loop);
  const now = performance.now();
  const interval = 1000 / CFG.ui.maxFps;
  if (now - state.lastFrameAt < interval) return;
  state.lastFrameAt = now;

  // Must run even while frozen — being frozen is itself a not-live state.
  updateLiveButton();
  if (state.frozen) return;

  // I2C/SPI decoding is comparatively expensive — run it on its own cadence.
  if (prefs.autoDecodeMs && now - state.lastDecodeAt > prefs.autoDecodeMs) {
    state.lastDecodeAt = now;
    if (state.activeL1 === "protocol") {
      if (state.activeL2.protocol === "I2C") decodeI2CWindow();
      else if (state.activeL2.protocol === "SPI") decodeSPIWindow();
    }
  }

  const live = state.connected && !state.logicFrozen;
  if (state.dirty || live) {
    renderActive();
    state.dirty = false;
  }
  updateStatusBar();
}

/**
 * True only when nothing at all is holding a view back from live data —
 * this is exactly the set of things goLive() undoes, so the button is lit
 * precisely when pressing it would be a no-op.
 */
function isLive() {
  return state.connected && !state.frozen && !state.logicFrozen &&
    graph.view.follow && logic.view.follow &&
    logic.analogView.follow && logic.timingView.follow &&
    term.following;
}

function updateLiveButton() {
  const b = $("#btnLive");
  if (!b) return;
  const live = isLive();
  if (b.dataset.live === String(live)) return;   // don't touch the DOM every frame
  b.dataset.live = String(live);
  b.classList.toggle("on", live);
  b.classList.toggle("off", !live);
  b.title = live
    ? "All views are following live data"
    : "Resume, unfreeze, and snap every view back to live";
}

let statusTick = 0;
function updateStatusBar() {
  if (performance.now() - statusTick < 200) return;
  statusTick = performance.now();
  $("#sbRx").textContent = fmtBytes(state.rxBytes);
  $("#sbRxRate").textContent = state.connected ? " (" + fmtBytes(currentRxRate()) + "/s)" : "";
  $("#sbTx").textContent = fmtBytes(state.txBytes);
  $("#sbSamples").textContent = totalSamples().toLocaleString();
  $("#sbConfig").textContent = `${prefs.serial.baudRate}-${prefs.serial.dataBits}-` +
    `${prefs.serial.parity[0].toUpperCase()}-${prefs.serial.stopBits}`;
  const sel = $("#selPort");
  $("#sbPort").textContent = prefs.source === "sim" ? "simulator"
    : state.portList.length && sel && sel.selectedOptions[0] ? sel.selectedOptions[0].textContent
    : "no port";
  const d = new Date();
  $("#sbClock").textContent = pad(d.getHours(), 2) + ":" + pad(d.getMinutes(), 2) + ":" + pad(d.getSeconds(), 2);
}

/* ============================================================
   CLEAR / EXPORT
============================================================ */
function clearActiveBuffer() {
  const l1 = state.activeL1;
  if (l1 === "terminal") {
    term.lines.clear(); term.viewStart = 0; term.renderedEnd = 0; term.following = true;
    term.hexHead = 0; term.hexCount = 0; term.hexBase = 0;
    state.rxBytes = 0; state.txBytes = 0;
    $("#termScroll").innerHTML = "";
  } else if (l1 === "graph") {
    graph.names.forEach((n) => (graph.store.channels[n] = new SB.LODChannel(CFG.graph.lod)));
    graph.names.forEach((n) => Object.assign(graph.meta[n], { last: NaN, min: Infinity, max: -Infinity, count: 0 }));
  } else if (l1 === "logic") {
    logic.digital = logic.digital.map(() => new SB.LODChannel(CFG.logic.lod));
    logic.analog = logic.analog.map(() => new SB.LODChannel(CFG.logic.lod));
    logic.hasData = false;
    state.cursors = { a: null, b: null };
  } else {
    proto.uart.clear(); proto.i2c = []; proto.spi = [];
  }
  state.dirty = true;
  toast("Cleared " + l1 + " buffer");
}

function clearEverything() {
  ["terminal", "graph", "logic", "protocol"].forEach((l1) => {
    const keep = state.activeL1;
    state.activeL1 = l1;
    clearActiveBuffer();
    state.activeL1 = keep;
  });
  graph.names = []; graph.meta = {}; graph.store = new SB.MultiChannelStore([], CFG.graph.lod);
  state.deviceT0 = null;
  rebuildGraphSide(); rebuildXYSelects();
  toast("Session cleared", "ok");
}

async function exportActiveCsv() {
  const l1 = state.activeL1;
  try {
    if (l1 === "terminal") {
      await SB.streamExport(csvTerminalRows(), "terminal_log.csv", "text/csv");
    } else if (l1 === "graph") {
      if (!graph.names.length) return toast("No channels to export", "warn");
      await SB.streamExport(SB.csvRowsFromChannels(graph.store, graph.names), "telemetry.csv", "text/csv");
    } else if (l1 === "logic") {
      await SB.streamExport(csvLogicRows(), "logic_capture.csv", "text/csv");
    } else {
      await SB.streamExport(csvProtocolRows(), state.activeL2.protocol.toLowerCase() + "_decode.csv", "text/csv");
    }
    toast("Export complete", "ok");
  } catch (err) {
    if (err && err.name === "AbortError") return;      // user cancelled the save dialog
    toast("Export failed: " + (err.message || err), "err");
  }
}

function* csvTerminalRows() {
  yield "timestamp,direction,text";
  for (let i = 0; i < term.lines.count; i++) {
    const e = term.lines.get(i);
    const text = '"' + e.text.replace(/"/g, '""') + '"';
    yield [stamp(e.t) || e.t.toFixed(1), e.dir, text].join(",");
  }
}
function* csvLogicRows() {
  yield "timestamp_ms,channel,level";
  for (let ch = 0; ch < logic.digital.length; ch++) {
    const lvl = logic.digital[ch].levels[0];
    for (let i = 0; i < lvl.count; i++) {
      const p = lvl.physicalIndex(i);
      yield [lvl.t[p].toFixed(3), CFG.logic.channelNames[ch] || "D" + ch, lvl.avg[p]].join(",");
    }
  }
  for (let ch = 0; ch < logic.analog.length; ch++) {
    const lvl = logic.analog[ch].levels[0];
    for (let i = 0; i < lvl.count; i++) {
      const p = lvl.physicalIndex(i);
      yield [lvl.t[p].toFixed(3), CFG.logic.analogNames[ch], lvl.avg[p]].join(",");
    }
  }
}
function* csvProtocolRows() {
  const sub = state.activeL2.protocol;
  if (sub === "UART") {
    yield "timestamp,direction,hex,dec,ascii,delta_ms";
    for (let i = 0; i < proto.uart.count; i++) {
      const f = proto.uart.get(i);
      const a = f.b >= 32 && f.b < 127 ? String.fromCharCode(f.b) : "";
      yield [stamp(f.t), f.dir, f.b.toString(16).padStart(2, "0"), f.b,
             '"' + a.replace(/"/g, '""') + '"', f.dt == null ? "" : f.dt.toFixed(3)].join(",");
    }
  } else if (sub === "I2C") {
    yield "timestamp,address,rw,data,ack,bytes";
    for (const f of proto.i2c) yield [stamp(f.t), f.addr, f.rw, '"' + f.data + '"', f.ack ? "ACK" : "NACK", f.nbytes].join(",");
  } else {
    yield "timestamp,cs,mosi,miso,bytes";
    for (const f of proto.spi) yield [stamp(f.t), f.cs, '"' + f.mosi + '"', '"' + f.miso + '"', f.nbytes].join(",");
  }
}

async function exportTerminalText() {
  try {
    await SB.streamExport(SB.textRowsFromLog(
      term.lines.toArray().map((e) => ({ ts: stamp(e.t), dir: e.dir, text: e.text })),
      prefs.showTimestamps), "terminal_log.txt", "text/plain");
    toast("Export complete", "ok");
  } catch (err) { if (err.name !== "AbortError") toast("Export failed: " + err.message, "err"); }
}

function exportRawBytes() {
  const out = new Uint8Array(term.hexCount);
  for (let i = 0; i < term.hexCount; i++) out[i] = hexGet(i);
  const blob = new Blob([out], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = el("a");
  a.href = url; a.download = "capture.bin";
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
  toast("Saved " + fmtBytes(term.hexCount) + " of raw bytes", "ok");
}

function copyVisible() {
  let text = "";
  if (state.activeL1 === "terminal") {
    text = term.lines.toArray().map((e) => `${stamp(e.t)} ${e.dir.toUpperCase()} ${e.text}`).join("\n");
  } else {
    text = Array.from(csvProtocolRows()).join("\n");
  }
  if (!navigator.clipboard) return toast("Clipboard unavailable", "err");
  navigator.clipboard.writeText(text)
    .then(() => toast("Copied " + fmtBytes(text.length), "ok"))
    .catch(() => toast("Clipboard blocked by the browser", "err"));
}

/* ============================================================
   TABS
============================================================ */
const L2CONFIG = {
  terminal: ["Text", "ASCII", "Hex"],
  graph: ["Line Chart", "Stacked", "XY Plot"],
  logic: ["Digital", "Analog", "Timing"],
  protocol: ["UART", "I2C", "SPI"],
};

function selectL1(l1) {
  state.activeL1 = l1;
  $$(".tab-l1").forEach((t) => t.classList.toggle("active", t.dataset.l1 === l1));
  $$(".panel").forEach((p) => p.classList.toggle("active", p.id === "panel-" + l1));
  buildL2(l1);
  state.dirty = true;
}

function buildL2(l1) {
  const bar = $("#tabs-l2");
  bar.innerHTML = "";
  L2CONFIG[l1].forEach((name) => {
    const d = el("div", "tab-l2", name);
    d.addEventListener("click", () => selectL2(l1, name));
    bar.appendChild(d);
  });
  const right = el("div", "l2-right");
  right.id = "l2Right";
  bar.appendChild(right);
  selectL2(l1, state.activeL2[l1] || L2CONFIG[l1][0]);
}

function selectL2(l1, name) {
  state.activeL2[l1] = name;
  $$("#tabs-l2 .tab-l2").forEach((t) => t.classList.toggle("active", t.textContent === name));
  const panel = document.getElementById("panel-" + l1);
  const views = $$(".view", panel);
  let matched = false;
  views.forEach((v) => {
    const on = v.dataset.view === name;
    v.classList.toggle("active", on);
    if (on) matched = true;
  });
  // Terminal renders all three modes into one element, so fall back to it.
  if (!matched && views.length) views[0].classList.add("active");
  if (l1 === "terminal") { $("#termScroll").dataset.mode = ""; renderTerminal(true); }
  if (l1 === "protocol" && name === "I2C") decodeI2CWindow();
  if (l1 === "protocol" && name === "SPI") decodeSPIWindow();
  state.dirty = true;
}

/* ============================================================
   THEME + MENUS + MODALS
============================================================ */
function applyTheme(t) {
  prefs.theme = t;
  document.documentElement.setAttribute("data-theme", t);
  $("#themeIcon").textContent = t === "dark" ? "🌙" : "☀";
  $("#themeLabel").textContent = t === "dark" ? "Dark" : "Light";
  savePrefs();
  state.dirty = true;
}

function openModal(id) { document.getElementById(id).classList.add("show"); }
function closeModal(id) { document.getElementById(id).classList.remove("show"); }
function closeAllModals() { $$(".overlay").forEach((o) => o.classList.remove("show")); }

function syncMenuChecks() {
  $$(".dd-item.check").forEach((item) => {
    item.classList.toggle("checked", !!prefs[item.dataset.pref]);
  });
}

function handleMenuAction(act) {
  switch (act) {
    case "new-session": clearEverything(); break;
    case "open-log": $("#fileOpen").click(); break;
    case "export-csv": exportActiveCsv(); break;
    case "export-txt": exportTerminalText(); break;
    case "export-raw": exportRawBytes(); break;
    case "clear-buffer": clearActiveBuffer(); break;
    case "clear-all": clearEverything(); break;
    case "copy-all": copyVisible(); break;
    case "find": openFind(); break;
    case "toggle-timestamps": prefs.showTimestamps = !prefs.showTimestamps; renderTerminal(true); break;
    case "toggle-grid": prefs.showGrid = !prefs.showGrid; break;
    case "toggle-autoscroll": prefs.autoscroll = !prefs.autoscroll; break;
    case "toggle-echo": prefs.echoTx = !prefs.echoTx; break;
    case "toggle-theme": applyTheme(prefs.theme === "dark" ? "light" : "dark"); break;
    case "fullscreen":
      if (!document.fullscreenElement) $("#app").requestFullscreen().catch(() => toast("Fullscreen was refused", "warn"));
      else document.exitFullscreen();
      break;
    case "port-settings": openPortModal(); break;
    case "parse-settings": openParseModal(); break;
    case "proto-settings": openProtoModal(); break;
    case "macro-settings": openMacroModal(); break;
    case "save-config": downloadConfigFile(); break;
    case "load-config": $("#fileConfig").click(); break;
    case "view-config": openConfigModal(); break;
    case "forget-ports": forgetPorts(); break;
    case "reset-defaults": resetAllConfig(); break;
    case "docs": openDocs(); break;
    case "shortcuts": openModal("overlayKeys"); break;
    case "frame-format": openModal("overlayFrame"); break;
    case "about-open": openModal("overlayAbout"); break;
  }
  syncMenuChecks();
  savePrefs();
  state.dirty = true;
}

/**
 * Always a new tab. Navigating this tab away would close the serial port and
 * throw away the capture — a documentation link must never cost you a session.
 */
function openDocs() {
  const w = window.open("doc/serial_terminal_docs.html", "_blank", "noopener");
  if (!w) toast("Popup blocked — use the Docs link in the top bar instead", "warn");
}

async function forgetPorts() {
  if (!SB.WebSerialConnection.isSupported()) return;
  const ports = await navigator.serial.getPorts();
  for (const p of ports) { try { await p.forget(); } catch (e) {} }
  await refreshPorts(false);
  toast("Port permissions cleared", "ok");
}

/* ---- modal wiring ---- */
function openPortModal() {
  $("#m_baud").value = prefs.serial.baudRate;
  $("#m_data").value = prefs.serial.dataBits;
  $("#m_parity").value = prefs.serial.parity;
  $("#m_stop").value = prefs.serial.stopBits;
  $("#m_flow").value = prefs.serial.flowControl;
  $("#m_bufsize").value = prefs.serial.bufferSize;
  openModal("overlayPort");
}
function applyPortModal() {
  prefs.serial.baudRate = Number($("#m_baud").value) || 115200;
  prefs.serial.dataBits = Number($("#m_data").value);
  prefs.serial.parity = $("#m_parity").value;
  prefs.serial.stopBits = Number($("#m_stop").value);
  prefs.serial.flowControl = $("#m_flow").value;
  prefs.serial.bufferSize = Number($("#m_bufsize").value) || 65536;
  syncToolbarFromPrefs();
  savePrefs();
  closeModal("overlayPort");
  toast(state.connected ? "Saved — reconnect to apply" : "Port settings saved", "ok");
}

function openParseModal() {
  $("#m_parseMode").value = prefs.parseMode;
  $("#m_tsFormat").value = prefs.tsFormat;
  $("#m_maxLines").value = prefs.maxLines;
  $("#m_positional").value = prefs.positional ? "1" : "0";
  $("#m_localEcho").value = prefs.localEcho ? "1" : "0";
  openModal("overlayParse");
}
function applyParseModal() {
  prefs.parseMode = $("#m_parseMode").value;
  prefs.tsFormat = $("#m_tsFormat").value;
  prefs.showTimestamps = prefs.tsFormat !== "none";
  prefs.positional = $("#m_positional").value === "1";
  prefs.localEcho = $("#m_localEcho").value === "1";
  const lines = Math.max(100, Math.min(500000, Number($("#m_maxLines").value) || CFG.terminal.maxLines));
  if (lines !== prefs.maxLines) { prefs.maxLines = lines; term.lines.resize(lines); }
  savePrefs(); syncMenuChecks(); closeModal("overlayParse");
  renderTerminal(true);
  toast("Parsing settings applied", "ok");
}

function openProtoModal() {
  $("#m_i2cScl").value = prefs.i2c.scl; $("#m_i2cSda").value = prefs.i2c.sda;
  $("#m_spiSclk").value = prefs.spi.sclk; $("#m_spiMosi").value = prefs.spi.mosi;
  $("#m_spiMiso").value = prefs.spi.miso; $("#m_spiCs").value = prefs.spi.cs;
  $("#m_autoDecode").value = String(prefs.autoDecodeMs);
  openModal("overlayProto");
}
function applyProtoModal() {
  prefs.i2c = { scl: Number($("#m_i2cScl").value), sda: Number($("#m_i2cSda").value) };
  prefs.spi = {
    sclk: Number($("#m_spiSclk").value), mosi: Number($("#m_spiMosi").value),
    miso: Number($("#m_spiMiso").value), cs: Number($("#m_spiCs").value),
  };
  prefs.autoDecodeMs = Number($("#m_autoDecode").value);
  $("#i2cScl").value = prefs.i2c.scl; $("#i2cSda").value = prefs.i2c.sda;
  $("#spiSclk").value = prefs.spi.sclk; $("#spiMosi").value = prefs.spi.mosi;
  $("#spiMiso").value = prefs.spi.miso; $("#spiCs").value = prefs.spi.cs;
  savePrefs(); closeModal("overlayProto");
  decodeI2CWindow(); decodeSPIWindow();
  toast("Channel map updated", "ok");
}

/* ---- find bar ---- */
function openFind() {
  state.find.active = true;
  $("#findBar").classList.remove("hidden");
  $("#findInput").focus();
  $("#findInput").select();
}
function closeFind() {
  state.find.active = false;
  state.find.query = ""; state.find.hits = []; state.find.idx = -1;
  $("#findBar").classList.add("hidden");
  $("#scrollPill").classList.add("hidden");
  term.following = true;
  renderTerminal(true);
}

/* ============================================================
   INITIALISATION
============================================================ */
function populateSelects() {
  fillSelect($("#baudList"), CFG.serial.baudRates);
  fillSelect($("#m_data"), CFG.serial.dataBits);
  fillSelect($("#m_parity"), CFG.serial.parity, CFG.serial.parity.map((p) => p[0].toUpperCase() + p.slice(1)));
  fillSelect($("#m_stop"), CFG.serial.stopBits);
  fillSelect($("#m_flow"), CFG.serial.flowControl, ["None", "RTS/CTS"]);

  fillSelect($("#lineEnding"), CFG.terminal.lineEndings.map((l) => l.value), CFG.terminal.lineEndings.map((l) => l.label));

  const winLabels = CFG.graph.windowPresetsMs.map((v) => (v >= 1000 ? v / 1000 + " s" : v + " ms"));
  fillSelect($("#graphWindow"), CFG.graph.windowPresetsMs, winLabels);
  const tbLabels = CFG.logic.timebasePresetsMs.map((v) => (v >= 1000 ? v / 1000 + " s" : v + " ms"));
  fillSelect($("#logicTimebase"), CFG.logic.timebasePresetsMs, tbLabels);
  fillSelect($("#analogTimebase"), CFG.logic.timebasePresetsMs, tbLabels);

  const chIdx = CFG.logic.channelNames.map((_, i) => i);
  ["trigChannel", "i2cScl", "i2cSda", "spiSclk", "spiMosi", "spiMiso", "spiCs",
   "m_i2cScl", "m_i2cSda", "m_spiSclk", "m_spiMosi", "m_spiMiso", "m_spiCs"].forEach((id) => {
    fillSelect(document.getElementById(id), chIdx, CFG.logic.channelNames);
  });
}

function syncToolbarFromPrefs() {
  $("#selBaud").value = prefs.serial.baudRate;
  $("#lineEnding").value = prefs.lineEnding;
  $("#hexSend").checked = prefs.hexSend;
  $("#selSimMode").value = prefs.simMode;
  $("#graphWindow").value = prefs.graphWindow;
  $("#graphAutoscale").checked = prefs.graphAutoscale;
  $("#graphNormalize").checked = prefs.graphNormalize;
  $("#logicTimebase").value = prefs.logicTimebase;
  $("#analogTimebase").value = prefs.analogTimebase;
  $("#i2cScl").value = prefs.i2c.scl; $("#i2cSda").value = prefs.i2c.sda;
  $("#spiSclk").value = prefs.spi.sclk; $("#spiMosi").value = prefs.spi.mosi;
  $("#spiMiso").value = prefs.spi.miso; $("#spiCs").value = prefs.spi.cs;
  $$("#sourceSeg button").forEach((b) => b.classList.toggle("active", b.dataset.source === prefs.source));
  $("#grpPort").style.display = prefs.source === "sim" ? "none" : "";
  $("#grpSim").style.display = prefs.source === "sim" ? "" : "none";
}

function buildMacroBar() {
  const bar = $("#macroBar");
  bar.innerHTML = "";
  bar.appendChild(el("span", "tb-label", "Quick send"));
  prefs.macros.forEach((m) => {
    const b = el("button", "btn sm", m.label);
    b.title = (m.hex ? "Sends hex: " : "Sends: ") + m.data;
    b.addEventListener("click", () => sendPayload(m.data, m.hex));
    bar.appendChild(b);
  });
  const edit = el("button", "btn sm ghost", prefs.macros.length ? "✎ Edit" : "＋ Add quick-send");
  edit.title = "Add, rename, reorder or remove quick-send buttons";
  edit.addEventListener("click", openMacroModal);
  bar.appendChild(edit);
}

/* ---- quick-send editor ---- */
function openMacroModal() {
  renderMacroRows(prefs.macros);
  $("#macroError").textContent = "";
  openModal("overlayMacros");
}

function renderMacroRows(list) {
  const body = $("#macroEditBody");
  body.innerHTML = "";
  list.forEach((m) => body.appendChild(macroRow(m)));
  if (!list.length) body.appendChild(macroRow({ label: "", data: "", hex: false }));
}

function macroRow(m) {
  const tr = el("tr");
  tr.draggable = true;
  tr.innerHTML =
    '<td class="grip" title="Drag to reorder">⠿</td>' +
    '<td><input type="text" class="m-label" maxlength="24" placeholder="button text"></td>' +
    '<td><input type="text" class="m-data" placeholder="payload" spellcheck="false"></td>' +
    '<td class="center"><input type="checkbox" class="m-hex"></td>' +
    '<td class="center"><button class="row-del" title="Remove this row">✕</button></td>';
  // Assigned rather than interpolated so quotes/angle brackets in a payload
  // can never break out into markup.
  $(".m-label", tr).value = m.label || "";
  $(".m-data", tr).value = m.data || "";
  $(".m-hex", tr).checked = !!m.hex;

  $(".row-del", tr).addEventListener("click", () => {
    tr.remove();
    if (!$("#macroEditBody").childElementCount) renderMacroRows([]);
  });
  const revalidate = () => { $(".m-data", tr).classList.remove("bad"); $("#macroError").textContent = ""; };
  $(".m-data", tr).addEventListener("input", revalidate);
  $(".m-hex", tr).addEventListener("change", revalidate);

  tr.addEventListener("dragstart", (e) => {
    tr.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", ""); } catch (err) {}
  });
  tr.addEventListener("dragend", () => {
    tr.classList.remove("dragging");
    $$("#macroEditBody tr").forEach((r) => r.classList.remove("drop-target"));
  });
  tr.addEventListener("dragover", (e) => {
    e.preventDefault();
    const dragging = $("#macroEditBody tr.dragging");
    if (!dragging || dragging === tr) return;
    $$("#macroEditBody tr").forEach((r) => r.classList.remove("drop-target"));
    tr.classList.add("drop-target");
  });
  tr.addEventListener("drop", (e) => {
    e.preventDefault();
    const dragging = $("#macroEditBody tr.dragging");
    if (!dragging || dragging === tr) return;
    const rows = $$("#macroEditBody tr");
    const before = rows.indexOf(dragging) > rows.indexOf(tr);
    tr.parentNode.insertBefore(dragging, before ? tr : tr.nextSibling);
    tr.classList.remove("drop-target");
  });
  return tr;
}

function collectMacros() {
  const out = [];
  for (const tr of $$("#macroEditBody tr")) {
    const label = $(".m-label", tr).value.trim();
    const data = $(".m-data", tr).value;
    const hex = $(".m-hex", tr).checked;
    if (!label && !data.trim()) continue;              // blank row, drop silently
    if (!data.trim()) {
      $(".m-data", tr).classList.add("bad");
      throw new Error(`"${label || "row"}" has no payload.`);
    }
    if (hex && !parseHexInput(data)) {
      $(".m-data", tr).classList.add("bad");
      throw new Error(`"${label || data}" is marked HEX but is not valid hex — use e.g. 01 A5 FF.`);
    }
    out.push({ label: label || data.trim().slice(0, 12), data, hex });
  }
  return out;
}

function applyMacroModal() {
  let macros;
  try { macros = collectMacros(); }
  catch (err) { $("#macroError").textContent = err.message; return; }
  prefs.macros = macros;
  savePrefs();
  buildMacroBar();
  closeModal("overlayMacros");
  toast(macros.length + " quick-send button" + (macros.length === 1 ? "" : "s") + " saved", "ok");
}

function wireEvents() {
  /* menus */
  $$(".menu-item").forEach((mi) => {
    mi.addEventListener("click", (e) => {
      const wasOpen = mi.classList.contains("open");
      $$(".menu-item").forEach((x) => x.classList.remove("open"));
      if (!wasOpen) mi.classList.add("open");
      e.stopPropagation();
    });
  });
  document.addEventListener("click", () => $$(".menu-item").forEach((x) => x.classList.remove("open")));
  $$(".dd-item[data-act]").forEach((item) => {
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      handleMenuAction(item.dataset.act);
      $$(".menu-item").forEach((x) => x.classList.remove("open"));
    });
  });

  /* modals */
  $$("[data-close]").forEach((b) => b.addEventListener("click", () => closeModal(b.dataset.close)));
  $$(".overlay").forEach((o) => o.addEventListener("click", (e) => { if (e.target === o) o.classList.remove("show"); }));
  $("#btnApplyPort").addEventListener("click", applyPortModal);
  $("#btnApplyParse").addEventListener("click", applyParseModal);
  $("#btnApplyProto").addEventListener("click", applyProtoModal);

  /* source + connection */
  $$("#sourceSeg button").forEach((b) => {
    b.addEventListener("click", () => {
      if (state.connected) return;
      prefs.source = b.dataset.source;
      syncToolbarFromPrefs();
      setConnectedUI(state.connected);   // Connect/chip wording differs per source
      savePrefs();
    });
  });
  $("#btnConnect").addEventListener("click", () => (state.connected ? disconnect() : connect()));
  $("#btnRequestPort").addEventListener("click", async () => {
    if (!SB.WebSerialConnection.isSupported()) return toast("Web Serial is unavailable here", "err");
    try {
      const opts = CFG.serial.portFilters.length ? { filters: CFG.serial.portFilters } : {};
      await navigator.serial.requestPort(opts);
      await refreshPorts(true);
      toast("Port added — press Connect", "ok");
    } catch (e) { /* picker dismissed */ }
  });
  $("#selPort").addEventListener("change", () => { state.portIndex = Number($("#selPort").value); updateStatusBar(); });

  /* toolbar bindings */
  const bindPref = (id, key, transform) => {
    const node = document.getElementById(id);
    node.addEventListener("change", () => {
      const v = node.type === "checkbox" ? node.checked : node.value;
      const parts = key.split(".");
      const target = parts.length > 1 ? prefs[parts[0]] : prefs;
      target[parts[parts.length - 1]] = transform ? transform(v) : v;
      savePrefs();
      state.dirty = true;
    });
  };
  bindPref("selBaud", "serial.baudRate", Number);
  bindPref("selSimMode", "simMode");
  bindPref("lineEnding", "lineEnding");
  bindPref("hexSend", "hexSend");
  bindPref("graphAutoscale", "graphAutoscale");
  bindPref("graphNormalize", "graphNormalize");

  $("#graphWindow").addEventListener("change", (e) => {
    prefs.graphWindow = Number(e.target.value);
    graph.view.span = prefs.graphWindow; graph.view.follow = true;
    savePrefs(); state.dirty = true;
  });
  $("#logicTimebase").addEventListener("change", (e) => {
    prefs.logicTimebase = Number(e.target.value);
    logic.view.span = prefs.logicTimebase; logic.timingView.span = prefs.logicTimebase;
    savePrefs(); state.dirty = true;
  });
  $("#analogTimebase").addEventListener("change", (e) => {
    prefs.analogTimebase = Number(e.target.value);
    logic.analogView.span = prefs.analogTimebase;
    savePrefs(); state.dirty = true;
  });

  $("#themeToggle").addEventListener("click", () => applyTheme(prefs.theme === "dark" ? "light" : "dark"));
  $("#btnExportCsv").addEventListener("click", exportActiveCsv);
  $("#btnPortSettings").addEventListener("click", openPortModal);

  /* global controls — every tab, not just the visible one */
  $("#btnFreeze").addEventListener("click", () => toggleFreeze());
  $("#btnLive").addEventListener("click", goLive);
  $("#btnClearAll").addEventListener("click", clearEverything);

  /* quick-send editor */
  $("#btnApplyMacros").addEventListener("click", applyMacroModal);
  $("#btnMacroAdd").addEventListener("click", () => {
    $("#macroEditBody").appendChild(macroRow({ label: "", data: "", hex: false }));
    $("#macroError").textContent = "";
  });
  $("#btnMacroDefaults").addEventListener("click", () => {
    renderMacroRows(CFG.terminal.macros);
    $("#macroError").textContent = "";
  });

  /* configuration file */
  $("#btnConfigDownload").addEventListener("click", downloadConfigFile);
  $("#btnConfigCopy").addEventListener("click", () => {
    if (!navigator.clipboard) return toast("Clipboard unavailable", "err");
    navigator.clipboard.writeText($("#configText").value)
      .then(() => toast("Configuration copied", "ok"))
      .catch(() => toast("Clipboard blocked by the browser", "err"));
  });
  $("#btnConfigApply").addEventListener("click", () => {
    try {
      importConfigText($("#configText").value, "the editor");
      $("#configText").classList.remove("bad");
      $("#configError").textContent = "";
      closeModal("overlayConfig");
    } catch (err) {
      $("#configText").classList.add("bad");
      $("#configError").textContent = err.message;
    }
  });
  $("#fileConfig").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try { importConfigText(String(reader.result), file.name); }
      catch (err) { toast("Could not load " + file.name + " — " + err.message, "err"); }
    };
    reader.readAsText(file);
  });

  /* tabs */
  $$(".tab-l1").forEach((t) => t.addEventListener("click", () => selectL1(t.dataset.l1)));

  /* terminal */
  $("#btnSend").addEventListener("click", sendTx);
  $("#txInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { sendTx(); return; }
    if (e.key === "ArrowUp" && state.txHistory.length) {
      e.preventDefault();
      state.txHistoryIdx = Math.max(0, state.txHistoryIdx - 1);
      $("#txInput").value = state.txHistory[state.txHistoryIdx] || "";
    } else if (e.key === "ArrowDown" && state.txHistory.length) {
      e.preventDefault();
      state.txHistoryIdx = Math.min(state.txHistory.length, state.txHistoryIdx + 1);
      $("#txInput").value = state.txHistory[state.txHistoryIdx] || "";
    }
  });
  $("#txInput").addEventListener("input", () => $("#txInput").classList.remove("bad"));

  const scroll = $("#termScroll");
  scroll.addEventListener("scroll", () => {
    const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 24;
    if (!atBottom && term.following) { term.following = false; $("#scrollPill").classList.remove("hidden"); }
    else if (atBottom && !term.following && !state.find.active) {
      term.following = true; $("#scrollPill").classList.add("hidden");
    }
  });
  $("#scrollPill").addEventListener("click", () => {
    term.following = true;
    $("#scrollPill").classList.add("hidden");
    renderTerminal(true);
    scroll.scrollTop = scroll.scrollHeight;
  });

  /* find */
  $("#findInput").addEventListener("input", (e) => {
    state.find.query = e.target.value;
    state.find.idx = 0;
    recomputeFind();
    if (state.find.hits.length) gotoHit(0);
  });
  $("#findInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); gotoHit(e.shiftKey ? -1 : 1); }
    if (e.key === "Escape") closeFind();
  });
  $("#findNext").addEventListener("click", () => gotoHit(1));
  $("#findPrev").addEventListener("click", () => gotoHit(-1));
  $("#findClose").addEventListener("click", closeFind);
  $("#findCase").addEventListener("change", () => { recomputeFind(); state.dirty = true; });

  /* graph interaction */
  attachTimeInteraction($("#graphCanvas"), graph.view, {
    measurable: true,
    onHover: (x, y, rect) => showGraphTip(x, y, rect),
    onLeave: () => ($("#graphTip").style.display = "none"),
  });
  attachTimeInteraction($("#stackCanvas"), graph.view, {});
  $("#btnGraphFit").addEventListener("click", () => {
    let earliest = Infinity;
    graph.names.forEach((n) => {
      const lvl = graph.store.channels[n].levels[0];
      if (lvl.count) earliest = Math.min(earliest, lvl.getT(0));
    });
    if (!isFinite(earliest)) return;
    graph.view.span = Math.max(1000, performance.now() - earliest);
    graph.view.follow = true;
    state.dirty = true;
  });
  $("#xyX").addEventListener("change", () => { graph.xyPinned = true; state.dirty = true; });
  $("#xyY").addEventListener("change", () => { graph.xyPinned = true; state.dirty = true; });

  /* logic interaction */
  attachTimeInteraction($("#logicCanvas"), logic.view, {});
  attachTimeInteraction($("#analogCanvas"), logic.analogView, {});
  attachTimeInteraction($("#timingCanvas"), logic.timingView, {});
  $("#trigMode").addEventListener("change", (e) => {
    state.triggerArmed = e.target.value === "single";
    $("#logicHint").textContent = state.triggerArmed ? "Armed — waiting for edge…" : "";
  });
  $("#analogVolts").addEventListener("change", () => (state.dirty = true));

  $("#timingCanvas").addEventListener("click", (e) => {
    const rect = e.target.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const plotW = rect.width - PAD.l - PAD.r;
    const { t0, t1 } = viewRange(logic.timingView);
    const t = t0 + ((x - PAD.l) / plotW) * (t1 - t0);
    if (state.cursors.a == null || state.cursors.b != null) { state.cursors.a = t; state.cursors.b = null; }
    else state.cursors.b = t;
    updateCursorReadout();
    state.dirty = true;
  });
  $("#btnClearCursors").addEventListener("click", () => {
    state.cursors = { a: null, b: null };
    updateCursorReadout(); state.dirty = true;
  });

  /* protocol */
  $("#btnDecodeI2c").addEventListener("click", () => { decodeI2CWindow(); renderI2C(); toast(proto.i2c.length + " I²C transactions"); });
  $("#btnDecodeSpi").addEventListener("click", () => { decodeSPIWindow(); renderSPI(); toast(proto.spi.length + " SPI transactions"); });
  $("#i2cFilter").addEventListener("input", () => (state.dirty = true));
  $("#uartOnlyRx").addEventListener("change", () => (state.dirty = true));
  ["i2cScl", "i2cSda"].forEach((id) => $("#" + id).addEventListener("change", () => {
    prefs.i2c = { scl: Number($("#i2cScl").value), sda: Number($("#i2cSda").value) };
    savePrefs(); decodeI2CWindow(); state.dirty = true;
  }));
  ["spiSclk", "spiMosi", "spiMiso", "spiCs"].forEach((id) => $("#" + id).addEventListener("change", () => {
    prefs.spi = {
      sclk: Number($("#spiSclk").value), mosi: Number($("#spiMosi").value),
      miso: Number($("#spiMiso").value), cs: Number($("#spiCs").value),
    };
    savePrefs(); decodeSPIWindow(); state.dirty = true;
  }));

  /* file open */
  $("#fileOpen").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const bytes = new Uint8Array(reader.result);
      onBytes(bytes, "rx");
      selectL1("terminal");
      toast("Loaded " + file.name + " (" + fmtBytes(bytes.length) + ")", "ok");
    };
    reader.readAsArrayBuffer(file);
    e.target.value = "";
  });

  /* keyboard */
  document.addEventListener("keydown", onKeydown);
  window.addEventListener("resize", () => (state.dirty = true));
  window.addEventListener("beforeunload", () => { if (state.connected) disconnect(true); });

  if (SB.WebSerialConnection.isSupported()) {
    navigator.serial.addEventListener("disconnect", () => {
      if (state.connected && prefs.source === "device") {
        toast("Device unplugged", "err");
        disconnect(true);
      }
      refreshPorts(false);
    });
    navigator.serial.addEventListener("connect", () => refreshPorts(false));
  }
}

function toggleFreeze(force) {
  state.frozen = force == null ? !state.frozen : force;
  $("#btnFreeze").textContent = state.frozen ? "▶ Resume" : "⏸ Freeze";
  $("#btnFreeze").classList.toggle("on", state.frozen);
  $("#btnFreeze").title = state.frozen
    ? "Display is held — data is still arriving and being recorded behind it. " +
      "Resume picks up where the live data now is, keeping your zoom and scroll position. (Space)"
    : "Hold every view where it is. Data keeps arriving and is still recorded — " +
      "only the display stops, so you lose nothing. (Space)";
  $("#sbMode").textContent = state.frozen ? "FROZEN" :
    state.connected ? (prefs.source === "sim" ? "SIMULATION" : "LIVE") : "IDLE";
  if (!state.frozen) state.dirty = true;
  updateLiveButton();
}

/**
 * One button that puts every tab back into a live, following state —
 * whatever combination of pause, freeze, zoom and pan got them out of it.
 */
function goLive() {
  toggleFreeze(false);
  state.logicFrozen = false;
  state.triggerArmed = false;
  $("#trigMode").value = "free";
  $("#logicHint").textContent = "";

  graph.view.span = prefs.graphWindow;   graph.view.follow = true;
  logic.view.span = prefs.logicTimebase; logic.view.follow = true;
  logic.timingView.span = prefs.logicTimebase; logic.timingView.follow = true;
  logic.analogView.span = prefs.analogTimebase; logic.analogView.follow = true;
  graph.measure = null;

  term.following = true;
  $("#scrollPill").classList.add("hidden");
  renderTerminal(true);
  const scroll = $("#termScroll");
  scroll.scrollTop = scroll.scrollHeight;

  state.dirty = true;
  updateLiveButton();
  toast("All views live", "ok");
}

function onKeydown(e) {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
  if (e.key === "Escape") {
    if ($$(".overlay.show").length) { closeAllModals(); return; }
    if (state.find.active) { closeFind(); return; }
  }
  if (e.key === "F1") { e.preventDefault(); openDocs(); return; }
  if (e.ctrlKey || e.metaKey) {
    const k = e.key.toLowerCase();
    if (k === "k") { e.preventDefault(); clearActiveBuffer(); }
    else if (k === "n") { e.preventDefault(); clearEverything(); }
    else if (k === "f") { e.preventDefault(); selectL1("terminal"); openFind(); }
    else if (k === "t") { e.preventDefault(); applyTheme(prefs.theme === "dark" ? "light" : "dark"); }
    else if (k === "s") { e.preventDefault(); exportActiveCsv(); }
    else if (k === "o") { e.preventDefault(); $("#fileOpen").click(); }
    else if (k === "c" && e.shiftKey) { e.preventDefault(); copyVisible(); }
    else if (e.key === "Enter") { e.preventDefault(); state.connected ? disconnect() : connect(); }
    return;
  }
  if (typing) return;
  if (e.key === " ") { e.preventDefault(); toggleFreeze(); }
  else if (e.key >= "1" && e.key <= "4") {
    selectL1(["terminal", "graph", "logic", "protocol"][Number(e.key) - 1]);
  }
}

function showGraphTip(x, y, rect) {
  const tip = $("#graphTip");
  if (!graph.names.length) { tip.style.display = "none"; return; }
  const plotW = rect.width - PAD.l - PAD.r;
  if (x < PAD.l || x > rect.width - PAD.r) { tip.style.display = "none"; return; }
  const { t0, t1 } = viewRange(graph.view);
  const t = t0 + ((x - PAD.l) / plotW) * (t1 - t0);

  const rows = graph.names.filter((n) => graph.meta[n].enabled).map((n) => {
    const v = SB.lastValueAt(graph.store.channels[n], t);
    return `<div class="row"><span><span class="sw" style="display:inline-block;background:var(${graph.meta[n].colorVar})"></span>
      ${escapeHtml(n)}</span><b>${v == null ? "—" : v.toFixed(3)}</b></div>`;
  });
  if (!rows.length) { tip.style.display = "none"; return; }
  tip.innerHTML = `<div class="row" style="color:var(--text-dim)">${stamp(t)}</div>` + rows.join("");
  tip.style.display = "block";
  const tw = tip.offsetWidth;
  tip.style.left = Math.min(rect.width - tw - 8, x + 14) + "px";
  tip.style.top = Math.max(4, y - 10) + "px";
}

function checkCompat() {
  const supported = SB.WebSerialConnection.isSupported();
  $("#aboutSerial").textContent = supported ? "available" : "unavailable";
  $("#aboutVersion").textContent = CFG.app.version;
  $("#aboutBuild").textContent = CFG.app.build;
  if (supported) return;

  let reason = "This browser does not implement the Web Serial API — Chrome, Edge or Opera on desktop do.";
  if (window.isSecureContext === false) {
    reason = "The page is not in a secure context. Web Serial needs https:// or http://localhost.";
  } else if (window.self !== window.top) {
    reason = "The page is running inside an iframe, where Web Serial is blocked. Open it in its own tab.";
  }
  $("#compatDetail").textContent = " " + reason + " ";
  $("#compat").classList.add("show");
  prefs.source = "sim";
  syncToolbarFromPrefs();
}

async function init() {
  await seedFromConfigFile();   // config.txt seeds a browser with nothing saved
  loadPrefs();                  // saved settings layer on top
  applyTheme(prefs.theme);
  populateSelects();
  syncToolbarFromPrefs();
  syncMenuChecks();
  buildMacroBar();
  buildL2("terminal");
  rebuildGraphSide();
  wireEvents();
  checkCompat();
  refreshPorts(false);

  state.t0 = performance.now();
  state.wallOffset = Date.now() - state.t0;
  graph.view.span = prefs.graphWindow;
  logic.view.span = prefs.logicTimebase;
  logic.timingView.span = prefs.logicTimebase;
  logic.analogView.span = prefs.analogTimebase;

  toggleFreeze(false);
  renderTerminal(true);
  renderLedStrip();
  setConnectedUI(false);      // establishes the idle wording on the connect controls
  updateStatusBar();
  requestAnimationFrame(loop);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();

})();

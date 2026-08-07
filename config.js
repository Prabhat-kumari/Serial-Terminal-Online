/* ============================================================================
   config.js — every tunable knob in one place.

   Loaded before script.js and app.js. Nothing here does work; it only
   describes defaults. Anything the user changes at runtime (theme, baud,
   parse mode, window size…) is persisted separately under
   APP_CONFIG.storage.key and layered on top of these values at startup.

   Safe to edit by hand — it is plain data.
============================================================================ */

window.APP_CONFIG = {

  app: {
    name: "Serial Debug Assistant",
    version: "2.0.0",
    build: "2026.08.06",
  },

  /* ---------------------------------------------------------------
     SERIAL PORT
     Values map 1:1 onto the Web Serial `port.open()` options object.
  --------------------------------------------------------------- */
  serial: {
    baudRates: [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200,
                230400, 460800, 921600, 1000000, 2000000],
    dataBits: [8, 7],
    stopBits: [1, 2],
    parity: ["none", "even", "odd"],
    flowControl: ["none", "hardware"],

    defaults: {
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      flowControl: "none",
      bufferSize: 65536,       // Web Serial read buffer (bytes)
    },

    /* Optional USB vendor filters for the port picker. Empty = show all.
       e.g. [{ usbVendorId: 0x10c4 }] to only offer CP210x adapters. */
    portFilters: [],

    /* Known USB vendor IDs, purely for showing a friendly port name. */
    vendorNames: {
      0x0403: "FTDI",
      0x10c4: "Silicon Labs CP210x",
      0x1a86: "CH340/CH9102",
      0x2341: "Arduino",
      0x2e8a: "Raspberry Pi Pico",
      0x303a: "Espressif",
      0x0483: "STMicroelectronics",
      0x1366: "SEGGER J-Link",
    },
  },

  /* ---------------------------------------------------------------
     INCOMING DATA INTERPRETATION
     "auto" runs the hybrid demux: any valid 12-byte binary frame
     (0xAA sync + XOR checksum) is peeled out of the stream and routed
     to the logic analyzer; every other byte is treated as text.
  --------------------------------------------------------------- */
  parsing: {
    mode: "auto",                 // auto | text | binary | raw
    telemetry: {
      /* Matches  data1=12.5  temp = -3  rpm:1200  */
      pairPattern: "^([A-Za-z_][\\w.]*)\\s*[=:]\\s*(-?\\d+(?:\\.\\d+)?)$",
      separators: [",", ";", "\\t"],
      /* A bare "12,13.5,9" line becomes ch0,ch1,ch2 when true. */
      acceptPositional: true,
      positionalPrefix: "ch",
      maxChannels: 32,
    },
  },

  /* ---------------------------------------------------------------
     TERMINAL
  --------------------------------------------------------------- */
  terminal: {
    maxLines: 20000,            // ring buffer of parsed lines
    maxDomLines: 600,           // lines actually kept in the DOM
    hexRingBytes: 1 << 20,      // 1 MiB rolling byte window for the hex dump
    hexBytesPerRow: 16,
    timestamp: "time-ms",       // time-ms | elapsed | none
    echoTx: true,               // show what we transmit in the log
    localEcho: false,           // echo typed chars before sending
    historySize: 100,           // recalled with ArrowUp / ArrowDown

    lineEndings: [
      { label: "LF",   value: "\n"   },
      { label: "CRLF", value: "\r\n" },
      { label: "CR",   value: "\r"   },
      { label: "None", value: ""     },
    ],
    defaultLineEnding: "\n",

    /* Quick-send buttons under the transmit box. hex:true means the
       string is parsed as whitespace-separated hex bytes. */
    macros: [
      { label: "ping",    data: "ping",          hex: false },
      { label: "status",  data: "status?",       hex: false },
      { label: "reset",   data: "reset",         hex: false },
      { label: "0x01 A5", data: "01 A5",         hex: true  },
    ],
  },

  /* ---------------------------------------------------------------
     GRAPH
  --------------------------------------------------------------- */
  graph: {
    windowPresetsMs: [1000, 5000, 15000, 30000, 60000, 300000],
    defaultWindowMs: 15000,
    maxPointsPerSeries: 1600,   // pixels-worth of data; LOD picks the level
    lineWidth: 1.8,
    bandOpacity: 0.18,          // min/max envelope shading when zoomed out
    autoscale: true,
    autoscalePaddingPct: 12,
    /* Passed straight to SerialBackend.LODChannel */
    lod: { levels: 4, capacityPerLevel: 20000, factor: 16 },
  },

  /* ---------------------------------------------------------------
     LOGIC ANALYZER
  --------------------------------------------------------------- */
  logic: {
    digitalChannels: 8,
    analogChannels: 2,
    analogFullScale: 4095,      // 12-bit ADC
    timebasePresetsMs: [200, 500, 1000, 3000, 6000, 12000, 20000],
    defaultTimebaseMs: 6000,
    channelNames: ["D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7"],
    analogNames: ["A0", "A1"],
    lod: { levels: 3, capacityPerLevel: 40000, factor: 16 },
    trigger: { channel: 0, edge: "rising", mode: "free" }, // free | single
  },

  /* ---------------------------------------------------------------
     PROTOCOL ANALYZER
     I2C/SPI are decoded from the digital channels, so they need to
     know which physical line is which.
  --------------------------------------------------------------- */
  protocol: {
    maxRows: 2000,
    autoDecodeMs: 500,          // re-run I2C/SPI decode this often (0 = manual)
    i2c: { scl: 0, sda: 1 },
    spi: { sclk: 2, mosi: 3, miso: 4, cs: 5 },
  },

  /* ---------------------------------------------------------------
     BUILT-IN SIMULATOR
     Generates a real byte stream through the exact same parse path as
     hardware, so what you see in demo mode is what you get on a device.
  --------------------------------------------------------------- */
  simulator: {
    enabled: true,
    mode: "telemetry",          // telemetry | binary | i2c | spi
    tickMs: 40,
    telemetryChannels: [
      { name: "temp",     base: 25,   amp: 8,    periodMs: 9000,  noise: 0.4 },
      { name: "pressure", base: 1013, amp: 22,   periodMs: 14000, noise: 1.2 },
      { name: "rpm",      base: 2400, amp: 1500, periodMs: 5000,  noise: 30  },
      { name: "current",  base: 1.6,  amp: 1.2,  periodMs: 3500,  noise: 0.05 },
    ],
  },

  /* ---------------------------------------------------------------
     UI
  --------------------------------------------------------------- */
  ui: {
    theme: "dark",              // dark | light
    maxFps: 30,                 // render loop cap; canvases only redraw when visible
    toastMs: 2600,
    showGrid: true,
    autoscroll: true,
    fontScale: 1,
  },

  storage: { key: "sda.prefs.v2" },
};

/* ============================================================================
   Serial Debug Assistant — documentation page behaviour.

   Self-contained: builds its own table of contents from the document, so
   adding a <section> with an <h2> to the HTML needs no change here.

   Nothing on this page talks to a serial port. The only thing shared with the
   app is the theme preference, so switching to light mode in one does not
   leave the other glaring.
============================================================================ */

(function () {
"use strict";

/* Must match `storage.key` in ../config.js. Kept as a literal rather than
   importing config.js so the docs stay loadable on their own. */
const PREFS_KEY = "sda.prefs.v2";

const $  = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

/* ============================================================
   THEME — read and write the app's stored preference
============================================================ */
function readPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; }
  catch (e) { return {}; }
}

function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  $("#themeIcon").textContent = t === "dark" ? "🌙" : "☀";
  $("#themeLabel").textContent = t === "dark" ? "Dark" : "Light";
}

function setTheme(t) {
  applyTheme(t);
  // Merge into the existing object: the app ignores unknown keys but would
  // lose real settings if this overwrote the whole record with {theme}.
  try {
    const p = readPrefs();
    p.theme = t;
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch (e) { /* private mode — theme just won't persist */ }
}

function initTheme() {
  const saved = readPrefs().theme;
  const prefersLight = window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: light)").matches;
  applyTheme(saved || (prefersLight ? "light" : "dark"));

  $("#themeToggle").addEventListener("click", () => {
    setTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });

  // Follow the app if it changes the theme in another tab.
  window.addEventListener("storage", (e) => {
    if (e.key !== PREFS_KEY) return;
    const t = readPrefs().theme;
    if (t) applyTheme(t);
  });
}

/* ============================================================
   TABLE OF CONTENTS
============================================================ */
function slug(text) {
  return text.toLowerCase().replace(/[^\w]+/g, "-").replace(/^-|-$/g, "");
}

function buildToc() {
  const list = $("#tocList");
  const entries = [];

  $$("main section").forEach((sec) => {
    const h2 = $("h2", sec);
    if (!h2) return;
    if (!sec.id) sec.id = slug(h2.textContent);

    entries.push({ id: sec.id, text: h2.textContent.trim(), sub: false, section: sec });

    $$("h3", sec).forEach((h3) => {
      if (!h3.id) h3.id = sec.id + "-" + slug(h3.textContent);
      entries.push({ id: h3.id, text: h3.textContent.trim(), sub: true, section: sec });
    });
  });

  entries.forEach((e) => {
    const a = document.createElement("a");
    a.href = "#" + e.id;
    a.textContent = e.text;
    if (e.sub) a.className = "sub";
    a.dataset.target = e.id;
    list.appendChild(a);
    e.link = a;
  });

  return entries;
}

/* Adds a click-to-link anchor to every heading. */
function addHeadingAnchors() {
  $$("main h2, main h3").forEach((h) => {
    // An h2 carries no id of its own — the id sits on its <section>, which is
    // what the TOC and scroll-spy target — so fall back to that.
    const id = h.id || (h.closest("section") && h.closest("section").id);
    if (!id) return;
    const a = document.createElement("a");
    a.className = "anchor";
    a.href = "#" + id;
    a.textContent = "#";
    a.title = "Link to this section";
    h.appendChild(a);
  });
}

/* ============================================================
   SCROLL SPY
============================================================ */
function initScrollSpy(entries) {
  const targets = entries
    .map((e) => ({ link: e.link, el: document.getElementById(e.id) }))
    .filter((t) => t.el);
  let ticking = false;

  function update() {
    ticking = false;
    const line = 90;                     // just under the sticky header
    let current = targets[0];
    for (const t of targets) {
      if (t.el.offsetParent === null) continue;   // filtered out
      if (t.el.getBoundingClientRect().top <= line) current = t;
      else break;
    }
    // Bottom of the page: the last visible entry should win even if its
    // heading never crosses the line on a short final section.
    if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 4) {
      const visible = targets.filter((t) => t.el.offsetParent !== null);
      if (visible.length) current = visible[visible.length - 1];
    }
    targets.forEach((t) => t.link.classList.toggle("active", t === current));
  }

  window.addEventListener("scroll", () => {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
  window.addEventListener("resize", update);
  update();
}

/* ============================================================
   FILTER
============================================================ */
/**
 * Typographic characters the prose uses but nobody types into a search box:
 * "I²C" must be findable as "i2c", "Δt" as "dt", "µs" as "us".
 */
function normalize(s) {
  return s.toLowerCase()
    .replace(/²/g, "2").replace(/³/g, "3")
    .replace(/[µμ]/g, "u").replace(/[Δδ]/g, "d")
    .replace(/[–—]/g, "-").replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
}

function initFilter(entries) {
  const input = $("#tocSearch");
  const list = $("#tocList");
  let empty = null;

  // Cached once: re-reading textContent of every section on each keystroke
  // is wasted work, and the text never changes.
  const sections = $$("main section").map((sec) => ({ sec, text: normalize(sec.textContent) }));
  entries.forEach((e) => (e.normText = normalize(e.text)));

  input.addEventListener("input", () => {
    const q = normalize(input.value.trim());

    if (!q) {
      $$("main section").forEach((s) => s.classList.remove("hide"));
      entries.forEach((e) => e.link.classList.remove("hide"));
      if (empty) { empty.remove(); empty = null; }
      return;
    }

    let hits = 0;
    sections.forEach((s) => {
      const match = s.text.includes(q);
      s.sec.classList.toggle("hide", !match);
      if (match) hits++;
    });
    entries.forEach((e) => {
      // Keep a heading listed when its own text matches, or when the section
      // it belongs to survived the filter.
      const own = e.normText.includes(q);
      const kept = !e.section.classList.contains("hide");
      e.link.classList.toggle("hide", !(own || kept));
    });

    if (!hits && !empty) {
      empty = document.createElement("div");
      empty.className = "toc-empty";
      empty.textContent = "No matches";
      list.appendChild(empty);
    } else if (hits && empty) {
      empty.remove(); empty = null;
    }
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { input.value = ""; input.dispatchEvent(new Event("input")); input.blur(); }
  });

  // "/" focuses the filter, as long as you are not already typing somewhere.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    e.preventDefault();
    input.focus();
    input.select();
  });
}

/* ============================================================
   CODE BLOCKS — copy to clipboard
============================================================ */
function initCopyButtons() {
  $$("main pre").forEach((pre) => {
    const btn = document.createElement("button");
    btn.className = "copy-btn";
    btn.type = "button";
    btn.textContent = "Copy";
    btn.addEventListener("click", () => {
      const code = $("code", pre);
      const text = (code || pre).innerText;
      const done = () => {
        btn.textContent = "Copied";
        btn.classList.add("done");
        setTimeout(() => { btn.textContent = "Copy"; btn.classList.remove("done"); }, 1400);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => (btn.textContent = "Blocked"));
      } else {
        btn.textContent = "Blocked";
      }
    });
    pre.appendChild(btn);
  });
}

/* ============================================================
   BACK TO TOP
============================================================ */
function initBackToTop() {
  const btn = $("#toTop");
  const jump = (e) => { if (e) e.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); };
  btn.addEventListener("click", jump);
  $("#backTop").addEventListener("click", jump);
  window.addEventListener("scroll", () => {
    btn.classList.toggle("show", window.scrollY > 500);
  }, { passive: true });
}

/* ============================================================
   INIT
============================================================ */
function init() {
  initTheme();
  const entries = buildToc();
  addHeadingAnchors();
  initScrollSpy(entries);
  initFilter(entries);
  initCopyButtons();
  initBackToTop();

  // A deep link into a filtered-out section would land on nothing.
  if (location.hash) {
    const el = document.getElementById(location.hash.slice(1));
    if (el) setTimeout(() => el.scrollIntoView(), 0);
  }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();

})();

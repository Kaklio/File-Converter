// High-fidelity DOCX -> PDF: renders the document with docx-preview (which
// honors Word styles, sizes, colors, spacing, tables, page size/margins and
// de-obfuscates embedded .odttf fonts), paginates at block level using the
// document's own page size, then writes each page as a raster background with
// real (selectable, searchable, linkable) text drawn on top from the same fonts.
import { renderAsync } from "docx-preview";
import { PDFDocument, PDFString, StandardFonts, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import html2canvas from "html2canvas";
import JSZip from "jszip";

const PDF_PX = 0.75; // CSS pixels -> PDF points
const RENDER_SCALE = 2;
const FALLBACK_PAGE = { w: 794, h: 1123 }; // A4 at 96dpi
const NUMBERING_CLASS = /(?:^|\s)[\w-]+-num-\d+-\d+(?:\s|$)/;

// Per-family baseline correction (pt) for fonts whose real Word line layout
// differs from the browser's half-leading placement.
const BASELINE_NUDGE = { "trebuchet ms": 2.35 };

function raf() {
  return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

// docx-preview merges the rPr of a style's linked character style (w:link)
// into the paragraph style, but Word only uses that linkage for style
// bookkeeping. Strip the links so paragraph text keeps its real size.
const DEFAULT_SECTPR =
  '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
  '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" ' +
  'w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>';

// Files edited by non-Word tools often have no w:pgSz, which makes docx-preview
// shrink the section to its content. Word would fall back to a full page.
function ensurePageSize(xml) {
  if (!xml || /<w:pgSz[\s/>]/.test(xml)) return xml;
  if (/<w:sectPr[\s>]/.test(xml)) {
    return xml.replace(/<w:sectPr(\s[^>]*)?>/, (m) => `${m}<w:pgSz w:w="11906" w:h="16838"/>`);
  }
  return xml.replace(/<\/w:body>/, `${DEFAULT_SECTPR}</w:body>`);
}

async function stripLinkedStyles(arrayBuffer) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  let patched = false;
  for (const name of ["word/styles.xml", "word/stylesWithEffects.xml"]) {
    const entry = zip.file(name);
    if (!entry) continue;
    const xml = await entry.async("string");
    const next = xml.replace(/<w:link\b[^>]*\/>/g, "");
    if (next !== xml) {
      zip.file(name, next);
      patched = true;
    }
  }
  for (const name of ["word/document.xml", "word/document2.xml"]) {
    const entry = zip.file(name);
    if (!entry) continue;
    const xml = await entry.async("string");
    const next = ensurePageSize(xml);
    if (next !== xml) {
      zip.file(name, next);
      patched = true;
    }
  }
  return patched ? await zip.generateAsync({ type: "arraybuffer" }) : arrayBuffer;
}

const naturalCache = new Map();

// Chrome's "line-height: normal" uses its own metric choice, which drifts from
// Word's. Read ascender/descender/line gap straight out of the embedded fonts
// so "auto" spacing multiplies the same number Word does.
function decodeDataUrl(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const b64 = dataUrl.slice(comma + 1).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function parseFontMetrics(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = dv.getUint16(4);
  let headOff = 0;
  let hheaOff = 0;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > dv.byteLength) break;
    const tag = String.fromCharCode(
      dv.getUint8(rec),
      dv.getUint8(rec + 1),
      dv.getUint8(rec + 2),
      dv.getUint8(rec + 3)
    );
    const off = dv.getUint32(rec + 8);
    if (tag === "head") headOff = off;
    if (tag === "hhea") hheaOff = off;
  }
  if (!headOff || !hheaOff) return null;
  const upem = dv.getUint16(headOff + 18);
  if (!upem) return null;
  const asc = dv.getInt16(hheaOff + 4);
  const desc = dv.getInt16(hheaOff + 6);
  const gap = dv.getInt16(hheaOff + 8);
  const ratio = (asc - desc + gap) / upem;
  if (!(ratio > 0.5 && ratio < 3)) return null;
  return {
    ratio,
    asc: asc / upem,
    desc: Math.abs(desc) / upem,
  };
}

const FAMILY_RE = /font-family:\s*([^;]+);/;
const SRC_RE = /src:\s*url\(([^)]+)\)/;
const WEIGHT_RE = /font-weight:\s*([^;]+);/;
const STYLE_RE = /font-style:\s*([^;]+);/;

function cleanFamily(value) {
  return (value || "").trim().replace(/^['"]|['"]$/g, "");
}

function cleanWeight(value) {
  const w = (value || "normal").trim().toLowerCase();
  if (w === "bold" || w === "bolder" || parseInt(w, 10) >= 600) return "bold";
  return "normal";
}

function embeddedFontFaces(styleHost) {
  const faces = [];
  const seen = new Set();
  const css = styleHost.textContent || "";
  const re = /@font-face\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const body = m[1];
    const family = cleanFamily(FAMILY_RE.exec(body)?.[1]);
    const src = SRC_RE.exec(body)?.[1];
    if (!family || !src || !src.startsWith("data:")) continue;
    const weight = cleanWeight(WEIGHT_RE.exec(body)?.[1]);
    const style = /italic|oblique/i.test(STYLE_RE.exec(body)?.[1] || "") ? "italic" : "normal";
    const key = `${family}|${weight}|${style}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const bytes = decodeDataUrl(src);
      if (!parseFontMetrics(bytes)) continue;
      faces.push({ key, family, weight, style, bytes });
    } catch {
      /* skip unreadable font */
    }
  }
  return faces;
}

function fontRatio(ratios, family, weight, style) {
  const f = cleanFamily(family).toLowerCase();
  const w = cleanWeight(weight);
  const s = (style || "normal").trim().toLowerCase();
  return ratios.get(`${f}|${w}|${s}`) ?? ratios.get(`${f}|${w}|normal`) ?? null;
}

function familyOf(cs) {
  return cleanFamily((cs.fontFamily || "").split(",")[0]);
}

function measureNatural(el) {
  const probe = document.createElement("span");
  probe.textContent = "Xg";
  probe.style.cssText =
    "display:inline-block;line-height:normal;font:inherit;position:absolute;visibility:hidden;white-space:nowrap;letter-spacing:0";
  el.appendChild(probe);
  const h = probe.getBoundingClientRect().height;
  probe.remove();
  return h;
}

function naturalLineHeight(el, ratios) {
  const cs = getComputedStyle(el);
  const ratio = ratios && fontRatio(ratios, familyOf(cs), cs.fontWeight, cs.fontStyle);
  if (ratio) return ratio * parseFloat(cs.fontSize);
  const key = `${cs.fontFamily}|${cs.fontSize}|${cs.fontWeight}|${cs.fontStyle}`;
  if (!naturalCache.has(key)) naturalCache.set(key, measureNatural(el));
  return naturalCache.get(key);
}

function fixLineHeights(root, ratios) {
  const blocks = root.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote");
  for (const block of blocks) {
    const cs = getComputedStyle(block);
    const size = parseFloat(cs.fontSize);
    const lh = parseFloat(cs.lineHeight);
    if (!(size > 0) || !(lh > 0)) continue;
    const mult = lh / size;
    if (!(mult > 0.4 && mult < 5)) continue;

    const runs = [block, ...block.querySelectorAll("span")]
      .filter((el) => (el.textContent || "").trim())
      .filter((el) => !el.querySelector("span"));
    for (const run of runs) {
      const natural = naturalLineHeight(run, ratios);
      if (natural > 0) run.style.lineHeight = `${(mult * natural).toFixed(2)}px`;
    }
  }
}

// Word's contextualSpacing drops the between-paragraph gap for consecutive
// paragraphs of the same list style; docx-preview always keeps it.
function fixContextualSpacing(root) {
  for (const block of root.querySelectorAll("p")) {
    if (!NUMBERING_CLASS.test(block.className || "")) continue;
    const prev = block.previousElementSibling;
    if (!prev || prev.tagName !== "P" || prev.className !== block.className) continue;
    if (!NUMBERING_CLASS.test(prev.className || "")) continue;
    prev.style.marginBottom = "0px";
    block.style.marginTop = "0px";
  }
}

function countLines(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const tops = new Set();
  for (const r of Array.from(range.getClientRects())) {
    if (r.height < 1) continue;
    tops.add(Math.round(r.top * 2));
  }
  return tops.size;
}

// Word puts list text at the numbering level's indent, reached by a tab after
// the marker. docx-preview keeps the tab but its CSS tab size collapses it, so
// text hugs the bullet; give the marker box the real tab width instead.
function fixListIndents(root, styleHost, ratios) {
  const info = new Map();
  for (const p of root.querySelectorAll("p")) {
    const classes = (p.className || "").split(/\s+/).filter((c) => /-num-\d+-\d+$/.test(c));
    if (!classes.length) continue;
    const cs = getComputedStyle(p);
    const indent = -parseFloat(cs.textIndent);
    if (!(indent > 0)) continue;
    const size = parseFloat(cs.fontSize);
    const mult = size > 0 ? parseFloat(cs.lineHeight) / size : 1.2;
    const run = [...p.querySelectorAll("span")].find((el) => (el.textContent || "").trim());
    const textSize = run ? parseFloat(getComputedStyle(run).fontSize) || size : size;
    const marker = getComputedStyle(p, "::before");
    const markerFamily = cleanFamily((marker.fontFamily || "").split(",")[0]);
    let markerSize = parseFloat(marker.fontSize) || textSize;
    if (Math.abs(markerSize - size) < 0.05) markerSize = textSize;
    // Word sizes symbol bullet fonts with their OS/2 win metrics, taller than
    // what browsers report, and only the marker's line grows (wrapped lines
    // keep the body line height).
    const symbolRatio = /^(symbol|wingdings|wingdings 2|wingdings 3|webdings)$/i.test(markerFamily)
      ? 1.2727
      : null;
    const ratio = fontRatio(ratios, markerFamily, "normal", "normal") || symbolRatio;
    const target = ratio ? mult * ratio * markerSize : 0;
    const bodyLH = run ? parseFloat(getComputedStyle(run).lineHeight) || 0 : 0;
    for (const cls of classes) {
      if (!info.has(cls)) {
        info.set(cls, { w: Math.round(indent * 100) / 100, lh: target, target, bodyLH, sample: p });
      }
    }
  }
  if (!info.size) return;

  const style = document.createElement("style");
  const write = () => {
    style.textContent = [...info]
      .map(([cls, it]) => {
        const extra = it.lh > 0 ? ` line-height: ${it.lh.toFixed(2)}px;` : "";
        return `p.${cls}::before { display: inline-block; width: ${it.w}px; text-indent: 0; tab-size: 0;${extra} }`;
      })
      .join("\n");
  };
  write();
  styleHost.appendChild(style);
  void root.offsetHeight;

  // The marker is an inline-block, so the line box it produces is not exactly
  // its line-height; calibrate against the real laid-out height.
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    for (const it of info.values()) {
      if (!(it.target > 0)) continue;
      const lines = countLines(it.sample);
      if (lines < 1) continue;
      const needed = it.target + (lines - 1) * it.bodyLH;
      const actual = it.sample.getBoundingClientRect().height;
      const delta = needed - actual;
      if (Math.abs(delta) > 0.15) {
        it.lh = Math.max(0, it.lh + delta);
        changed = true;
      }
    }
    if (!changed) break;
    write();
    void root.offsetHeight;
  }
}

function shiftRunBoxes(root) {
  for (const run of root.querySelectorAll("span")) {
    if (!(run.textContent || "").trim() || run.querySelector("span")) continue;
    const nudge = BASELINE_NUDGE[familyOf(getComputedStyle(run)).toLowerCase()];
    if (!nudge) continue;
    run.style.position = "relative";
    run.style.top = `${(-nudge / PDF_PX).toFixed(2)}px`;
  }
}

function planSection(section) {
  const cs = getComputedStyle(section);
  const rect = section.getBoundingClientRect();
  const pageW = rect.width || FALLBACK_PAGE.w;
  const pageH = rect.height || FALLBACK_PAGE.h;
  const padTop = parseFloat(cs.paddingTop) || 0;
  const padBottom = parseFloat(cs.paddingBottom) || 0;
  const available = Math.max(1, pageH - padTop - padBottom);

  const article = section.querySelector(":scope > article");
  const overlays = Array.from(section.children).filter((el) => el !== article);
  const blocks = article ? Array.from(article.children) : [];

  // Use laid-out geometry so collapsed margins and line spacing match Word.
  const origin = blocks.length ? blocks[0].getBoundingClientRect().top : 0;
  const metrics = blocks.map((el) => {
    const r = el.getBoundingClientRect();
    return { el, top: r.top - origin, bottom: r.bottom - origin, h: r.height };
  });

  const pages = [];
  let cur = [];
  let pageStart = 0;
  for (const m of metrics) {
    if (m.h > available) {
      if (cur.length) pages.push({ items: cur, oversized: false });
      cur = [];
      pages.push({ items: [m], oversized: true });
      pageStart = m.top;
      continue;
    }
    if (cur.length && m.bottom - pageStart > available + 0.75) {
      pages.push({ items: cur, oversized: false });
      cur = [];
      pageStart = m.top;
    }
    cur.push(m);
  }
  if (cur.length) pages.push({ items: cur, oversized: false });
  if (!pages.length) pages.push({ items: [], oversized: false });

  return { section, article, overlays, pages, pageW, pageH, available };
}

function buildPage(plan, page, host) {
  const clone = plan.section.cloneNode(false);
  clone.style.minHeight = page.oversized ? "" : `${plan.pageH}px`;
  if (plan.article) {
    const article = plan.article.cloneNode(false);
    for (const it of page.items) article.appendChild(it.el.cloneNode(true));
    clone.appendChild(article);
  }
  for (const ov of plan.overlays) clone.appendChild(ov.cloneNode(true));
  host.appendChild(clone);
  return clone;
}

async function capturePage(el) {
  return await html2canvas(el, {
    scale: RENDER_SCALE,
    backgroundColor: "#ffffff",
    logging: false,
    useCORS: true,
    width: el.offsetWidth,
    height: el.offsetHeight,
    windowWidth: el.offsetWidth,
  });
}

function cropCanvas(canvas, y, h) {
  if (y === 0 && h >= canvas.height) return canvas;
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = Math.ceil(h);
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, 0, y, canvas.width, h, 0, 0, canvas.width, h);
  return out;
}

function parseColorValue(value) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(value || "");
  if (!m) return { r: 0, g: 0, b: 0 };
  return { r: Math.min(1, +m[1] / 255), g: Math.min(1, +m[2] / 255), b: Math.min(1, +m[3] / 255) };
}

function pickFace(faces, cs) {
  if (!faces.length) return null;
  const family = familyOf(cs).toLowerCase();
  const weight = cleanWeight(cs.fontWeight);
  const style = /italic|oblique/i.test(cs.fontStyle || "") ? "italic" : "normal";
  const same = faces.filter((f) => f.family.toLowerCase() === family);
  if (!same.length) return null;
  return (
    same.find((f) => f.weight === weight && f.style === style) ||
    same.find((f) => f.weight === weight) ||
    same.find((f) => f.style === style) ||
    same[0]
  );
}

const SERIF_FAMILY =
  /times|serif|georgia|garamond|cambria|constantia|palatino|book antiqua|liberation serif|dejavu serif/i;

function standardFontFor(family, weight, style) {
  const bold = weight === "bold";
  const italic = style === "italic";
  if (SERIF_FAMILY.test(family || "")) {
    if (bold) return italic ? StandardFonts.TimesRomanBoldItalic : StandardFonts.TimesRomanBold;
    return italic ? StandardFonts.TimesRomanItalic : StandardFonts.TimesRoman;
  }
  if (bold) return italic ? StandardFonts.HelveticaBoldOblique : StandardFonts.HelveticaBold;
  return italic ? StandardFonts.HelveticaOblique : StandardFonts.Helvetica;
}

// A word can be broken across lines (hyphenation or word wrapping). Chrome
// returns one rect per fragment, so split the word at the line boundary and
// draw each fragment at its own position instead of replaying the whole word.
function splitWordFragments(node, word, start) {
  const fullRange = document.createRange();
  fullRange.setStart(node, start);
  fullRange.setEnd(node, start + word.length);
  const fullRects = Array.from(fullRange.getClientRects()).filter((r) => r.width >= 0.5 && r.height >= 1);
  if (fullRects.length <= 1) return [{ text: word, rects: fullRects }];
  if (new Set(fullRects.map((r) => Math.round(r.top * 2))).size <= 1) {
    return [{ text: word, rects: fullRects }];
  }

  const chars = [];
  for (let i = 0; i < word.length; ) {
    const len = word.codePointAt(i) > 0xffff ? 2 : 1;
    chars.push({ start: i, end: i + len });
    i += len;
  }
  const tops = chars.map((ch) => {
    const range = document.createRange();
    range.setStart(node, start + ch.start);
    range.setEnd(node, start + ch.end);
    let best = null;
    for (const r of range.getClientRects()) {
      if (r.height < 1) continue;
      if (!best || r.width > best.width) best = r;
    }
    return best ? Math.round(best.top * 2) : null;
  });
  const fallbackTop = tops.find((t) => t != null);
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] == null) tops[i] = i > 0 ? tops[i - 1] : fallbackTop;
  }
  if (fallbackTop == null) return [{ text: word, rects: fullRects }];

  const fragments = [];
  let groupStart = 0;
  for (let i = 1; i <= chars.length; i++) {
    if (i < chars.length && tops[i] === tops[groupStart]) continue;
    const from = chars[groupStart].start;
    const to = chars[i - 1].end;
    const text = word.slice(from, to);
    const range = document.createRange();
    range.setStart(node, start + from);
    range.setEnd(node, start + to);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width >= 0.5 && r.height >= 1);
    if (text.trim() && rects.length) fragments.push({ text, rects });
    groupStart = i;
  }
  return fragments.length ? fragments : [{ text: word, rects: fullRects }];
}

// Map every word of visible text to its line-box rect, baseline and styling so
// the PDF can carry real, selectable glyphs instead of pixels.
function collectTextRuns(el, faces, metricsByKey) {
  const root = el.getBoundingClientRect();
  const runs = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    const text = node.textContent;
    if (!parent || !text || !text.trim()) continue;
    if (parent.closest("script,style")) continue;
    const cs = getComputedStyle(parent);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
    const sizePx = parseFloat(cs.fontSize);
    if (!(sizePx > 0)) continue;
    const family = familyOf(cs);
    const weight = cleanWeight(cs.fontWeight);
    const style = /italic|oblique/i.test(cs.fontStyle || "") ? "italic" : "normal";
    const face = pickFace(faces, cs);
    const metrics = face ? metricsByKey.get(face.key) : null;
    const color = parseColorValue(cs.color);
    const underline = /underline/.test(cs.textDecorationLine || "");
    const rawSpacing = cs.letterSpacing;
    const letterSpacing = rawSpacing && rawSpacing !== "normal" ? parseFloat(rawSpacing) || 0 : 0;
    const anchor = parent.closest("a");
    const hrefRaw = anchor ? anchor.getAttribute("href") || "" : "";
    const href = hrefRaw && /^(https?:|mailto:|tel:)/i.test(hrefRaw) ? anchor.href : null;
    const wordRe = /\S+/g;
    let match;
    const words = [];
    while ((match = wordRe.exec(text))) {
      words.push(...splitWordFragments(node, match[0], match.index));
    }
    for (const fragment of words) {
      for (const r of fragment.rects) {
        const ascPx = metrics ? metrics.asc * sizePx : r.height * 0.8;
        const descPx = metrics ? metrics.desc * sizePx : r.height * 0.2;
        const baseline = r.top - root.top + (r.height - ascPx - descPx) / 2 + ascPx;
        runs.push({
          word: fragment.text,
          face,
          family,
          weight,
          style,
          href,
          color,
          underline,
          letterSpacing,
          sizePx,
          x: r.left - root.left,
          right: r.right - root.left,
          baseline,
        });
      }
    }
  }
  return runs;
}

function collectLinkRects(el) {
  const root = el.getBoundingClientRect();
  const links = [];
  for (const a of el.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") || "";
    if (!/^(https?:|mailto:|tel:)/i.test(href)) continue;
    for (const r of Array.from(a.getClientRects())) {
      if (r.width < 1 || r.height < 1) continue;
      links.push({
        uri: a.href,
        left: r.left - root.left,
        right: r.right - root.left,
        top: r.top - root.top,
        bottom: r.bottom - root.top,
      });
    }
  }
  return links;
}

// Keep frames, shading, images and list markers in the PNG background but drop
// glyph ink; the real text is drawn on top as vector text.
function hideTextForBackground(el) {
  const parents = new Set();
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.textContent.trim() && node.parentElement) parents.add(node.parentElement);
  }
  for (const parent of parents) {
    parent.style.setProperty("color", "transparent", "important");
    parent.style.setProperty("text-decoration-color", "transparent", "important");
    parent.style.setProperty("text-shadow", "none", "important");
  }

  const rules = [];
  let i = 0;
  for (const block of el.querySelectorAll("p,li,h1,h2,h3,h4,h5,h6")) {
    const before = getComputedStyle(block, "::before");
    const content = before ? before.content : "";
    if (!content || content === "none" || content === "normal" || content === '""') continue;
    const cls = `__docx_marker_${i++}`;
    block.classList.add(cls);
    rules.push(
      `.${cls}::before{color:${before.color} !important;text-decoration-color:${before.color} !important;text-shadow:none !important;}`
    );
  }
  let styleEl = null;
  if (rules.length) {
    styleEl = document.createElement("style");
    styleEl.textContent = rules.join("\n");
    document.head.appendChild(styleEl);
  }
  return () => {
    if (styleEl) styleEl.remove();
  };
}

export async function docxToPdf(file, onProgress = () => {}) {
  const arrayBuffer = await stripLinkedStyles(await file.arrayBuffer());
  onProgress(0.02);

  const styleHost = document.createElement("div");
  const host = document.createElement("div");
  Object.assign(host.style, {
    position: "fixed",
    left: "-20000px",
    top: "0",
    background: "#ffffff",
    zIndex: "-1",
  });
  document.body.append(styleHost, host);

  try {
    await renderAsync(arrayBuffer, host, styleHost, {
      className: "docx",
      inWrapper: false,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      ignoreWidth: false,
      ignoreHeight: false,
      ignoreFonts: false,
      useBase64URL: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      renderAltChunks: false,
      experimental: true,
    });
    onProgress(0.15);

    // docx-preview's experimental tab-stop layout runs on a 500ms timer.
    await new Promise((resolve) => setTimeout(resolve, 650));

    try {
      if (document.fonts?.ready) await document.fonts.ready;
    } catch {
      /* fonts are best-effort */
    }
    await raf();

    const faces = embeddedFontFaces(styleHost);
    const metricsByKey = new Map();
    const fontRatios = new Map();
    for (const face of faces) {
      const metrics = parseFontMetrics(face.bytes);
      if (!metrics) continue;
      metricsByKey.set(face.key, metrics);
      fontRatios.set(face.key, metrics.ratio);
    }
    fixLineHeights(host, fontRatios);
    fixContextualSpacing(host);
    fixListIndents(host, styleHost, fontRatios);
    shiftRunBoxes(host);
    await raf();

    const sections = Array.from(host.querySelectorAll("section.docx"));
    if (!sections.length) throw new Error("Could not render this Word document");

    const plans = sections.map(planSection);
    const totalPages = plans.reduce((n, p) => n + p.pages.length, 0);

    const pdfDoc = await PDFDocument.create();
    pdfDoc.registerFontkit(fontkit);
    const embedded = new Map();
    const fallbackFonts = new Map();

    const getFont = async (face) => {
      if (!face) return null;
      if (embedded.has(face.key)) return embedded.get(face.key);
      let font = null;
      try {
        font = await pdfDoc.embedFont(face.bytes.slice(), { subset: true });
      } catch {
        font = null;
      }
      embedded.set(face.key, font);
      return font;
    };
    const getFallbackFont = async (run) => {
      const name = standardFontFor(run.family, run.weight, run.style);
      if (!fallbackFonts.has(name)) fallbackFonts.set(name, await pdfDoc.embedFont(name));
      return fallbackFonts.get(name);
    };

    let done = 0;
    for (const plan of plans) {
      const pageWpt = plan.pageW * PDF_PX;
      const pageHpt = plan.pageH * PDF_PX;
      const pageSrcPx = plan.pageH * RENDER_SCALE;
      const EPS = 2;

      for (const pagePlan of plan.pages) {
        const el = buildPage(plan, pagePlan, host);
        await raf();
        const runs = collectTextRuns(el, faces, metricsByKey);
        const links = collectLinkRects(el);
        const restore = hideTextForBackground(el);
        const canvas = await capturePage(el);
        restore();

        let y = 0;
        while (y < canvas.height) {
          let sliceH = Math.min(pageSrcPx, canvas.height - y);
          if (canvas.height - (y + sliceH) <= EPS) sliceH = canvas.height - y;
          const src = cropCanvas(canvas, y, sliceH);
          const pdfPage = pdfDoc.addPage([pageWpt, pageHpt]);
          const imgHpt = (sliceH / RENDER_SCALE) * PDF_PX;
          const png = await pdfDoc.embedPng(src.toDataURL("image/png"));
          pdfPage.drawImage(png, { x: 0, y: pageHpt - imgHpt, width: pageWpt, height: imgHpt });

          const y0 = y / RENDER_SCALE;
          const y1 = (y + sliceH) / RENDER_SCALE;
          const underlines = [];

          for (const run of runs) {
            if (run.baseline < y0 || run.baseline >= y1) continue;
            const font = (await getFont(run.face)) || (await getFallbackFont(run));
            if (!font) continue;
            const size = run.sizePx * PDF_PX;
            const x = run.x * PDF_PX;
            const yBase = pageHpt - (run.baseline - y0) * PDF_PX;
            const color = rgb(run.color.r, run.color.g, run.color.b);
            try {
              if (Math.abs(run.letterSpacing) > 0.05) {
                let cx = x;
                for (const ch of run.word) {
                  pdfPage.drawText(ch, { x: cx, y: yBase, size, font, color });
                  cx += font.widthOfTextAtSize(ch, size) + run.letterSpacing * PDF_PX;
                }
              } else {
                pdfPage.drawText(run.word, { x, y: yBase, size, font, color });
              }
            } catch {
              continue;
            }
            if (run.underline) {
              underlines.push({
                y: yBase,
                x1: x,
                x2: x + (run.right - run.x) * PDF_PX,
                size,
                color,
              });
            }
          }

          underlines.sort((a, b) => a.y - b.y || a.x1 - b.x1);
          for (let i = 0; i < underlines.length; i++) {
            const cur = underlines[i];
            let j = i + 1;
            while (j < underlines.length) {
              const next = underlines[j];
              const sameLine = Math.abs(next.y - cur.y) < 0.35;
              const gap = next.x1 - cur.x2;
              const sameColor =
                cur.color.red === next.color.red &&
                cur.color.green === next.color.green &&
                cur.color.blue === next.color.blue;
              if (!sameLine || gap > 4 || gap < -0.5 || !sameColor) break;
              cur.x2 = Math.max(cur.x2, next.x2);
              j++;
            }
            i = j - 1;
            const thickness = Math.max(0.45, cur.size * 0.06);
            const offset = Math.max(0.6, cur.size * 0.1);
            pdfPage.drawLine({
              start: { x: cur.x1, y: cur.y - offset },
              end: { x: cur.x2, y: cur.y - offset },
              thickness,
              color: cur.color,
            });
          }

          for (const link of links) {
            const top = link.top;
            const bottom = link.bottom;
            if (bottom <= y0 || top >= y1) continue;
            const rect = [
              link.left * PDF_PX,
              pageHpt - (Math.min(bottom, y1) - y0) * PDF_PX,
              link.right * PDF_PX,
              pageHpt - (Math.max(top, y0) - y0) * PDF_PX,
            ];
            const annot = pdfDoc.context.obj({
              Type: "Annot",
              Subtype: "Link",
              Rect: rect,
              Border: [0, 0, 0],
              F: 4,
              A: { Type: "Action", S: "URI", URI: PDFString.of(link.uri) },
            });
            pdfPage.node.addAnnot(pdfDoc.context.register(annot));
          }

          y += sliceH;
        }

        el.remove();
        done++;
        onProgress(0.15 + 0.8 * (done / Math.max(1, totalPages)));
        await raf();
      }
    }

    onProgress(1);
    const bytes = await pdfDoc.save({ useObjectStreams: false });
    return new Blob([bytes], { type: "application/pdf" });
  } finally {
    host.remove();
    styleHost.remove();
  }
}

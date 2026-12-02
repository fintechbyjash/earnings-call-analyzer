// Earnings Call Analyzer - all the calculations, in one place, with no network or DOM code.
// Loaded by the site (app.js) and by the tests (tests/core.test.mjs), so what is tested is what runs.

// ----------------------------------------------------------------- dates and fiscal periods
const DAY = 86400e3;
export const toDate = (s) => new Date(`${String(s).slice(0, 10)}T00:00:00Z`);
export const iso = (d) => d.toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / DAY);

// Company fiscal quarter for a period-end date, given the fiscal year end as SEC reports it ("0928" = late September).
// 52/53-week years end a few days either side of the month end, so a date in the first week of a month counts as
// the month before (Apple's quarter ending 2024-12-28 and a quarter ending 2025-01-03 are both "December").
export function fiscalQuarter(periodEnd, fye = "1231") {
  const d = toDate(periodEnd);
  let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  if (d.getUTCDate() <= 7) { m -= 1; if (m === 0) { m = 12; y -= 1; } }
  const fm = fyeMonth(fye);
  const k = (m - fm + 12) % 12;                    // months after the fiscal year ended: 1-3 = Q1 ... 0 = Q4
  const fq = k === 0 ? 4 : Math.ceil(k / 3);
  const fy = k === 0 ? y : (m > fm ? y + 1 : y);
  const out = { fy, fq, key: `${fy}Q${fq}` };
  out.label = quarterLabel(out, fye);
  return out;
}

// Fiscal years ending in January are named either way: Walmart and Nvidia call the year ending Jan 2027 "fiscal 2027",
// most other retailers (Victoria's Secret, Target, Home Depot) call it "fiscal 2026". Such labels show both years.
export const fyeMonth = (fye = "1231") => { const m = Number(String(fye).padStart(4, "0").slice(0, 2)) || 12, d = Number(String(fye).slice(-2)) || 31; return d <= 7 ? (m === 1 ? 12 : m - 1) : m; };
export const splitYear = (fye) => fyeMonth(fye) === 1;
export function quarterLabel(f, fye) { return splitYear(fye) ? `Q${f.fq} FY${f.fy - 1}/${String(f.fy).slice(2)}` : `Q${f.fq} FY${f.fy}`; }

// The fiscal year end in effect for a given period. Companies sometimes change fiscal year (Aehr moved from May to
// December in 2026); each quarter belongs to the year of the next annual report (10-K / 20-F) that covers it.
export function fyeResolver(recent, current = "1231") {
  const ends = (recent?.form || []).map((f, i) => (/^(10-K|20-F|40-F|10-KT)$/.test(f) ? recent.reportDate?.[i] : null)).filter(Boolean).sort();
  const mmdd = (e) => e.slice(5, 7) + e.slice(8, 10);
  return (periodEnd) => {
    const next = ends.find((e) => e >= periodEnd && daysBetween(periodEnd, e) <= 380);
    if (next) return mmdd(next);
    // after the last annual report: keep its calendar until a report under a new one exists, so a quarter in a
    // transition period never takes the name (and storage slot) of an earlier quarter
    return ends.length ? mmdd(ends[ends.length - 1]) : current;
  };
}

// Quarter labels to try with the transcript source, most likely first.
export function quarterKeys(periodEnd, fye) {
  const f = fiscalQuarter(periodEnd, fye);
  const keys = [f.key];
  if (splitYear(fye)) keys.push(`${f.fy - 1}Q${f.fq}`);
  keys.push(calendarQuarter(periodEnd));
  return [...new Set(keys)];
}

export function calendarQuarter(periodEnd) {
  const d = toDate(periodEnd);
  let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  if (d.getUTCDate() <= 7) { m -= 1; if (m === 0) { m = 12; y -= 1; } }
  return `${y}Q${Math.ceil(m / 3)}`;
}

// ----------------------------------------------------------------- text matching
export function norm(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[‘’‚′`´]/g, "'").replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, "-").replace(/ /g, " ").replace(/…/g, "...")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")             // 1,200 -> 1200
    .replace(/[^a-z0-9%$.\s]/g, " ")
    .replace(/\.(?!\d)/g, " ")                      // sentence dots go, decimal points stay
    .replace(/\s+/g, " ").trim();
}

// Where in the transcript a quote appears. Exact match after normalizing punctuation/whitespace first;
// otherwise at least 90% of its 5-word runs must appear, in a single turn (catches a dropped "uh" or a typo fix).
export function findQuote(quote, turns, hint = -1) {
  const q = norm(quote);
  if (q.split(" ").length < 4) return { ok: false, why: "quote too short to check" };
  const nt = turns._norm || (turns._norm = turns.map((t) => norm(t.content)));
  const order = hint >= 0 && hint < nt.length ? [hint, ...nt.keys()] : [...nt.keys()];
  for (const i of order) if (nt[i].includes(q)) return { ok: true, turn: i, exact: true };
  const w = q.split(" "), n = 5;
  if (w.length < n + 2) return { ok: false, why: "quote not found in the transcript" };
  const grams = []; for (let i = 0; i + n <= w.length; i++) grams.push(w.slice(i, i + n).join(" "));
  let best = { score: 0, turn: -1 };
  for (const i of order) {
    let hit = 0; for (const g of grams) if (nt[i].includes(g)) hit++;
    const score = hit / grams.length;
    if (score > best.score) best = { score, turn: i };
    if (score === 1) break;
  }
  if (best.score >= 0.9) return { ok: true, turn: best.turn, exact: false };
  return { ok: false, why: "quote not found in the transcript" };
}

// ----------------------------------------------------------------- numbers
const SCALE = { trillion: 1e12, tn: 1e12, billion: 1e9, bn: 1e9, b: 1e9, million: 1e6, mn: 1e6, mm: 1e6, m: 1e6, thousand: 1e3, k: 1e3 };
const NUM_RE = /((?:us\$|\$|€|£)\s?)?(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s*(%|percent(?:age points?)?|per cent|pp|ppts?|basis points?|bps|bp|trillion|billion|million|thousand|tn|bn|mn|mm|times\b|x\b|[bmk]\b)?/gi;

// Every number in a piece of text, as {v, kind}. Years, quarter labels (Q3, FY25, 1H) and footnote-style
// ordinals are skipped so "fiscal 2025" or "Q3" never count as a claim.
export function numbers(text) {
  const s = String(text || "").replace(/[‐-―−]/g, "-");
  const out = [];
  for (const m of s.matchAll(NUM_RE)) {
    const [all, cur, raw, unitRaw] = m;
    const i = m.index, end = i + all.trimEnd().length, before = s.slice(Math.max(0, i - 3), i), after = s.slice(end, end + 3);
    if (/[a-z]$/i.test(before) && !cur) continue;                      // Q3, FY25, COVID-19, H1 ...
    if (/^(st|nd|rd|th|h\b|q\b)/i.test(after) && !unitRaw) continue;  // 1st, 2nd, 3H
    if (/^(-?[a-z])/i.test(after) && !unitRaw) continue;                // 10-K, 5G-like tokens
    const v = Number(raw.replace(/,/g, ""));
    if (!isFinite(v)) continue;
    const unit = (unitRaw || "").toLowerCase();
    if (!cur && !unit && Number.isInteger(v) && v >= 1990 && v <= 2100 && !raw.includes(",")) continue;  // a year
    let kind = "num", val = v;
    if (/^(%|percent|per cent)$/.test(unit)) kind = "pct";
    else if (/^(percentage point|pp|ppt)/.test(unit)) kind = "pct";
    else if (/^(basis point|bps|bp)/.test(unit)) { kind = "pct"; val = v / 100; }
    else if (unit === "x" || unit === "times") kind = "x";
    else if (SCALE[unit]) val = v * SCALE[unit];
    out.push({ v: val, kind, raw: all.trim() });
  }
  return out;
}

const close = (a, b) => Math.abs(a - b) <= 1e-9 + 1e-9 * Math.max(Math.abs(a), Math.abs(b));   // same number, any notation; no rounding allowed

export function numberIn(n, pool) { return pool.some((p) => p.kind === n.kind && close(p.v, n.v)); }

// Numbers in `text` that are NOT said in `source`. scales: multipliers a bare number in the source may stand for,
// e.g. [1e6] when the document's tables are labelled "(in millions)", so a table cell "22,112" supports "$22,112 million".
export function unsupported(text, source, scales = []) {
  const pool = numbers(source);
  for (const k of scales) for (const p of pool.slice()) if (p.kind === "num" && !/\b(million|billion|thousand|trillion|mn|bn|mm|tn|[bmk])\b/i.test(p.raw)) pool.push({ ...p, v: p.v * k });
  return numbers(text).filter((n) => !numberIn(n, pool));
}
// What the document says its bare table numbers are in.
export function tableScales(turns) {
  const all = turns.map((t) => t.content).join(" ");
  const out = [];
  if (/in millions|\(millions\)|millions of (?:u\.s\. )?dollars|\$ ?millions/i.test(all)) out.push(1e6);
  if (/in thousands|\(thousands\)|thousands of (?:u\.s\. )?dollars|\$ ?thousands|000s omitted/i.test(all)) out.push(1e3);
  if (/in billions|\(billions\)/i.test(all)) out.push(1e9);
  return out;
}

// Years ("through 2054") are claims too, but a line may name the call's own year without quoting it,
// so a year only has to appear somewhere in the transcript.
export const years = (text) => [...String(text || "").matchAll(/(?<![\d$.,])(19[89]\d|20\d\d)(?![\d%])/g)].map((m) => m[1]);

// The model's metric_key must agree with the metric's own name, or the item isn't graded against that line.
const KEY_RULES = {
  revenue: (l) => /revenue|sales|top[- ]line/.test(l) && !/ebitda|income|profit|cash|margin|earnings|ebit\b|growth/.test(l),
  revenue_growth: (l) => /revenue|sales|top[- ]line/.test(l) && /growth|grow|increase|%/.test(l),
  eps_adjusted: (l) => /eps|earnings per (diluted )?share|income per (diluted )?share/.test(l),
  eps_gaap: (l) => /eps|earnings per (diluted )?share|income per (diluted )?share/.test(l),
  gross_margin: (l) => /gross/.test(l),
  operating_margin: (l) => /operating|ebit\b/.test(l) && /margin/.test(l) && !/ebitda/.test(l),
  capex: (l) => /capex|capital expenditure|capital spend|capital investment/.test(l),
  free_cash_flow: (l) => /free cash flow|fcf/.test(l),
};
const KEY_UNITS = { revenue: "usd_millions", revenue_growth: "percent", eps_adjusted: "usd_per_share", eps_gaap: "usd_per_share",
  gross_margin: "percent", operating_margin: "percent", capex: "usd_millions", free_cash_flow: "usd_millions" };
export function checkMetricKey(g) {
  const rule = KEY_RULES[g.metric_key], label = String(g.metric_label || "").toLowerCase();
  const growthOfLevel = /growth|grow|increase|decline/.test(label) && g.metric_key !== "revenue_growth";
  const bad = (rule && !rule(label)) || (KEY_UNITS[g.metric_key] && KEY_UNITS[g.metric_key] !== g.unit) || (growthOfLevel && g.unit === "percent");
  return bad ? { ...g, metric_key: "other" } : g;
}

// ----------------------------------------------------------------- checking the AI summary
// Returns the summary with only the lines that pass, plus a log of what was removed and why.
export function verifySummary(data, turns) {
  const removed = [];
  const allText = turns.map((t) => t.content).join(" ");
  const scales = tableScales(turns);
  let total = 0, kept = 0;
  const check = (p, where) => {
    total++;
    const f = findQuote(p.quote, turns, Number.isInteger(p.turn) ? p.turn : -1);
    if (!f.ok) { removed.push({ where, text: p.text, why: f.why }); return null; }
    const bad = unsupported(p.text, p.quote, scales);
    if (bad.length) { removed.push({ where, text: p.text, why: `${bad.map((b) => b.raw).join(", ")} isn't in the quoted passage` }); return null; }
    const badY = years(p.text).filter((y) => !allText.includes(y));
    if (badY.length) { removed.push({ where, text: p.text, why: `${badY.join(", ")} isn't in the transcript` }); return null; }
    kept++;
    return { ...p, turn: f.turn, exact: f.exact };
  };
  const sections = (data.sections || []).map((s) => ({ title: s.title, points: (s.points || []).map((p) => check(p, s.title)).filter(Boolean) }))
    .filter((s) => s.points.length);
  const names = norm(turns.map((t) => `${t.speaker} ${t.title} ${t.content.slice(0, 400)}`).join(" "));
  const qa = (data.qa || []).map((x) => {
    const c = check({ text: x.answer, quote: x.quote, turn: x.turn }, "Q&A");
    if (!c) return null;
    const qBad = unsupported(x.question, turns.map((t) => t.content).join(" "));
    if (qBad.length) { kept--; removed.push({ where: "Q&A", text: x.question, why: `${qBad.map((b) => b.raw).join(", ")} isn't in the transcript` }); return null; }
    const known = (s) => s && names.includes(norm(s)) ? s : "";
    return { ...x, analyst: known(x.analyst), firm: known(x.firm), turn: c.turn };
  }).filter(Boolean);
  const guidance = (data.guidance || []).map((g) => {
    total++;
    const f = findQuote(g.quote, turns, Number.isInteger(g.turn) ? g.turn : -1);
    if (!f.ok) { removed.push({ where: "Guidance", text: g.metric_label, why: f.why }); return null; }
    const pool = numbers(g.quote);
    for (const k of scales) for (const p of pool.slice()) if (p.kind === "num" && !/\b(million|billion|thousand|trillion|mn|bn|mm|tn|[bmk])\b/i.test(p.raw)) pool.push({ ...p, v: p.v * k });
    const scale = g.unit === "usd_millions" ? 1e6 : 1;
    const kind = g.unit === "percent" ? "pct" : "num";
    for (const v of [g.low, g.high]) {
      if (v == null) continue;
      if (!numberIn({ v: v * scale, kind }, pool)) { removed.push({ where: "Guidance", text: g.metric_label, why: `${v} isn't in the quoted passage` }); return null; }
    }
    if (g.low == null && g.high == null) { removed.push({ where: "Guidance", text: g.metric_label, why: "no number given" }); return null; }
    kept++;
    return { ...checkMetricKey(g), turn: f.turn };
  }).filter(Boolean);
  const noNums = (s) => (s && !numbers(s).length ? s : "");
  return { headline: noNums(data.headline), tone: data.tone ? { label: data.tone.label, reason: noNums(data.tone.reason) } : null,
           sections, qa, guidance, stats: { total, kept, removed: removed.length }, removed };
}

// ----------------------------------------------------------------- prices
// Yahoo chart JSON or {stooq: csv} -> [{d, c}] using the dividend- and split-adjusted close.
export function parsePrices(j) {
  if (j && j.stooq) {
    return j.stooq.trim().split(/\r?\n/).slice(1).map((l) => l.split(",")).filter((r) => r.length >= 5 && isFinite(+r[4]))
      .map((r) => ({ d: r[0], c: +r[4] }));
  }
  const r = j?.chart?.result?.[0];
  if (!r) return [];
  const off = r.meta?.gmtoffset || 0;
  const adj = r.indicators?.adjclose?.[0]?.adjclose, cl = r.indicators?.quote?.[0]?.close;
  const out = [];
  (r.timestamp || []).forEach((ts, i) => {
    const c = (adj && adj[i]) ?? (cl && cl[i]);
    if (c != null && isFinite(c)) out.push({ d: iso(new Date((ts + off) * 1000)), c });
  });
  return out;
}

const firstAfter = (px, date) => { let lo = 0, hi = px.length; while (lo < hi) { const m = (lo + hi) >> 1; if (px[m].d > date) hi = m; else lo = m + 1; } return lo; };
const firstOnOrAfter = (px, date) => { let lo = 0, hi = px.length; while (lo < hi) { const m = (lo + hi) >> 1; if (px[m].d >= date) hi = m; else lo = m + 1; } return lo; };

// Price reaction to one report. Before the open: the report-day close vs the prior close.
// After the close (or when the time isn't published): the next session's close vs the report-day close.
export function reaction(px, reportedDate, reportTime, bench = null) {
  if (!px.length || !reportedDate) return null;
  const pre = /pre/i.test(reportTime || "");
  const day0 = pre ? firstOnOrAfter(px, reportedDate) : firstAfter(px, reportedDate);
  const base = day0 - 1;
  if (base < 0 || day0 >= px.length) return null;
  const out = { timing: pre ? "before open" : (/post/i.test(reportTime || "") ? "after close" : "time not published"), assumed: !/pre|post/i.test(reportTime || ""),
                baseDate: px[base].d, day0Date: px[day0].d, r1: px[day0].c / px[base].c - 1, r3: null, day2Date: null };
  if (day0 + 2 < px.length) { out.r3 = px[day0 + 2].c / px[base].c - 1; out.day2Date = px[day0 + 2].d; }
  if (bench && bench.length) {
    const ret = (a, b) => {
      const ia = firstOnOrAfter(bench, a), ib = firstOnOrAfter(bench, b);
      return bench[ia]?.d === a && bench[ib]?.d === b ? bench[ib].c / bench[ia].c - 1 : null;
    };
    const b1 = ret(out.baseDate, out.day0Date);
    out.x1 = b1 == null ? null : out.r1 - b1;
    const b3 = out.day2Date ? ret(out.baseDate, out.day2Date) : null;
    out.x3 = b3 == null || out.r3 == null ? null : out.r3 - b3;
  }
  return out;
}

// ----------------------------------------------------------------- SEC XBRL
// One concept JSON -> quarterly and annual values "as first reported" (earliest filing for each period).
// Q4 is derived as the fiscal year minus the three reported quarters when the company doesn't file a Q4
// figure, and flagged; per-share values are never derived that way (share counts differ by quarter).
// unit: "USD" / "USD/shares" by default; a foreign filer reporting in another currency gets that currency instead
// (each value carries .cur), so a Taiwanese ADR shows TWD rather than nothing.
export function pickUnit(concept, perShare) {
  const units = Object.keys(concept?.units || {});
  const want = perShare ? "USD/shares" : "USD";
  if (units.includes(want)) return want;
  return units.find((u) => (perShare ? /\/shares$/i.test(u) : /^[A-Z]{3}$/.test(u))) || want;
}
export function secSeries(concept, unit = "USD") {
  if (unit === "auto" || unit === "auto/shares") unit = pickUnit(concept, unit === "auto/shares");
  const tag = concept ? `${concept.taxonomy}:${concept.tag}` : "";
  const cur = unit.split("/")[0];
  const facts = concept?.units?.[unit] || [];
  const byKey = new Map(), all = [];
  for (const f of facts) {
    if (!f.start || !f.end || !/^(10-[QK]|20-F|40-F)/.test(f.form || "")) continue;
    const dur = daysBetween(f.start, f.end);
    const type = dur >= 80 && dur <= 100 ? "Q" : dur >= 350 && dur <= 380 ? "FY" : null;
    if (!type) continue;
    const key = `${type}|${f.start}|${f.end}`;
    all.push({ type, start: f.start, end: f.end, val: f.val, accn: f.accn, filed: f.filed, cur });
    const prev = byKey.get(key);
    if (!prev || f.filed < prev.filed) byKey.set(key, { type, start: f.start, end: f.end, val: f.val, accn: f.accn, form: f.form, filed: f.filed, tag, cur });
  }
  const q = [], fy = [];
  for (const v of byKey.values()) (v.type === "Q" ? q : fy).push(v);
  if (!unit.includes("/")) {
    for (const a of fy) {
      if (q.some((x) => Math.abs(daysBetween(x.end, a.end)) <= 5)) continue;
      const inside = q.filter((x) => daysBetween(a.start, x.start) >= -5 && daysBetween(x.end, a.end) > 20).sort((x, y) => (x.end < y.end ? -1 : 1));
      if (inside.length !== 3) continue;
      const start = iso(new Date(toDate(inside[2].end).getTime() + DAY));
      q.push({ type: "Q", start, end: a.end, val: a.val - inside.reduce((s, x) => s + x.val, 0), accn: a.accn, form: a.form, filed: a.filed, tag, cur, derived: true });
    }
  }
  const sort = (arr) => arr.sort((x, y) => (x.end < y.end ? -1 : 1));
  return { q: sort(q), fy: sort(fy), all };
}

// The prior-year figure as the company shows it next to v in the same filing (restated for divestitures,
// discontinued operations or accounting changes), falling back to the first-reported figure.
export function priorYear(series, v) {
  if (!series || !v) return null;
  const want = iso(new Date(toDate(v.end).getTime() - 364 * DAY));
  const sameFiling = (series.all || []).find((f) => f.accn === v.accn && f.type === (v.type || "Q") && Math.abs(daysBetween(f.end, want)) <= 12);
  if (sameFiling) return { ...sameFiling, restated: true };
  return near(v.type === "FY" ? series.fy : series.q, want, 12);
}

// Several candidate tags (companies switch revenue tags over the years): the most recently used tag wins
// for every period it covers; older periods fall back to the other tags.
export function mergeSeries(list) {
  const ranked = list.filter(Boolean).filter((s) => s.q.length || s.fy.length)
    .sort((a, b) => (lastEnd(b) > lastEnd(a) ? 1 : -1));
  const pick = (kind) => {
    const out = [];
    for (const s of ranked) for (const v of s[kind]) if (!out.some((o) => Math.abs(daysBetween(o.end, v.end)) <= 5)) out.push(v);
    return out.sort((x, y) => (x.end < y.end ? -1 : 1));
  };
  return { q: pick("q"), fy: pick("fy"), all: ranked.flatMap((s) => s.all || []) };
}
const lastEnd = (s) => [...s.q, ...s.fy].reduce((m, v) => (v.end > m ? v.end : m), "");

export const near = (arr, end, tol = 10) => arr.find((v) => Math.abs(daysBetween(v.end, end)) <= tol) || null;

export const filingUrl = (cik, accn) => accn ? `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${String(accn).replace(/-/g, "")}/` : null;

// ----------------------------------------------------------------- earnings reports from SEC filings
// recent = submissions.filings.recent (parallel arrays). An earnings release is an 8-K with Item 2.02
// ("Results of Operations"). Its quarter is the period of the 10-Q / 10-K filed after it; when that isn't filed
// yet, the fiscal quarter that ended most recently (at least 10 days) before the release.
export function secEarnings(recent, fye = "1231") {
  if (!recent?.form) return [];
  const rows = recent.form.map((form, i) => ({ form, filed: recent.filingDate[i], period: recent.reportDate?.[i] || "", items: recent.items?.[i] || "",
    accn: recent.accessionNumber[i], doc: recent.primaryDocument?.[i] || "" }));
  const reports = rows.filter((r) => /^(10-Q|10-K|20-F|40-F)$/.test(r.form) && r.period).sort((a, b) => (a.filed < b.filed ? -1 : 1));
  const ex = (r) => (/\b9\.01\b/.test(r.items) ? 0 : 1);       // with exhibits (the press release) first on the same day
  const releases = rows.filter((r) => r.form === "8-K" && /\b2\.02\b/.test(r.items)).sort((a, b) => (a.filed !== b.filed ? (a.filed < b.filed ? 1 : -1) : ex(a) - ex(b)));
  const out = [], seen = new Set();
  for (const r of releases) {
    const next = reports.find((p) => p.filed >= r.filed && daysBetween(r.filed, p.filed) <= 75 && p.period < r.filed);
    const periodEnd = next ? next.period : lastQuarterEnd(r.filed, fye);
    const f = fiscalQuarter(periodEnd, fye);
    if (seen.has(f.key)) continue;     // one release per quarter (the first one; later 2.02 8-Ks are usually amendments)
    seen.add(f.key);
    out.push({ fiscalDateEnding: periodEnd, reportedDate: r.filed, reportTime: "", reportedEPS: null, estimatedEPS: null, accn: r.accn, source: "sec" });
  }
  return out;
}
function lastQuarterEnd(date, fye) {
  const fm = fyeMonth(fye), d = toDate(date);
  for (let back = 0; back < 6; back++) {
    const m0 = d.getUTCMonth() - back;          // candidate month (0-based, may go negative)
    const y = d.getUTCFullYear() + Math.floor(m0 / 12), m = ((m0 % 12) + 12) % 12 + 1;
    if ((m - fm + 12) % 3 !== 0) continue;
    const end = iso(new Date(Date.UTC(y, m, 0)));
    if (daysBetween(end, date) >= 10) return end;
  }
  return iso(new Date(d.getTime() - 45 * DAY));
}

// Attach the SEC release (8-K, or a foreign filer's 6-K) to each report, so a call without a transcript can fall
// back to the company's own press release.
export function attachReleases(rows, recent) {
  if (!recent?.form) return rows;
  const rel = recent.form.map((form, i) => ({ form, filed: recent.filingDate[i], items: recent.items?.[i] || "", accn: recent.accessionNumber[i] }))
    .filter((r) => (r.form === "8-K" && /\b2\.02\b/.test(r.items)) || r.form === "6-K");
  return rows.map((row) => {
    if (row.accn) return row;
    const near8k = rel.filter((r) => r.form === "8-K" && Math.abs(daysBetween(row.reportedDate, r.filed)) <= 3)
      .sort((a, b) => (/\b9\.01\b/.test(b.items) ? 1 : 0) - (/\b9\.01\b/.test(a.items) ? 1 : 0));
    const near6k = rel.filter((r) => r.form === "6-K" && daysBetween(row.reportedDate, r.filed) >= -1 && daysBetween(row.reportedDate, r.filed) <= 2);
    const hit = near8k[0] || near6k[0];
    return hit ? { ...row, accn: hit.accn } : row;
  });
}

// ----------------------------------------------------------------- history table
// rows: Alpha Vantage quarterlyEarnings; px / spy: parsePrices output; sec: {revenue, epsDil} merged series.
export function history(rows, px, spy, sec, fye) {
  const out = [], fyeOf = typeof fye === "function" ? fye : () => fye;
  for (const r of rows) {
    if (!r.reportedDate || !r.fiscalDateEnding) continue;
    const fq = fiscalQuarter(r.fiscalDateEnding, fyeOf(r.fiscalDateEnding));
    const n = (x) => (x == null || x === "None" || x === "" || !isFinite(+x) ? null : +x);
    const rev = sec?.revenue ? near(sec.revenue.q, r.fiscalDateEnding) : null;
    const revPY = rev && !rev.derived ? priorYear(sec.revenue, rev) : rev ? near(sec.revenue.q, iso(new Date(toDate(rev.end).getTime() - 364 * DAY)), 12) : null;
    const eps = sec?.epsDil ? near(sec.epsDil.q, r.fiscalDateEnding) : null;
    const actual = n(r.reportedEPS), est = n(r.estimatedEPS);
    const surprise = actual != null && est != null ? actual - est : null;
    out.push({
      key: fq.key, label: fq.label, periodEnd: r.fiscalDateEnding, reportedDate: r.reportedDate, reportTime: r.reportTime || "",
      epsActual: actual, epsEst: est, surprise,
      surprisePct: surprise != null && est ? surprise / Math.abs(est) : null,
      result: surprise == null ? null : Math.abs(surprise) < 0.005 ? "In line" : surprise > 0 ? "Beat" : "Miss",
      revenue: rev, revenueYoY: rev && revPY && revPY.val ? rev.val / revPY.val - 1 : null,
      epsGaap: eps,
      move: reaction(px, r.reportedDate, r.reportTime, spy),
    });
  }
  return out.sort((a, b) => (a.reportedDate < b.reportedDate ? 1 : -1));
}

export function stats(h) {
  const withMove = h.filter((x) => x.move);
  const graded = h.filter((x) => x.result);
  const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
  const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const moves = (rs) => rs.filter((x) => x.move).map((x) => x.move.r1);
  return {
    n: h.length, graded: graded.length,
    beats: graded.filter((x) => x.result === "Beat").length, misses: graded.filter((x) => x.result === "Miss").length,
    inline: graded.filter((x) => x.result === "In line").length,
    avgAbs1: avg(withMove.map((x) => Math.abs(x.move.r1))),
    up: withMove.filter((x) => x.move.r1 > 0).length, withMove: withMove.length,
    medBeat: med(moves(graded.filter((x) => x.result === "Beat"))), medMiss: med(moves(graded.filter((x) => x.result === "Miss"))),
    nBeatMove: moves(graded.filter((x) => x.result === "Beat")).length, nMissMove: moves(graded.filter((x) => x.result === "Miss")).length,
    avgSurprisePct: avg(graded.filter((x) => x.surprisePct != null).map((x) => x.surprisePct)),
  };
}

// ----------------------------------------------------------------- guidance scorecard
// How the company numbers its fiscal years, from the quarter label the transcript was found under.
export function fyShiftFor(call, transcriptQuarter) {
  const m = /^(\d{4})Q([1-4])$/.exec(transcriptQuarter || "");
  if (!m || Number(m[2]) !== call.fq) return 0;
  const d = call.fy - Number(m[1]);
  return d === 0 || d === 1 ? d : 0;
}

// actuals = { revenue, epsDil, grossProfit, opIncome, capex } merged SEC series, earnings = AV quarterly rows.
// fyShift: add to the company's own fiscal-year number to get ours (1 for retailers that name a year by its start).
export function gradeGuidance(g0, call, actuals, earnings, fye, fyShift = 0) {
  const g = { ...g0, fiscal_year: g0.fiscal_year + fyShift };
  const res = { ...g0, callKey: call.key, callLabel: call.label, callDate: call.reportedDate };
  const isQ = g.fiscal_quarter >= 1 && g.fiscal_quarter <= 4;
  res.periodLabel = isQ ? `Q${g0.fiscal_quarter} FY${g0.fiscal_year}` : `FY${g0.fiscal_year}`;
  const callFq = fiscalQuarter(call.periodEnd, fye);
  if (g.fiscal_year < callFq.fy || (isQ && g.fiscal_year === callFq.fy && g.fiscal_quarter <= callFq.fq)) {
    return { ...res, status: "skip", note: "Period is not after the call's quarter, so this isn't guidance." };
  }
  const label = `${g.metric_label}`.toLowerCase();
  if (/organic|constant currency|\bcc\b|comparable|same[- ]store|\bex[- ]|excluding|adjusted/.test(label) && g.metric_key !== "eps_adjusted")
    return { ...res, status: "manual", note: "Company-specific measure: compare it with the company's own release." };
  const byKey = (series) => {
    const arr = isQ ? series?.q : series?.fy;
    return (arr || []).find((v) => { const f = fiscalQuarter(v.end, fye); return f.fy === g.fiscal_year && (!isQ || f.fq === g.fiscal_quarter); }) || null;
  };
  const prior = (series) => {
    const arr = isQ ? series?.q : series?.fy;
    return (arr || []).find((v) => { const f = fiscalQuarter(v.end, fye); return f.fy === g.fiscal_year - 1 && (!isQ || f.fq === g.fiscal_quarter); }) || null;
  };
  let actual = null, src = [], unit = g.unit, note = "";
  const k = g.metric_key, gaapOnly = g.basis === "non_gaap";
  if (k === "revenue" && unit === "usd_millions") { const v = byKey(actuals.revenue); if (v) { actual = v.val / 1e6; src = [v]; if (v.derived) note = "Q4 = fiscal year minus Q1-Q3 (10-K)."; } }
  else if (k === "revenue_growth" && unit === "percent") {
    const v = byKey(actuals.revenue), p = v ? priorYear(actuals.revenue, { ...v, type: isQ ? "Q" : "FY" }) || prior(actuals.revenue) : null;
    if (v && p && p.val) { actual = (v.val / p.val - 1) * 100; src = [v, p]; note = "Reported growth vs the same period a year earlier, as shown in the same SEC filing."; }
  } else if (k === "eps_gaap" || (k === "eps_adjusted" && g.basis === "gaap")) {
    const v = byKey(actuals.epsDil); if (v) { actual = v.val; src = [v]; }
  } else if (k === "eps_adjusted") {
    const rows = (earnings || []).filter((r) => r.reportedEPS != null && r.reportedEPS !== "None").map((r) => ({ r, f: fiscalQuarter(r.fiscalDateEnding, fye) }))
      .filter((x) => x.f.fy === g.fiscal_year && (!isQ || x.f.fq === g.fiscal_quarter));
    if (isQ && rows.length === 1) { actual = +rows[0].r.reportedEPS; note = "Adjusted EPS as tracked by Alpha Vantage (same basis as consensus)."; }
    if (!isQ && rows.length === 4) { actual = rows.reduce((s, x) => s + +x.r.reportedEPS, 0); note = "Sum of the four quarters' adjusted EPS (Alpha Vantage); the company's own full-year figure can differ by a cent from rounding."; }
  } else if ((k === "gross_margin" || k === "operating_margin") && unit === "percent" && !gaapOnly) {
    const num = byKey(k === "gross_margin" ? actuals.grossProfit : actuals.opIncome), den = byKey(actuals.revenue);
    if (num && den && den.val) { actual = (num.val / den.val) * 100; src = [num, den]; note = "GAAP, from the 10-Q/10-K."; }
  } else if (k === "capex" && unit === "usd_millions" && !isQ) {
    const v = byKey(actuals.capex); if (v) { actual = v.val / 1e6; src = [v]; note = "Purchases of property, plant and equipment (cash flow statement)."; }
  } else {
    return { ...res, status: "manual", note: k === "free_cash_flow" ? "Free cash flow definitions differ by company, so it isn't auto-graded." : "Not auto-graded: no standard SEC line item for this measure." };
  }
  if (actual == null) {
    const reported = (earnings || []).some((r) => { const f = fiscalQuarter(r.fiscalDateEnding, fye); return f.fy > g.fiscal_year || (f.fy === g.fiscal_year && (isQ ? f.fq >= g.fiscal_quarter : f.fq === 4)); });
    return { ...res, status: reported ? "nodata" : "pending", note: reported ? (note || "Reported, but the matching figure isn't in the SEC data for this basis.") : "Not reported yet." };
  }
  const lo = g.low, hi = g.high;
  const eps = Math.max(Math.abs(hi ?? lo ?? 0), 1) * 1e-6;
  let status;
  if (lo != null && hi != null && Math.abs(hi - lo) <= eps) status = actual > hi + eps ? "above" : actual < lo - eps ? "below" : "met";
  else if (hi != null && actual > hi + eps) status = "above";
  else if (lo != null && actual < lo - eps) status = "below";
  else status = "within";
  const mid = lo != null && hi != null ? (lo + hi) / 2 : lo ?? hi;
  return { ...res, status, actual, mid, vsMid: mid ? actual / mid - 1 : null, src, note };
}

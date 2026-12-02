// Earnings Call Analyzer - front end. Routing, data loading and rendering; the maths lives in core.js.
import * as C from "./core.js?v=10";

const app = document.getElementById("app");
const DEFAULT_API = "https://earnings-call-api.rajgandhij.workers.dev";
let API = DEFAULT_API;
const apiReady = fetch("api.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : {})).then((j) => { if (j.api) API = j.api.replace(/\/$/, ""); }).catch(() => {});

// ----------------------------------------------------------------- small helpers
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, el = document) => el.querySelector(sel);
const fmtDate = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");
const pct = (v, dp = 1, sign = true) => (v == null || !isFinite(v) ? "—" : `${sign && v > 0 ? "+" : ""}${(v * 100).toFixed(dp)}%`);
const usd = (v, dp = 2) => (v == null || !isFinite(v) ? "—" : `${v < 0 ? "−" : ""}$${Math.abs(v).toFixed(dp)}`);
const big = (v, cur = "USD") => {
  if (v == null || !isFinite(v)) return "—";
  const a = Math.abs(v), s = v < 0 ? "−" : "", c = cur && cur !== "USD" ? `${cur} ` : "$";
  return a >= 1e12 ? `${s}${c}${(a / 1e12).toFixed(2)}T` : a >= 1e9 ? `${s}${c}${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${s}${c}${(a / 1e6).toFixed(1)}M` : `${s}${c}${a.toLocaleString()}`;
};
const cls = (v) => (v == null ? "" : v > 0 ? "pos" : v < 0 ? "neg" : "");
const live = (msg) => { const el = document.getElementById("sr-live"); if (el) el.textContent = msg; };

async function api(path) {
  await apiReady;
  let r;
  try { r = await fetch(API + path, path.startsWith("/api/earnings") || path.startsWith("/api/call") ? { cache: "no-store" } : {}); }
  catch (_) { throw Object.assign(new Error("Can't reach the data service. Check your connection and try again."), { code: "network" }); }
  const ct = r.headers.get("Content-Type") || "";
  const body = ct.includes("json") ? await r.json().catch(() => ({})) : await r.text();
  if (!r.ok) throw Object.assign(new Error(body?.error || `Request failed (${r.status})`), { status: r.status, code: body?.code });
  return body;
}

// The Worker answers {status: "queued"} while a GitHub runner fetches from Alpha Vantage; wait for it.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(path, onWait) {
  const t0 = Date.now();
  for (;;) {
    const d = await api(path);
    if (d?.status !== "queued") return d;
    if (Date.now() - t0 > 180e3) throw new Error("Alpha Vantage is taking longer than usual. Refresh the page in a minute.");
    onWait?.(Math.round((Date.now() - t0) / 1000));
    await wait(2500);
  }
}
let waitNote = null;   // set by a page to show "fetching…" progress
const note = (sec) => { if (waitNote) waitNote(sec); };

// ----------------------------------------------------------------- step-by-step progress (same look as Model Builder)
// steps: [[label, typical seconds], ...]. at(i) marks everything before i done and i as the current step;
// mark(i) ticks one step off on its own (for steps that run side by side).
function progress(el, steps, label) {
  const t0 = Date.now(), state = steps.map(() => "todo");
  let since = Date.now(), msg = "", timer = null;
  const total = steps.reduce((a, [, w]) => a + w, 0);
  const draw = () => {
    if (!el.isConnected) return stop();
    const now = state.indexOf("now");
    let done = steps.reduce((a, [, w], i) => a + (state[i] === "done" ? w : 0), 0);
    if (now >= 0) done += Math.min(0.9, (Date.now() - since) / 1000 / steps[now][1]) * steps[now][1];
    const frac = Math.max(0.03, Math.min(1, done / total)), el2 = (Date.now() - t0) / 1000;
    const left = Math.round(total - done);
    const eta = state.every((x) => x === "done") ? "" : left > 4 ? `about ${left}s left` : el2 < total * 2.5 ? "almost done" : "taking longer than usual";
    el.innerHTML = `<ol class="progress">${steps.map(([s], i) => `<li class="${state[i] === "done" ? "done" : state[i] === "now" ? "now" : ""}"${state[i] === "now" ? ' aria-current="step"' : ""}>${esc(s)}</li>`).join("")}</ol>
      <div class="pbar" role="progressbar" aria-label="Progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(frac * 100)}"><span style="width:${(frac * 100).toFixed(1)}%"></span></div>
      <p class="note" style="margin:6px 0 0">${esc(label)} · ${Math.round(el2)}s elapsed${eta ? ` · ${eta}` : ""}${msg ? ` · ${msg}` : ""}</p>`;
  };
  const stop = () => { clearInterval(timer); timer = null; };
  const api = {
    at(i, m) { for (let j = 0; j < steps.length; j++) state[j] = j < i ? "done" : j === i ? "now" : state[j] === "done" ? "done" : "todo"; since = Date.now(); if (m !== undefined) msg = m; draw(); },
    mark(i) { state[i] = "done"; if (!state.includes("now")) { const n = state.indexOf("todo"); if (n >= 0) { state[n] = "now"; since = Date.now(); } } draw(); },
    note(m) { msg = m; draw(); },
    finish() { state.fill("done"); draw(); stop(); },
    stop,
  };
  timer = setInterval(draw, 1000);
  return api;
}

const memo = new Map();
const doneCalls = new Map();      // calls with a finished snapshot, so switching back is instant
const once = (key, fn) => { if (!memo.has(key)) memo.set(key, fn().catch((e) => { memo.delete(key); throw e; })); return memo.get(key); };

// ----------------------------------------------------------------- data
const tickers = () => once("tickers", async () => {
  const j = await api("/api/tickers");
  const f = j.fields || ["cik", "name", "ticker", "exchange"];
  const ix = (k) => f.indexOf(k);
  // every company SEC lists with a ticker: NYSE, Nasdaq, NYSE American / Arca (shown as NYSE), Cboe and OTC
  const rank = { NYSE: 0, Nasdaq: 0, CBOE: 1, OTC: 2 };
  return (j.data || []).map((r) => ({ cik: r[ix("cik")], name: r[ix("name")], ticker: String(r[ix("ticker")]).toUpperCase(),
      exchange: r[ix("exchange")] || "US", ln: String(r[ix("name")]).toLowerCase() }))
    .filter((x) => x.ticker && x.cik)
    .sort((a, b) => (rank[a.exchange] ?? 3) - (rank[b.exchange] ?? 3));   // listed shares before OTC lines of the same name
});
const exLabel = (x) => (x === "OTC" ? "OTC markets" : x === "CBOE" ? "Cboe" : x === "US" ? "US" : x);


const company = (t) => once(`co:${t}`, async () => {
  const list = await tickers();
  const hit = list.find((x) => x.ticker === t);
  if (!hit) throw Object.assign(new Error(`${t} isn't in SEC's list of US-traded companies. Check the ticker (class shares use a dash, e.g. BRK-B).`), { code: "unknown" });
  const sub = await api(`/api/sec/submissions?cik=${hit.cik}`);
  const recent = sub.filings?.recent || null;
  const foreign = !!recent?.form?.some((f) => f === "20-F" || f === "40-F") && !recent.form.includes("10-K");
  const fye = sub.fiscalYearEnd || "1231";
  return { ...hit, name: sub.name || hit.name, fye, fyeOf: C.fyeResolver(recent, fye), sic: sub.sicDescription || "", recent, foreign };
});

const earnings = (t) => once(`earn:${t}`, () => poll(`/api/earnings?t=${t}`, note));

// Earnings reports for a company: Alpha Vantage's history (with consensus) when it has one, otherwise the
// company's own SEC earnings filings, so every SEC filer has a list of reports even past the daily quota.
const earnRows = (co) => once(`rows:${co.ticker}`, async () => {
  let av = null, avError = null;
  try { av = await earnings(co.ticker); } catch (e) { avError = e; }
  const avRows = (av?.quarterlyEarnings || []).filter((r) => r.reportedDate && r.fiscalDateEnding);
  if (avRows.length) return { rows: C.attachReleases(avRows, co.recent), source: "av" };
  const sec = C.secEarnings(co.recent, co.fye);
  if (sec.length) return { rows: sec, source: "sec", avError };
  if (avError) throw avError;
  return { rows: [], source: "none" };
});

async function callList(co) {
  const { rows } = await earnRows(co);
  const todayIso = new Date().toISOString().slice(0, 10);
  return rows.filter((r) => r.reportedDate && r.reportedDate <= todayIso && r.fiscalDateEnding)
    .slice(0, 12).map((r) => {
      const fy = co.fyeOf(r.fiscalDateEnding);
      const f = C.fiscalQuarter(r.fiscalDateEnding, fy);
      return { ...f, fye: fy, periodEnd: r.fiscalDateEnding, reportedDate: r.reportedDate, reportTime: r.reportTime, accn: r.accn || "",
               cq: C.quarterKeys(r.fiscalDateEnding, fy).slice(1).join(",") };
    });
}

const callData = (t, c, cachedOnly = false) => {
  const run = () => (cachedOnly ? api : (p) => poll(p, note))(`/api/call?t=${t}&q=${c.key}&cq=${c.cq}${cachedOnly ? "&cached=1" : ""}`);
  if (cachedOnly) return run();
  return once(`call:${t}:${c.key}`, run);
};

const REV_TAGS = ["us-gaap/RevenueFromContractWithCustomerExcludingAssessedTax", "us-gaap/Revenues", "us-gaap/SalesRevenueNet",
  "us-gaap/RevenueFromContractWithCustomerIncludingAssessedTax", "us-gaap/RevenuesNetOfInterestExpense"];
const IFRS_REV_TAGS = ["ifrs-full/Revenue", "ifrs-full/RevenueFromContractsWithCustomers"];
const concept = (cik, tag) => once(`c:${cik}:${tag}`, () => api(`/api/sec/concept?cik=${cik}&tag=${tag}`).catch((e) => (e.status === 404 ? null : Promise.reject(e))));
const secData = (co) => once(`sec:${co.cik}`, async () => {
  const ifrs = co.foreign;
  const [revs, eps, gp, oi, capex] = await Promise.all([
    Promise.all((ifrs ? [...IFRS_REV_TAGS, ...REV_TAGS] : REV_TAGS).map((t) => concept(co.cik, t))),
    concept(co.cik, ifrs ? "ifrs-full/DilutedEarningsLossPerShare" : "us-gaap/EarningsPerShareDiluted"),
    concept(co.cik, ifrs ? "ifrs-full/GrossProfit" : "us-gaap/GrossProfit"),
    concept(co.cik, ifrs ? "ifrs-full/ProfitLossFromOperatingActivities" : "us-gaap/OperatingIncomeLoss"),
    concept(co.cik, ifrs ? "ifrs-full/PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities" : "us-gaap/PaymentsToAcquirePropertyPlantAndEquipment"),
  ]);
  const s = (c, u) => (c ? C.secSeries(c, u) : null);
  return { revenue: C.mergeSeries(revs.map((c) => s(c, "auto"))), epsDil: s(eps, "auto/shares") || { q: [], fy: [] },
           grossProfit: s(gp, "auto"), opIncome: s(oi, "auto"), capex: s(capex, "auto") };
});
const prices = (t) => once(`px:${t}`, async () => C.parsePrices(await api(`/api/prices?t=${t}`)));

// ----------------------------------------------------------------- router
const route = () => location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
window.addEventListener("hashchange", render);

async function render() {
  const [a, b, c, d] = route();
  document.querySelectorAll("nav a").forEach((el) => el.classList.toggle("on", el.getAttribute("href") === `#/${a || ""}`));
  hideTip();
  try {
    if (!a) return home();
    if (a === "method") return method();
    if (a === "c" && b) {
      if (!(shell && shell.t === b.toUpperCase())) window.scrollTo(0, 0);
      return companyPage(b.toUpperCase(), c || "call", d);
    }
    location.hash = "#/";
  } catch (e) { fail(e); }
}

function fail(e, el = app) {
  el.innerHTML = `<div class="callout warn-c"><b>Something went wrong.</b> ${esc(e.message || e)}</div>`;
}

// ----------------------------------------------------------------- home
function home() {
  document.title = "Earnings Call Analyzer — JJ Rajgandhi";
  app.innerHTML = `
    <section class="hero"><h1>Read any earnings call in five minutes</h1>
      <p>Pick any company traded in the US (NYSE, Nasdaq, Cboe or OTC) and one of its recent earnings reports. You get the full transcript, a one-to-three page snapshot where every line is checked against what was actually said, how the stock reacted to each report, and a scorecard of the guidance management gave against what the company later reported to the SEC.</p></section>
    <div class="gen-box"><div class="gen-row">
      <div class="gen-input"><label class="sr-only" for="q">Company or ticker</label>
        <input id="q" autocomplete="off" spellcheck="false" placeholder="Any US-traded company or ticker, e.g. Cheniere, BRK-B, TSM" aria-autocomplete="list" aria-controls="sugg">
        <div id="sugg" class="sugg" role="listbox" hidden></div></div>
      <button class="btn primary big" id="go">Open</button></div>
      <div id="home-prog" class="card" style="padding:14px 18px;margin-top:14px" hidden></div>
      <div class="examples" id="ready"></div>
      <p class="note" id="ready-note" style="margin:10px 0 0">Any SEC-registered company traded in the US works: NYSE, Nasdaq, Cboe or OTC. One nobody has opened yet takes about a minute the first time, then opens instantly for everyone.</p>
    </div>
    <div class="grid3" style="margin-top:34px">
      ${[["1 · The call", "Full transcript by speaker, searchable, and a snapshot of results, outlook, drivers, margins, capital allocation, risks and the analyst Q&A. Every line links to the passage it came from."],
         ["2 · Market reaction", "EPS against consensus and the stock's move after each report, timed to the right session (before the open or after the close), next to the S&P 500. Revenue and GAAP EPS from the 10-Q/10-K."],
         ["3 · Guidance scorecard", "Every revenue, EPS, margin and capex target management gave on a call, graded against what the company later reported to the SEC."]]
        .map(([h, p]) => `<div class="card" style="padding:16px 18px"><b>${h}</b><p class="muted" style="margin:6px 0 0;font-size:14px">${p}</p></div>`).join("")}
    </div>`;
  const q = $("#q"), sugg = $("#sugg");
  let pick = [];
  let opening = false;
  const open = async (t) => {
    if (!t || opening) return;
    t = t.toUpperCase();
    opening = true; $("#go").disabled = true; sugg.hidden = true;
    const box = $("#home-prog");
    box.hidden = false;
    const prog = progress(box, CO_STEPS, t);
    try { await loadCompany(t, prog); if (box.isConnected) location.hash = `#/c/${t}`; }
    catch (e) { prog.stop(); if (box.isConnected) box.innerHTML = `<div class="callout warn-c" style="margin:0">${esc(e.message || e)}</div>`; }
    finally { opening = false; const g = $("#go"); if (g) g.disabled = false; }
  };
  const go = async () => {
    const v = q.value.trim(); if (!v) return;
    if (pick[0]) return open(pick[0].ticker);
    open(v.replace(/\s.*$/, ""));
  };
  let tmr = null;
  q.addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(suggest, 90); });
  async function suggest() {
    const v = q.value.trim().toLowerCase();
    if (!v) { sugg.hidden = true; pick = []; return; }
    let list;
    try { list = await tickers(); } catch (e) { sugg.hidden = true; return; }
    const exact = list.filter((x) => x.ticker.toLowerCase() === v);
    const starts = list.filter((x) => x.ticker.toLowerCase().startsWith(v) && !exact.includes(x));
    const named = [];
    for (const x of list) { if (x.ln.includes(v) && !exact.includes(x) && !starts.includes(x)) { named.push(x); if (named.length >= 8) break; } }
    pick = [...exact, ...starts.slice(0, 4), ...named].slice(0, 8);
    sugg.innerHTML = pick.map((x, i) => `<div class="sg" role="option" data-t="${esc(x.ticker)}" id="sg${i}"><b>${esc(x.ticker)}</b>${esc(x.name)} <span class="note">${esc(exLabel(x.exchange))}</span></div>`).join("");
    sugg.hidden = !pick.length;
  }
  sugg.addEventListener("mousedown", (e) => { const el = e.target.closest(".sg"); if (el) open(el.dataset.t); });
  q.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); if (e.key === "Escape") sugg.hidden = true; });
  q.addEventListener("blur", () => setTimeout(() => (sugg.hidden = true), 150));
  $("#go").addEventListener("click", go);
  api("/api/ready").then((r) => {
    const box = $("#ready");
    if (!box || !r?.companies?.length) return;
    box.innerHTML = `<span class="note" style="align-self:center">Ready to open instantly:</span>` + r.companies.map((c) =>
      `<button class="chip" data-t="${esc(c.ticker)}">${esc(c.ticker)}${c.calls ? `<span>${c.calls} report${c.calls === 1 ? "" : "s"}</span>` : ""}</button>`).join("");
    box.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => open(b.dataset.t)));
  }).catch(() => {});
  q.focus();
  tickers().catch(() => {});
}

// ----------------------------------------------------------------- company shell
// Company lookup with visible steps; everything is memoized, so the company page opens instantly afterwards.
const CO_STEPS = [["Finding the company in SEC's list", 2], ["Reading its SEC filings for the fiscal calendar", 2],
  ["Loading earnings history (a company's first visit fetches it from Alpha Vantage, about 30 seconds)", 25]];
async function loadCompany(t, prog) {
  prog.at(0);
  await tickers();
  prog.at(1);
  const co = await company(t);
  prog.at(2);
  const mine = (sec) => { prog.note(`fetching from Alpha Vantage… ${sec}s`); };
  waitNote = mine;
  try { const calls = await callList(co); prog.finish(); return { co, calls }; }
  finally { if (waitNote === mine) waitNote = null; }
}

let shell = null;   // the company header stays on screen while tabs and calls change underneath it
const TABS = [["call", "1", "The call"], ["reaction", "2", "Market reaction"], ["guidance", "3", "Guidance scorecard"]];
const idle = (fn) => (window.requestIdleCallback || ((f) => setTimeout(f, 300)))(fn);

async function companyPage(t, tab, q) {
  if (!(shell && shell.t === t && document.body.contains(shell.el))) {
    shell = null;
    app.innerHTML = `<div class="card" style="padding:18px 22px;margin-top:28px;max-width:720px" id="coprog"></div>`;
    const prog = progress($("#coprog"), CO_STEPS, t);
    let co, calls;
    try { ({ co, calls } = await loadCompany(t, prog)); } catch (e) { prog.stop(); return fail(e); }
    if ((route()[1] || "").toUpperCase() !== t) return;          // the visitor already went somewhere else
    document.title = `${co.ticker} earnings calls — Earnings Call Analyzer`;
    app.innerHTML = `
      <div class="dhead" style="margin-top:28px"><div>
        <a class="crumb" href="#/">← Search</a>
        <h1 style="margin:6px 0 2px"><span class="tk">${esc(co.ticker)}</span> ${esc(co.name)}</h1>
        <div class="sub muted">${esc(exLabel(co.exchange))}${co.sic ? ` · ${esc(co.sic)}` : ""} · fiscal year ends ${fyeText(co.fye)}${co.foreign ? " · foreign filer (20-F)" : ""}</div></div></div>
      <nav class="tabs" aria-label="Sections">${TABS.map(([k, n, l]) => `<a data-k="${k}" href="#/c/${co.ticker}/${k}"><span class="n">${n}</span>${l}</a>`).join("")}</nav>
      <div id="pane"></div>`;
    shell = { t, co, calls, el: app.querySelector(".dhead") };
    // warm the other tabs in the background so switching to them is instant
    if (calls.length) idle(() => { prices(t).catch(() => {}); prices("SPY").catch(() => {}); secData(co).catch(() => {}); });
  }
  const { co, calls } = shell;
  app.querySelectorAll(".tabs a").forEach((a) => {
    const on = a.dataset.k === tab;
    a.classList.toggle("on", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    if (a.dataset.k === "call" && tab === "call" && q) a.href = `#/c/${co.ticker}/call/${q}`;
  });
  const old = $("#pane");
  const pane = document.createElement("div");
  pane.id = "pane";
  pane.style.minHeight = `${old ? old.offsetHeight : 0}px`;     // no collapse-and-jump while the new tab loads
  old ? old.replaceWith(pane) : app.appendChild(pane);
  if (!calls.length) { pane.innerHTML = `<div class="callout">Alpha Vantage has no earnings history for ${esc(co.ticker)}, so there are no calls to show.</div>`; return; }
  try {
    if (tab === "reaction") await reactionTab(pane, co, calls);
    else if (tab === "guidance") await guidanceTab(pane, co, calls);
    else await callTab(pane, co, calls, q);
  } catch (e) { if (pane.isConnected) fail(e, pane); }
  finally { pane.style.minHeight = ""; }
}

const fyeText = (f) => { const m = Number(String(f).slice(0, 2)), d = Number(String(f).slice(2)); return new Date(Date.UTC(2001, m - 1, d)).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }); };
const callOption = (c) => `${c.label} — reported ${fmtDate(c.reportedDate)}`;

// ----------------------------------------------------------------- tab 1: the call
async function callTab(pane, co, calls, qKey) {
  const q$ = (sel) => pane.querySelector(sel);
  const c = calls.find((x) => x.key === qKey) || calls[0];
  pane.innerHTML = `
    <div class="callbar">
      <label class="sr-only" for="callsel">Earnings call</label>
      <select id="callsel">${calls.map((x) => `<option value="${x.key}" ${x.key === c.key ? "selected" : ""}>${esc(callOption(x))}</option>`).join("")}</select>
      <div class="toggle" role="tablist"><button class="on" data-v="snap" role="tab" aria-selected="true">Snapshot</button><button data-v="tx" role="tab" aria-selected="false">Full transcript</button></div>
      <button class="btn no-print" id="print">Print / save PDF</button>
    </div>
    <div id="callbody"><div id="snapv"><div class="card" style="padding:18px 22px" id="callprog"></div></div><div id="txv" hidden></div></div>`;
  q$("#callsel").addEventListener("change", (e) => { history.replaceState(null, "", `#/c/${co.ticker}/call/${e.target.value}`); companyPage(co.ticker, "call", e.target.value); });
  q$("#print").addEventListener("click", () => { showView("snap"); window.print(); });
  const views = pane.querySelectorAll(".toggle button");
  const showView = (v) => {
    views.forEach((b) => { b.classList.toggle("on", b.dataset.v === v); b.setAttribute("aria-selected", b.dataset.v === v); });
    const s = q$("#snapv"), x = q$("#txv"); if (s) s.hidden = v !== "snap"; if (x) x.hidden = v !== "tx";
  };
  views.forEach((b) => b.addEventListener("click", () => showView(b.dataset.v)));
  const body = q$("#callbody");

  const key = `${co.ticker}:${c.key}`;
  const callPath = `/api/call?t=${co.ticker}&q=${c.key}&cq=${c.cq}`;
  const relPath = c.accn ? `/api/call?t=${co.ticker}&q=${c.key}&src=release&ref=${co.cik}/${c.accn}` : null;
  let d = doneCalls.get(key), prog = null;
  if (!d) {
    prog = progress(q$("#callprog"), [["Checking for a saved analysis", 1], ["Starting a fetch job on GitHub", 15], ["Fetching the call transcript (Alpha Vantage) or the press release (SEC)", 12],
      ["Writing the snapshot with Gemini (free tier, can take a minute)", 45], ["Checking every line against the source", 1]], `${co.ticker} · ${c.label}`);
    // one source end to end: saved copy -> fetch job -> document -> snapshot
    const run = async (path) => {
      prog.at(0);
      let r = await api(`${path}&cached=1`);
      if (r.status === "not_cached") { prog.at(1); r = await poll(`${path}&summary=0`, (sec) => { if (sec >= 12) prog.at(2); }); }
      if (!pane.isConnected || r.status !== "ok") return r;
      if (!r.summary) {
        txReady(r.transcript);
        prog.at(3, `the ${r.transcript.kind === "release" ? "press release" : "transcript"} is ready: open it now while the snapshot is written`);
        r = await poll(path);
      }
      return r;
    };
    try {
      try { d = await run(callPath); }
      catch (e) { if (!(relPath && /av_|quota/.test(e.code || ""))) throw e; d = { status: "unavailable", why: e.message }; }
      if (d.status !== "ok" && relPath && pane.isConnected) {
        prog.note("no call transcript available: reading the earnings press release the company filed with the SEC instead");
        d = await run(relPath);
      }
    } catch (e) { prog.stop(); return pane.isConnected && fail(e, q$("#snapv")); }
    if (!pane.isConnected) return prog.stop();
    prog.at(4);
  }
  if (d.status !== "ok") {
    prog?.stop();
    q$("#snapv").innerHTML = `<div class="callout">There's no call transcript for ${esc(co.ticker)}'s ${esc(c.label)} report (${fmtDate(c.reportedDate)})${c.accn ? ", and its SEC earnings filing has no readable press release" : " and no earnings press release was found in its SEC filings for that date"}. Many small companies don't hold calls. Try another quarter, or see <a href="#/c/${co.ticker}/reaction">Market reaction</a> for the reported numbers.</div>`;
    return;
  }
  const turns = d.transcript.turns;
  const v = d.summary ? C.verifySummary(d.summary.data, turns) : null;
  if (d.summary) doneCalls.set(key, d);
  prog?.finish();
  if (!q$("#txfind")) txReady(d.transcript);
  if (d.transcript.kind === "release") pane.querySelector('.toggle button[data-v="tx"]').textContent = "Press release";
  q$("#snapv").innerHTML = v ? snapshotHtml(co, c, v, d.summary, turns) : `<div class="callout warn-c">The snapshot couldn't be written just now${d.summaryError?.code === "gem_quota" ? " (today's free AI quota is used up)" : " (the free AI service was busy)"}. The full transcript is ready.
      <button class="btn sm primary" id="retry" style="margin-left:8px">Try again</button> <button class="btn sm" id="seetx">Read the transcript</button></div>`;
  if (!v) { q$("#retry")?.addEventListener("click", () => companyPage(co.ticker, "call", c.key)); q$("#seetx")?.addEventListener("click", () => showView("tx")); }
  else keyNumbers(co, c).then((html) => { const box = q$("#keynums"); if (box) box.innerHTML = html; }).catch(() => { const box = q$("#keynums"); if (box) box.remove(); });

  function txReady(tr) {
    q$("#txv").innerHTML = transcriptHtml(tr, c);
    const fi = q$("#txfind");
    let tmr = null;
    fi.addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(() => findTx(fi, tr.turns), 140); });
  }
  function findTx(fi, turns) {
    const term = fi.value.trim();
    let hits = 0;
    body.querySelectorAll(".turn").forEach((el) => {
      const i = +el.dataset.i, p = el.querySelector("p"), text = turns[i].content;
      if (!term) { if (p.querySelector("mark")) p.textContent = text; el.hidden = false; return; }
      const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      const m = text.match(re);
      el.hidden = !m; hits += m ? m.length : 0;
      p.innerHTML = m ? esc(text).replace(new RegExp(esc(term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), (x) => `<mark>${x}</mark>`) : esc(text);
    });
    q$("#txcount").textContent = term ? `${hits} match${hits === 1 ? "" : "es"}` : "";
  }

  body.addEventListener("click", (e) => {
    const b = e.target.closest(".src-btn");
    if (!b) return;
    const box = b.parentElement.querySelector(".qline");
    if (!box) return jump(+b.dataset.turn, b.dataset.q);
    box.hidden = !box.hidden; b.textContent = box.hidden ? "source" : "hide";
  });
  const jump = (i, quote) => {
    showView("tx");
    const el = document.getElementById(`turn-${i}`);
    if (!el) return;
    const p = el.querySelector("p");
    p.innerHTML = highlight(d.transcript.turns[i].content, quote);
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1600);
  };
  body.addEventListener("click", (e) => { const a = e.target.closest("[data-jump]"); if (a) { e.preventDefault(); jump(+a.dataset.jump, a.dataset.q); } });

  live(`${co.ticker} ${c.label} call loaded`);
}

function highlight(text, quote) {
  if (!quote) return esc(text);
  const words = quote.split(/\s+/).filter(Boolean);
  // find the shortest span of the original text that normalizes to (most of) the quote
  const nq = C.norm(quote);
  const idx = C.norm(text).indexOf(nq);
  if (idx >= 0) {
    // map normalized position back: walk the original text, normalizing word by word
    const tokens = [...text.matchAll(/\S+/g)];
    for (let s = 0; s < tokens.length; s++) {
      let acc = "";
      for (let e = s; e < Math.min(tokens.length, s + words.length + 12); e++) {
        acc = C.norm(text.slice(tokens[s].index, tokens[e].index + tokens[e][0].length));
        if (acc.length >= nq.length) {
          if (acc.startsWith(nq) || acc === nq) {
            const a = tokens[s].index, b = tokens[e].index + tokens[e][0].length;
            return `${esc(text.slice(0, a))}<mark>${esc(text.slice(a, b))}</mark>${esc(text.slice(b))}`;
          }
          break;
        }
      }
    }
  }
  return esc(text);
}

function snapshotHtml(co, c, v, summary, turns) {
  const pts = (arr) => `<ul class="pts">${arr.map((p) => `<li>${esc(p.text)}<button class="src-btn" data-turn="${p.turn}" data-q="${esc(p.quote)}" title="Show the quote this line comes from">source</button>
      <span class="qline" hidden>“${esc(p.quote)}” — <a href="#" data-jump="${p.turn}" data-q="${esc(p.quote)}">${esc(turns[p.turn]?.speaker || "transcript")}${turns[p.turn]?.title ? `, ${esc(turns[p.turn].title)}` : ""}</a></span></li>`).join("")}</ul>`;
  const g = v.guidance.length ? `<h3>Guidance given on this call</h3><div class="scroll"><table><thead><tr><th>Metric</th><th>Period</th><th class="r">Guidance</th><th>Change</th></tr></thead><tbody>
      ${v.guidance.map((x) => `<tr><td>${esc(x.metric_label)}${x.basis !== "unspecified" ? ` <span class="note">${x.basis === "gaap" ? "GAAP" : "non-GAAP"}</span>` : ""}</td><td>${x.fiscal_quarter ? `Q${x.fiscal_quarter} ` : ""}FY${x.fiscal_year}</td>
        <td class="r num">${guideText(x)}</td><td>${esc(x.change === "unclear" ? "—" : x.change)}</td></tr>`).join("")}</tbody></table></div>` : "";
  const qa = v.qa.length ? `<h3>Analyst Q&amp;A</h3><dl class="qa">${v.qa.map((x) => `<dt>${esc(x.question)} <span class="who">${esc([x.analyst, x.firm].filter(Boolean).join(", "))}</span></dt>
      <dd>${esc(x.answer)}<button class="src-btn" data-turn="${x.turn}" data-q="${esc(x.quote)}">source</button><span class="qline" hidden>“${esc(x.quote)}” — <a href="#" data-jump="${x.turn}" data-q="${esc(x.quote)}">${esc(turns[x.turn]?.speaker || "transcript")}</a></span></dd>`).join("")}</dl>` : "";
  const removed = v.removed.length ? `<details class="removed"><summary>${v.removed.length} line${v.removed.length === 1 ? "" : "s"} removed because they couldn't be matched to the source</summary>
      <ul>${v.removed.map((r) => `<li><b>${esc(r.where)}:</b> ${esc(r.text)} <span class="note">— ${esc(r.why)}</span></li>`).join("")}</ul></details>` : "";
  return `<article class="card snap">
    <div class="note" style="margin-bottom:6px">${esc(co.ticker)} · ${esc(c.label)} ${d_kind(turns) === "release" ? "earnings press release" : "earnings call"} · reported ${fmtDate(c.reportedDate)}</div>
    ${v.headline ? `<h2 class="hl">${esc(v.headline)}</h2>` : ""}
    <div class="meta">${v.tone ? `<span class="tone ${esc(v.tone.label)}">Tone: ${esc(v.tone.label)}</span>${v.tone.reason ? `<span>${esc(v.tone.reason)}</span>` : ""}` : ""}
      <span class="verified" title="Each line's quote was found in the transcript and every number in the line appears in its quote">${v.stats.kept} of ${v.stats.total} lines verified against the ${d_kind(turns) === "release" ? "press release" : "transcript"}</span></div>
    ${/post-earnings|prepared remarks (?:are|were|have been) (?:posted|published|available)|q&a[- ]only/i.test(turns.slice(0, 3).map((t) => t.content).join(" "))
      ? `<p class="note" style="margin:-8px 0 14px">This call was a Q&amp;A session; the company published its prepared remarks separately, so headline figures come from the filings below rather than the call.</p>` : ""}
    <div id="keynums" class="kn"><div class="note">Loading the quarter's reported numbers…</div></div>
    ${v.sections.map((s) => `<h3>${esc(s.title)}</h3>${pts(s.points)}`).join("")}
    ${g}${qa}${removed}
    <p class="srcs">${d_kind(turns) === "release" ? `Source: the company's earnings press release filed with the SEC (${turns.length} passages).` : `Transcript: Alpha Vantage (${turns.length} speaker turns).`} Snapshot written by ${esc(summary.model)} on ${fmtDate(summary.created.slice(0, 10))}, then checked in your browser: a line is shown only if its quote is in the transcript and every number in it appears in that quote. Click “source” on any line to see the passage.</p>
  </article>`;
}

// The quarter's headline numbers from the filings and market data (the call itself may not state them).
async function keyNumbers(co, c) {
  const [er, px, spy, sec] = await Promise.all([earnRows(co), prices(co.ticker).catch(() => []), prices("SPY").catch(() => []), secData(co).catch(() => null)]);
  const row = C.history(er.rows, px, spy, sec, co.fyeOf).find((r) => r.key === c.key);
  if (!row) return "";
  const cell = (k, v, sub) => `<div class="kn-c"><div class="k">${k}</div><div class="v num">${v}</div>${sub ? `<div class="note">${sub}</div>` : ""}</div>`;
  const fl = row.revenue ? C.filingUrl(co.cik, row.revenue.accn) : null;
  return `<div class="kn-g">
      ${!row.revenue && co.foreign ? cell("Revenue", "—", "foreign filers report quarterly figures only in their press release (6-K); see the snapshot") : cell("Revenue", row.revenue ? (fl ? `<a href="${fl}" target="_blank" rel="noopener">${big(row.revenue.val, row.revenue.cur)}</a>` : big(row.revenue.val, row.revenue.cur)) + (row.revenue.derived ? "*" : "") : "—", row.revenueYoY != null ? `${pct(row.revenueYoY)} year over year` : "")}
      ${cell("Adjusted EPS", usd(row.epsActual), row.epsEst != null ? `vs ${usd(row.epsEst)} consensus${row.result ? ` · <span class="res ${row.result.split(" ")[0]}">${row.result}</span>` : ""}` : "")}
      ${cell("GAAP diluted EPS", row.epsGaap ? usd(row.epsGaap.val) : "—", row.epsGaap ? "10-Q / 10-K" : "")}
      ${cell("Stock, 1 day", row.move ? `<span class="${cls(row.move.r1)}">${pct(row.move.r1)}</span>` : "—", row.move?.x1 != null ? `${pct(row.move.x1)} vs S&amp;P 500 · ${esc(row.move.timing)}` : "")}
    </div><div class="note" style="margin-top:6px">From SEC filings, Alpha Vantage and Yahoo Finance. Growth compares with the prior year as restated in the same filing. <a href="#/c/${co.ticker}/reaction">Every quarter →</a></div>`;
}

const d_kind = (turns) => (turns[0]?.speaker === "Press release" ? "release" : "call");

function guideText(x) {
  const f = (n) => (n == null ? "" : x.unit === "usd_millions" ? (Math.abs(n) >= 1000 ? `$${(n / 1000).toFixed(n % 100 ? 2 : 1)}B` : `$${n.toLocaleString()}M`)
    : x.unit === "usd_per_share" ? `$${n.toFixed(2)}` : x.unit === "percent" ? `${n}%` : String(n));
  if (x.low != null && x.high != null) return x.low === x.high ? f(x.low) : `${f(x.low)} – ${f(x.high)}`;
  return x.low != null ? `≥ ${f(x.low)}` : `≤ ${f(x.high)}`;
}

function transcriptHtml(tr, c) {
  return `<div class="card tx">
    <div class="tx-tools"><label class="sr-only" for="txfind">Search the transcript</label><input id="txfind" placeholder="Search (e.g. margin, China, buyback)"><span id="txcount" class="note"></span>
      <span class="note">${tr.turns.length} turns · ${tr.turns.reduce((s, t) => s + t.content.split(/\s+/).length, 0).toLocaleString()} words</span></div>
    ${tr.turns.map((t, i) => `<div class="turn ${/operator/i.test(t.speaker) ? "op" : ""}" id="turn-${i}" data-i="${i}"><div class="who">${esc(t.speaker || "Speaker")}<span>${esc(t.title)}</span><span class="ix">#${i}</span></div><p>${esc(t.content)}</p></div>`).join("")}
    <p class="note" style="padding:12px 22px">Source: ${tr.kind === "release"
      ? `the earnings press release ${esc(tr.form || "")} filed with the SEC${tr.url ? `: <a href="${esc(tr.url)}" target="_blank" rel="noopener">open the original ↗</a>` : ""}`
      : `Alpha Vantage earnings call transcript, ${esc(tr.quarter || c.key)}${tr.requested && tr.quarter && tr.requested !== tr.quarter ? ` (requested ${esc(tr.requested)})` : ""}`}.</p>
  </div>`;
}

// ----------------------------------------------------------------- tab 2: market reaction
async function reactionTab(pane, co, calls) {
  const q$ = (sel) => pane.querySelector(sel);
  pane.innerHTML = `<div class="card" style="padding:18px 22px" id="rxprog"></div>`;
  const prog = progress(q$("#rxprog"), [["EPS estimates and actuals (Alpha Vantage)", 1], [`${co.ticker} daily prices (Yahoo Finance)`, 3], ["S&P 500 prices for comparison (SPY)", 3],
    ["Revenue and GAAP EPS from the 10-Qs and 10-Ks (SEC EDGAR)", 4], ["Lining up each report with its price move", 1]], `${co.ticker} · market reaction`);
  prog.at(0);
  const tick = (i) => (x) => { prog.mark(i); return x; };
  const [er, px, spy, sec] = await Promise.all([earnRows(co).then(tick(0)), prices(co.ticker).catch(() => []).then(tick(1)), prices("SPY").catch(() => []).then(tick(2)),
    secData(co).catch(() => null).then(tick(3))]);
  const e = { quarterlyEarnings: er.rows };
  prog.finish();
  if (!pane.isConnected) return;
  const h = C.history((e.quarterlyEarnings || []).slice(0, 24), px, spy, sec, co.fyeOf).filter((r) => r.reportedDate <= new Date().toISOString().slice(0, 10));
  const s = C.stats(h);
  const sel = location.hash.split("/")[4];
  const chartRows = h.filter((r) => r.move).slice(0, 16).reverse();
  pane.innerHTML = `
    ${er.source === "sec" ? `<div class="callout">Alpha Vantage ${er.avError?.code === "av_quota" ? "is out of free requests for today" : "has no earnings history for this company"}, so report dates come from ${esc(co.ticker)}'s SEC earnings filings (8-K Item 2.02) and consensus EPS isn't shown. Price moves assume the release came after the close (†).</div>` : ""}
    <div class="tiles">
      <div class="tile"><div class="k">EPS beat rate</div><div class="v">${s.graded ? `${s.beats}/${s.graded}` : "—"}</div><div class="note">${s.graded ? `${Math.round((s.beats / s.graded) * 100)}% of reports beat consensus${s.inline ? `; ${s.inline} in line` : ""}` : "no consensus data"}</div></div>
      <div class="tile"><div class="k">Average move</div><div class="v">${s.avgAbs1 == null ? "—" : `±${(s.avgAbs1 * 100).toFixed(1)}%`}</div><div class="note">absolute 1-day move, ${s.withMove} reports</div></div>
      <div class="tile"><div class="k">Up after report</div><div class="v">${s.withMove ? `${s.up}/${s.withMove}` : "—"}</div><div class="note">reports followed by a 1-day gain</div></div>
      <div class="tile"><div class="k">Median move: beat / miss</div><div class="v">${pct(s.medBeat)} / ${pct(s.medMiss)}</div><div class="note">${s.nBeatMove} beats, ${s.nMissMove} misses</div></div>
    </div>
    <section class="card" style="margin-bottom:22px"><div class="card-h"><h2>1-day move after each report</h2><span class="note">oldest → newest</span></div>
      <div class="mv-chart">${moveChart(chartRows)}</div>
      <div class="legend-row"><span><i style="background:var(--up)"></i>Stock up</span><span><i style="background:var(--down)"></i>Stock down</span><span>B = EPS beat · M = miss · = in line</span></div></section>
    <section class="card"><div class="card-h"><h2>Report by report</h2><span class="note">${h.length} quarters</span></div>
      <div class="scroll"><table class="hist">
        <thead><tr><th>Quarter</th><th>Reported</th><th class="r">EPS est.</th><th class="r">EPS actual</th><th class="r">Surprise</th><th>Result</th>
          <th class="r">Revenue</th><th class="r">YoY</th><th class="r">GAAP EPS</th><th class="r">1-day</th><th class="r">vs S&amp;P</th><th class="r">3-day</th></tr></thead>
        <tbody>${h.map((r) => rowHtml(r, co, calls, sel)).join("")}</tbody></table></div></section>
    <div class="srcs">
      <b>How each number is measured.</b> EPS estimate and actual: Alpha Vantage (adjusted EPS, the same basis as the consensus it is compared with). Revenue and GAAP diluted EPS: SEC EDGAR XBRL from the company's 10-Q / 10-K (20-F for foreign filers, in their own currency), as first reported; YoY compares with the prior-year figure shown in the same filing, so divestitures and restatements don't distort it; a Q4 marked * is the fiscal year minus Q1–Q3 from the 10-K. Price moves use dividend- and split-adjusted closes (Yahoo Finance): a report before the open is measured from the prior close to that day's close; a report after the close from that day's close to the next session's close; † means the release time wasn't published, so after the close is assumed. vs S&amp;P = the stock's move minus SPY's over the same sessions. 3-day = close of the third session after the report vs the same base. Hover a move to see the exact closing dates used. Click a quarter to open its call.
    </div>`;
  bindChartTips(pane, chartRows);
}

function rowHtml(r, co, calls, sel) {
  const m = r.move;
  const call = calls.find((c) => c.key === r.key);
  const fl = r.revenue ? C.filingUrl(co.cik, r.revenue.accn) : null;
  return `<tr class="${sel === r.key ? "cur" : ""}">
    <td>${call ? `<a href="#/c/${co.ticker}/call/${r.key}" title="Open this call">${esc(r.label)}</a>` : esc(r.label)}<div class="note">ended ${fmtDate(r.periodEnd)}</div></td>
    <td>${fmtDate(r.reportedDate)}<div class="note">${m ? esc(m.timing) + (m.assumed ? " †" : "") : esc(r.reportTime || "")}</div></td>
    <td class="r num">${usd(r.epsEst)}</td><td class="r num">${usd(r.epsActual)}</td>
    <td class="r num ${cls(r.surprise)}">${r.surprise == null ? "—" : `${usd(r.surprise)}${r.surprisePct != null ? `<div class="note">${pct(r.surprisePct)}</div>` : ""}`}</td>
    <td>${r.result ? `<span class="res ${r.result.split(" ")[0]}">${r.result}</span>` : "—"}</td>
    <td class="r num">${r.revenue ? `${fl ? `<a href="${fl}" target="_blank" rel="noopener" title="${esc(r.revenue.form)} filed ${esc(r.revenue.filed)} · ${esc(r.revenue.tag)}">${big(r.revenue.val, r.revenue.cur)}</a>` : big(r.revenue.val, r.revenue.cur)}${r.revenue.derived ? "*" : ""}` : "—"}</td>
    <td class="r num ${cls(r.revenueYoY)}">${pct(r.revenueYoY)}</td>
    <td class="r num">${r.epsGaap ? (r.epsGaap.cur && r.epsGaap.cur !== "USD" ? `${r.epsGaap.cur} ${r.epsGaap.val.toFixed(2)}` : usd(r.epsGaap.val)) : "—"}</td>
    <td class="r num ${cls(m?.r1)}" ${m ? `title="Close ${esc(m.baseDate)} → close ${esc(m.day0Date)}"` : ""}>${m ? pct(m.r1) : "—"}</td>
    <td class="r num ${cls(m?.x1)}">${m ? pct(m.x1) : "—"}</td>
    <td class="r num ${cls(m?.r3)}" ${m?.day2Date ? `title="Close ${esc(m.baseDate)} → close ${esc(m.day2Date)}"` : ""}>${m ? pct(m.r3) : "—"}</td></tr>`;
}

function moveChart(rows) {
  if (!rows.length) return `<p class="note">No price data around the report dates.</p>`;
  const W = 720, H = 220, L = 44, R = 8, T = 10, B = 34;
  const max = Math.max(0.02, ...rows.map((r) => Math.abs(r.move.r1)));
  const step = max > 0.15 ? 0.1 : max > 0.06 ? 0.05 : 0.02;
  const top = Math.ceil(max / step) * step;
  const y = (v) => T + ((top - v) / (2 * top)) * (H - T - B);
  const bw = (W - L - R) / rows.length, w = Math.min(28, bw * 0.6);
  const ticks = []; for (let v = -top; v <= top + 1e-9; v += step) ticks.push(+v.toFixed(4));
  const bar = (x, v) => {
    const y0 = y(0), y1 = y(v), h = Math.abs(y1 - y0), r = Math.min(4, h, w / 2);
    if (h < 0.5) return `<rect x="${x - w / 2}" y="${y0 - 0.5}" width="${w}" height="1" fill="var(--ink-3)"/>`;
    const xl = x - w / 2, xr = x + w / 2;
    return v > 0
      ? `<path d="M${xl},${y0} V${y1 + r} Q${xl},${y1} ${xl + r},${y1} H${xr - r} Q${xr},${y1} ${xr},${y1 + r} V${y0} Z" fill="var(--up)"/>`
      : `<path d="M${xl},${y0} V${y1 - r} Q${xl},${y1} ${xl + r},${y1} H${xr - r} Q${xr},${y1} ${xr},${y1 - r} V${y0} Z" fill="var(--down)"/>`;
  };
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="1-day stock move after each of the last ${rows.length} earnings reports">
    ${ticks.map((v) => `<line class="${v === 0 ? "zero" : "grid"}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v > 0 ? "+" : ""}${Math.round(v * 100)}%</text>`).join("")}
    ${rows.map((r, i) => { const x = L + bw * i + bw / 2; return `<g class="bar" data-i="${i}"><rect class="hit" x="${L + bw * i}" y="${T}" width="${bw}" height="${H - T - B + 26}"/>${bar(x, r.move.r1)}
      <text x="${x}" y="${H - B + 14}" text-anchor="middle">${r.label.replace(/ FY(\d\d)(\d\d)/, " '$2")}</text><text x="${x}" y="${H - B + 27}" text-anchor="middle">${r.result === "Beat" ? "B" : r.result === "Miss" ? "M" : r.result ? "=" : ""}</text></g>`; }).join("")}
  </svg>`;
}

const tip = document.getElementById("tip");
function hideTip() { if (tip) tip.hidden = true; }
function bindChartTips(root, rows) {
  root.querySelectorAll(".mv-chart .bar").forEach((g) => {
    const r = rows[+g.dataset.i];
    const show = (ev) => {
      tip.innerHTML = `<div>${esc(r.label)} · reported ${fmtDate(r.reportedDate)}</div>
        <div>1-day <b>${pct(r.move.r1)}</b> · vs S&amp;P <b>${pct(r.move.x1)}</b></div>
        <div>EPS <b>${usd(r.epsActual)}</b> vs <b>${usd(r.epsEst)}</b> est. ${r.result ? `(${r.result})` : ""}</div>`;
      tip.hidden = false;
      const x = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
      tip.style.left = `${x}px`; tip.style.top = `${ev.clientY + 14}px`;
      g.classList.add("sel");
    };
    g.addEventListener("mousemove", show);
    g.addEventListener("mouseleave", () => { hideTip(); g.classList.remove("sel"); });
  });
}

// ----------------------------------------------------------------- tab 3: guidance scorecard
async function guidanceTab(pane, co, calls) {
  const q$ = (sel) => pane.querySelector(sel);
  pane.innerHTML = `<div class="card" style="padding:18px 22px" id="gdprog"></div>`;
  const recent = calls.slice(0, 8);
  const prog = progress(q$("#gdprog"), [[`Loading the ${recent.length} most recent calls that are already analyzed`, 3], ["Reported results from the 10-Qs and 10-Ks (SEC EDGAR)", 4],
    ["Adjusted EPS history (Alpha Vantage)", 1], ["Grading every target against what was reported", 1]], `${co.ticker} · guidance scorecard`);
  prog.at(0);
  const tick = (i) => (x) => { prog.mark(i); return x; };
  const [sec, e, cached] = await Promise.all([
    secData(co).then(tick(1)), earnRows(co).then((r) => ({ quarterlyEarnings: r.source === "av" ? r.rows : [] })).then(tick(2)),
    Promise.all(recent.map(async (c) => {
      const d = await callData(co.ticker, c, true).catch(() => null);
      if (d?.status === "ok" && d.summary) return d;
      if (!c.accn) return d;
      const r = await api(`/api/call?t=${co.ticker}&q=${c.key}&src=release&ref=${co.cik}/${c.accn}&cached=1`).catch(() => null);
      return r?.status === "ok" && r.summary ? r : d;
    })).then(tick(0)),
  ]);
  prog.finish();
  if (!pane.isConnected) return;
  const draw = (results) => {
    if (!pane.isConnected) return;
    const items = [];
    const done = [], todo = [];
    results.forEach((d, i) => {
      const c = recent[i];
      if (d && d.status === "ok" && d.summary) {
        done.push(c);
        const v = C.verifySummary(d.summary.data, d.transcript.turns);
        const shift = C.fyShiftFor(c, d.transcript.quarter);
        for (const g of v.guidance) items.push(C.gradeGuidance(g, c, sec, e.quarterlyEarnings, c.fye || co.fye, shift));
      } else if (!d || d.status !== "unavailable") todo.push(c);
    });
    const shown = items.filter((x) => x.status !== "skip");
    const graded = shown.filter((x) => ["above", "within", "met", "below"].includes(x.status));
    const cnt = (k) => graded.filter((x) => (Array.isArray(k) ? k.includes(x.status) : x.status === k)).length;
    pane.innerHTML = `
      ${todo.length ? `<div class="callout">${done.length ? `${done.length} of the last ${recent.length} earnings reports are analyzed.` : "None of this company's recent earnings reports have been analyzed yet."}
        <button class="btn sm primary" id="more" style="margin-left:8px">Analyze ${Math.min(4, todo.length)} more report${Math.min(4, todo.length) === 1 ? "" : "s"}</button>
        <span class="note" style="margin-left:6px">About a minute each. Call transcripts use the site's free daily Alpha Vantage requests; SEC press releases are free.</span><div id="moreprog" class="note"></div></div>` : ""}
      <div class="tiles">
        <div class="tile"><div class="k">Targets graded</div><div class="v">${graded.length}</div><div class="note">${shown.length - graded.length} pending or not gradable</div></div>
        <div class="tile"><div class="k">Above the high end</div><div class="v up">${cnt("above")}</div><div class="note">${graded.length ? `${Math.round((cnt("above") / graded.length) * 100)}% of graded` : "—"}</div></div>
        <div class="tile"><div class="k">Within range / met</div><div class="v">${cnt(["within", "met"])}</div><div class="note">${graded.length ? `${Math.round((cnt(["within", "met"]) / graded.length) * 100)}% of graded` : "—"}</div></div>
        <div class="tile"><div class="k">Below the low end</div><div class="v" style="color:var(--down)">${cnt("below")}</div><div class="note">${graded.length ? `${Math.round((cnt("below") / graded.length) * 100)}% of graded` : "—"}</div></div>
      </div>
      ${graded.length >= 3 ? `<p style="margin:-14px 0 22px">${verdict(cnt("above"), cnt(["within", "met"]), cnt("below"), graded.length)}</p>` : ""}
      <section class="card"><div class="card-h"><h2>Every target management gave</h2><span class="note">${shown.length} item${shown.length === 1 ? "" : "s"} from ${done.length} call${done.length === 1 ? "" : "s"}</span></div>
        ${shown.length ? `<div class="scroll"><table><thead><tr><th>Given on</th><th>Metric</th><th>Period</th><th class="r">Guidance</th><th class="r">Actual</th><th>Result</th><th>What they said</th></tr></thead><tbody>
          ${shown.sort((a, b) => (a.callDate < b.callDate ? 1 : -1)).map((x) => `<tr>
            <td><a href="#/c/${co.ticker}/call/${x.callKey}">${esc(x.callLabel)}</a><div class="note">${fmtDate(x.callDate)}</div></td>
            <td>${esc(x.metric_label)}${x.basis !== "unspecified" ? `<div class="note">${x.basis === "gaap" ? "GAAP" : "non-GAAP"}${x.change !== "unclear" ? ` · ${esc(x.change)}` : ""}</div>` : x.change !== "unclear" ? `<div class="note">${esc(x.change)}</div>` : ""}</td>
            <td>${esc(x.periodLabel)}</td><td class="r num">${guideText(x)}</td>
            <td class="r num">${x.actual == null ? "—" : actualText(x)}${x.src?.[0] ? `<div class="note"><a href="${C.filingUrl(co.cik, x.src[0].accn)}" target="_blank" rel="noopener">${esc(x.src[0].form)}</a></div>` : ""}</td>
            <td><span class="res ${x.status}">${statusText(x.status)}</span>${x.note ? `<div class="note" style="max-width:220px">${esc(x.note)}</div>` : ""}</td>
            <td class="gq">“${esc(x.quote)}”</td></tr>`).join("")}</tbody></table></div>`
          : `<p class="note" style="padding:16px 18px">${done.length ? "No explicit numeric guidance was found on the analyzed calls." : "Analyze a few calls to build the scorecard."}</p>`}
      </section>
      <div class="srcs"><b>How grading works.</b> Targets are pulled from each call's snapshot, and kept only if the quote is in the transcript and the numbers are in the quote. They are compared with what the company later reported: revenue, GAAP EPS, gross and operating margin and capex from its 10-Q / 10-K on SEC EDGAR (as first reported), and adjusted EPS from Alpha Vantage, the same basis analysts use. Above = beat the top of the range; below = missed the bottom; met = hit a point estimate. Company-specific measures (organic growth, adjusted margins, free cash flow) are listed but not auto-graded, because no standard filing line matches them.</div>`;
    const more = q$("#more");
    if (more) more.addEventListener("click", async () => {
      more.disabled = true;
      const batch = todo.slice(0, 4);
      for (const [k, c] of batch.entries()) {
        q$("#moreprog").innerHTML = `<b>Analyzing ${esc(c.label)}</b> (${k + 1} of ${batch.length}): fetching the transcript, then writing and checking the snapshot. Usually about a minute each.<div class="pbar"><span style="width:${Math.round((k / batch.length) * 100)}%"></span></div>`;
        try {
          let d = await callData(co.ticker, c).catch((err) => (c.accn && /av_|quota/.test(err.code || "") ? { status: "unavailable" } : Promise.reject(err)));
          if (d.status !== "ok" && c.accn) d = await poll(`/api/call?t=${co.ticker}&q=${c.key}&src=release&ref=${co.cik}/${c.accn}`);
          results[recent.indexOf(c)] = d;
        }
        catch (err) { q$("#moreprog").textContent = err.message; if (err.status === 429) break; }
      }
      draw(results);
    });
  };
  draw(cached);
}

function verdict(a, w, b, n) {
  const ap = a / n, bp = b / n;
  if (ap >= 0.5 && bp <= 0.15) return `<b>Pattern:</b> management tends to guide conservatively — ${a} of ${n} graded targets ended above the high end.`;
  if (bp >= 0.35) return `<b>Pattern:</b> management has tended to over-promise — ${b} of ${n} graded targets ended below the low end.`;
  return `<b>Pattern:</b> results mostly land inside the ranges management gives (${w} of ${n} within or met).`;
}
const statusText = (s) => ({ above: "Above range", within: "Within range", met: "Met", below: "Below range", pending: "Pending", manual: "Not auto-graded", nodata: "No matching data" }[s] || s);
function actualText(x) {
  const n = x.actual;
  if (x.unit === "usd_millions") return Math.abs(n) >= 1000 ? `$${(n / 1000).toFixed(2)}B` : `$${n.toFixed(0)}M`;
  if (x.unit === "usd_per_share") return `$${n.toFixed(2)}`;
  if (x.unit === "percent") return `${n.toFixed(1)}%`;
  return n.toFixed(2);
}

// ----------------------------------------------------------------- methodology
function method() {
  document.title = "Methodology — Earnings Call Analyzer";
  app.innerHTML = `<article class="doc" style="max-width:760px;padding:34px 0">
    <h1>Methodology and sources</h1>
    <p>The goal is that every number on this site can be traced to a primary source in one or two clicks. Where a figure can't be measured cleanly it is left blank, not estimated.</p>
    <h2>Tab 1 · The call</h2>
    <p>Transcripts come from Alpha Vantage's earnings call transcript API, split into speaker turns. The snapshot is written by Google Gemini with strict rules: every line must come with an exact quote and the index of the turn it came from, and every number in the line must be in that quote. The model's output is not trusted as is. In your browser, each line is checked again:</p>
    <ul><li>the quote must appear in the transcript (punctuation and spacing are ignored; otherwise at least 90% of its five-word runs must match inside one turn);</li>
      <li>every number in the line, whether an amount, percent, basis point or multiple, must appear in the quote, after converting units (e.g. $1,200 million = $1.2 billion);</li>
      <li>the headline and tone line may not contain numbers at all;</li>
      <li>analyst names and firms are shown only if they appear in the transcript.</li></ul>
    <p>Lines that fail are removed and listed at the bottom of the snapshot with the reason, so you can see exactly what was dropped. The snapshot is generated once per call and cached; the check runs every time the page opens.</p>
    <h2>Tab 2 · Market reaction</h2>
    <ul><li><b>EPS estimate, actual and surprise:</b> Alpha Vantage's earnings history (adjusted EPS, the same basis as the consensus estimate). In line = within half a cent.</li>
      <li><b>Revenue and GAAP diluted EPS:</b> SEC EDGAR XBRL company concepts from the 10-Q / 10-K, using the value from the first filing that reported that period (later restatements don't overwrite history). Companies that don't file a Q4 figure get Q4 = fiscal year − Q1 − Q2 − Q3, marked *. Per-share Q4 is never derived this way because share counts differ by quarter.</li>
      <li><b>Price move:</b> dividend- and split-adjusted daily closes. Before-the-open reports: prior close → report-day close. After-the-close reports: report-day close → next session's close. If the release time isn't published, after the close is assumed and marked †. The S&amp;P 500 comparison uses SPY over exactly the same sessions.</li></ul>
    <h2>Tab 3 · Guidance scorecard</h2>
    <p>Guidance items come from the snapshot and are subject to the same check: the quote must be in the transcript and the guided numbers must be in the quote. Each target is compared with the reported figure for the period it covers:</p>
    <ul><li>Revenue, GAAP EPS, gross margin, operating margin (GAAP) and capex: SEC filings, as first reported.</li>
      <li>Adjusted EPS: Alpha Vantage's reported EPS; full-year = sum of the four quarters.</li>
      <li>Reported revenue growth: computed from the SEC revenue series. Organic or constant-currency growth, adjusted margins and free cash flow are listed but not graded, since there is no standard filing line for them.</li></ul>
    <h2>Fiscal quarters</h2>
    <p>Quarters are labelled in the company's own fiscal calendar, using the fiscal year end on file with the SEC (Apple's quarter ending in December is Q1 FY). 52/53-week calendars that end a few days into a month are handled.</p>
    <h2>Limits</h2>
    <p>The site runs on free data tiers: Alpha Vantage allows 25 requests a day, so a new company or call may say the quota is used up; anything already analyzed always opens. Transcript coverage is best for large US companies. Nothing here is investment advice.</p>
  </article>`;
}

// ----------------------------------------------------------------- theme
(() => {
  const root = document.documentElement;
  try { const s = localStorage.getItem("eca_theme"); if (s) root.dataset.theme = s; } catch (_) {}
  document.getElementById("theme-btn")?.addEventListener("click", () => {
    const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    root.dataset.theme = dark ? "light" : "dark";
    try { localStorage.setItem("eca_theme", root.dataset.theme); } catch (_) {}
  });
})();

render();

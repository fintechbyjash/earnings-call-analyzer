// Earnings Call Analyzer API - Cloudflare Worker.
//
// The Worker is deliberately thin: it holds the API keys, adds the headers SEC asks for, and caches.
// Every calculation (beat/miss, price reaction, guidance grading, checking the summary against the
// transcript) happens in the browser, in site/assets/core.js, so each number on the page can be traced.
//
// GET /api/health                       which keys and storage are configured
// GET /api/tickers                      SEC's ticker list (company_tickers_exchange.json), cached 1 day
// GET /api/sec/submissions?cik=         SEC company filings index, cached 6 h
// GET /api/sec/concept?cik=&tag=        one XBRL concept (e.g. us-gaap/Revenues), cached 12 h
// GET /api/prices?t=                    daily prices since 2010 (Yahoo Finance; Stooq fallback), cached 6 h
// GET /api/earnings?t=                  Alpha Vantage EARNINGS: reported vs consensus EPS, report date and time
// GET /api/call?t=&q=YYYYQn[&cq=]       transcript (Alpha Vantage) + structured summary (Gemini), cached for good
//                                       &cached=1 answers only from storage (never spends quota)
//
// Secrets: ALPHAVANTAGE_API_KEY, GEMINI_API_KEY. Vars: SEC_USER_AGENT, ALLOWED_ORIGINS, GEMINI_MODELS.
// KV binding CACHE (created by the deploy workflow).

import { PROMPT, SCHEMA } from "./prompt.js";

const TICKER = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const QUARTER = /^(20[1-3]\d)Q([1-4])$/;
const AV_DAILY = 24;           // free key: 25 requests a day; keep one spare
const GEMINI_DAILY = 200;      // safety stop; the free tier is smaller per model and falls through to the next
const PER_IP_HOURLY = 12;      // uncached calls one visitor can start per hour

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "GET") return json({ error: "GET only" }, 405, cors);
    try {
      const p = url.pathname;
      if (p === "/api/health") return json(await health(env), 200, cors);
      if (p === "/api/tickers") return await passthrough(ctx, "https://www.sec.gov/files/company_tickers_exchange.json", secHeaders(env), 86400, cors);
      if (p === "/api/sec/submissions") {
        const cik = cikParam(url);
        return await passthrough(ctx, `https://data.sec.gov/submissions/CIK${cik}.json`, secHeaders(env), 6 * 3600, cors);
      }
      if (p === "/api/sec/concept") {
        const cik = cikParam(url);
        const tag = url.searchParams.get("tag") || "";
        if (!/^(us-gaap|ifrs-full|dei)\/[A-Za-z0-9]{2,120}$/.test(tag)) throw httpErr(400, "Bad tag.");
        return await passthrough(ctx, `https://data.sec.gov/api/xbrl/companyconcept/CIK${cik}/${tag}.json`, secHeaders(env), 12 * 3600, cors);
      }
      if (p === "/api/prices") return await prices(url, ctx, cors);
      if (p === "/api/earnings") return json(await earnings(url, env), 200, cors, 600);
      if (p === "/api/call") return json(await call(req, url, env, ctx), 200, cors);
      return json({ error: "not found" }, 404, cors);
    } catch (e) {
      return json({ error: e.message || String(e), code: e.code || undefined }, e.status || 500, cors);
    }
  },
};

// ------------------------------------------------------------------ helpers
function httpErr(status, message, code) { const e = new Error(message); e.status = status; e.code = code; return e; }

function corsHeaders(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = !allowed.length || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return { "Access-Control-Allow-Origin": ok ? origin || "*" : allowed[0], "Access-Control-Allow-Methods": "GET, OPTIONS", Vary: "Origin" };
}

function json(body, status = 200, cors = {}, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store" },
  });
}

function secHeaders(env) { return { "User-Agent": env.SEC_USER_AGENT || "Earnings Call Analyzer admin@example.com", Accept: "application/json" }; }

function cikParam(url) {
  const c = (url.searchParams.get("cik") || "").replace(/\D/g, "");
  if (!c || c.length > 10) throw httpErr(400, "Bad CIK.");
  return c.padStart(10, "0");
}

function tickerParam(url) {
  const t = (url.searchParams.get("t") || "").toUpperCase().trim();
  if (!TICKER.test(t)) throw httpErr(400, "Bad ticker.");
  return t;
}

// Fetch a URL and hand the body straight back (no parsing, so the Worker stays inside its CPU budget).
async function passthrough(ctx, upstream, headers, ttl, cors) {
  const cache = caches.default;
  const key = new Request(`https://cache.local/${encodeURIComponent(upstream)}`);
  const hit = await cache.match(key);
  if (hit) return withCors(hit, cors);
  const r = await fetch(upstream, { headers });
  if (r.status === 404) return json({ error: "not found", status: 404 }, 404, cors, 3600);
  if (!r.ok) throw httpErr(502, `Upstream ${new URL(upstream).hostname} answered ${r.status}.`);
  const body = await r.arrayBuffer();
  const res = new Response(body, { headers: { "Content-Type": r.headers.get("Content-Type") || "application/json", "Cache-Control": `public, max-age=${ttl}` } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return withCors(res, cors);
}

function withCors(res, cors) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(cors)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

const today = () => new Date().toISOString().slice(0, 10);

async function bump(env, key, limit, ttl = 172800) {
  if (!env.CACHE) return true;
  const n = Number(await env.CACHE.get(key)) || 0;
  if (n >= limit) return false;
  await env.CACHE.put(key, String(n + 1), { expirationTtl: ttl });
  return true;
}

async function health(env) {
  const av = env.CACHE ? Number(await env.CACHE.get(`avc:${today()}`)) || 0 : null;
  return { ok: true, alphavantage: !!env.ALPHAVANTAGE_API_KEY, gemini: !!env.GEMINI_API_KEY, storage: !!env.CACHE,
           alphavantage_used_today: av, alphavantage_daily_limit: AV_DAILY, models: geminiModels(env) };
}

// ------------------------------------------------------------------ prices
async function prices(url, ctx, cors) {
  const t = tickerParam(url);
  const cache = caches.default;
  const key = new Request(`https://cache.local/prices/${t}`);
  const hit = await cache.match(key);
  if (hit) return withCors(hit, cors);
  const sym = t.replace(".", "-");
  const p1 = Math.floor(Date.UTC(2010, 0, 1) / 1000), p2 = Math.floor(Date.now() / 1000) + 86400;
  let body = null, source = "";
  try {
    const r = await fetch(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${p1}&period2=${p2}&interval=1d&events=div,split`,
      { headers: { "User-Agent": "Mozilla/5.0 (EarningsCallAnalyzer)", Accept: "application/json" } });
    if (r.ok) { body = await r.text(); source = "yahoo"; }
  } catch (_) { /* fall through */ }
  if (!body) {
    const r = await fetch(`https://stooq.com/q/d/l/?s=${encodeURIComponent(sym.toLowerCase())}.us&i=d`, { headers: { "User-Agent": "Mozilla/5.0" } });
    const csv = r.ok ? await r.text() : "";
    if (!/^Date,/.test(csv)) throw httpErr(502, "No price history from Yahoo Finance or Stooq.");
    body = JSON.stringify({ stooq: csv }); source = "stooq";
  }
  const res = new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600", "X-Source": source } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return withCors(res, cors);
}

// ------------------------------------------------------------------ Alpha Vantage
async function av(env, params) {
  if (!env.ALPHAVANTAGE_API_KEY) throw httpErr(503, "The Alpha Vantage key isn't set up yet (repo secret ALPHAVANTAGE_API_KEY).", "no_key");
  if (!(await bump(env, `avc:${today()}`, AV_DAILY)))
    throw httpErr(429, "Today's free Alpha Vantage quota is used up (25 requests a day). Calls that were already analyzed still open; new ones work again after midnight UTC.", "av_quota");
  const qs = new URLSearchParams({ ...params, apikey: env.ALPHAVANTAGE_API_KEY });
  const r = await fetch(`https://www.alphavantage.co/query?${qs}`, { headers: { "User-Agent": "EarningsCallAnalyzer" } });
  if (!r.ok) throw httpErr(502, `Alpha Vantage answered ${r.status}.`);
  const d = await r.json();
  const note = String(d.Note || d.Information || d["Error Message"] || "").split(env.ALPHAVANTAGE_API_KEY).join("[key]")
    .replace(/We have detected your API key as \S+ and our/i, "Our");
  if (note) {
    if (/rate limit|requests per day|premium|frequency/i.test(note)) throw httpErr(429, `Alpha Vantage: ${note}`, "av_quota");
    throw httpErr(404, `Alpha Vantage: ${note}`, "av_error");
  }
  return d;
}

async function earnings(url, env) {
  const t = tickerParam(url);
  const k = `earn:${t}`;
  const hit = env.CACHE && (await env.CACHE.get(k, "json"));
  if (hit && Date.now() - hit.at < 12 * 3600e3) return hit.data;
  let d;
  try { d = await av(env, { function: "EARNINGS", symbol: t }); }
  catch (e) { if (hit) return { ...hit.data, stale: true }; throw e; }
  const data = { symbol: d.symbol || t, quarterlyEarnings: d.quarterlyEarnings || [], annualEarnings: d.annualEarnings || [], fetched: new Date().toISOString() };
  if (env.CACHE) await env.CACHE.put(k, JSON.stringify({ at: Date.now(), data }));
  return data;
}

// ------------------------------------------------------------------ one call: transcript + summary
async function call(req, url, env, ctx) {
  const t = tickerParam(url);
  const q = (url.searchParams.get("q") || "").toUpperCase();
  const alt = (url.searchParams.get("cq") || "").toUpperCase();   // calendar-quarter fallback the browser computed
  if (!QUARTER.test(q) || (alt && !QUARTER.test(alt))) throw httpErr(400, "Quarter must look like 2025Q3.");
  const wantSummary = url.searchParams.get("summary") !== "0";
  if (!env.CACHE) throw httpErr(503, "Storage isn't set up yet (the deploy workflow creates it).", "no_kv");

  let tr = await env.CACHE.get(`tr:${t}:${q}`, "json");
  if (!tr && url.searchParams.get("cached") === "1") return { status: "not_cached", ticker: t, quarter: q };   // never spends quota
  if (!tr) {
    if (await env.CACHE.get(`none:${t}:${q}`)) return { status: "unavailable", ticker: t, quarter: q };
    const ip = req.headers.get("CF-Connecting-IP") || "x";
    if (!(await bump(env, `ip:${ip}:${new Date().toISOString().slice(0, 13)}`, PER_IP_HOURLY, 7200)))
      throw httpErr(429, "You've opened a lot of new calls this hour. Try again in a bit; analyzed calls still open.", "ip_limit");
    tr = await fetchTranscript(env, t, q);
    if (!tr && alt && alt !== q) tr = await fetchTranscript(env, t, alt);
    if (!tr) {
      await env.CACHE.put(`none:${t}:${q}`, "1", { expirationTtl: 3 * 86400 });   // try again in a few days (late transcripts)
      return { status: "unavailable", ticker: t, quarter: q };
    }
    await env.CACHE.put(`tr:${t}:${q}`, JSON.stringify(tr));
  }

  let summary = await env.CACHE.get(`sum:${t}:${q}`, "json");
  let summaryError = null;
  if (!summary && wantSummary && url.searchParams.get("cached") !== "1") {
    try {
      summary = await summarize(env, t, q, tr);
      await env.CACHE.put(`sum:${t}:${q}`, JSON.stringify(summary));
    } catch (e) { summaryError = { message: e.message, code: e.code || null }; }
  }
  return { status: "ok", ticker: t, quarter: q, transcript: tr, summary, summaryError };
}

async function fetchTranscript(env, t, q) {
  const d = await av(env, { function: "EARNINGS_CALL_TRANSCRIPT", symbol: t, quarter: q });
  const turns = (d.transcript || []).map((x) => ({ speaker: String(x.speaker || "").trim(), title: String(x.title || "").trim(), content: String(x.content || "").trim(),
                                                  sentiment: x.sentiment != null ? Number(x.sentiment) : null })).filter((x) => x.content);
  if (!turns.length) return null;
  return { symbol: d.symbol || t, quarter: d.quarter || q, requested: q, source: "Alpha Vantage EARNINGS_CALL_TRANSCRIPT", fetched: new Date().toISOString(), turns };
}

// ------------------------------------------------------------------ Gemini
function geminiModels(env) {
  return String(env.GEMINI_MODELS || "gemini-flash-latest,gemini-flash-lite-latest").split(",").map((s) => s.trim()).filter(Boolean);
}

async function summarize(env, t, q, tr) {
  if (!env.GEMINI_API_KEY) throw httpErr(503, "The Gemini key isn't set up yet (repo secret GEMINI_API_KEY).", "no_key");
  if (!(await bump(env, `gem:${today()}`, GEMINI_DAILY))) throw httpErr(429, "The daily summary limit is reached. The transcript is below; the snapshot fills in tomorrow.", "gem_quota");
  const text = tr.turns.map((x, i) => `[${i}] ${x.speaker}${x.title ? ` (${x.title})` : ""}: ${x.content}`).join("\n\n");
  const body = {
    systemInstruction: { parts: [{ text: PROMPT }] },
    contents: [{ role: "user", parts: [{ text: `Company ticker: ${t}. Fiscal quarter: ${q}.\n\nTRANSCRIPT (each turn starts with its index in brackets):\n\n${text}` }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA, maxOutputTokens: 16384 },
  };
  let last = null;
  for (const model of geminiModels(env)) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY }, body: JSON.stringify(body),
    });
    if (r.status === 429 || r.status === 404 || r.status >= 500) { last = `${model}: ${r.status}`; continue; }   // quota / retired model -> next one
    if (!r.ok) throw httpErr(502, `Gemini answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = await r.json();
    const raw = d?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    let data;
    try { data = JSON.parse(raw); } catch (_) { last = `${model}: response wasn't valid JSON (${d?.candidates?.[0]?.finishReason || "?"})`; continue; }
    return { model, created: new Date().toISOString(), data };
  }
  throw httpErr(503, `No Gemini model could write the summary right now (${last}). The transcript is below; try again later.`, "gem_unavailable");
}

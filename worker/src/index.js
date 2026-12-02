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
// GET /api/ready                       companies already analyzed (open instantly), cached 5 min
// GET /api/call?t=&q=YYYYQn[&cq=]       transcript (Alpha Vantage) + structured summary (Gemini), cached for good
//                                       &cached=1 answers only from storage (never spends quota)
//
// POST /api/store                      GitHub Actions hands back Alpha Vantage data (signed GitHub OIDC token)
//
// Alpha Vantage throttles Cloudflare's shared IP addresses, so the Worker never calls it directly: on a cache
// miss it starts .github/workflows/fetch.yml, which calls Alpha Vantage from a GitHub runner and POSTs the result
// back here. The browser polls while that runs ({status: "queued"}), usually 20-40 seconds.
//
// Secrets: GEMINI_API_KEY, GH_TOKEN (fine-grained PAT, this repo, Actions: read and write).
// Vars: GH_REPO, SEC_USER_AGENT, ALLOWED_ORIGINS, GEMINI_MODELS.
// KV binding CACHE (created by the deploy workflow).

import { PROMPT, SCHEMA } from "./prompt.js";

const TICKER = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const QUARTER = /^(20[1-3]\d)Q([1-4])$/;
const AV_DAILY = 24;           // free key: 25 requests a day (each label a transcript fetch may try counts)
const GEMINI_DAILY = 200;      // safety stop; the free tier is smaller per model and falls through to the next
const PER_IP_HOURLY = 12;      // uncached calls one visitor can start per hour

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/api/store" && req.method === "POST") {
      try { return json(await store(req, env), 200); } catch (e) { return json({ error: e.message }, e.status || 500); }
    }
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
      if (p === "/api/earnings") { const d = await earnings(url, env); return json(d, 200, cors, d.status === "queued" ? 0 : 600); }   // never cache "still fetching"
      if (p === "/api/ready") return json(await ready(env, ctx), 200, cors, 300);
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
  return { ok: true, dispatch: !!env.GH_TOKEN, gemini: !!env.GEMINI_API_KEY, storage: !!env.CACHE,
           alphavantage_used_today: av, alphavantage_daily_limit: AV_DAILY, models: geminiModels(env) };
}


// ------------------------------------------------------------------ storage
// Workers KV caches "not found" for up to a minute per data center, so a visitor polling for a result the GitHub
// runner just stored kept seeing "still fetching". Results and job flags therefore also go to a Durable Object,
// which is strongly consistent; KV stays as the long-term copy (and backs /api/ready's listing).
const LIVE_ONLY = /^(job|err|none2):/;            // short-lived flags: the Durable Object alone is the truth
const stub = (env) => (env.JOBS ? env.JOBS.get(env.JOBS.idFromName("v1")) : null);
async function kget(env, key, type) {
  const st = stub(env);
  if (st) {
    const r = await st.fetch(`https://jobs/?k=${encodeURIComponent(key)}`);
    if (r.status === 200) { const v = await r.text(); return type === "json" ? JSON.parse(v) : v; }
    if (LIVE_ONLY.test(key)) return null;
  }
  return env.CACHE.get(key, type);
}
async function kput(env, key, val, opts = {}) {
  const st = stub(env);
  if (st) await st.fetch(`https://jobs/?k=${encodeURIComponent(key)}&ttl=${opts.expirationTtl || 0}`, { method: "PUT", body: val });
  if (!(st && LIVE_ONLY.test(key))) await env.CACHE.put(key, val, opts);
}
async function kdel(env, key) {
  const st = stub(env);
  if (st) await st.fetch(`https://jobs/?k=${encodeURIComponent(key)}`, { method: "DELETE" });
  if (!(st && LIVE_ONLY.test(key))) await env.CACHE.delete(key);
}

export class Jobs {
  constructor(state) { this.s = state.storage; }
  async fetch(req) {
    const u = new URL(req.url), k = u.searchParams.get("k");
    if (req.method === "PUT") {
      const ttl = Number(u.searchParams.get("ttl")) || 0;
      await this.s.put(k, { v: await req.text(), exp: ttl ? Date.now() + ttl * 1000 : 0 });
      return new Response("ok");
    }
    if (req.method === "DELETE") { await this.s.delete(k); return new Response("ok"); }
    const e = await this.s.get(k);
    if (!e || (e.exp && e.exp < Date.now())) { if (e) await this.s.delete(k); return new Response("", { status: 404 }); }
    return new Response(e.v);
  }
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

// ------------------------------------------------------------------ Alpha Vantage, via GitHub Actions
// Starts the fetch job once per item (a second visitor asking for the same thing while it runs just waits).
async function dispatch(env, inputs) {
  if (!env.GH_TOKEN) throw httpErr(503, "The fetch job isn't connected yet (repo secret GH_DISPATCH_TOKEN).", "no_dispatch");
  if (!env.CACHE) throw httpErr(503, "Storage isn't set up yet (the deploy workflow creates it).", "no_kv");
  const jobKey = `job:${inputs.kind}:${inputs.ticker}:${inputs.q || ""}`;
  if (await kget(env, jobKey)) return { status: "queued" };
  const cost = inputs.kind === "release" ? 0 : 1 + (inputs.cq ? inputs.cq.split(",").length : 0);   // worst case: every label is tried; SEC is free
  let okQuota = true;
  for (let i = 0; i < cost && okQuota; i++) okQuota = await bump(env, `avc:${today()}`, AV_DAILY);
  if (!okQuota)
    throw httpErr(429, "Today's free Alpha Vantage quota is used up (25 requests a day). Anything already analyzed still opens; new requests work again tomorrow.", "av_quota");
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/fetch.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "earnings-call-api", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs }),
  });
  if (r.status !== 204) throw httpErr(502, `Couldn't start the fetch job (GitHub answered ${r.status}).`, "dispatch_failed");
  await kput(env, jobKey, new Date().toISOString(), { expirationTtl: 180 });
  return { status: "queued" };
}

async function failure(env, key) {
  const e = env.CACHE ? await kget(env, `err:${key}`, "json") : null;
  if (e) throw httpErr(e.code === "av_quota" ? 429 : 502, e.message, e.code);
}

async function earnings(url, env) {
  const t = tickerParam(url);
  const hit = env.CACHE && (await kget(env, `earn:${t}`, "json"));
  if (hit && Date.now() - hit.at < 12 * 3600e3) return hit.data;
  await failure(env, `earnings:${t}`);
  try { return await dispatch(env, { kind: "earnings", ticker: t, q: "", cq: "" }); }
  catch (e) { if (hit) return { ...hit.data, stale: true }; throw e; }
}

// ---- results coming back from .github/workflows/fetch.yml
async function store(req, env) {
  await verifyGitHubOidc(req, env);
  const b = await req.json();
  const t = String(b.ticker || "").toUpperCase();
  if (!TICKER.test(t)) throw httpErr(400, "Bad ticker.");
  if (b.kind === "earnings") {
    await kdel(env, `job:earnings:${t}:`);
    if (b.error) { await kput(env, `err:earnings:${t}`, JSON.stringify(b.error), { expirationTtl: 600 }); return { ok: true }; }
    const d = b.data || {};
    const data = { symbol: d.symbol || t, quarterlyEarnings: (d.quarterlyEarnings || []).slice(0, 48), annualEarnings: (d.annualEarnings || []).slice(0, 12), fetched: new Date().toISOString() };
    await kput(env, `earn:${t}`, JSON.stringify({ at: Date.now(), data }));
    await kdel(env, `err:earnings:${t}`);
    return { ok: true, quarters: data.quarterlyEarnings.length };
  }
  if (b.kind === "transcript") {
    const q = String(b.q || "").toUpperCase();
    if (!QUARTER.test(q)) throw httpErr(400, "Bad quarter.");
    await kdel(env, `job:transcript:${t}:${q}`);
    if (b.error) { await kput(env, `err:call:${t}:${q}`, JSON.stringify(b.error), { expirationTtl: 600 }); return { ok: true }; }
    const d = b.data || {};
    const turns = (d.transcript || []).map((x) => ({ speaker: String(x.speaker || "").trim(), title: String(x.title || "").trim(), content: String(x.content || "").trim(),
                                                    sentiment: x.sentiment != null ? Number(x.sentiment) : null })).filter((x) => x.content);
    if (!turns.length) { await kput(env, `none2:${t}:${q}`, "1", { expirationTtl: 3 * 86400 }); return { ok: true, turns: 0 }; }
    await kput(env, `tr:${t}:${q}`, JSON.stringify({ symbol: d.symbol || t, quarter: d.quarter || q, requested: q,
      source: "Alpha Vantage EARNINGS_CALL_TRANSCRIPT", fetched: new Date().toISOString(), turns }));
    await kdel(env, `err:call:${t}:${q}`);
    return { ok: true, turns: turns.length };
  }
  if (b.kind === "release") {
    const q = String(b.q || "").toUpperCase();
    if (!QUARTER.test(q)) throw httpErr(400, "Bad quarter.");
    await kdel(env, `job:release:${t}:${q}`);
    if (b.error) { await kput(env, `err:rcall:${t}:${q}`, JSON.stringify(b.error), { expirationTtl: 600 }); return { ok: true }; }
    const d = b.data || {};
    const turns = (d.transcript || []).map((x) => ({ speaker: "Press release", title: String(x.title || "").slice(0, 200), content: String(x.content || "").trim() })).filter((x) => x.content);
    if (!turns.length) { await kput(env, `rnone:${t}:${q}`, "1", { expirationTtl: 3 * 86400 }); return { ok: true, turns: 0 }; }
    await kdel(env, `rsum:${t}:${q}`);
    await kput(env, `rel:${t}:${q}`, JSON.stringify({ symbol: t, quarter: q, kind: "release", form: d.form || "8-K", url: d.url || "",
      source: "SEC EDGAR earnings press release", fetched: new Date().toISOString(), turns }));
    await kdel(env, `err:rcall:${t}:${q}`);
    return { ok: true, turns: turns.length };
  }
  throw httpErr(400, "Unknown kind.");
}

// Only this repo's fetch workflow may write: GitHub signs a short-lived token for the run, checked here.
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
async function verifyGitHubOidc(req, env) {
  const m = (req.headers.get("Authorization") || "").match(/^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/);
  if (!m) throw httpErr(401, "Missing token.");
  const [, h, p, sig] = m;
  const header = JSON.parse(new TextDecoder().decode(b64u(h))), claims = JSON.parse(new TextDecoder().decode(b64u(p)));
  const jwks = await fetch("https://token.actions.githubusercontent.com/.well-known/jwks", { cf: { cacheTtl: 3600 } }).then((r) => r.json());
  const jwk = (jwks.keys || []).find((k) => k.kid === header.kid);
  if (!jwk || header.alg !== "RS256") throw httpErr(401, "Unknown signing key.");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(sig), new TextEncoder().encode(`${h}.${p}`));
  const now = Date.now() / 1000;
  if (!ok || claims.iss !== "https://token.actions.githubusercontent.com" || claims.aud !== "earnings-call-api" || claims.repository !== env.GH_REPO
      || !(claims.exp > now) || !String(claims.workflow_ref || "").includes("/.github/workflows/fetch.yml@")) throw httpErr(403, "Token rejected.");
}

// ------------------------------------------------------------------ what's already analyzed
async function ready(env, ctx) {
  const key = new Request("https://cache.local/ready-v2");
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  if (!env.CACHE) return { companies: [] };
  const [earn, sums, rsums] = await Promise.all([env.CACHE.list({ prefix: "earn:", limit: 200 }), env.CACHE.list({ prefix: "sum:", limit: 1000 }),
    env.CACHE.list({ prefix: "rsum:", limit: 1000 })]);
  const calls = {}, tickers = new Set(earn.keys.map((k) => k.name.slice(5)));
  for (const k of [...sums.keys, ...rsums.keys]) { const t = k.name.split(":")[1]; calls[t] = (calls[t] || 0) + 1; tickers.add(t); }
  const companies = [...tickers].map((t) => ({ ticker: t, calls: calls[t] || 0 }))
    .sort((a, b) => b.calls - a.calls || (a.ticker < b.ticker ? -1 : 1)).slice(0, 16);
  const body = { companies };
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(body), { headers: { "Cache-Control": "public, max-age=300" } })));
  return body;
}

// ------------------------------------------------------------------ one call: transcript + summary
async function call(req, url, env, ctx) {
  const t = tickerParam(url);
  const q = (url.searchParams.get("q") || "").toUpperCase();
  // other labels the same quarter may be filed under (start-year fiscal naming, calendar quarter), computed by the browser
  const alts = (url.searchParams.get("cq") || "").toUpperCase().split(",").filter(Boolean).slice(0, 3);
  if (!QUARTER.test(q) || alts.some((a) => !QUARTER.test(a))) throw httpErr(400, "Quarter must look like 2025Q3.");
  const alt = alts.filter((a) => a !== q).join(",");
  const wantSummary = url.searchParams.get("summary") !== "0";
  if (!env.CACHE) throw httpErr(503, "Storage isn't set up yet (the deploy workflow creates it).", "no_kv");
  // src=release: the company's earnings press release from its SEC filing (ref = CIK/accession), for companies
  // or quarters without a call transcript. Same pipeline, its own storage keys.
  const release = url.searchParams.get("src") === "release";
  const ref = url.searchParams.get("ref") || "";
  if (release && !/^\d{1,10}\/\d{10}-\d{2}-\d{6}$/.test(ref)) throw httpErr(400, "Bad filing reference.");
  const P = release ? { tr: "rel", sum: "rsum", none: "rnone", job: "release", err: "rcall" } : { tr: "tr", sum: "sum", none: "none2", job: "transcript", err: "call" };

  let tr = await kget(env, `${P.tr}:${t}:${q}`, "json");
  // a saved press release must be the filing asked for (a fiscal-calendar change can move a quarter's label)
  let stale = false;
  if (release && tr && !String(tr.url || "").includes(ref.split("/")[1].replace(/-/g, ""))) { tr = null; stale = true; }
  if (!tr && url.searchParams.get("cached") === "1") return { status: "not_cached", ticker: t, quarter: q };   // never spends quota
  if (!tr) {
    if (await kget(env, `${P.none}:${t}:${q}`)) return { status: "unavailable", ticker: t, quarter: q };
    await failure(env, `${P.err}:${t}:${q}`);
    if (await kget(env, `job:${P.job}:${t}:${q}`)) return { status: "queued", ticker: t, quarter: q };
    const ip = req.headers.get("CF-Connecting-IP") || "x";
    if (!(await bump(env, `ip:${ip}:${new Date().toISOString().slice(0, 13)}`, PER_IP_HOURLY, 7200)))
      throw httpErr(429, "You've opened a lot of new calls this hour. Try again in a bit; analyzed calls still open.", "ip_limit");
    const inputs = release ? { kind: "release", ticker: t, q, cq: ref } : { kind: "transcript", ticker: t, q, cq: alt };
    return { ...(await dispatch(env, inputs)), ticker: t, quarter: q };
  }

  let summary = stale ? null : await kget(env, `${P.sum}:${t}:${q}`, "json");
  if (summary && release && !String(tr?.url || "").includes(ref.split("/")[1].replace(/-/g, ""))) summary = null;
  let summaryError = null;
  if (!summary && wantSummary && url.searchParams.get("cached") !== "1") {
    try {
      summary = await summarize(env, t, q, tr);
      await kput(env, `${P.sum}:${t}:${q}`, JSON.stringify(summary));
    } catch (e) { summaryError = { message: e.message, code: e.code || null }; }
  }
  return { status: "ok", ticker: t, quarter: q, transcript: tr, summary, summaryError };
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
    contents: [{ role: "user", parts: [{ text: `Company ticker: ${t}. Fiscal quarter: ${q}.\n\n${tr.kind === "release" ? "EARNINGS PRESS RELEASE (no call was transcribed; Q&A does not apply, return an empty qa list). Each passage" : "TRANSCRIPT (each turn"} starts with its index in brackets):\n\n${text}` }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA, maxOutputTokens: 16384 },
  };
  let last = null;
  const call = (model, cfg) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({ ...body, generationConfig: { ...body.generationConfig, ...cfg } }),
  });
  for (const model of geminiModels(env)) {
    if (await env.CACHE.get(`gemdown:${model}`)) { last = `${model}: out of free quota`; continue; }   // don't waste a round trip
    // as little hidden "thinking" as the model allows: the task is extraction, and full thinking made free models take minutes.
    // Models differ in which setting they accept, so try them in order and remember the first one that isn't rejected.
    const CFGS = { budget0: { thinkingConfig: { thinkingBudget: 0 } }, low: { thinkingConfig: { thinkingLevel: "low" } }, none: {} };
    const known = await env.CACHE.get(`gemcfg:${model}`);
    let r = null, used = null;
    for (const name of known ? [known] : ["budget0", "low", "none"]) {
      r = await call(model, CFGS[name]); used = name;
      if (r.status !== 400) break;
    }
    if (r.ok && used !== known) await env.CACHE.put(`gemcfg:${model}`, used, { expirationTtl: 7 * 86400 });
    if (r.status >= 500) { await new Promise((ok) => setTimeout(ok, 3000)); r = await call(model, CFGS[used]); }
    if (r.status === 429) { await env.CACHE.put(`gemdown:${model}`, "1", { expirationTtl: 3 * 3600 }); last = `${model}: 429`; continue; }
    if (r.status === 404 || r.status >= 500) { last = `${model}: ${r.status}`; continue; }
    if (!r.ok) throw httpErr(502, `Gemini answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = await r.json();
    const raw = d?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    let data;
    try { data = JSON.parse(raw); } catch (_) { last = `${model}: response wasn't valid JSON (${d?.candidates?.[0]?.finishReason || "?"})`; continue; }
    return { model, created: new Date().toISOString(), data };
  }
  throw httpErr(503, `No Gemini model could write the summary right now (${last}). The transcript is below; try again later.`, "gem_unavailable");
}

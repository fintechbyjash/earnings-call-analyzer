// Local preview with made-up data (no API keys, no network):  node tests/mock-server.mjs  ->  http://localhost:8787
// Serves site/ and fakes every /api route with deterministic sample data for a fictional company, ACME.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "site");
const PORT = Number(process.env.PORT || 8787);
const qEnds = ["2023-03-31", "2023-06-30", "2023-09-30", "2023-12-31", "2024-03-31", "2024-06-30", "2024-09-30", "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30"];
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400e3).toISOString().slice(0, 10);
const rev = [4000, 4200, 4300, 4700, 4400, 4600, 4750, 5200, 4900, 5100, 5250].map((m) => m * 1e6);

const earnings = {
  symbol: "ACME",
  quarterlyEarnings: qEnds.map((e, i) => ({
    fiscalDateEnding: e, reportedDate: addDays(e, 28 + (i % 3)), reportTime: i % 2 ? "post-market" : "pre-market",
    reportedEPS: (1.1 + i * 0.05 + (i % 4 === 2 ? -0.06 : 0.03)).toFixed(2), estimatedEPS: (1.1 + i * 0.05).toFixed(2),
  })).reverse(),
};

function prices() {
  const ts = [], cl = []; let p = 100, t = Date.UTC(2022, 11, 1);
  const shocks = Object.fromEntries(earnings.quarterlyEarnings.map((r, i) => [r.reportTime === "pre-market" ? r.reportedDate : addDays(r.reportedDate, 1), (i % 3 === 0 ? -0.06 : 0.045)]));
  while (t < Date.UTC(2025, 11, 1)) {
    const d = new Date(t), day = d.getUTCDay();
    if (day && day !== 6) { const k = d.toISOString().slice(0, 10); p *= 1 + (shocks[k] ?? Math.sin(t / 9e8) * 0.004); ts.push(t / 1000 + 14.5 * 3600); cl.push(+p.toFixed(2)); }
    t += 86400e3;
  }
  return { chart: { result: [{ meta: { gmtoffset: -18000 }, timestamp: ts, indicators: { quote: [{ close: cl }], adjclose: [{ adjclose: cl }] } }] } };
}

function concept(tag) {
  const f = (start, end, val, form, filed) => ({ start, end, val, form, filed, accn: `0000000000-25-${String(filed).replace(/-/g, "").slice(2)}`, fy: 2025, fp: "Q" });
  const units = [];
  qEnds.forEach((e, i) => {
    const s = addDays(e, -90), filed = addDays(e, 35);
    if (e.endsWith("12-31")) {
      const y = e.slice(0, 4);
      const fy = rev.slice(i - 3, i + 1).reduce((a, b) => a + b, 0);
      units.push(f(`${y}-01-01`, e, tag === "Revenues" ? fy : tag === "GrossProfit" ? fy * 0.42 : tag === "PaymentsToAcquirePropertyPlantAndEquipment" ? 900e6 : fy * 0.18, "10-K", addDays(e, 55)));
    } else units.push(f(s, e, tag === "Revenues" ? rev[i] : tag === "GrossProfit" ? rev[i] * 0.42 : rev[i] * 0.18, "10-Q", filed));
  });
  if (tag === "EarningsPerShareDiluted") return { taxonomy: "us-gaap", tag, units: { "USD/shares": qEnds.filter((e) => !e.endsWith("12-31")).map((e, i) => ({ start: addDays(e, -90), end: e, val: 0.9 + i * 0.04, form: "10-Q", filed: addDays(e, 35), accn: "x" })) } };
  return { taxonomy: "us-gaap", tag, units: { USD: units } };
}

const turns = [
  ["Operator", "", "Good morning and welcome to ACME's third quarter 2025 earnings call."],
  ["Jane Park", "Chief Executive Officer", "Thanks, everyone. We delivered a strong quarter. Revenue was $5.25 billion, up 10.5% year-over-year, driven by pricing and volume growth in Industrial Solutions. Demand in North America remained healthy, while Europe was softer than we expected."],
  ["Tom Reyes", "Chief Financial Officer", "Gross margin was 42.0%, up 60 basis points, reflecting productivity savings of $45 million. Adjusted EPS was $1.68. We repurchased $300 million of stock in the quarter and raised our quarterly dividend by 7%. For the full year 2025, we now expect revenue of $20.3 billion to $20.5 billion and adjusted EPS of $6.40 to $6.50. For the fourth quarter, we expect revenue of $5.3 billion to $5.4 billion."],
  ["Operator", "", "Our first question comes from Alex Chen with Goldman Sachs."],
  ["Alex Chen", "Goldman Sachs", "Thanks. Can you unpack the Europe softness and whether it extends into next year?"],
  ["Jane Park", "Chief Executive Officer", "Sure. Europe orders were down 4% in the quarter, mostly in automotive. We are not assuming a recovery in our plan, and we have taken cost actions that should offset most of the impact."],
  ["Operator", "", "Our next question comes from Maria Lopez with JPMorgan."],
  ["Maria Lopez", "JPMorgan", "On capital allocation, how should we think about buybacks versus M&A?"],
  ["Tom Reyes", "Chief Financial Officer", "Our priority remains bolt-on acquisitions, but with leverage at 1.8 times we have room to keep buying back stock at the current pace."],
].map(([speaker, title, content]) => ({ speaker, title, content, sentiment: 0.4 }));

const summary = {
  model: "mock-model", created: "2025-10-30T12:00:00Z",
  data: {
    headline: "Strong quarter on pricing and volume, full-year outlook set above prior guidance, Europe the soft spot",
    tone: { label: "Confident", reason: "Management called the quarter strong and kept buybacks going despite softer Europe." },
    sections: [
      { title: "Results", points: [
        { text: "Revenue was $5.25 billion, up 10.5% year over year, on pricing and volume growth in Industrial Solutions.", quote: "Revenue was $5.25 billion, up 10.5% year-over-year, driven by pricing and volume growth in Industrial Solutions.", turn: 1 },
        { text: "Adjusted EPS was $1.68.", quote: "Adjusted EPS was $1.68.", turn: 2 },
        { text: "Revenue was $5.3 billion.", quote: "Revenue was $5.25 billion, up 10.5% year-over-year", turn: 1 } ] },
      { title: "Margins and costs", points: [
        { text: "Gross margin was 42.0%, up 60 bps, helped by $45 million of productivity savings.", quote: "Gross margin was 42.0%, up 60 basis points, reflecting productivity savings of $45 million.", turn: 2 } ] },
      { title: "Capital allocation and balance sheet", points: [
        { text: "Bought back $300 million of stock and raised the quarterly dividend by 7%.", quote: "We repurchased $300 million of stock in the quarter and raised our quarterly dividend by 7%.", turn: 2 },
        { text: "Leverage of 1.8x leaves room to keep buying back stock; bolt-on M&A stays the priority.", quote: "Our priority remains bolt-on acquisitions, but with leverage at 1.8 times we have room to keep buying back stock", turn: 8 } ] },
      { title: "Risks and headwinds", points: [
        { text: "Europe orders fell 4%, mostly automotive; the plan assumes no recovery.", quote: "Europe orders were down 4% in the quarter, mostly in automotive. We are not assuming a recovery in our plan", turn: 5 } ] },
    ],
    qa: [
      { analyst: "Alex Chen", firm: "Goldman Sachs", question: "How deep is the Europe softness and does it carry into next year?", answer: "Orders fell 4%, mostly autos; no recovery assumed, cost actions offset most of it.", quote: "Europe orders were down 4% in the quarter, mostly in automotive.", turn: 5 },
      { analyst: "Maria Lopez", firm: "JPMorgan", question: "Buybacks versus M&A?", answer: "Bolt-ons first, but leverage allows buybacks at the current pace.", quote: "Our priority remains bolt-on acquisitions", turn: 8 },
    ],
    guidance: [
      { metric_key: "revenue", metric_label: "Revenue", basis: "unspecified", fiscal_year: 2025, fiscal_quarter: 0, low: 20300, high: 20500, unit: "usd_millions", change: "raised", quote: "For the full year 2025, we now expect revenue of $20.3 billion to $20.5 billion", turn: 2 },
      { metric_key: "eps_adjusted", metric_label: "Adjusted EPS", basis: "non_gaap", fiscal_year: 2025, fiscal_quarter: 0, low: 6.4, high: 6.5, unit: "usd_per_share", change: "raised", quote: "adjusted EPS of $6.40 to $6.50", turn: 2 },
      { metric_key: "revenue", metric_label: "Revenue", basis: "unspecified", fiscal_year: 2025, fiscal_quarter: 4, low: 5300, high: 5400, unit: "usd_millions", change: "new", quote: "For the fourth quarter, we expect revenue of $5.3 billion to $5.4 billion.", turn: 2 },
    ],
  },
};

const send = (res, code, body, type = "application/json") => { res.writeHead(code, { "Content-Type": type, "Access-Control-Allow-Origin": "*" }); res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
http.createServer(async (req, res) => {
  if (process.env.SLOW && /\/api\/(prices|sec\/concept|call)/.test(req.url)) await new Promise((r) => setTimeout(r, Number(process.env.SLOW)));
  const u = new URL(req.url, "http://x");
  const p = u.pathname;
  if (p === "/api.json") return send(res, 200, { api: `http://localhost:${PORT}` });
  if (p === "/api/tickers") return send(res, 200, { fields: ["cik", "name", "ticker", "exchange"], data: [[1, "Acme Industrial Corp", "ACME", "NYSE"], [320193, "Apple Inc.", "AAPL", "Nasdaq"], [2, "Tiny Otc Co", "TINY", "OTC"], [3, "No Exchange Co", "NOEX", null]] });
  if (p === "/api/sec/submissions") return send(res, 200, { name: "Acme Industrial Corp", fiscalYearEnd: "1231", sicDescription: "General Industrial Machinery",
    filings: { recent: { form: ["8-K", "10-Q"], filingDate: ["2025-04-30", "2025-05-05"], reportDate: ["", "2025-03-31"], items: ["2.02,9.01", ""], accessionNumber: ["0000000001-25-000077", "0000000001-25-000080"], primaryDocument: ["a.htm", "b.htm"] } } });
  if (p === "/api/sec/concept") { const tag = u.searchParams.get("tag").split("/")[1]; return ["Revenues", "EarningsPerShareDiluted", "GrossProfit", "OperatingIncomeLoss", "PaymentsToAcquirePropertyPlantAndEquipment"].includes(tag) ? send(res, 200, concept(tag)) : send(res, 404, { error: "not found" }); }
  if (p === "/api/prices") return send(res, 200, prices());
  if (p === "/api/earnings") return send(res, 200, earnings);
  if (p === "/api/ready") return send(res, 200, { companies: [{ ticker: "ACME", calls: 1 }] });
  if (p === "/api/call") {
    const q = u.searchParams.get("q");
    if (q === "2025Q3") return send(res, 200, { status: "ok", ticker: "ACME", quarter: q, transcript: { quarter: q, turns }, summary });
    if (q === "2025Q2") {   // a call nobody has opened yet: queued while "fetching", then the transcript, then a slow snapshot
      const st = (globalThis.q2 ||= { polls: 0 });
      if (u.searchParams.get("cached") === "1") return send(res, 200, st.done ? { status: "ok", transcript: { quarter: q, turns }, summary } : { status: "not_cached" });
      if (u.searchParams.get("summary") === "0") return send(res, 200, ++st.polls < 3 ? { status: "queued" } : { status: "ok", ticker: "ACME", quarter: q, transcript: { quarter: q, turns }, summary: null });
      await new Promise((r) => setTimeout(r, 6000)); st.done = true;
      return send(res, 200, { status: "ok", ticker: "ACME", quarter: q, transcript: { quarter: q, turns }, summary });
    }
    if (u.searchParams.get("src") === "release") {    // no transcript for this quarter: the SEC press release instead
      const rt = [{ speaker: "Press release", title: "ex99-1.htm", content: "ACME reports second quarter revenue of $5.1 billion, up 10.9% year over year. Adjusted EPS was $1.58." }];
      const rs = { model: "mock", created: "2025-08-01T00:00:00Z", data: { headline: "Revenue grew on volume", tone: { label: "Balanced", reason: "Press release, no call" },
        sections: [{ title: "Results", points: [{ text: "Revenue was $5.1 billion, up 10.9% year over year.", quote: "ACME reports second quarter revenue of $5.1 billion, up 10.9% year over year.", turn: 0 }] }], qa: [], guidance: [] } };
      return send(res, 200, { status: "ok", transcript: { kind: "release", form: "8-K", url: "https://www.sec.gov/", turns: rt }, summary: rs });
    }
    if (u.searchParams.get("cached") === "1") return send(res, 200, { status: "not_cached" });
    return send(res, 200, { status: "unavailable" });
  }
  const f = path.join(root, p === "/" ? "index.html" : p);
  if (!f.startsWith(root) || !fs.existsSync(f)) return send(res, 404, "not found", "text/plain");
  const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" }[path.extname(f)] || "application/octet-stream";
  send(res, 200, fs.readFileSync(f), type);
}).listen(PORT, () => console.log(`Mock preview on http://localhost:${PORT}`));

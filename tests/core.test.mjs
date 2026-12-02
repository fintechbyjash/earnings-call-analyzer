// Offline tests for site/assets/core.js:  node tests/core.test.mjs
import assert from "node:assert/strict";
import * as C from "../site/assets/core.js";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log("ok -", name); };

t("fiscal quarters: calendar year, Apple (Sept FYE), 52/53-week drift, Walmart (Jan FYE)", () => {
  assert.equal(C.fiscalQuarter("2025-09-30", "1231").key, "2025Q3");
  assert.equal(C.fiscalQuarter("2025-12-31", "1231").key, "2025Q4");
  assert.equal(C.fiscalQuarter("2024-12-28", "0928").key, "2025Q1");
  assert.equal(C.fiscalQuarter("2025-03-29", "0928").key, "2025Q2");
  assert.equal(C.fiscalQuarter("2025-09-27", "0927").key, "2025Q4");
  assert.equal(C.fiscalQuarter("2024-09-28", "0928").key, "2024Q4");
  assert.equal(C.fiscalQuarter("2025-10-04", "0927").key, "2025Q4");   // 53-week year ending in early October
  assert.equal(C.fiscalQuarter("2025-04-30", "0131").key, "2026Q1");   // Walmart FY2026 Q1
  assert.equal(C.fiscalQuarter("2026-01-31", "0131").key, "2026Q4");
  assert.equal(C.fiscalQuarter("2025-06-30", "0630").key, "2025Q4");   // Microsoft
  assert.equal(C.fiscalQuarter("2025-09-30", "0630").key, "2026Q1");
  assert.equal(C.calendarQuarter("2024-12-28"), "2024Q4");
  assert.equal(C.fiscalQuarter("2025-04-30", "0131").label, "Q1 FY2025/26");
});

t("numbers: units, years and labels", () => {
  const v = (s) => C.numbers(s).map((x) => [x.kind, +x.v.toPrecision(6)]);
  assert.deepEqual(v("Revenue was $1.2 billion, up 12% in Q3 of fiscal 2025"), [["num", 1.2e9], ["pct", 12]]);
  assert.deepEqual(v("EPS of $2.35 and margin up 50 basis points"), [["num", 2.35], ["pct", 0.5]]);
  assert.deepEqual(v("we filed our 10-K and expect 1,250 million"), [["num", 1.25e9]]);
  assert.deepEqual(v("growth of 7 percent"), [["pct", 7]]);
  assert.equal(C.unsupported("Revenue rose 12% to $1.2 billion", "revenue grew 12 percent to $1.2 billion").length, 0);
  assert.equal(C.unsupported("Revenue rose 13% to $1.2 billion", "revenue grew 12 percent to $1.2 billion").length, 1);
  assert.equal(C.unsupported("$1,200 million", "about $1.2 billion").length, 0);
  assert.equal(C.unsupported("leverage of 1.8x", "leverage at 1.8 times").length, 0);
});

const turns = [
  { speaker: "Operator", title: "", content: "Our first question comes from Jane Doe with Morgan Stanley." },
  { speaker: "John Smith", title: "CFO", content: "Total revenue was $4.5 billion, up 8% year-over-year. For fiscal 2026 we now expect revenue of $18.2 billion to $18.6 billion, and adjusted EPS of $5.10 to $5.30." },
  { speaker: "Jane Doe", title: "Morgan Stanley", content: "Can you talk about pricing in North America?" },
  { speaker: "John Smith", title: "CFO", content: "Sure. Pricing contributed about 3 points of growth, and we expect that to moderate in the back half." },
];

t("quote matching tolerates punctuation and curly quotes but not new words", () => {
  assert.ok(C.findQuote("Total revenue was $4.5 billion, up 8% year over year.", turns).ok);
  assert.ok(C.findQuote("total revenue was $4.5 billion – up 8% year-over-year", turns).ok);
  assert.equal(C.findQuote("Total revenue was $4.7 billion, up 8% year-over-year.", turns).ok, true === false);
});

t("verifySummary keeps supported lines and removes invented numbers", () => {
  const data = {
    headline: "Revenue beat and the full-year outlook went up",
    tone: { label: "Confident", reason: "Raised the outlook 2 times" },
    sections: [{ title: "Results", points: [
      { text: "Revenue was $4.5 billion, up 8% year over year.", quote: "Total revenue was $4.5 billion, up 8% year-over-year.", turn: 1 },
      { text: "Revenue was $4.6 billion.", quote: "Total revenue was $4.5 billion, up 8% year-over-year.", turn: 1 },
      { text: "Margins expanded.", quote: "Gross margin expanded meaningfully in every segment this quarter.", turn: 1 },
    ] }],
    qa: [{ analyst: "Jane Doe", firm: "Morgan Stanley", question: "Pricing in North America", answer: "Pricing added about 3 points and should moderate.", quote: "Pricing contributed about 3 points of growth, and we expect that to moderate", turn: 3 }],
    guidance: [
      { metric_key: "revenue", metric_label: "Revenue", basis: "unspecified", fiscal_year: 2026, fiscal_quarter: 0, low: 18200, high: 18600, unit: "usd_millions", change: "raised", quote: "For fiscal 2026 we now expect revenue of $18.2 billion to $18.6 billion", turn: 1 },
      { metric_key: "eps_adjusted", metric_label: "Adjusted EPS", basis: "non_gaap", fiscal_year: 2026, fiscal_quarter: 0, low: 5.1, high: 5.4, unit: "usd_per_share", change: "raised", quote: "adjusted EPS of $5.10 to $5.30", turn: 1 },
    ],
  };
  const v = C.verifySummary(data, turns);
  assert.equal(v.sections[0].points.length, 1);
  assert.equal(v.qa.length, 1);
  assert.equal(v.qa[0].firm, "Morgan Stanley");
  assert.equal(v.guidance.length, 1);
  assert.equal(v.tone.reason, "");
  assert.equal(v.stats.removed, 3);
});

t("price reaction timing: before open vs after close, vs benchmark", () => {
  const px = [["2025-01-02", 100], ["2025-01-03", 102], ["2025-01-06", 110], ["2025-01-07", 111], ["2025-01-08", 99]].map(([d, c]) => ({ d, c }));
  const spy = [["2025-01-02", 500], ["2025-01-03", 505], ["2025-01-06", 505], ["2025-01-07", 510], ["2025-01-08", 500]].map(([d, c]) => ({ d, c }));
  const pre = C.reaction(px, "2025-01-03", "pre-market", spy);
  assert.equal(pre.baseDate, "2025-01-02"); assert.equal(pre.day0Date, "2025-01-03");
  assert.ok(Math.abs(pre.r1 - 0.02) < 1e-12); assert.ok(Math.abs(pre.x1 - (0.02 - 0.01)) < 1e-12);
  const post = C.reaction(px, "2025-01-03", "post-market", spy);
  assert.equal(post.baseDate, "2025-01-03"); assert.equal(post.day0Date, "2025-01-06");
  assert.ok(Math.abs(post.r1 - (110 / 102 - 1)) < 1e-12);
  assert.ok(Math.abs(post.r3 - (99 / 102 - 1)) < 1e-12);
  const wkend = C.reaction(px, "2025-01-04", "post-market");   // Saturday release
  assert.equal(wkend.baseDate, "2025-01-03"); assert.equal(wkend.day0Date, "2025-01-06");
});

const concept = (vals) => ({ taxonomy: "us-gaap", tag: "Revenues", units: { USD: vals.map(([start, end, val, form, filed]) => ({ start, end, val, form, filed, accn: `000-${filed}` })) } });

t("SEC series: original value wins, Q4 derived from the 10-K, per-share never derived", () => {
  const c = concept([
    ["2024-01-01", "2024-03-31", 100, "10-Q", "2024-04-30"], ["2024-01-01", "2024-03-31", 105, "10-Q", "2025-04-30"],
    ["2024-04-01", "2024-06-30", 110, "10-Q", "2024-07-30"], ["2024-01-01", "2024-06-30", 210, "10-Q", "2024-07-30"],
    ["2024-07-01", "2024-09-30", 120, "10-Q", "2024-10-30"], ["2024-01-01", "2024-12-31", 460, "10-K", "2025-02-20"],
  ]);
  const s = C.secSeries(c);
  assert.equal(s.q.length, 4);
  assert.equal(s.q[0].val, 100);
  assert.equal(s.q[3].val, 130); assert.ok(s.q[3].derived); assert.equal(s.q[3].end, "2024-12-31");
  const e = C.secSeries({ ...c, units: { "USD/shares": c.units.USD } }, "USD/shares");
  assert.equal(e.q.length, 3);
});

t("history + guidance grading", () => {
  const rev = C.secSeries(concept([
    ["2025-01-01", "2025-03-31", 4000e6, "10-Q", "2025-04-30"], ["2025-04-01", "2025-06-30", 4500e6, "10-Q", "2025-07-30"],
    ["2025-07-01", "2025-09-30", 4600e6, "10-Q", "2025-10-30"], ["2025-01-01", "2025-12-31", 18000e6, "10-K", "2026-02-20"],
    ["2026-01-01", "2026-12-31", 18700e6, "10-K", "2027-02-20"],
  ]));
  const earnings = [{ fiscalDateEnding: "2025-06-30", reportedDate: "2025-07-29", reportedEPS: "1.30", estimatedEPS: "1.25", reportTime: "post-market" }];
  const call = { key: "2025Q2", label: "Q2 FY2025", reportedDate: "2025-07-29", periodEnd: "2025-06-30" };
  const base = { metric_label: "Revenue", basis: "unspecified", unit: "usd_millions" };
  const fy = C.gradeGuidance({ ...base, metric_key: "revenue", fiscal_year: 2025, fiscal_quarter: 0, low: 17800, high: 18200 }, call, { revenue: rev }, earnings, "1231");
  assert.equal(fy.status, "within"); assert.equal(fy.actual, 18000);
  const q4 = C.gradeGuidance({ ...base, metric_key: "revenue", fiscal_year: 2025, fiscal_quarter: 4, low: 5000, high: 5100 }, call, { revenue: rev }, earnings, "1231");
  assert.equal(q4.status, "below"); assert.equal(q4.actual, 4900);
  const next = C.gradeGuidance({ ...base, metric_key: "revenue", fiscal_year: 2026, fiscal_quarter: 0, low: 18200, high: 18600 }, call, { revenue: rev }, earnings, "1231");
  assert.equal(next.status, "above");
  const past = C.gradeGuidance({ ...base, metric_key: "revenue", fiscal_year: 2025, fiscal_quarter: 2, low: 1, high: 2 }, call, { revenue: rev }, earnings, "1231");
  assert.equal(past.status, "skip");
  const organic = C.gradeGuidance({ ...base, metric_key: "revenue_growth", metric_label: "Organic revenue growth", unit: "percent", fiscal_year: 2026, fiscal_quarter: 0, low: 3, high: 5 }, call, { revenue: rev }, earnings, "1231");
  assert.equal(organic.status, "manual");
  const h = C.history(earnings, [], [], { revenue: rev }, "1231");
  assert.equal(h[0].result, "Beat"); assert.ok(Math.abs(h[0].surprise - 0.05) < 1e-9); assert.equal(h[0].revenue.val, 4500e6);
});

t("metric keys must match the label; years must be in the transcript", () => {
  assert.equal(C.checkMetricKey({ metric_key: "revenue", metric_label: "Consolidated Adjusted EBITDA" }).metric_key, "other");
  assert.equal(C.checkMetricKey({ metric_key: "revenue", metric_label: "Total revenue", unit: "usd_millions" }).metric_key, "revenue");
  assert.equal(C.checkMetricKey({ metric_key: "eps_adjusted", metric_label: "Adjusted EPS", unit: "usd_per_share" }).metric_key, "eps_adjusted");
  assert.equal(C.checkMetricKey({ metric_key: "operating_margin", metric_label: "Adjusted EBITDA margin", unit: "percent" }).metric_key, "other");
  assert.equal(C.checkMetricKey({ metric_key: "eps_adjusted", metric_label: "Earnings per share growth", unit: "percent" }).metric_key, "other");
  assert.equal(C.checkMetricKey({ metric_key: "gross_margin", metric_label: "Gross margin", unit: "percent" }).metric_key, "gross_margin");
  assert.equal(C.checkMetricKey({ metric_key: "eps_adjusted", metric_label: "Adjusted net income per diluted share", unit: "usd_per_share" }).metric_key, "eps_adjusted");
  const v = C.verifySummary({ sections: [{ title: "Results", points: [
    { text: "Revenue was $4.5 billion, guided through 2031.", quote: "Total revenue was $4.5 billion, up 8% year-over-year.", turn: 1 },
    { text: "Revenue was $4.5 billion in fiscal 2026.", quote: "Total revenue was $4.5 billion, up 8% year-over-year.", turn: 1 } ] }] }, turns);
  assert.equal(v.sections[0].points.length, 1);
  assert.deepEqual(C.years("through 2054, $2025 and 2025%"), ["2054"]);
});

t("January fiscal years: both naming conventions", () => {
  assert.deepEqual(C.quarterKeys("2026-08-01", "0131"), ["2027Q2", "2026Q2", "2026Q3"]);
  assert.deepEqual(C.quarterKeys("2026-07-31", "0130"), ["2027Q2", "2026Q2", "2026Q3"]);
  assert.equal(C.fiscalQuarter("2026-07-31", "0130").label, "Q2 FY2026/27");
  assert.deepEqual(C.quarterKeys("2025-09-30", "1231"), ["2025Q3"]);
  assert.deepEqual(C.quarterKeys("2025-03-29", "0928"), ["2025Q2", "2025Q1"]);
  assert.equal(C.fyShiftFor({ fy: 2027, fq: 2 }, "2026Q2"), 1);
  assert.equal(C.fyShiftFor({ fy: 2027, fq: 2 }, "2027Q2"), 0);
  assert.equal(C.fyShiftFor({ fy: 2027, fq: 2 }, "2026Q3"), 0);
  // "fiscal 2026" revenue guidance from a start-year retailer is graded against the year ending Jan 2027
  const rev = C.secSeries({ taxonomy: "us-gaap", tag: "Revenues", units: { USD: [{ start: "2026-02-01", end: "2027-01-30", val: 7000e6, form: "10-K", filed: "2027-03-15", accn: "a" }] } });
  const call = { key: "2027Q2", label: "Q2 FY2026/27", reportedDate: "2026-09-03", periodEnd: "2026-08-01", fy: 2027, fq: 2 };
  const g = { metric_key: "revenue", metric_label: "Net sales", basis: "unspecified", unit: "usd_millions", fiscal_year: 2026, fiscal_quarter: 0, low: 6800, high: 6900 };
  assert.equal(C.gradeGuidance(g, call, { revenue: rev }, [], "0130", 1).status, "above");
  assert.equal(C.gradeGuidance(g, call, { revenue: rev }, [], "0130", 0).status, "skip");
});

t("earnings reports from SEC 8-K Item 2.02 filings", () => {
  const recent = { form: ["10-Q", "8-K", "8-K", "10-K", "8-K", "8-K", "6-K"], filingDate: ["2025-11-05", "2025-10-30", "2025-10-30", "2025-02-20", "2025-02-13", "2026-02-12", "2025-10-30"],
    reportDate: ["2025-09-30", "", "", "2024-12-31", "", "", ""], items: ["", "2.02,9.01", "2.02", "", "2.02,9.01", "2.02,9.01", ""],
    accessionNumber: ["a1", "a2", "a2b", "a3", "a4", "a5", "a6"], primaryDocument: ["", "", "", "", "", "", ""] };
  const ev = C.secEarnings(recent, "1231");
  assert.deepEqual(ev.map((e) => [e.fiscalDateEnding, e.reportedDate, e.accn]), [["2025-12-31", "2026-02-12", "a5"], ["2025-09-30", "2025-10-30", "a2"], ["2024-12-31", "2025-02-13", "a4"]]);
  const rows = C.attachReleases([{ fiscalDateEnding: "2025-09-30", reportedDate: "2025-10-30" }, { fiscalDateEnding: "2025-06-30", reportedDate: "2025-07-30" }], recent);
  assert.equal(rows[0].accn, "a2"); assert.equal(rows[1].accn, undefined);
  // foreign filer: 20-F annual figures in TWD
  const tw = C.secSeries({ taxonomy: "ifrs-full", tag: "Revenue", units: { TWD: [{ start: "2025-01-01", end: "2025-12-31", val: 3.8e12, form: "20-F", filed: "2026-04-15", accn: "x" }] } }, "auto");
  assert.equal(tw.fy.length, 1); assert.equal(tw.fy[0].cur, "TWD");
});

t("year-over-year uses the restated prior year from the same filing", () => {
  const c = { taxonomy: "us-gaap", tag: "Revenues", units: { USD: [
    { start: "2025-07-01", end: "2025-09-30", val: 7.5e6, form: "10-Q", filed: "2025-11-05", accn: "old" },        // as first reported (incl. sold unit)
    { start: "2026-07-01", end: "2026-09-30", val: 1.6e6, form: "10-Q", filed: "2026-11-05", accn: "new" },
    { start: "2025-07-01", end: "2025-09-30", val: 1.9e6, form: "10-Q", filed: "2026-11-05", accn: "new" },        // restated comparative
  ] } };
  const sr = C.secSeries(c);
  const cur = sr.q.find((x) => x.end === "2026-09-30");
  assert.equal(C.priorYear(sr, cur).val, 1.9e6);
  const h = C.history([{ fiscalDateEnding: "2026-09-30", reportedDate: "2026-11-05", reportedEPS: null, estimatedEPS: null }], [], [], { revenue: sr }, "1231");
  assert.ok(Math.abs(h[0].revenueYoY - (1.6 / 1.9 - 1)) < 1e-9);
  assert.equal(sr.q.find((x) => x.end === "2025-09-30").val, 7.5e6);     // the table still shows what was first reported for that quarter
});

t("table numbers in millions", () => {
  const t2 = [{ speaker: "Press release", title: "", content: "(dollars in millions, except per share amounts)\nNet earnings attributable to Berkshire shareholders $ 22,112 $ 30,796" }];
  const v = C.verifySummary({ sections: [{ title: "Results", points: [
    { text: "Net earnings attributable to Berkshire shareholders were $22,112 million, vs $30,796 million.", quote: "Net earnings attributable to Berkshire shareholders $ 22,112 $ 30,796", turn: 0 },
    { text: "Net earnings were $22,113 million.", quote: "Net earnings attributable to Berkshire shareholders $ 22,112 $ 30,796", turn: 0 } ] }] }, t2);
  assert.equal(v.sections[0].points.length, 1);
  assert.equal(C.unsupported("$22.1 billion", "revenue of 22,112", [1e6]).length, 1);   // rounding still fails
  assert.deepEqual(C.tableScales([{ content: "no units" }]), []);
});

t("fiscal year changes use the year in effect", () => {
  const recent = { form: ["10-Q", "10-K", "10-Q", "10-K"], reportDate: ["2026-09-25", "2026-05-29", "2026-02-27", "2025-05-30"] };
  const f = C.fyeResolver(recent, "1231");
  assert.equal(C.fiscalQuarter("2026-02-27", f("2026-02-27")).label, "Q3 FY2026");   // year ending May 2026
  assert.equal(C.fiscalQuarter("2025-08-29", f("2025-08-29")).label, "Q1 FY2026");
  assert.equal(C.fiscalQuarter("2026-09-25", f("2026-09-25")).label, "Q2 FY2027");   // no 10-K under the new calendar yet: stays on May
  assert.equal(C.fyeResolver({ form: ["10-Q"], reportDate: ["2026-03-31"] }, "1231")("2026-03-31"), "1231");
});

console.log(`\n${n} test groups passed`);

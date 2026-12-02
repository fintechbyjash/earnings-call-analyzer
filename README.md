# Earnings Call Analyzer

**Live site:** https://fintechbyjash.github.io/earnings-call-analyzer/

Pick any SEC-registered company traded in the US (NYSE, Nasdaq, NYSE American, Cboe or OTC) and one of its recent earnings reports. There are three tabs:

| Tab | What it shows |
|---|---|
| **1 · The call** | The full transcript by speaker (searchable) and a one-to-three page **snapshot**: results, outlook and guidance, business drivers, margins, capital allocation, risks, strategy and the analyst Q&A. Every line has a "source" link to the exact passage it came from. Printable to PDF. |
| **2 · Market reaction** | EPS vs consensus (beat / miss / in line) and the stock's 1-day and 3-day move after every report, measured from the right session (before the open vs after the close) and against the S&P 500. Revenue, YoY growth and GAAP EPS from the 10-Q / 10-K. Beat rate, average move, and median move on beats vs misses. |
| **3 · Guidance scorecard** | Every revenue, EPS, margin and capex target management gave on a call, graded against what the company later reported to the SEC: above the range, within it, or below it. Shows whether management sandbags or over-promises. |

Built by **Jash (JJ) Rajgandhi** · [LinkedIn](https://www.linkedin.com/in/jashrg) · companion to [Model Builder](https://fintechbyjash.github.io/equity-coverage/).

## Coverage

- **Companies:** every ticker in SEC's company list, on any US venue (NYSE, Nasdaq, NYSE American/Arca, Cboe, OTC). Foreign companies filing 20-F/40-F get their reported figures from the annual report in their own currency.
- **List of reports:** Alpha Vantage's earnings history (with consensus EPS) when it has one; otherwise, or when the daily quota is used up, the company's own SEC earnings filings (8-K Item 2.02).
- **The document:** the call transcript when Alpha Vantage has one; otherwise the earnings press release filed with the SEC (8-K Exhibit 99.1, or a foreign filer's 6-K). The snapshot is written and checked against whichever one is used, and the page says which.

## Accuracy: how every number is checked

- **The snapshot can't make numbers up.** Gemini writes it under strict rules, and then the browser checks every line again. A line is shown only if its quote is found in the transcript *and* every number in the line appears in that quote (units are converted, e.g. $1,200 million = $1.2 billion). Lines that fail are removed and listed with the reason. The headline and tone line can't contain numbers.
- **Reported figures come from the filing.** Revenue, GAAP EPS, gross and operating margin and capex come from SEC EDGAR XBRL, using the value from the first filing that reported each period. A Q4 the company never filed separately is fiscal year − Q1 − Q2 − Q3, marked `*`. Per-share Q4 is never derived.
- **Consensus is compared on the same basis.** Adjusted EPS vs the consensus estimate, both from Alpha Vantage.
- **The price move is timed to the release.** Moves use dividend- and split-adjusted closes. A report before the open runs from the prior close to that day's close; a report after the close runs to the next session's close. If no release time is published, after the close is assumed and the row is marked `†`.
- **Fiscal calendars are handled.** Quarters use the company's own fiscal year from SEC (Apple's December quarter is Q1 FY), including 52/53-week years.
- All of that logic is in one file, [`site/assets/core.js`](site/assets/core.js), and covered by [`tests/core.test.mjs`](tests/core.test.mjs), which runs on every deploy.

## How it's built

```
site/            static site on GitHub Pages (no build step)
  assets/core.js   all calculations and checks (pure functions, tested)
  assets/app.js    routing, data loading, rendering
worker/          Cloudflare Worker: holds the keys, adds SEC's required User-Agent, caches, calls Gemini
  src/prompt.js    the snapshot instructions and JSON schema
.github/workflows/fetch.yml   Alpha Vantage fetches (started by the Worker; see below)
tests/           node tests/core.test.mjs   ·   node tests/mock-server.mjs (offline preview with sample data)
```

Each transcript and its snapshot is fetched and written **once**, then stored in Workers KV, so every later visit opens instantly and costs nothing.

**Why Alpha Vantage goes through GitHub Actions:** Alpha Vantage throttles Cloudflare's shared IP addresses (even a fresh key gets "25 requests per day" on its first call from a Worker). So on a cache miss the Worker starts `fetch.yml`, a GitHub runner calls Alpha Vantage, and posts the result back to `/api/store`. That endpoint only accepts a request signed with GitHub's OIDC token for this repo's fetch workflow. The browser shows progress while it runs, usually 20–40 seconds.

## Setup (one time)

1. **Settings → Secrets and variables → Actions → Secrets**: `ALPHAVANTAGE_API_KEY`, `GEMINI_API_KEY`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `GH_DISPATCH_TOKEN`. The Cloudflare token needs *Workers Scripts: Edit* and *Workers KV Storage: Edit*. `GH_DISPATCH_TOKEN` is a fine-grained GitHub token for this repo only, with *Actions: Read and write* and no expiry or a long one; the Worker uses it to start `fetch.yml`.
2. **Settings → Pages → Source: GitHub Actions.**
3. **Actions → Deploy API (Cloudflare Worker) → Run workflow.** This creates the storage, deploys the worker, sets the keys, writes `site/api.json` and publishes the site.

## Free-tier limits

- **Alpha Vantage:** 25 requests a day. Opening a new company uses 1 (cached for 12 hours), and each new call transcript uses 1–3. When they run out, the site keeps working from SEC: report dates from 8-K filings and the earnings press release instead of the transcript (no consensus EPS). Anything already analyzed always opens. Alpha Vantage offers free unlimited access to verified educational/open-source projects.
- **Gemini:** the site tries `gemini-flash-latest` first and falls back to `gemini-flash-lite-latest` when the free quota runs out. Set `GEMINI_MODELS` in `worker/wrangler.toml` to change the order.

For educational purposes only — not investment advice.

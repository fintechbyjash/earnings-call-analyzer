"""Fetch one item from Alpha Vantage and hand it to the Worker.

Run by .github/workflows/fetch.yml, which the Worker starts on a cache miss. Alpha Vantage throttles
Cloudflare's shared IP addresses, so the call is made from the GitHub runner instead. The result is POSTed to
/api/store with the run's GitHub OIDC token, which the Worker verifies (only this repo's fetch workflow can write).
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request

KIND, TICKER, Q, CQ = (os.environ.get(k, "").strip() for k in ("KIND", "TICKER", "Q", "CQ"))
KEY = os.environ.get("ALPHAVANTAGE_API_KEY", "")
SEC_UA = os.environ.get("SEC_USER_AGENT") or "Earnings Call Analyzer jrajgandhi1@pride.hofstra.edu"
API = json.load(open("site/api.json"))["api"].rstrip("/")


def get(url, headers=None):
    req = urllib.request.Request(url, headers={"User-Agent": "earnings-call-analyzer", **(headers or {})})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())


def av(params):
    d = get("https://www.alphavantage.co/query?" + urllib.parse.urlencode({**params, "apikey": KEY}))
    note = d.get("Note") or d.get("Information") or d.get("Error Message")
    if note:
        note = str(note).replace(KEY, "[key]")
        quota = any(w in note.lower() for w in ("rate limit", "requests per day", "frequency", "premium"))
        raise RuntimeError(json.dumps({"code": "av_quota" if quota else "av_error",
                                       "message": "Today's free Alpha Vantage quota is used up (25 requests a day). Anything already analyzed still opens; try new ones tomorrow."
                                       if quota else f"Alpha Vantage: {note[:300]}"}))
    return d


def oidc():
    url = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"] + "&audience=earnings-call-api"
    return get(url, {"Authorization": "bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]})["value"]


def post(body):
    data = json.dumps(body).encode()
    for attempt in range(3):
        try:
            req = urllib.request.Request(API + "/api/store", data=data, method="POST",
                                         headers={"Content-Type": "application/json", "Authorization": "Bearer " + oidc(), "User-Agent": "earnings-call-analyzer"})
            with urllib.request.urlopen(req, timeout=60) as r:
                print("stored:", r.read().decode()[:300])
                return
        except Exception as e:  # noqa: BLE001
            print("store attempt failed:", e)
            time.sleep(3 * (attempt + 1))
    sys.exit("could not store the result")


# ---------------------------------------------------------------- SEC earnings press releases
import html as htmlmod
import re
from html.parser import HTMLParser

BLOCK = {"p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "section", "td", "th"}


class Text(HTMLParser):
    """HTML -> text with line breaks at block elements; table cells joined with spaces on one line."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "head", "title"):
            self.skip += 1
        elif tag in ("td", "th"):
            self.out.append(" ")
        elif tag in BLOCK:
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "head", "title"):
            self.skip = max(0, self.skip - 1)
        elif tag in BLOCK and tag not in ("td", "th"):
            self.out.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def sec_get(url, raw=False):
    req = urllib.request.Request(url, headers={"User-Agent": SEC_UA, "Accept-Encoding": "identity"})
    with urllib.request.urlopen(req, timeout=60) as r:
        b = r.read()
    return b if raw else json.loads(b.decode())


def release():
    cik, accn = CQ.split("/")
    base = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accn.replace('-', '')}"
    items = sec_get(base + "/index.json")["directory"]["item"]
    names = [i["name"] for i in items if re.search(r"\.html?$", i["name"], re.I)]
    # the press release is normally exhibit 99.1; some filers name it "pressrelease" or put it in the 8-K itself
    ranked = sorted(names, key=lambda n: (0 if re.search(r"ex-?99[._-]?0?1\b|ex991|ex99-1|exhibit99", n, re.I)
                                           else 1 if re.search(r"ex-?99|press|release|earn", n, re.I) else 3 if re.search(r"index", n, re.I) else 2))
    form = "8-K"
    for name in ranked[:4]:
        raw = sec_get(f"{base}/{name}", raw=True).decode("utf-8", "replace")
        p = Text()
        p.feed(raw)
        text = "".join(p.out).replace("\xa0", " ")
        lines = [re.sub(r"[ \t]+", " ", l).strip() for l in text.split("\n")]
        lines = [l for l in lines if len(l) > 1]
        body = "\n".join(lines)
        if len(body) < 1500 or not re.search(r"revenue|net sales|earnings|net income|results", body, re.I):
            continue
        # passages of about 1,200 characters, split at line ends, so each quote can be found and linked
        turns, cur = [], ""
        for l in lines:
            if cur and len(cur) + len(l) > 1200:
                turns.append(cur)
                cur = ""
            cur = f"{cur}\n{l}" if cur else l
        if cur:
            turns.append(cur)
        turns = turns[:80]     # ~95k characters is plenty for a release plus its tables
        if re.search(r"6-K", raw[:5000]):
            form = "6-K"
        return {"form": form, "url": f"{base}/{name}", "quarter": Q, "transcript": [{"title": name, "content": t} for t in turns]}
    return {"form": form, "url": base, "quarter": Q, "transcript": []}


body = {"kind": KIND, "ticker": TICKER, "q": Q}
try:
    if KIND == "earnings":
        body["data"] = av({"function": "EARNINGS", "symbol": TICKER})
        print("quarters:", len(body["data"].get("quarterlyEarnings") or []))
    elif KIND == "transcript":
        # the same quarter can be filed under another label: start-year fiscal naming (retailers), or the calendar quarter
        for i, label in enumerate([Q] + [c for c in CQ.split(",") if c and c != Q][:2]):
            if i:
                time.sleep(1.5)
            d = av({"function": "EARNINGS_CALL_TRANSCRIPT", "symbol": TICKER, "quarter": label})
            if d.get("transcript"):
                d["quarter"] = label
                break
        body["data"] = d
        print("turns:", len(d.get("transcript") or []), "quarter:", d.get("quarter"))
    elif KIND == "release":
        body["data"] = release()
        print("passages:", len(body["data"]["transcript"]), body["data"]["url"])
    else:
        sys.exit("unknown kind")
except RuntimeError as e:
    body["error"] = json.loads(str(e))
    print("error:", body["error"])
except Exception as e:  # noqa: BLE001
    msg = str(e).replace(KEY, "[key]") if KEY else str(e)
    body["error"] = {"code": "fetch_failed", "message": f"Fetching {'the SEC filing' if KIND == 'release' else 'from Alpha Vantage'} failed: {msg[:200]}"}
    print("error:", body["error"])
post(body)

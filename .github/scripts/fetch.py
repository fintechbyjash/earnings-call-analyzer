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
KEY = os.environ["ALPHAVANTAGE_API_KEY"]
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
    else:
        sys.exit("unknown kind")
except RuntimeError as e:
    body["error"] = json.loads(str(e))
    print("error:", body["error"])
except Exception as e:  # noqa: BLE001
    body["error"] = {"code": "fetch_failed", "message": f"Fetching from Alpha Vantage failed: {str(e).replace(KEY, '[key]')[:200]}"}
    print("error:", body["error"])
post(body)

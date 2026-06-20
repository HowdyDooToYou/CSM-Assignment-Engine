"""
CSM Assignment Engine — Portfolio Refresh (Totango API)

Hits Totango Search API directly to pull every account with CSM assignment,
ARR, health, renewal date, etc. Writes data/portfolios.json for the scorer.

Usage:
  python engine/refresh_portfolios.py              # full refresh
  python engine/refresh_portfolios.py --dry-run    # query + print, don't write
  python engine/refresh_portfolios.py --debug      # dump raw API response

Env:
  Reads TOTANGO_API_TOKEN and TOTANGO_API_URL from config/.env
"""

import json
import os
import sys
import argparse
import urllib.parse
from pathlib import Path
from datetime import datetime
from collections import defaultdict

try:
    import requests
except ImportError:
    print("Missing dependency: pip install requests")
    sys.exit(1)

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None

BASE = Path(__file__).parent.parent
ENV_PATH = BASE / "config" / ".env"
PORTFOLIOS_OUT = BASE / "data" / "portfolios.json"

# ─── Team roster ──────────────────────────────────────────────────────
CSM_ROSTER = {
    # ── Manager A's direct reports ──
    "Alex Rivera":            {"email": "alex.rivera@example-csm.com",          "title": "Customer Success Manager - Major",      "start_date": "2023-01-17", "manager": "Manager A"},
    "Jordan Ellis":      {"email": "jordan.ellis@example-csm.com",    "title": "Customer Success Manager",              "start_date": "2024-09-13", "manager": "Manager A"},
    "Morgan Blake":         {"email": "morgan.blake@example-csm.com",       "title": "Customer Success Manager",              "start_date": "2025-08-22", "manager": "Manager A"},
    "Taylor Nguyen":         {"email": "taylor.nguyen@example-csm.com",       "title": "Customer Success Manager",              "start_date": "2024-10-25", "manager": "Manager A"},
    "Casey Patel":    {"email": "casey.patel@example-csm.com",  "title": "Customer Success Manager",              "start_date": "2024-01-02", "manager": "Manager A"},
    "Dana Okafor":       {"email": "dana.okafor@example-csm.com",     "title": "Customer Success Associate",            "start_date": "2021-11-09", "manager": "Manager A"},
    "Riley Chen":         {"email": "riley.chen@example-csm.com",       "title": "Customer Success Manager",              "start_date": "2026-02-18", "manager": "Manager A"},
    "Skyler Romero": {"email": "skyler.romero@example-csm.com",       "title": "Customer Success Manager - Mid-Market", "start_date": "2026-02-26", "manager": "Manager A"},
    # ── Manager B's direct reports ──
    "Quinn Hartley":        {"email": "quinn.hartley@example-csm.com",      "title": "Customer Success Manager, Major",       "start_date": "2024-04-02", "manager": "Manager B"},
    "Reese Nakamura":     {"email": "reese.nakamura@example-csm.com",   "title": "Customer Success Manager",              "start_date": "2024-10-15", "manager": "Manager B"},
    "Jamie Cortez":       {"email": "jamie.cortez@example-csm.com",      "title": "Customer Success Manager - Major",      "start_date": "2023-02-14", "manager": "Manager B"},
    "Drew Sandoval":         {"email": "drew.sandoval@example-csm.com",        "title": "Senior Customer Success Manager",       "start_date": "2023-04-04", "manager": "Manager B"},
}

POOL_NAMES = {"CSM NA POOL", "CSM EMEA POOL"}

# ─── Totango query (mirrors GAS script) ──────────────────────────────
# Field definitions — order matters, maps to selected_fields array index
QUERY_FIELDS = [
    {"type": "owner", "account_role": "Success Manager", "field_display_name": "Customer Success Manager"},
    {"type": "string_attribute", "attribute": "Customer_Segment__c", "field_display_name": "Customer Segment"},
    {"type": "simple_date_attribute", "attribute": "Contract Renewal Date", "field_display_name": "Contract Renewal Date"},
    {"type": "lifecycle_attribute", "attribute": "Risk Status", "field_display_name": "Risk Status"},
    {"type": "string_attribute", "attribute": "Status", "field_display_name": "Status"},
    {"type": "number_attribute", "attribute": "Contract Value", "field_display_name": "Customer ARR"},
    {"type": "health_score", "field_display_name": "Health Score"},
    {"type": "string_attribute", "attribute": "RegionMetadata__c", "field_display_name": "Region"},
    {"type": "number_metric", "metric": "growth_propensity_reach_index_1745290480189", "field_display_name": "REACH Index", "source": "userdef"},
    {"type": "list_attribute", "attribute": "CSM Sentiment", "field_display_name": "CSM Sentiment"},
]

# Field index map for readability
F_CSM = 0
F_SEGMENT = 1
F_RENEWAL = 2
F_RISK = 3
F_STATUS = 4
F_ARR = 5
F_HEALTH = 6
F_REGION = 7
F_REACH = 8
F_SENTIMENT = 9

QUERY_TERMS = [
    {"type": "string_attribute", "attribute": "Account Type", "in_list": ["Customer"]},
    {"type": "string_attribute", "attribute": "Status", "in_list": ["Paying"]},
    {"type": "string_attribute", "attribute": "Customer_Segment__c", "in_list": ["Enterprise", "Major", "Strategic"]},
]


def load_env():
    """Load .env file and return token + URL."""
    if load_dotenv:
        load_dotenv(ENV_PATH)
    elif ENV_PATH.exists():
        for line in ENV_PATH.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ[k.strip()] = v.strip()

    token = os.environ.get("TOTANGO_API_TOKEN")
    url = os.environ.get("TOTANGO_API_URL", "https://api.totango.com/api/v1/search/accounts")
    if not token:
        print("ERROR: TOTANGO_API_TOKEN not found. Set it in config/.env")
        sys.exit(1)
    return token, url


def fetch_all_accounts(token, url, debug=False):
    """Paginate through Totango Search API and return all account hits."""
    all_hits = []
    offset = 0
    page_size = 1000

    while True:
        query = {
            "terms": QUERY_TERMS,
            "fields": QUERY_FIELDS,
            "offset": offset,
            "count": page_size,
            "scope": "all",
        }

        payload = "query=" + urllib.parse.quote(json.dumps(query))
        headers = {
            "app-token": token,
            "Content-Type": "application/x-www-form-urlencoded",
        }

        resp = requests.post(url, data=payload, headers=headers, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        if debug:
            debug_path = BASE / "data" / f"totango_raw_page_{offset}.json"
            debug_path.parent.mkdir(exist_ok=True)
            with open(debug_path, "w") as f:
                json.dump(data, f, indent=2)
            print(f"  [debug] Saved raw response to {debug_path}")

        hits = data.get("response", {}).get("accounts", {}).get("hits", [])
        if not hits:
            break

        all_hits.extend(hits)
        print(f"  Fetched {len(hits)} accounts (offset={offset}, total so far={len(all_hits)})")

        if len(hits) < page_size:
            break
        offset += page_size

    return all_hits


def extract_field(val):
    """Normalize a Totango selected_field value to a Python primitive."""
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return val
    if isinstance(val, str):
        return val
    if isinstance(val, list):
        return ", ".join(str(v) for v in val) if val else None
    if isinstance(val, dict):
        if not val:
            return None
        if "owner_value" in val:
            return val["owner_value"] or None
        if "display_name" in val:
            return val["display_name"] or None
        if "value" in val:
            return val["value"]
        return json.dumps(val)
    return str(val)


def parse_hit(hit):
    """Parse a single Totango account hit into a flat dict."""
    fields = hit.get("selected_fields", [])
    if len(fields) < len(QUERY_FIELDS):
        fields.extend([None] * (len(QUERY_FIELDS) - len(fields)))

    csm_raw = extract_field(fields[F_CSM])
    arr_raw = extract_field(fields[F_ARR])
    health_raw = extract_field(fields[F_HEALTH])
    renewal_raw = extract_field(fields[F_RENEWAL])
    risk_raw = extract_field(fields[F_RISK])
    segment_raw = extract_field(fields[F_SEGMENT])
    region_raw = extract_field(fields[F_REGION])
    reach_raw = extract_field(fields[F_REACH])
    sentiment_raw = extract_field(fields[F_SENTIMENT])

    # Parse ARR
    arr = None
    if arr_raw is not None:
        try:
            arr = float(str(arr_raw).replace(",", ""))
        except (ValueError, TypeError):
            pass

    # Parse renewal date — Totango returns epoch ms or date string
    renewal_date = None
    if renewal_raw is not None:
        if isinstance(renewal_raw, (int, float)) and renewal_raw > 1e9:
            # Epoch milliseconds
            renewal_date = datetime.fromtimestamp(renewal_raw / 1000).strftime("%Y-%m-%d")
        elif isinstance(renewal_raw, str):
            renewal_date = renewal_raw[:10] if len(renewal_raw) >= 10 else renewal_raw

    # Parse health — Totango may return score object or string
    health = None
    if health_raw is not None:
        h = str(health_raw).lower().strip()
        if h in ("green", "yellow", "red"):
            health = h
        else:
            # Try to map numeric health to color
            try:
                score = float(h)
                if score >= 70:
                    health = "green"
                elif score >= 40:
                    health = "yellow"
                else:
                    health = "red"
            except (ValueError, TypeError):
                health = "unknown"

    # Parse REACH index
    reach_index = None
    if reach_raw is not None:
        try:
            reach_index = round(float(reach_raw), 2)
        except (ValueError, TypeError):
            pass

    return {
        "account_name": hit.get("display_name", "Unknown"),
        "csm_name": csm_raw,
        "arr_usd": arr,
        "renewal_date": renewal_date,
        "health_rank": health,
        "risk_status": risk_raw,
        "customer_segment": segment_raw,
        "region": region_raw,
        "reach_index": reach_index,
        "csm_sentiment": sentiment_raw,
    }


def get_quarter(date_str):
    if not date_str:
        return None
    try:
        dt = datetime.strptime(date_str[:10], "%Y-%m-%d")
        return f"{dt.year}-Q{(dt.month - 1) // 3 + 1}"
    except (ValueError, TypeError):
        return None


def build_portfolios(accounts):
    """Group parsed accounts by CSM into portfolio structure."""
    team_names = set(CSM_ROSTER.keys())
    csm_buckets = defaultdict(list)
    unassigned = []

    for acct in accounts:
        csm = acct.get("csm_name")
        if not csm or csm in POOL_NAMES:
            unassigned.append(acct)
        elif csm in team_names:
            csm_buckets[csm].append(acct)
        # else: account belongs to a CSM outside John's team — skip

    csm_portfolios = {}
    for name, info in CSM_ROSTER.items():
        accts = csm_buckets.get(name, [])

        # ARR
        arr_values = [a["arr_usd"] for a in accts if a.get("arr_usd") is not None]
        total_arr = sum(arr_values)
        arr_accounts_with_data = len(arr_values)

        # Renewal quarters
        q_dist = defaultdict(int)
        for a in accts:
            q = get_quarter(a.get("renewal_date"))
            if q:
                q_dist[q] += 1

        # Health distribution
        health_dist = defaultdict(int)
        for a in accts:
            h = (a.get("health_rank") or "unknown").lower()
            health_dist[h] += 1

        # At-risk count
        at_risk = sum(
            1 for a in accts
            if a.get("risk_status") and "At Risk" in str(a["risk_status"]) and "Not At Risk" not in str(a["risk_status"])
        )

        # Complexity index from health distribution
        health_map = {"green": 1, "yellow": 2, "red": 3, "unknown": 1.5}
        total_h = sum(health_dist.values())
        if total_h > 0:
            complexity_index = round(
                sum(health_dist.get(c, 0) * health_map.get(c, 1.5) for c in health_map) / total_h, 2
            )
        else:
            complexity_index = 1.5

        # REACH index average (if available)
        reach_values = [a["reach_index"] for a in accts if a.get("reach_index") is not None]
        avg_reach = round(sum(reach_values) / len(reach_values), 2) if reach_values else None

        csm_portfolios[name] = {
            "email": info["email"],
            "title": info["title"],
            "start_date": info["start_date"],
            "account_count": len(accts),
            "account_count_source": "totango_api",
            "total_arr_usd": round(total_arr, 2),
            "arr_accounts_with_data": arr_accounts_with_data,
            "renewal_quarter_distribution": dict(sorted(q_dist.items())),
            "at_risk_count": at_risk,
            "health_distribution": dict(health_dist),
            "complexity_index": complexity_index,
            "avg_reach_index": avg_reach,
            "accounts": sorted(accts, key=lambda x: x.get("arr_usd") or 0, reverse=True),
        }

    return {
        "generated_at": datetime.now().isoformat(),
        "data_source": "totango_api",
        "total_accounts_fetched": len(accounts),
        "csm_portfolios": csm_portfolios,
        "unassigned_pool": sorted(unassigned, key=lambda x: x.get("arr_usd") or 0, reverse=True),
    }


def print_summary(portfolios):
    print("\n" + "=" * 60)
    print("PORTFOLIO REFRESH SUMMARY")
    print("=" * 60)
    print(f"Source:     Totango API (live)")
    print(f"Timestamp:  {portfolios['generated_at']}")
    print(f"Total accounts fetched: {portfolios['total_accounts_fetched']}")
    print()

    total_accts = 0
    total_arr = 0
    for name, p in portfolios["csm_portfolios"].items():
        n = p["account_count"]
        arr = p["total_arr_usd"]
        arr_cov = p["arr_accounts_with_data"]
        pct = f"{arr_cov}/{n}" if n > 0 else "0/0"
        reach = f"REACH={p['avg_reach_index']}" if p.get("avg_reach_index") else "no REACH"
        print(f"  {name:<22} {n:>3} accts | ARR ${arr:>12,.0f} ({pct} with data) | {reach}")
        total_accts += n
        total_arr += arr

    print(f"\n  {'TEAM TOTAL':<22} {total_accts:>3} accts | ARR ${total_arr:>12,.0f}")
    print(f"  Unassigned pool:       {len(portfolios['unassigned_pool']):>3} accts")
    print("=" * 60)


def main():
    parser = argparse.ArgumentParser(description="Refresh portfolios from Totango API")
    parser.add_argument("--dry-run", action="store_true", help="Query + print summary, don't write file")
    parser.add_argument("--debug", action="store_true", help="Save raw API responses to data/")
    args = parser.parse_args()

    token, url = load_env()

    print(f"Fetching accounts from Totango API...")
    hits = fetch_all_accounts(token, url, debug=args.debug)

    if not hits:
        print("ERROR: No accounts returned from Totango. Check token/permissions.")
        sys.exit(1)

    print(f"\nParsing {len(hits)} account records...")
    accounts = []
    parse_errors = 0
    for hit in hits:
        try:
            accounts.append(parse_hit(hit))
        except Exception as e:
            parse_errors += 1
            if args.debug:
                print(f"  [debug] Parse error: {e} — hit: {hit.get('display_name', '?')}")

    if parse_errors:
        print(f"  ({parse_errors} records had parse errors)")

    portfolios = build_portfolios(accounts)
    print_summary(portfolios)

    if not args.dry_run:
        PORTFOLIOS_OUT.parent.mkdir(exist_ok=True)
        with open(PORTFOLIOS_OUT, "w") as f:
            json.dump(portfolios, f, indent=2)
        print(f"\n Saved to {PORTFOLIOS_OUT}")
    else:
        print("\n[dry-run] No file written.")


if __name__ == "__main__":
    main()

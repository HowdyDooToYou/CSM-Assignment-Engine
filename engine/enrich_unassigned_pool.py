"""
CSM Assignment Engine — Unassigned Pool Totango Enrichment

Pulls health, renewal date, REACH index, risk status, and CSM sentiment
from Totango for all pool accounts (CSM NA POOL + CSM EMEA POOL), then
merges with the SF-sourced data already in portfolios.json.

Outputs:
  data/unassigned_pool_enriched.json   — merged enriched pool (standalone)
  assignment-engine.html               — POOL var updated in-place

Usage:
  python engine/enrich_unassigned_pool.py           # full run
  python engine/enrich_unassigned_pool.py --dry-run # query + print, no writes
  python engine/enrich_unassigned_pool.py --debug   # dump raw Totango response
  python engine/enrich_unassigned_pool.py --inject-only  # skip API, re-inject from existing enriched JSON
"""

import json
import os
import re
import sys
import argparse
import urllib.parse
from pathlib import Path
from datetime import datetime

try:
    import requests
except ImportError:
    print("Missing dependency: pip install requests")
    sys.exit(1)

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None

BASE           = Path(__file__).parent.parent
ENV_PATH       = BASE / "config" / ".env"
PORTFOLIOS_IN  = BASE / "data" / "portfolios.json"
ENRICHED_OUT   = BASE / "data" / "unassigned_pool_enriched.json"
ENGINE_HTML    = BASE / "assignment-engine.html"

POOL_NAMES = {"CSM NA POOL", "CSM EMEA POOL"}

# ─── Totango query ────────────────────────────────────────────────────────────
QUERY_FIELDS = [
    {"type": "owner",              "account_role": "Success Manager", "field_display_name": "Customer Success Manager"},
    {"type": "string_attribute",   "attribute": "Customer_Segment__c", "field_display_name": "Customer Segment"},
    {"type": "simple_date_attribute", "attribute": "Contract Renewal Date", "field_display_name": "Contract Renewal Date"},
    {"type": "lifecycle_attribute","attribute": "Risk Status",          "field_display_name": "Risk Status"},
    {"type": "string_attribute",   "attribute": "Status",               "field_display_name": "Status"},
    {"type": "number_attribute",   "attribute": "Contract Value",        "field_display_name": "Customer ARR"},
    {"type": "health_score",       "field_display_name": "Health Score"},
    {"type": "string_attribute",   "attribute": "RegionMetadata__c",    "field_display_name": "Region"},
    {"type": "number_metric",      "metric": "growth_propensity_reach_index_1745290480189",
                                   "field_display_name": "REACH Index", "source": "userdef"},
    {"type": "list_attribute",     "attribute": "CSM Sentiment",        "field_display_name": "CSM Sentiment"},
]

F_CSM, F_SEGMENT, F_RENEWAL, F_RISK, F_STATUS, F_ARR, F_HEALTH, F_REGION, F_REACH, F_SENTIMENT = range(10)

# Fetch all paying customers — filter to pool accounts client-side after
# (Totango doesn't support owner-name filtering in query terms)
QUERY_TERMS = [
    {"type": "string_attribute", "attribute": "Account Type", "in_list": ["Customer"]},
    {"type": "string_attribute", "attribute": "Status",       "in_list": ["Paying"]},
    {"type": "string_attribute", "attribute": "Customer_Segment__c", "in_list": ["Enterprise", "Major", "Strategic"]},
]


# ─── Helpers ──────────────────────────────────────────────────────────────────

def load_env():
    if load_dotenv:
        load_dotenv(ENV_PATH)
    elif ENV_PATH.exists():
        for line in ENV_PATH.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ[k.strip()] = v.strip()
    token = os.environ.get("TOTANGO_API_TOKEN")
    url   = os.environ.get("TOTANGO_API_URL", "https://api.totango.com/api/v1/search/accounts")
    if not token:
        print("ERROR: TOTANGO_API_TOKEN not set. Check config/.env")
        sys.exit(1)
    return token, url


def extract_field(val):
    if val is None: return None
    if isinstance(val, (int, float)): return val
    if isinstance(val, str):  return val
    if isinstance(val, list): return ", ".join(str(v) for v in val) if val else None
    if isinstance(val, dict):
        if not val: return None
        for key in ("owner_value", "display_name", "value"):
            if key in val: return val[key] or None
        return json.dumps(val)
    return str(val)


def parse_renewal(raw):
    if raw is None: return None
    if isinstance(raw, (int, float)) and raw > 1e9:
        return datetime.fromtimestamp(raw / 1000).strftime("%Y-%m-%d")
    if isinstance(raw, str):
        return raw[:10] if len(raw) >= 10 else raw
    return None


def parse_health(raw):
    if raw is None: return None
    h = str(raw).lower().strip()
    if h in ("green", "yellow", "red"): return h
    try:
        score = float(h)
        if score >= 70: return "green"
        if score >= 40: return "yellow"
        return "red"
    except (ValueError, TypeError):
        return "unknown"


def get_quarter(date_str):
    if not date_str: return None
    try:
        dt = datetime.strptime(date_str[:10], "%Y-%m-%d")
        return f"{dt.year}-Q{(dt.month - 1) // 3 + 1}"
    except (ValueError, TypeError):
        return None


def normalize_name(name):
    """Lowercase, strip punctuation, collapse whitespace — for fuzzy matching."""
    n = (name or "").lower()
    n = re.sub(r"[^\w\s]", " ", n)
    n = re.sub(r"\s+", " ", n).strip()
    return n


# ─── Totango fetch ────────────────────────────────────────────────────────────

def fetch_all_totango_accounts(token, url, debug=False):
    """Fetch ALL paying accounts from Totango (no owner filter — match client-side)."""
    all_hits = []
    offset, page_size = 0, 1000
    while True:
        query = {"terms": QUERY_TERMS, "fields": QUERY_FIELDS,
                 "offset": offset, "count": page_size, "scope": "all"}
        payload  = "query=" + urllib.parse.quote(json.dumps(query))
        headers  = {"app-token": token, "Content-Type": "application/x-www-form-urlencoded"}
        resp     = requests.post(url, data=payload, headers=headers, timeout=30)
        resp.raise_for_status()
        data     = resp.json()

        if debug:
            dbg = BASE / "data" / f"totango_raw_{offset}.json"
            dbg.write_text(json.dumps(data, indent=2))
            print(f"  [debug] Saved raw response → {dbg}")

        hits = data.get("response", {}).get("accounts", {}).get("hits", [])
        if not hits: break
        all_hits.extend(hits)
        print(f"  Fetched {len(hits)} accounts (offset={offset}, running total={len(all_hits)})")
        if len(hits) < page_size: break
        offset += page_size

    print(f"\n  Total Totango accounts fetched: {len(all_hits)}")
    return all_hits


def parse_hit(hit):
    fields = hit.get("selected_fields", [])
    while len(fields) < len(QUERY_FIELDS): fields.append(None)

    renewal_date = parse_renewal(extract_field(fields[F_RENEWAL]))
    arr_raw      = extract_field(fields[F_ARR])
    arr          = None
    if arr_raw is not None:
        try: arr = float(str(arr_raw).replace(",", ""))
        except (ValueError, TypeError): pass

    reach_raw = extract_field(fields[F_REACH])
    reach     = None
    if reach_raw is not None:
        try: reach = round(float(reach_raw), 2)
        except (ValueError, TypeError): pass

    csm_raw = extract_field(fields[F_CSM])

    return {
        "account_name":     hit.get("display_name", "Unknown"),
        "csm_pool":         csm_raw,
        "totango_arr_usd":  arr,            # Totango's ARR (for reference; SF is source of truth)
        "renewal_date":     renewal_date,
        "renewal_quarter":  get_quarter(renewal_date),
        "health_rank":      parse_health(extract_field(fields[F_HEALTH])),
        "risk_status":      extract_field(fields[F_RISK]),
        "reach_index":      reach,
        "csm_sentiment":    extract_field(fields[F_SENTIMENT]),
    }


# ─── Merge SF + Totango ───────────────────────────────────────────────────────

def merge(sf_pool, totango_accounts):
    """
    Join on normalized account name. SF is source of truth for ARR/segment/region.
    Totango contributes: renewal_date, health_rank, risk_status, reach_index, csm_sentiment.

    Accounts where Totango now shows a real CSM (not a pool name) are dropped —
    they've been assigned in SFDC and will reflect in Totango within ~24 hours.
    """
    totango_index = {}
    for t in totango_accounts:
        key = normalize_name(t["account_name"])
        totango_index[key] = t

    enriched          = []
    unmatched         = []
    recently_assigned = []

    for sf in sf_pool:
        key = normalize_name(sf["account_name"])
        t   = totango_index.get(key)

        if not t:
            # Try partial match (Totango sometimes drops ", Inc." etc.)
            for tk, tv in totango_index.items():
                if key.startswith(tk) or tk.startswith(key):
                    t = tv
                    break

        if t:
            # If Totango now shows a real CSM, this account has been assigned — drop it
            csm_in_totango = (t.get("csm_pool") or "").strip()
            if csm_in_totango and csm_in_totango not in POOL_NAMES:
                recently_assigned.append({
                    "account_name": sf["account_name"],
                    "assigned_to":  csm_in_totango
                })
                continue

            merged = dict(sf)
            merged["renewal_date"]    = t.get("renewal_date")
            merged["renewal_quarter"] = t.get("renewal_quarter")
            merged["health_rank"]     = t.get("health_rank")
            merged["risk_status"]     = t.get("risk_status")
            merged["reach_index"]     = t.get("reach_index")
            merged["csm_sentiment"]   = t.get("csm_sentiment")
            merged["totango_arr_usd"] = t.get("totango_arr_usd")
            merged["_totango_matched"] = True
            enriched.append(merged)
        else:
            unmatched.append(sf["account_name"])
            sf["_totango_matched"] = False
            enriched.append(sf)

    if recently_assigned:
        print(f"\n  ✓ Removed {len(recently_assigned)} recently assigned accounts from pool:")
        for a in recently_assigned:
            print(f"      · {a['account_name']}  →  {a['assigned_to']}")

    return enriched, unmatched, recently_assigned


# ─── HTML injection ───────────────────────────────────────────────────────────

def inject_into_html(enriched_pool):
    """Replace the POOL var in assignment-engine.html with the enriched data."""
    if not ENGINE_HTML.exists():
        print(f"  WARN: {ENGINE_HTML} not found — skipping HTML injection")
        return

    html = ENGINE_HTML.read_text(encoding="utf-8")

    # Find the POOL variable — it's a single-line JS array assignment
    pattern = re.compile(
        r"(var POOL = )\[.*?\];",
        re.DOTALL
    )

    # Build clean JS array (only fields the engine needs)
    js_fields_whitelist = {
        "account_name", "arr_usd", "segment", "industry", "region", "billing_country",
        "sub_region", "employee_count", "company_size", "partner", "account_owner",
        "open_opps", "parent_account",
        # Totango enrichment
        "renewal_date", "renewal_quarter", "health_rank", "risk_status",
        "reach_index", "csm_sentiment",
    }
    clean_pool = []
    for acct in enriched_pool:
        clean_pool.append({k: v for k, v in acct.items() if k in js_fields_whitelist and v is not None})

    pool_json = json.dumps(clean_pool, separators=(",", ":"))
    replacement = f"var POOL = {pool_json};"

    new_html, n = pattern.subn(r"\1" + pool_json.replace("\\", "\\\\") + ";", html)

    # pattern.subn with backreference doesn't work cleanly for large data; do it directly
    match = pattern.search(html)
    if match:
        new_html = html[:match.start()] + replacement + html[match.end():]
        ENGINE_HTML.write_text(new_html, encoding="utf-8")
        print(f"  ✓ Injected {len(clean_pool)} enriched accounts into {ENGINE_HTML.name}")
    else:
        print(f"  WARN: Could not find 'var POOL = [...]' pattern in HTML — injection skipped")


# ─── Main ─────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="Enrich unassigned pool with Totango data")
    parser.add_argument("--dry-run",     action="store_true", help="Query + print, no file writes")
    parser.add_argument("--debug",       action="store_true", help="Dump raw Totango responses")
    parser.add_argument("--show-names",  action="store_true", help="Print Totango vs SF account names and exit (diagnostic)")
    parser.add_argument("--inject-only", action="store_true",
                        help="Skip API call; re-inject from existing unassigned_pool_enriched.json")
    args = parser.parse_args()

    # Load SF pool from portfolios.json
    if not PORTFOLIOS_IN.exists():
        print(f"ERROR: {PORTFOLIOS_IN} not found. Run refresh_portfolios.py first or ensure SF CSV has been imported.")
        sys.exit(1)

    with open(PORTFOLIOS_IN) as f:
        portfolios = json.load(f)

    sf_pool = portfolios.get("unassigned_pool", [])
    print(f"Loaded {len(sf_pool)} accounts from SF pool (portfolios.json)")

    if args.inject_only:
        if not ENRICHED_OUT.exists():
            print(f"ERROR: {ENRICHED_OUT} not found. Run without --inject-only first.")
            sys.exit(1)
        with open(ENRICHED_OUT) as f:
            enriched_data = json.load(f)
        enriched = enriched_data.get("accounts", [])
        print(f"Loaded {len(enriched)} enriched accounts from {ENRICHED_OUT.name}")
    else:
        token, url = load_env()
        print(f"\nFetching all Totango accounts (will match to SF pool by name)...")
        hits = fetch_all_totango_accounts(token, url, debug=args.debug)
        if not hits:
            print("ERROR: No accounts returned from Totango. Check token/permissions.")
            sys.exit(1)

        print(f"\nParsing {len(hits)} Totango records...")
        totango_accounts = [parse_hit(h) for h in hits]

        if args.show_names:
            # Show what Totango calls the SF accounts (matched + unmatched)
            sf_names = {normalize_name(s["account_name"]): s["account_name"] for s in sf_pool}
            print(f"\n── Name match diagnostic ──")
            print(f"  SF pool: {len(sf_pool)} accounts | Totango total: {len(totango_accounts)} accounts\n")
            matched_pairs = []
            unmatched_sf  = []
            for t in totango_accounts:
                tnorm = normalize_name(t["account_name"])
                if tnorm in sf_names:
                    matched_pairs.append((sf_names[tnorm], t["account_name"]))
                else:
                    # partial match check
                    for snorm, sname in sf_names.items():
                        if tnorm.startswith(snorm) or snorm.startswith(tnorm):
                            matched_pairs.append((sname, t["account_name"] + "  [partial]"))
                            break
            matched_sf_names = {p[0] for p in matched_pairs}
            for s in sf_pool:
                if s["account_name"] not in matched_sf_names:
                    unmatched_sf.append(s["account_name"])
            print(f"  Matched: {len(matched_pairs)}")
            for sf, t in sorted(matched_pairs):
                print(f"    SF: {repr(sf)}  →  T: {repr(t)}")
            print(f"\n  Unmatched SF accounts ({len(unmatched_sf)}) — not found in Totango by name:")
            for name in sorted(unmatched_sf):
                print(f"    {repr(name)}")
            sys.exit(0)

        print(f"\nMerging SF pool ({len(sf_pool)}) against all Totango accounts ({len(totango_accounts)}) by name...")
        enriched, unmatched, recently_assigned = merge(sf_pool, totango_accounts)

        matched = len(enriched) - len(unmatched)
        print(f"  ✓ Matched:   {matched} accounts")
        print(f"  ✗ Unmatched: {len(unmatched)} accounts (SF-only, no Totango record found)")
        if unmatched:
            for name in unmatched:
                print(f"      · {name}")

    if not args.dry_run:
        # Write enriched JSON
        ra = recently_assigned if 'recently_assigned' in dir() else []
        output = {
            "generated_at":       datetime.now().isoformat(),
            "data_sources":       {"sf_fields": "portfolios.json", "totango_fields": "totango_api"},
            "total":              len(enriched),
            "matched_count":      sum(1 for a in enriched if a.get("_totango_matched")),
            "removed_assigned":   len(ra),
            "accounts":           enriched,
        }
        ENRICHED_OUT.parent.mkdir(exist_ok=True)
        with open(ENRICHED_OUT, "w") as f:
            json.dump(output, f, indent=2)
        print(f"\n✓ Written to {ENRICHED_OUT}")

        # Inject into HTML
        inject_into_html(enriched)
    else:
        print("\n[dry-run] No files written.")

    # Summary
    renewal_count = sum(1 for a in enriched if a.get("renewal_date"))
    health_count  = sum(1 for a in enriched if a.get("health_rank") and a["health_rank"] != "unknown")
    reach_count   = sum(1 for a in enriched if a.get("reach_index") is not None)
    print(f"\n─── Enrichment coverage ───────────────────────────────")
    print(f"  Renewal date:  {renewal_count}/{len(enriched)} accounts")
    print(f"  Health score:  {health_count}/{len(enriched)} accounts")
    print(f"  REACH index:   {reach_count}/{len(enriched)} accounts")

    # Renewal quarter preview
    if not args.dry_run or args.inject_only:
        from collections import defaultdict
        q_counts = defaultdict(int)
        for a in enriched:
            if a.get("renewal_quarter"):
                q_counts[a["renewal_quarter"]] += 1
        if q_counts:
            print(f"\n  Renewal quarters across unassigned pool:")
            for q in sorted(q_counts):
                print(f"    {q}: {q_counts[q]} accounts")


if __name__ == "__main__":
    main()

"""
CSM Assignment Engine — Salesforce CSV Importer

Processes an unfiltered Salesforce account export and updates the
unassigned_pool in data/portfolios.json. No segment or region filters
applied here — filter logic lives in the assignment engine UI.

What counts as "unassigned":
  - Customer Success Manager field is blank
  - Excludes internal/partner accounts (configurable below)

Manager view mapping (used to tag each account, UI does the filtering):
  - NA + Major segment       →  Manager A (NA midmarket)
  - NA + Enterprise/Strategic →  Manager B (NA Ent/Strategic)
  - EMEA:  Region = 'EMEA'  →  Manager C (EMEA manager)
  - APAC:  Region = 'APAC'  →  Manager C (EMEA + APAC manager)
  - Unknown: anything else

Note on NA-billed EMEA accounts: SF assigns Region = 'NA' to accounts
that bill out of NA regardless of physical location. This matches the
"NA pool" definition John uses — we rely on the SF Region field as-is.

Usage:
  python engine/import_sf_csv.py path/to/sf_export.csv
  python engine/import_sf_csv.py path/to/sf_export.csv --dry-run
  python engine/import_sf_csv.py path/to/sf_export.csv --summary
"""

import csv
import json
import sys
import argparse
from pathlib import Path
from datetime import datetime
from collections import defaultdict

BASE           = Path(__file__).parent.parent
PORTFOLIOS_OUT = BASE / "data" / "portfolios.json"

# ── Column name aliases (SF reports rename columns inconsistently) ──────────
COL_ALIASES = {
    "account_name":      ["Account Name", "Name", "Account"],
    "region":            ["Region"],
    "sub_region":        ["Sub Region", "Sub-Region", "SubRegion"],
    "arr_usd":           ["Current ARR (USD)", "ARR (USD)", "Current ARR", "ARR"],
    "segment":           ["Customer Segment", "Segment", "Customer_Segment__c"],
    "employee_count":    ["ZI Employee Count", "Employee Count", "Employees"],
    "partner":           ["Partner Account", "Partner"],
    "account_owner":     ["Account Owner", "Owner"],
    "industry":          ["Industry"],
    "company_size":      ["Company Size"],
    "billing_country":   ["Billing Country", "Billing Country/Territory"],
    "open_opps":         ["# Of Open Opportunities", "Open Opportunities", "Open Opps"],
    "parent_account":    ["Parent Account"],
    "csm":               ["Customer Success Manager", "CSM", "Success Manager"],
}

# ── Partner channel normalization ───────────────────────────────────────────
# Maps substrings in the SF "Partner Account" field to canonical channel names.
# Add new resellers here as they come online.
PARTNER_CHANNELS = {
    "aws":        "AWS",
    "amazon":     "AWS",
    "ceridian":   "Dayforce",
    "dayforce":   "Dayforce",
    "carahsoft":  "Carahsoft",
    "atalent":    "aTalent",
    "up learning":"Up Learning",
    "eskillz":    "eSkillz",
    "elb learning":"ELB Learning",
    "opensesame": "OpenSesame",
    "skillable":  "Skillable",
    "bluewater":  "Bluewater",
    "administrate":"Administrate",
    "guykat":     "Guykat",
}

def normalize_partner(partner_raw):
    """Return canonical channel name or None for direct/unknown."""
    if not partner_raw:
        return None
    p = partner_raw.lower()
    for key, label in PARTNER_CHANNELS.items():
        if key in p:
            return label
    # Any remaining partner field = generic partner
    return "Other Partner"

# ── ARR-based segment bands (source of truth for classification) ────────────
# Major:      $40K  – $104,999
# Enterprise: $105K – $225,999
# Strategic:  $226K+
# SMB:        < $40K  (excluded from this pool by default)
ARR_BANDS = [
    ("Strategic",  226_000,  None),
    ("Enterprise", 105_000,  225_999),
    ("Major",       40_000,  104_999),
    ("SMB",              0,   39_999),
]

def derive_segment(arr):
    """Derive segment label from ARR value."""
    for label, low, high in ARR_BANDS:
        if arr >= low and (high is None or arr <= high):
            return label
    return "SMB"

# Segments to include (SMB excluded by default unless --include-smb)
VALID_SEGMENTS = {"Enterprise", "Major", "Strategic"}

# ── Helpers ──────────────────────────────────────────────────────────────────

def build_col_map(headers):
    """Map normalized field names to actual CSV column names."""
    col_map = {}
    headers_lower = {h.strip(): h for h in headers}
    for field, aliases in COL_ALIASES.items():
        for alias in aliases:
            if alias in headers_lower:
                col_map[field] = headers_lower[alias]
                break
    return col_map


def get(row, col_map, field, default=""):
    col = col_map.get(field)
    if not col:
        return default
    return row.get(col, default).strip()


def parse_arr(raw):
    if not raw:
        return 0.0
    cleaned = raw.replace("$", "").replace(",", "").strip()
    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def manager_view(region, sub_region):
    """Tag account with which manager's pool it belongs to."""
    r = (region or "").upper().strip()
    if r == "NA":
        return "NA"
    if r == "EMEA":
        return "EMEA"
    if r == "APAC":
        return "APAC"
    # Sub-region fallback for ambiguous records
    sr = (sub_region or "").upper().strip()
    if sr in ("US", "LATAM", "CANADA", "CA"):
        return "NA"
    return "UNKNOWN"


# ── Main ─────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="Import unfiltered SF CSV into portfolios.json")
    parser.add_argument("csv_path", help="Path to the SF CSV export (no filters applied)")
    parser.add_argument("--dry-run", action="store_true", help="Parse + print, don't write")
    parser.add_argument("--summary", action="store_true", help="Print breakdown by segment/region")
    parser.add_argument("--include-smb", action="store_true",
                        help="Include SMB/other segments in unassigned pool (excluded by default)")
    args = parser.parse_args()

    csv_path = Path(args.csv_path)
    if not csv_path.exists():
        print(f"ERROR: File not found: {csv_path}")
        sys.exit(1)

    print(f"Reading {csv_path.name}...")

    # Try UTF-8 first, fall back to latin-1 (SF exports can have latin-1 chars)
    for encoding in ("utf-8-sig", "utf-8", "latin-1"):
        try:
            with open(csv_path, encoding=encoding) as f:
                reader = csv.DictReader(f)
                rows = list(reader)
                headers = reader.fieldnames or []
            print(f"  Encoding: {encoding} | Rows: {len(rows)} | Columns: {len(headers)}")
            break
        except UnicodeDecodeError:
            continue
    else:
        print("ERROR: Could not decode CSV. Try saving the file as UTF-8 from Excel.")
        sys.exit(1)

    col_map = build_col_map(headers)
    missing = [f for f in ["account_name", "csm", "arr_usd"] if f not in col_map]
    if missing:
        print(f"ERROR: Could not find required columns: {missing}")
        print(f"  Found columns: {headers}")
        sys.exit(1)

    # ── Parse rows ──────────────────────────────────────────────────────────
    total_rows      = len(rows)
    assigned        = []
    unassigned      = []
    skipped_segment = []
    skipped_no_name = 0
    partner_pipeline = []   # sub-threshold partner accounts to monitor

    for row in rows:
        name = get(row, col_map, "account_name")
        if not name:
            skipped_no_name += 1
            continue

        csm     = get(row, col_map, "csm")
        segment = get(row, col_map, "segment")
        region  = get(row, col_map, "region")
        sub_reg = get(row, col_map, "sub_region")
        arr     = parse_arr(get(row, col_map, "arr_usd"))

        arr_segment     = derive_segment(arr)
        sf_label        = segment
        seg_match       = (sf_label == arr_segment) or not sf_label
        partner_raw     = get(row, col_map, "partner")
        partner_channel = normalize_partner(partner_raw)

        acct = {
            "account_name":        name,
            "region":              region,
            "sub_region":          sub_reg,
            "arr_usd":             arr,
            "segment":             arr_segment,
            "segment_sf_label":    sf_label,
            "segment_mismatch":    not seg_match,
            "employee_count":      get(row, col_map, "employee_count"),
            "partner":             partner_raw,
            "partner_channel":     partner_channel,   # canonical channel name or None
            "account_owner":       get(row, col_map, "account_owner"),
            "industry":            get(row, col_map, "industry"),
            "company_size":        get(row, col_map, "company_size"),
            "billing_country":     get(row, col_map, "billing_country"),
            "open_opps":           int(get(row, col_map, "open_opps") or 0),
            "parent_account":      get(row, col_map, "parent_account"),
            "manager_view":        manager_view(region, sub_reg),
        }

        if csm:
            assigned.append(acct)
        else:
            if not args.include_smb and arr_segment == "SMB":
                skipped_segment.append({"name": name, "arr": arr,
                                        "segment_sf": sf_label, "segment_derived": arr_segment,
                                        "partner_channel": partner_channel})
                # Track named partner accounts even if sub-threshold — pipeline monitoring
                if partner_channel and name and not name.startswith("Company"):
                    partner_pipeline.append(acct)
                continue
            unassigned.append(acct)

    # Sort unassigned by ARR descending
    unassigned.sort(key=lambda x: x["arr_usd"], reverse=True)

    # ── Summary ─────────────────────────────────────────────────────────────
    # Mismatch audit
    mismatches = [a for a in unassigned if a.get("segment_mismatch")]

    print(f"\n─── SF Import Summary ──────────────────────────────────────")
    print(f"  Total rows:          {total_rows}")
    print(f"  Assigned accounts:   {len(assigned)}")
    print(f"  Unassigned accounts: {len(unassigned)}")
    if skipped_segment:
        print(f"  Skipped (SMB/below $40K): {len(skipped_segment)}  ← use --include-smb to add these")
    if skipped_no_name:
        print(f"  Skipped (no name):   {skipped_no_name}")
    if mismatches:
        print(f"\n  ⚠  Segment label mismatches ({len(mismatches)}) — ARR-derived used:")
        for a in mismatches[:15]:
            print(f"    {a['account_name']:<45}  SF={a['segment_sf_label'] or 'blank':<12}  "
                  f"ARR=${a['arr_usd']:>10,.0f}  →  {a['segment']}")
        if len(mismatches) > 15:
            print(f"    ... and {len(mismatches)-15} more")
    print(f"")

    # Manager view breakdown
    view_counts = defaultdict(lambda: {"count": 0, "arr": 0.0})
    for a in unassigned:
        v = a["manager_view"]
        view_counts[v]["count"] += 1
        view_counts[v]["arr"]   += a["arr_usd"]

    print(f"  Unassigned by manager view:")
    for view in ("NA", "EMEA", "APAC", "UNKNOWN"):
        if view_counts[view]["count"]:
            print(f"    {view:<8} {view_counts[view]['count']:>3} accounts  |  "
                  f"${view_counts[view]['arr']:>12,.0f} ARR")

    # Partner channel breakdown — always show if any partners in pool
    partner_in_pool = [a for a in unassigned if a.get("partner_channel")]
    if partner_in_pool or partner_pipeline:
        print(f"  Partner-sourced accounts:")
        ch_pool = defaultdict(lambda: {"count": 0, "arr": 0.0})
        for a in partner_in_pool:
            ch = a["partner_channel"]
            ch_pool[ch]["count"] += 1
            ch_pool[ch]["arr"]   += a["arr_usd"]
        for ch, d in sorted(ch_pool.items(), key=lambda x: -x[1]["arr"]):
            print(f"    {ch:<20} {d['count']:>3} unassigned in pool   ${d['arr']:>10,.0f} ARR")

        # Pipeline (sub-threshold named partner accounts)
        ch_pipe = defaultdict(int)
        for a in partner_pipeline:
            ch_pipe[a["partner_channel"]] += 1
        if ch_pipe:
            print(f"  Partner pipeline (named, sub-$40K, not yet assignable):")
            for ch, cnt in sorted(ch_pipe.items(), key=lambda x: -x[1]):
                print(f"    {ch:<20} {cnt:>3} accounts watching")

        # Ceridian Company#### placeholders
        ceridian_placeholders = [s for s in skipped_segment
                                  if s.get("partner_channel") in ("Dayforce",)
                                  and (s.get("name","")).startswith("Company")]
        if ceridian_placeholders:
            print(f"    {'Dayforce (placeholder)':<20} {len(ceridian_placeholders):>3} Company#### at $0 ARR — monitoring")
    print(f"")

    if args.summary:
        # ARR band breakdown (derived, not SF label)
        band_data = defaultdict(lambda: {"count": 0, "arr": 0.0})
        for a in unassigned:
            b = a["segment"]
            band_data[b]["count"] += 1
            band_data[b]["arr"]   += a["arr_usd"]
        print(f"\n  Unassigned by ARR band (derived):")
        band_order = ["Strategic", "Enterprise", "Major", "SMB"]
        for band in band_order:
            if band_data[band]["count"]:
                low = {"Strategic": "$226K+", "Enterprise": "$105K–$226K",
                       "Major": "$40K–$105K", "SMB": "<$40K"}[band]
                print(f"    {band:<12} ({low:<16}) {band_data[band]['count']:>3} accounts  "
                      f"${band_data[band]['arr']:>12,.0f} ARR")

        # Top 10 by ARR
        print(f"\n  Top 10 unassigned by ARR:")
        for a in unassigned[:10]:
            print(f"    {a['account_name']:<45} ${a['arr_usd']:>10,.0f}  {a['segment']:<12}  {a['manager_view']}")

        # Skipped segment list
        if skipped_segment:
            seg_skip_counts = defaultdict(int)
            for s in skipped_segment:
                seg_skip_counts[s["segment"] or "Unknown"] += 1
            print(f"\n  Skipped segments (not Major/Enterprise/Strategic):")
            for seg, cnt in sorted(seg_skip_counts.items(), key=lambda x: -x[1]):
                print(f"    {seg:<20} {cnt:>3}")
    print(f"────────────────────────────────────────────────────────────")

    if args.dry_run:
        print("\n[dry-run] No files written.")
        return

    # ── Update portfolios.json ───────────────────────────────────────────────
    portfolios = {}
    if PORTFOLIOS_OUT.exists():
        with open(PORTFOLIOS_OUT) as f:
            portfolios = json.load(f)

    portfolios["unassigned_pool"]          = unassigned
    portfolios["unassigned_pool_source"]   = "salesforce_csv_export"
    portfolios["unassigned_pool_updated"]  = datetime.now().isoformat()
    portfolios["unassigned_pool_csv"]      = csv_path.name
    portfolios["total_unassigned"]         = len(unassigned)
    portfolios["partner_pipeline"]         = partner_pipeline  # sub-threshold named partner accounts
    portfolios["data_sources"]             = {
        "ownership_and_arr":      "salesforce_csv_export",
        "health_renewal_reach":   "totango_api_via_enrich_script",
    }

    PORTFOLIOS_OUT.parent.mkdir(exist_ok=True)
    with open(PORTFOLIOS_OUT, "w") as f:
        json.dump(portfolios, f, indent=2)
    print(f"\n✓ Updated unassigned_pool in {PORTFOLIOS_OUT}")
    print(f"  Next step: python3 engine/enrich_unassigned_pool.py")


if __name__ == "__main__":
    main()

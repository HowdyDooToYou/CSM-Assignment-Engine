#!/usr/bin/env python3
"""
portfolio_builder.py — Build starter books for new CSM hires.

Pulls moveable accounts from existing CSMs' books, applies transition
constraints, and distributes across new hires while maintaining balance
across the full team.

Inputs:
  - BoB Assessment CSV (full account list with CSM assignments)
  - Totango enrichment data (for health status — red = blocked)
  - Config: target accounts per existing CSM, new hire names, constraints

Outputs:
  - 3 proposed new hire books (CSV per hire)
  - Post-rebalance summary for all 13 CSMs
  - Accounts that didn't qualify with block reasons

Usage:
  python3 engine/portfolio_builder.py \
    --bob "path/to/BoB Assessment.csv" \
    --target 55 \
    --output data/

  python3 engine/portfolio_builder.py \
    --bob "path/to/BoB Assessment.csv" \
    --target 55 \
    --dry-run
"""

import csv
import json
import argparse
import os
import sys
from datetime import datetime, timedelta
from collections import defaultdict, Counter
from pathlib import Path

# ── Config ───────────────────────────────────────────────────────────────────

ARR_FLOOR   = 40_000   # Below this = Scaled, out of scope
ARR_CEILING = 104_999  # Above this = Enterprise+, stays with tenured rep

# Departed CSMs / manager holding: all eligible accounts freely redistributable — no 35% ARR cap
DEPARTED_CSMS = ['Sample User', 'John Patrick Kipe']

EXISTING_CSMS = [
    'Alex Rivera', 'Jordan Ellis', 'Morgan Blake', 'Taylor Nguyen',
    'Casey Patel', 'Dana Okafor', 'Quinn Hartley',
    'Reese Nakamura', 'Jamie Cortez', 'Drew Sandoval',
    'Sample User', 'John Patrick Kipe'
]

NEW_HIRES = [
    {'name': 'Riley Chen',          'email': 'riley.chen@example-csm.com',              'start': '2026-02-18', 'wave': 1},
    {'name': 'Skyler Romero',  'email': 'skyler.romero@example-csm.com',              'start': '2026-02-26', 'wave': 1},
    {'name': 'Avery Kim',  'email': 'avery.kim@example-csm.com',      'start': '2026-03-11', 'wave': 2},
]

# Constraints
RENEWAL_HORIZON_MONTHS = 12    # Renewal within this → stay with current CSM
MAX_TRANSITIONS = 1            # More than this → avoid another move
BLOCK_HEALTH = ['red']
         # Totango health colors that block moves
BLOCK_REVIEW = ['do not move to new csm']  # CSM Review Column values that block
REVIEW_REQUIRED_CSMS = ['Jordan Ellis', 'Quinn Hartley']  # blank review = do not move for these CSMs

# ── Column mapping (BoB Assessment headers) ──────────────────────────────────

BOB_COLS = {
    'sf_id':        'Account SF Record ID',
    'name':         'Account Name',
    'arr':          'Current ARR (converted)',
    'segment':      'CSM Segment',
    'renewal':      'Next Up For Renewal Date\n(from Tableau to account for customers with multiple contracts)',
    'renewal_q':    'Next Up for Renewal Quarter',
    'last_trans':   'Last CSM Transition Date',
    'transitions':  '# of CSM Transitions',
    'csm':          'Customer Success Manager: Full Name',
    'industry':     'Industry',
    'owner':        'Account Owner: Full Name',
    'region':       'Region',
    'sub_region':   'Sub Region',
    'review':       'CSM Review Column',
    'new_csm':      'New CSM',
    'onboard_recent': 'Most Recent Onboarding Closing Date',
    'install_stage': 'Installation Stage',
    'cust_segment': 'Customer Segment',
    'state':        'Shipping State/Province',
    'cust_type':    'Customer Type',
    'use_case':     'Use Case Category',
    'parent':       'Ultimate Parent: Account Name',
    'employees':    'ZI Employee Count',
    'country':      'Shipping Country',
}


# ── Parsers ──────────────────────────────────────────────────────────────────

def parse_arr(raw):
    if not raw or raw in ('#N/A', 'N/A', ''):
        return 0
    return float(raw.replace('USD ', '').replace('$', '').replace(',', '').strip() or '0')


def parse_date(raw):
    if not raw or raw in ('#N/A', 'N/A', ''):
        return None
    for fmt in ('%d/%m/%Y', '%m/%d/%Y', '%Y-%m-%d'):
        try:
            return datetime.strptime(raw.strip(), fmt)
        except ValueError:
            continue
    return None


def parse_int(raw):
    try:
        return int(raw.strip())
    except (ValueError, AttributeError):
        return 0


# ── Load data ────────────────────────────────────────────────────────────────

def load_bob(path):
    """Load BoB Assessment CSV. Handles instruction rows above the header."""
    with open(path, 'r', encoding='utf-8-sig') as f:
        rows = list(csv.reader(f))

    # Find header row
    header_row = None
    for i, row in enumerate(rows):
        if 'Account Name' in row and 'Account SF Record ID' in row:
            header_row = i
            break

    if header_row is None:
        print("ERROR: Could not find header row in BoB CSV")
        sys.exit(1)

    headers = [h.strip() for h in rows[header_row]]
    col_idx = {}
    for key, col_name in BOB_COLS.items():
        # Fuzzy match: strip newlines and extra spaces
        clean = col_name.replace('\n', ' ').strip()
        for i, h in enumerate(headers):
            if h.replace('\n', ' ').strip().startswith(clean[:30]):
                col_idx[key] = i
                break

    data = []
    for row in rows[header_row + 1:]:
        if len(row) < 3:
            continue
        acct = {}
        for key, idx in col_idx.items():
            acct[key] = row[idx].strip() if idx < len(row) else ''
        acct['arr_num'] = parse_arr(acct.get('arr', ''))
        acct['renewal_date'] = parse_date(acct.get('renewal', ''))
        acct['onboard_date'] = parse_date(acct.get('onboard_recent', ''))
        acct['transitions_num'] = parse_int(acct.get('transitions', ''))
        data.append(acct)

    return data


def load_totango_health(path):
    """Load Totango health data from portfolios.json if available."""
    if not path or not os.path.exists(path):
        return {}
    with open(path, 'r') as f:
        pf = json.load(f)

    lookup = {}
    # Check Totango accounts in the data structure
    for csm_name, csm_data in pf.get('csm_portfolios', {}).items():
        for acct in csm_data.get('accounts', []):
            norm = acct.get('account_name', '').lower().strip()
            lookup[norm] = {
                'health': csm_data.get('health_distribution', {}),
            }
    return lookup


# ── Constraint engine ────────────────────────────────────────────────────────

def evaluate_moveability(acct, cutoff_date, totango_lookup=None):
    """
    Determine if an account can be moved to a new CSM.
    Returns (moveable: bool, reasons: list[str])
    """
    reasons = []

    # 1. ARR band — must be Major ($40K–$105K); Enterprise+ stays with tenured reps
    if acct['arr_num'] < ARR_FLOOR:
        reasons.append(f"arr_below_{ARR_FLOOR}")
        return False, reasons
    if acct['arr_num'] > ARR_CEILING:
        reasons.append('arr_enterprise_plus')
        return False, reasons

    # 2. Renewal within horizon → stay
    if acct['renewal_date'] and acct['renewal_date'] <= cutoff_date:
        reasons.append('renewal_within_12mo')

    # 3. Too many transitions
    if acct['transitions_num'] > MAX_TRANSITIONS:
        reasons.append(f"transitions={acct['transitions_num']}")

    # 4. CSM review check
    review = acct.get('review', '').lower().strip()
    review_required = acct.get('csm', '') in REVIEW_REQUIRED_CSMS
    if not review and review_required:
        # Brandy/Claudia were explicitly asked to review — blank = do not move
        reasons.append('no_csm_review')
    elif review and any(block in review for block in BLOCK_REVIEW):
        reasons.append('csm_flagged_keep')

    # 5. Health check (if Totango data available)
    if totango_lookup:
        norm_name = acct.get('name', '').lower().strip()
        health = totango_lookup.get(norm_name, {}).get('health', '')
        if isinstance(health, str) and health.lower() in BLOCK_HEALTH:
            reasons.append(f"health={health}")

    blocked = len(reasons) > 0
    return not blocked, reasons


# ── Portfolio builder ────────────────────────────────────────────────────────

def build_portfolios(accounts, target_per_csm, new_hires):
    """
    Build new hire portfolios by pulling moveable accounts from existing CSMs.

    Strategy:
      1. Separate accounts by existing CSM
      2. For each CSM, identify moveable vs staying
      3. Calculate how many to pull (current - target, capped by moveable count)
      4. Sort moveable by "best to move" score (high ARR stability, distant renewal)
      5. Distribute across new hires using round-robin with ARR balancing
    """
    cutoff = datetime.now() + timedelta(days=RENEWAL_HORIZON_MONTHS * 30.44)

    # Partition by CSM
    csm_accounts = defaultdict(list)
    for acct in accounts:
        csm = acct.get('csm', '').strip()
        if csm in EXISTING_CSMS:
            csm_accounts[csm].append(acct)

    # Evaluate moveability
    moveable_pool = []
    csm_stats = {}

    for csm_name in EXISTING_CSMS:
        accts = csm_accounts.get(csm_name, [])
        major_plus = [a for a in accts if a['arr_num'] >= ARR_FLOOR]
        moveable = []
        staying = []
        block_reasons = Counter()

        for acct in major_plus:
            can_move, reasons = evaluate_moveability(acct, cutoff)
            if can_move:
                moveable.append(acct)
            else:
                staying.append(acct)
                for r in reasons:
                    block_reasons[r] += 1

        # How many to pull from this CSM
        # Departed CSMs: pull ALL eligible accounts (no target floor, no cap)
        if csm_name in DEPARTED_CSMS:
            to_pull = len(moveable)
        else:
            to_pull = max(0, len(major_plus) - target_per_csm)
            to_pull = min(to_pull, len(moveable))

        # Score moveable accounts: prefer distant renewals, lower ARR (keep whales),
        # fewer transitions, and those already flagged "good to move"
        for acct in moveable:
            score = 0
            # Distant renewal = higher priority to move (more time for new CSM to ramp)
            if acct['renewal_date']:
                months_out = (acct['renewal_date'] - datetime.now()).days / 30.44
                score += min(months_out, 36) * 2  # cap at 36 months
            else:
                score += 24  # unknown renewal = medium priority

            # Fewer transitions = better candidate
            score += (4 - acct['transitions_num']) * 5

            # Review flag boost
            review = acct.get('review', '').lower()
            if 'good to move' in review:
                score += 50

            # Onboarding recency: newer customers are better fits for new hire reps
            onboard_date = acct.get('onboard_date')
            if onboard_date:
                months_since_onboard = (datetime.now() - onboard_date).days / 30.44
                if months_since_onboard <= 12:
                    score += 40   # onboarded within 1 year — maximum runway
                elif months_since_onboard <= 24:
                    score += 20   # within 2 years — still fairly fresh
                elif months_since_onboard <= 36:
                    score += 8    # within 3 years — modest preference

            acct['_move_score'] = score
            acct['_source_csm'] = csm_name

        # Sort by move score descending, take top N
        moveable.sort(key=lambda x: x.get('_move_score', 0), reverse=True)
        pull_list = moveable[:to_pull]
        moveable_pool.extend(pull_list)

        csm_stats[csm_name] = {
            'total_pre_band': len(accts),
            'total_major_plus': len(major_plus),
            'staying': len(staying) + (len(moveable) - len(pull_list)),
            'giving': len(pull_list),
            'giving_arr': sum(a['arr_num'] for a in pull_list),
            'post_count': len(major_plus) - len(pull_list),
            'post_arr': sum(a['arr_num'] for a in major_plus) - sum(a['arr_num'] for a in pull_list),
            'block_reasons': dict(block_reasons),
        }

    # ── Distribute to new hires ──────────────────────────────────────────────
    # Sort moveable pool by ARR descending for balanced distribution
    moveable_pool.sort(key=lambda x: x['arr_num'], reverse=True)

    new_hire_books = {nh['name']: [] for nh in new_hires}
    new_hire_arr = {nh['name']: 0.0 for nh in new_hires}
    new_hire_names = [nh['name'] for nh in new_hires]

    # Greedy: assign each account to the new hire with lowest total ARR
    for acct in moveable_pool:
        # Find new hire with lowest ARR
        target_hire = min(new_hire_names, key=lambda n: new_hire_arr[n])
        new_hire_books[target_hire].append(acct)
        new_hire_arr[target_hire] += acct['arr_num']

    return moveable_pool, new_hire_books, csm_stats


# ── Output ───────────────────────────────────────────────────────────────────

def print_summary(new_hire_books, csm_stats, new_hires):
    print("\n" + "=" * 70)
    print("POST-REBALANCE: EXISTING CSMs")
    print("=" * 70)

    for csm_name in sorted(EXISTING_CSMS):
        s = csm_stats[csm_name]
        print(f"  {csm_name:25s}  {s['post_count']:3d} accts  "
              f"${s['post_arr']:>10,.0f} ARR  "
              f"(gave {s['giving']})")

    print("\n" + "=" * 70)
    print("NEW HIRE PROPOSED BOOKS")
    print("=" * 70)

    for nh in new_hires:
        name = nh['name']
        book = new_hire_books.get(name, [])
        total_arr = sum(a['arr_num'] for a in book)

        # Renewal distribution
        q_dist = Counter()
        for a in book:
            q = a.get('renewal_q', 'Unknown')
            if q and q not in ('#N/A', 'N/A', ''):
                q_dist[q] += 1

        # Source CSM distribution
        source_dist = Counter(a.get('_source_csm', '?') for a in book)

        print(f"\n  {name} (wave {nh['wave']}, started {nh['start']}):")
        print(f"    Accounts: {len(book)}")
        print(f"    Total ARR: ${total_arr:,.0f}")
        print(f"    Avg ARR/acct: ${total_arr / len(book):,.0f}" if book else "    Avg ARR: N/A")
        print(f"    Sourced from:")
        for csm, cnt in source_dist.most_common():
            print(f"      {csm}: {cnt}")
        print(f"    Renewal quarters:")
        for q, cnt in sorted(q_dist.items()):
            print(f"      {q}: {cnt}")

    # Team-wide summary
    all_counts = [csm_stats[c]['post_count'] for c in EXISTING_CSMS] + \
                 [len(new_hire_books[nh['name']]) for nh in new_hires]
    all_arr = [csm_stats[c]['post_arr'] for c in EXISTING_CSMS] + \
              [sum(a['arr_num'] for a in new_hire_books[nh['name']]) for nh in new_hires]

    print(f"\n{'=' * 70}")
    print("TEAM SUMMARY (13 CSMs)")
    print(f"{'=' * 70}")
    print(f"  Account range: {min(all_counts)} – {max(all_counts)}")
    print(f"  ARR range: ${min(all_arr):,.0f} – ${max(all_arr):,.0f}")
    print(f"  Avg accounts: {sum(all_counts) / len(all_counts):.0f}")
    print(f"  Avg ARR: ${sum(all_arr) / len(all_arr):,.0f}")


def write_books(new_hire_books, new_hires, output_dir):
    os.makedirs(output_dir, exist_ok=True)

    output_cols = [
        'name', 'arr', 'segment', 'renewal', 'renewal_q', 'industry',
        'transitions', 'review', '_source_csm', 'owner', 'region',
        'sub_region', 'country', 'parent', 'use_case', 'sf_id'
    ]

    header = [
        'Account Name', 'ARR', 'Segment', 'Renewal Date', 'Renewal Quarter',
        'Industry', '# Transitions', 'CSM Review', 'Previous CSM',
        'Account Owner', 'Region', 'Sub Region', 'Country',
        'Parent Account', 'Use Case', 'SF Record ID'
    ]

    for nh in new_hires:
        name = nh['name']
        book = new_hire_books.get(name, [])
        fname = f"book_{name.lower().replace(' ', '_')}.csv"
        path = os.path.join(output_dir, fname)

        with open(path, 'w', newline='', encoding='utf-8') as f:
            writer = csv.writer(f)
            writer.writerow(header)
            for acct in sorted(book, key=lambda x: x['arr_num'], reverse=True):
                writer.writerow([acct.get(c, '') for c in output_cols])

        print(f"  Wrote {path} ({len(book)} accounts)")

    # Also write a combined summary
    summary_path = os.path.join(output_dir, 'rebalance_summary.csv')
    with open(summary_path, 'w', newline='', encoding='utf-8') as f:
        writer = csv.writer(f)
        writer.writerow(['CSM', 'Role', 'Accounts', 'ARR', 'Change'])
        for csm_name in sorted(EXISTING_CSMS):
            s = csm_stats[csm_name]
            writer.writerow([csm_name, 'Existing', s['post_count'],
                             round(s['post_arr'], 2), f"-{s['giving']}"])
        for nh in new_hires:
            book = new_hire_books.get(nh['name'], [])
            arr = sum(a['arr_num'] for a in book)
            writer.writerow([nh['name'], 'New Hire', len(book),
                             round(arr, 2), f"+{len(book)}"])

    print(f"  Wrote {summary_path}")


# ── Main ─────────────────────────────────────────────────────────────────────

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Build new CSM hire portfolios')
    parser.add_argument('--bob', required=True, help='Path to BoB Assessment CSV')
    parser.add_argument('--target', type=int, default=55,
                        help='Target accounts per existing CSM (default: 55)')
    parser.add_argument('--output', default='data/',
                        help='Output directory for book CSVs')
    parser.add_argument('--totango', default=None,
                        help='Path to portfolios.json for health data')
    parser.add_argument('--dry-run', action='store_true',
                        help='Print summary only, don\'t write files')
    parser.add_argument('--wave', type=int, default=None,
                        help='Only build for wave N (1 or 2)')
    args = parser.parse_args()

    print(f"Loading BoB Assessment from {args.bob}...")
    accounts = load_bob(args.bob)
    print(f"Loaded {len(accounts)} accounts")

    totango = load_totango_health(args.totango) if args.totango else {}

    hires = NEW_HIRES
    if args.wave:
        hires = [nh for nh in NEW_HIRES if nh['wave'] == args.wave]
        print(f"Wave {args.wave}: building for {[h['name'] for h in hires]}")

    print(f"Target: {args.target} accounts per existing CSM")
    print(f"New hires: {[h['name'] for h in hires]}")

    moveable_pool, new_hire_books, csm_stats = build_portfolios(
        accounts, args.target, hires
    )

    print_summary(new_hire_books, csm_stats, hires)

    if not args.dry_run:
        print(f"\nWriting book files to {args.output}...")
        write_books(new_hire_books, hires, args.output)
    else:
        print("\n[DRY RUN — no files written]")

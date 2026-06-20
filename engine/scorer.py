"""
CSM Assignment Engine — Scorer
Scores CSMs for an inbound unassigned account across 4 weighted dimensions.

Usage:
  python scorer.py --account '{"account_name": "Acme Corp", "arr_usd": 75000, ...}'
  python scorer.py --account-name "Acme Corp"   (looks up from unassigned pool)

Inputs:
  - data/portfolios.json  (CSM portfolio snapshot, refreshed via fetch workflow)
  - config/weights.json   (scoring weights + targets)
"""

import json
import argparse
import sys
import re
from pathlib import Path
from datetime import datetime, date
from collections import defaultdict

BASE = Path(__file__).parent.parent
PORTFOLIOS_FILE = BASE / "data" / "portfolios.json"
WEIGHTS_FILE = BASE / "config" / "weights.json"


def load_json(path):
    with open(path) as f:
        return json.load(f)


def quarters_ahead(renewal_date_str, num_quarters=6):
    """Return how many renewals fall in the next N quarters from today."""
    if not renewal_date_str:
        return {}
    try:
        dt = datetime.strptime(renewal_date_str, "%Y-%m-%d")
        today = datetime.today()
        q = f"{dt.year}-Q{(dt.month-1)//3+1}"
        return q
    except:
        return None


def get_quarter(dt_str):
    if not dt_str:
        return None
    try:
        dt = datetime.strptime(dt_str, "%Y-%m-%d")
        return f"{dt.year}-Q{(dt.month-1)//3+1}"
    except:
        return None


def csm_complexity_score(portfolio, health_map):
    """Derive a complexity index 1-3 from health distribution."""
    health = portfolio.get("health_distribution", {})
    total = sum(health.values())
    if total == 0:
        return 1.5  # neutral if no data

    weighted = sum(
        health.get(color, 0) * health_map.get(color, 1.5)
        for color in ["green", "yellow", "red", "unknown"]
    )
    return round(weighted / total, 2)


def account_complexity_score(account, health_map):
    """Derive complexity of the incoming account."""
    h = (account.get("health_rank") or "unknown").lower()
    base = health_map.get(h, 1.5)

    # Products: more products = more complexity
    products = account.get("num_products") or 0
    if products >= 4:
        base += 0.5
    elif products >= 2:
        base += 0.25

    # Risk status: at-risk = more complex
    risk = account.get("risk_status") or ""
    if "At Risk" in risk and "Not At Risk" not in risk:
        base += 0.5

    return min(base, 3.0)


def score_account_count(csm_count, max_accounts, new_hire=False):
    """
    How much headroom does this CSM have?
    Returns 0-100. 100 = lots of headroom. 0 = at/over capacity.
    """
    if new_hire:
        return 85  # new hires get a high capacity score but flagged separately
    headroom = max(0, max_accounts - csm_count)
    # Penalize if over 90% full
    utilization = csm_count / max_accounts
    if utilization >= 1.0:
        return 0
    elif utilization >= 0.9:
        return 10
    elif utilization >= 0.75:
        return 40
    elif utilization >= 0.5:
        return 70
    else:
        return 100


def score_arr_load(csm_arr, max_arr, known_fraction=1.0):
    """
    How much ARR headroom?
    known_fraction: fraction of accounts that have ARR data (confidence weight).
    If known_fraction < 0.2, we extrapolate and add uncertainty penalty.
    """
    if csm_arr == 0 and known_fraction < 0.1:
        return 50  # insufficient data — neutral score

    # Extrapolate: if we only have 10% of accounts, scale up
    if known_fraction < 0.5 and known_fraction > 0:
        estimated_total = csm_arr / known_fraction
    else:
        estimated_total = csm_arr

    utilization = estimated_total / max_arr
    if utilization >= 1.0:
        return 5
    elif utilization >= 0.85:
        return 25
    elif utilization >= 0.65:
        return 55
    elif utilization >= 0.40:
        return 80
    else:
        return 100


def score_renewal_balance(portfolio, incoming_renewal_quarter, target_per_quarter):
    """
    Does adding this account's renewal create a quarterly overload?
    Returns 0-100. 100 = perfectly balanced. 0 = already overloaded that quarter.
    """
    if not incoming_renewal_quarter:
        return 60  # unknown renewal date — mild penalty

    q_dist = portfolio.get("renewal_quarter_distribution", {})
    current_in_quarter = q_dist.get(incoming_renewal_quarter, 0)

    # After adding this account
    projected = current_in_quarter + 1

    if projected > target_per_quarter * 2:
        return 5
    elif projected > target_per_quarter * 1.5:
        return 30
    elif projected > target_per_quarter:
        return 60
    elif projected == target_per_quarter:
        return 85
    else:
        return 100


def score_complexity_fit(csm_complexity, account_complexity):
    """
    Does the CSM's current portfolio complexity match the incoming account?
    Returns 0-100. Higher = better fit.
    - CSMs with low-complexity books can absorb more complex accounts (headroom)
    - CSMs already managing many red accounts shouldn't get more complex accounts
    """
    # If CSM book is already complex (avg > 2), penalty for adding a complex account
    if account_complexity >= 2.5:  # complex account
        if csm_complexity >= 2.5:
            return 20   # already overloaded with complexity
        elif csm_complexity >= 2.0:
            return 55
        else:
            return 90   # CSM has headroom for a complex account
    elif account_complexity >= 1.5:  # medium complexity
        if csm_complexity >= 2.5:
            return 50
        elif csm_complexity >= 2.0:
            return 70
        else:
            return 90
    else:  # low complexity account
        return 100  # anyone can take a low-complexity account


def is_new_hire(start_date_str, threshold_months=6):
    try:
        start = datetime.strptime(start_date_str, "%Y-%m-%d")
        months_in = (datetime.today() - start).days / 30
        return months_in < threshold_months
    except:
        return False


def recommend(account, portfolios_data, weights_data, top_n=3, exclude_new_hires=False):
    """
    Score all active CSMs for the given account.
    Returns ranked list of (csm_name, total_score, breakdown, flags).
    """
    w = weights_data["weights"]
    t = weights_data["targets"]
    health_map = weights_data["health_complexity_map"]

    incoming_q = get_quarter(account.get("renewal_date"))
    incoming_arr = account.get("arr_usd") or 0
    acct_complexity = account_complexity_score(account, health_map)

    scores = []
    for csm_name, portfolio in portfolios_data["csm_portfolios"].items():
        acct_count = portfolio["account_count"]  # Totango live data
        total_arr = portfolio.get("total_arr_usd", 0)
        start_date = portfolio["start_date"]

        new_hire = is_new_hire(start_date, t["new_hire_threshold_months"])
        if exclude_new_hires and new_hire:
            continue

        # Data confidence: ratio of accounts with ARR data
        has_arr = portfolio.get("arr_accounts_with_data", 0)
        arr_confidence = has_arr / acct_count if acct_count > 0 else 0

        csm_complexity = csm_complexity_score(portfolio, health_map)

        # Compute individual dimension scores
        s_count = score_account_count(acct_count, t["max_accounts"], new_hire)
        s_arr = score_arr_load(total_arr, t["max_arr_usd"], arr_confidence)
        s_renewal = score_renewal_balance(portfolio, incoming_q, t["renewals_per_quarter_target"])
        s_complexity = score_complexity_fit(csm_complexity, acct_complexity)

        total = (
            w["account_count"]  * s_count +
            w["arr_load"]       * s_arr +
            w["renewal_balance"]* s_renewal +
            w["complexity_fit"] * s_complexity
        )

        breakdown = {
            "account_count_score":  round(s_count, 1),
            "arr_load_score":       round(s_arr, 1),
            "renewal_balance_score":round(s_renewal, 1),
            "complexity_fit_score": round(s_complexity, 1),
        }

        flags = []
        if new_hire:
            flags.append("⚠️  New hire (<6 months) — may need mentor pairing")
        if acct_count >= t["max_accounts"] * 0.9:
            flags.append("⚠️  Near capacity ({} accounts)".format(acct_count))
        if portfolio.get("at_risk_count", 0) >= 5:
            flags.append("⚠️  {} at-risk accounts in book".format(portfolio["at_risk_count"]))
        if arr_confidence < 0.15:
            flags.append("ℹ️  ARR data sparse ({:.0f}% of accounts) — estimate used".format(arr_confidence * 100))

        scores.append({
            "csm_name": csm_name,
            "email": portfolio["email"],
            "title": portfolio["title"],
            "total_score": round(total, 1),
            "breakdown": breakdown,
            "portfolio_snapshot": {
                "account_count": acct_count,
                "total_arr_usd_known": round(total_arr, 0),
                "arr_confidence_pct": round(arr_confidence * 100, 1),
                "health_distribution": portfolio["health_distribution"],
                "renewal_quarter_distribution": portfolio["renewal_quarter_distribution"],
                "csm_complexity_index": round(csm_complexity, 2),
                "at_risk_count": portfolio.get("at_risk_count", 0),
            },
            "flags": flags,
            "is_new_hire": new_hire,
        })

    scores.sort(key=lambda x: x["total_score"], reverse=True)
    return scores[:top_n], {
        "incoming_account": account,
        "incoming_renewal_quarter": incoming_q,
        "account_complexity_index": round(acct_complexity, 2),
    }


def format_recommendation(results, meta, weights_data):
    w = weights_data["weights"]
    acct = meta["incoming_account"]
    lines = []
    lines.append("=" * 65)
    lines.append("CSM ASSIGNMENT RECOMMENDATION")
    lines.append("=" * 65)
    lines.append(f"Account:         {acct.get('account_name', 'Unknown')}")
    lines.append(f"ARR:             ${acct.get('arr_usd') or 0:,.0f}")
    lines.append(f"Renewal Date:    {acct.get('renewal_date') or 'Unknown'} ({meta.get('incoming_renewal_quarter') or 'Unknown Q'})")
    lines.append(f"Health:          {acct.get('health_rank') or 'Unknown'}")
    lines.append(f"Complexity Index:{meta['account_complexity_index']} (1=low, 3=high)")
    lines.append("")
    lines.append("SCORES  [Count {:.0%} | ARR {:.0%} | Renewal {:.0%} | Complexity {:.0%}]".format(
        w["account_count"], w["arr_load"], w["renewal_balance"], w["complexity_fit"]))
    lines.append("-" * 65)

    for rank, r in enumerate(results, 1):
        b = r["breakdown"]
        p = r["portfolio_snapshot"]
        new_tag = " [NEW HIRE]" if r["is_new_hire"] else ""
        lines.append(f"\n#{rank}  {r['csm_name']}{new_tag}  —  Score: {r['total_score']}/100")
        lines.append(f"    {r['title']} | {r['email']}")
        lines.append(f"    Book: {p['account_count']} accts | ARR ${p['total_arr_usd_known']:,.0f} (data: {p['arr_confidence_pct']:.0f}%)")
        lines.append(f"    Health: {p['health_distribution']} | Complexity: {p['csm_complexity_index']}")
        lines.append(f"    Renewals by Qtr: {p['renewal_quarter_distribution'] or 'sparse'}")
        lines.append(f"    Dimension Scores:")
        lines.append(f"      Account Load:    {b['account_count_score']:>5.1f}  (weight {w['account_count']:.0%})")
        lines.append(f"      ARR Load:        {b['arr_load_score']:>5.1f}  (weight {w['arr_load']:.0%})")
        lines.append(f"      Renewal Balance: {b['renewal_balance_score']:>5.1f}  (weight {w['renewal_balance']:.0%})")
        lines.append(f"      Complexity Fit:  {b['complexity_fit_score']:>5.1f}  (weight {w['complexity_fit']:.0%})")
        for flag in r["flags"]:
            lines.append(f"    {flag}")

    lines.append("\n" + "=" * 65)
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="CSM Assignment Engine")
    parser.add_argument("--account-name", help="Account name to look up from unassigned pool")
    parser.add_argument("--account", help="JSON string with account data")
    parser.add_argument("--arr", type=float, help="Override ARR for the account")
    parser.add_argument("--renewal-date", help="Override renewal date (YYYY-MM-DD)")
    parser.add_argument("--health", help="Override health rank (green/yellow/red)")
    parser.add_argument("--top", type=int, default=3, help="Number of top CSM recommendations")
    parser.add_argument("--exclude-new-hires", action="store_true", help="Exclude CSMs hired < 6 months ago")
    parser.add_argument("--json", action="store_true", help="Output raw JSON instead of formatted text")
    args = parser.parse_args()

    portfolios = load_json(PORTFOLIOS_FILE)
    weights = load_json(WEIGHTS_FILE)

    # Build account object
    if args.account:
        account = json.loads(args.account)
    elif args.account_name:
        # Look up in unassigned pool
        pool = portfolios.get("unassigned_pool", [])
        name_lower = args.account_name.lower()
        matches = [a for a in pool if name_lower in a.get("account_name", "").lower()]
        if matches:
            account = matches[0]
            if not args.json:
                print(f"Found in unassigned pool: {account['account_name']}\n")
        else:
            if not args.json:
                print(f"Account '{args.account_name}' not found in unassigned pool. Using name only.")
            account = {"account_name": args.account_name}
    else:
        print("Error: provide --account-name or --account JSON")
        sys.exit(1)

    # Apply overrides
    if args.arr:
        account["arr_usd"] = args.arr
    if args.renewal_date:
        account["renewal_date"] = args.renewal_date
    if args.health:
        account["health_rank"] = args.health

    results, meta = recommend(account, portfolios, weights, top_n=args.top,
                               exclude_new_hires=args.exclude_new_hires)

    if args.json:
        print(json.dumps({"results": results, "meta": meta}, indent=2))
    else:
        print(format_recommendation(results, meta, weights))


if __name__ == "__main__":
    main()

# CSM Assignment Engine

A dynamic, multi-dimensional workload optimization engine built to equitably distribute accounts across a Customer Success team.

Instead of relying on manual spreadsheet passes or naive round-robin sorting, this engine evaluates live API data (Totango, Salesforce) to route accounts based on a **Constrained Greedy Heuristic**, dynamically balancing representative capacity, account complexity, and strategic risk.

## 🚨 The Problem

Assigning SaaS accounts based purely on "current account count" creates a hidden imbalance. A $50K single-product account and a $500K five-product account require vastly different operational lift, yet naive assignment models treat them identically. As a result, reps with a lower absolute headcount are frequently the most overloaded due to hidden account complexity.

Building a pure mathematical solver (like Linear Programming) to fix this is too resource-heavy and will consistently time out within Google Apps Script's execution limits.

## 💡 The Solution: Architecture & Logic

This system trades academic perfection for operational reality. It separates the pure mathematical scoring from the human-in-the-loop workflow, ensuring automation enhances—rather than overrides—management strategy.

### 1. The Constrained Greedy Heuristic

To operate lightning-fast within Google Apps Script, the engine utilizes a custom greedy assignment loop. Accounts are pre-sorted by complexity (descending), and capacity is re-calculated dynamically after every single assignment. This prevents the classic greedy pitfall of overloading the highest-performing reps with all the difficult accounts at once.

The scoring matrix evaluates four dimensions:

- **Volume (35%)**: Proximity to total account headcount ceilings
- **ARR (25%)**: Proximity to financial portfolio caps
- **Renewal Balance (25%)**: Smoothing out quarterly renewal distributions so reps aren't buried in a single quarter
- **Portfolio Risk (15%)**: The current proportion of at-risk accounts, ensuring reps with struggling books aren't handed more turbulence

### 2. The "Bouncer" Pattern (White-Glove Override)

Automation handles the bulk, but human intuition handles the exceptions. The engine's Assignment Workflow acts as a gatekeeper. If the system detects a high-value "Enterprise Alert" account (top-tier segments under ~300 total accounts), the assignment loop halts.

The engine intentionally blocks direct automation for these targets.

It alerts leadership that a white-glove, manual match is required based on executive alignment and historical relationships, perfectly observing the 80/20 rule of operational design.

### 3. Deliberate Metric Anchoring (ARR vs. TCV)

Capacity limits are anchored strictly to ARR (Annual Recurring Revenue), entirely ignoring TCV (Total Contract Value).

**The "Why":** TCV artificially inflates the perceived workload of multi-year deals. If an engine evaluates a 3-year deal at $100k ARR as a $300k TCV block, it instantly eats up rep capacity. Furthermore, when that CSM successfully renews the customer for a standard 1-year term, the math incorrectly registers a massive retention ratio penalty (100k/300k). By anchoring strictly to ARR, the engine keeps workload distribution grounded in present-day reality.

### 4. The "New Hire Magnet"

Ramping reps need repetitions, not complex math. The engine applies a flat, hardcoded volume boost to new hires. Protected by the "Bouncer" preventing them from taking Enterprise accounts, this logic turns new reps into magnets for standard accounts until they hit their targeted ramp capacity.

## 🛠️ How It Works (The Pipeline)

1. **Pull**: `gas/TotangoAPI.gs` pulls live ARR, product subscriptions, renewal dates, and health metrics into the working dataset
2. **Score**: `gas/ScoringEngine.gs` evaluates current CSM portfolios against the four-dimension matrix
3. **Stage**: `gas/AssignmentWorkflow.gs` ranks eligible CSMs, stages the highest-scoring candidate, and allows for manual manager override before committing
4. **Balance**: Upon commit, the engine dynamically decrements the assigned CSM's capacity and prepares the next account

## 📐 Repository Structure

```
.
├── gas/                        # Google Apps Script (bound to Google Sheet)
│   ├── Main.gs                 # Orchestrator — top-level entry points
│   ├── Config.gs               # Constants, ARR bands, partner channels, roster
│   ├── ScoringEngine.gs        # 4-dimension scorer and CSM ranking
│   ├── AssignmentWorkflow.gs   # Staging → commit → assignment history
│   ├── TotangoAPI.gs           # Paginated Totango fetch with checkpoint/resume
│   ├── CSVImport.gs            # Salesforce CSV parsing and segment derivation
│   ├── BookBuilder.gs          # New hire onboarding book builder
│   ├── GleanEnrich.gs          # Glean search enrichment for SFDC account IDs
│   ├── SheetSetup.gs           # Tab creation, headers, and validation
│   ├── Triggers.gs             # Time-based triggers and onOpen menu
│   └── appsscript.json         # Apps Script manifest
│
├── engine/                     # Python scripts for local/offline data prep
│   ├── import_sf_csv.py        # Parse and segment-classify SF CSV exports
│   ├── enrich_unassigned_pool.py  # Enrich unassigned accounts via Totango
│   ├── portfolio_builder.py    # Build CSM portfolio snapshots
│   ├── refresh_portfolios.py   # Pull latest Totango data and refresh portfolios
│   └── scorer.py               # Standalone Python scorer (mirrors GAS logic)
│
├── config/
│   └── weights.json            # Scoring weights and thresholds
│
├── assignment-engine.html      # Standalone browser-based assignment tool (v1)
├── assignment-engine-v2.html   # Assignment tool with REACH Index support (v2)
└── dashboard.html              # Portfolio health dashboard
```

## 🚀 Setup

### Google Apps Script (primary workflow)

1. Create a new Google Sheet and open Extensions → Apps Script
2. Copy all files from `gas/` into the script editor (one file per `.gs`)
3. Run `setTotangoToken()` once from the editor to store your API token securely in `ScriptProperties`
4. Run `setupAllTabs()` to create all 12 sheet tabs
5. Run `initialSetup()` to fetch Totango data and populate the roster
6. Paste a Salesforce CSV export into a new tab and run `processCSVFromSheet('tab-name')`
7. Use the **Assignment Engine** menu for daily operations

### Python engine (optional, for local data prep)

```bash
pip install -r requirements.txt  # pandas, requests
export TOTANGO_API_TOKEN=your_token_here
python engine/refresh_portfolios.py
```

## ⚙️ Configuration

Edit `gas/Config.gs` (or the Config & Weights sheet tab) to set:

- **Team roster** — CSM names, emails, titles, start dates, managers
- **ARR bands** — segment thresholds (Strategic / Enterprise / Major / SMB)
- **Scoring weights** — adjust the four dimension weights (must sum to 1.0)
- **Caps** — max accounts per CSM, max ARR per CSM, target renewals per quarter
- **Partner channels** — normalization map for partner-sourced accounts

## 🔗 Integrations

| System | How It's Used |
|--------|---------------|
| Totango | Primary account data source — pulls health, ARR, renewal dates, risk status via REST API |
| Salesforce | CSV export for unassigned account identification and segment classification |
| Glean | Optional enrichment to resolve SFDC Account IDs from account names |
| Google Sheets | UI layer — all assignment operations run through the bound spreadsheet |

## 🎯 Key Concepts

- **Unassigned Pool** — accounts without a CSM owner, sourced from Salesforce CSV import and enriched with Totango health data before scoring
- **Staging → Commit** — assignments move through a staging area for review before being committed to the history log, preventing accidental changes
- **Checkpoint/Resume** — Totango API fetches use a checkpoint pattern to handle large account sets without hitting script execution time limits
- **New Hire Mode** — CSMs within their first 6 months receive adjusted scoring and get purpose-built onboarding books via the Book Builder
- **REACH Index** — a growth propensity signal from Totango, factored into assignment prioritization in v2 of the assignment tool

## 📝 Notes

- All team roster data and API tokens in this repo are sanitized — replace with your own in `Config.gs` before use
- The Totango API token is stored in Google Apps Script `ScriptProperties`, not in source code
- The `data/` directory (portfolios, enriched pool snapshots) and Salesforce CSV exports are excluded from this repo via `.gitignore`

## 📄 License

MIT

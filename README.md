CSM Assignment Engine

A Google Apps Script + Python toolset for scoring, ranking, and assigning customer accounts to Customer Success Managers (CSMs). Built to replace manual spreadsheet workflows with a data-driven, repeatable process.


What It Does

The engine pulls live account data from Totango and Salesforce, scores each CSM across four capacity dimensions, and surfaces ranked assignment recommendations — all inside a Google Sheet with a custom menu.

Core workflow:


Pull live account data from Totango API
Import Salesforce CSV export to identify unassigned accounts
Score each CSM across four weighted dimensions
Stage and commit assignments with a full history log
Build new hire onboarding books with starter account sets



Scoring Model

Each CSM receives a composite score (0–100) based on four dimensions:

Dimension Weight and What It Measures... 
- Volume: 35% Account count vs. cap (default: 65)
- ARR: 25% Total ARR vs. cap (default: $6M)
- Renewals: 25% Quarterly renewal distribution balance
- Overall Portfolio Risk: 15% Proportion of at-risk accounts in book

Higher composite = more capacity = better candidate for new accounts. New hires receive a flat volume boost to accelerate ramp.

Weights are configurable via the Config & Weights tab — no code changes required.


Repository Structure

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


Setup

Google Apps Script (primary workflow)


Create a new Google Sheet and open Extensions → Apps Script
Copy all files from gas/ into the script editor (one file per .gs)
Run setTotangoToken() once from the editor to store your API token securely in ScriptProperties
Run setupAllTabs() to create all 12 sheet tabs
Run initialSetup() to fetch Totango data and populate the roster
Paste a Salesforce CSV export into a new tab and run processCSVFromSheet('tab-name')
Use the Assignment Engine menu for daily operations


Python engine (optional, for local data prep)

bashpip install -r requirements.txt  # pandas, requests
export TOTANGO_API_TOKEN=your_token_here
python engine/refresh_portfolios.py


Configuration

Edit gas/Config.gs (or the Config & Weights sheet tab) to set:


Team roster — CSM names, emails, titles, start dates, managers
ARR bands — segment thresholds (Strategic / Enterprise / Major / SMB)
Scoring weights — adjust the four dimension weights (must sum to 1.0)
Caps — max accounts per CSM, max ARR per CSM, target renewals per quarter
Partner channels — normalization map for partner-sourced accounts



Integrations

SystemHow It's UsedTotangoPrimary account data source — pulls health, ARR, renewal dates, risk status via REST APISalesforceCSV export for unassigned account identification and segment classificationGleanOptional enrichment to resolve SFDC Account IDs from account namesGoogle SheetsUI layer — all assignment operations run through the bound spreadsheet


Key Concepts

Unassigned Pool — accounts without a CSM owner, sourced from Salesforce CSV import and enriched with Totango health data before scoring.

Staging → Commit — assignments move through a staging area for review before being committed to the history log, preventing accidental changes.

Checkpoint/Resume — Totango API fetches use a checkpoint pattern to handle large account sets without hitting script execution time limits.

New Hire Mode — CSMs within their first 6 months receive adjusted scoring and get purpose-built onboarding books via the Book Builder.

REACH Index — a growth propensity signal from Totango, factored into assignment prioritization in v2 of the assignment tool.


Notes


All team roster data and API tokens in this repo are sanitized — replace with your own in Config.gs before use
The Totango API token is stored in Google Apps Script ScriptProperties, not in source code
The data/ directory (portfolios, enriched pool snapshots) and Salesforce CSV exports are excluded from this repo via .gitignore



License

MIT

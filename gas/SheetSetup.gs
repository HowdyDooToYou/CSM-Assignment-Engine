/**
 * SheetSetup.gs — Creates and validates all 12 tabs with headers/formatting.
 *
 * Run setupAllTabs() to initialize the sheet structure.
 * Safe to re-run — only creates tabs that don't exist yet,
 * re-applies headers if the tab is empty.
 */

function setupAllTabs() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  log_('Setting up sheet tabs...');

  // Create all tabs in order
  var tabDefs = getTabDefinitions_();
  var tabNames = [
    TABS.UNASSIGNED, TABS.PORTFOLIOS, TABS.TOTANGO_RAW, TABS.HISTORY,
    TABS.STAGING, TABS.CONFIG, TABS.PARTNER_PIPELINE, TABS.ROSTER,
    TABS.TOTANGO_SETTINGS, TABS.CSV_LOG, TABS.SCORING_DEBUG, TABS.LOGS
  ];

  for (var i = 0; i < tabNames.length; i++) {
    var name = tabNames[i];
    var def = tabDefs[name];
    var sheet = ss.getSheetByName(name);

    if (!sheet) {
      sheet = ss.insertSheet(name);
      log_('Created tab: ' + name);
    }

    // Write headers if sheet is empty
    if (sheet.getLastRow() === 0 && def.headers) {
      sheet.getRange(1, 1, 1, def.headers.length).setValues([def.headers]).setFontWeight('bold');
      sheet.setFrozenRows(1);

      // Column widths if specified
      if (def.widths) {
        for (var c = 0; c < def.widths.length; c++) {
          if (def.widths[c]) sheet.setColumnWidth(c + 1, def.widths[c]);
        }
      }
    }

    // Write default data if specified (Config tab, Roster tab)
    if (def.defaults && sheet.getLastRow() <= 1) {
      sheet.getRange(2, 1, def.defaults.length, def.defaults[0].length).setValues(def.defaults);
    }
  }

  // Clean up default Sheet1 if empty
  var sheet1 = ss.getSheetByName('Sheet1');
  if (sheet1 && sheet1.getLastRow() === 0) {
    try { ss.deleteSheet(sheet1); } catch (e) { /* last sheet, ignore */ }
  }

  // Also clean up old v0 tabs if they exist
  var oldTabs = ['portfolios', 'accounts', 'unassigned'];
  for (var j = 0; j < oldTabs.length; j++) {
    var old = ss.getSheetByName(oldTabs[j]);
    if (old) {
      // Rename to archive instead of deleting
      old.setName('_archive_' + oldTabs[j]);
      old.hideSheet();
      log_('Archived old tab: ' + oldTabs[j]);
    }
  }

  log_('Sheet setup complete — ' + tabNames.length + ' tabs ready.');
}

function getTabDefinitions_() {
  var defs = {};

  // ── 1. Unassigned Pool ──────────────────────────────────────────────────
  defs[TABS.UNASSIGNED] = {
    headers: [
      'Account Name', 'Region', 'Sub Region', 'ARR (USD)', 'Segment (Derived)',
      'Segment (SF Label)', 'Segment Mismatch', 'Employee Count', 'Partner (Raw)',
      'Partner Channel', 'Account Owner', 'Industry', 'Company Size',
      'Billing Country', 'Open Opps', 'Parent Account', 'Manager View',
      'Health', 'Renewal Date', 'Risk Status', 'REACH Index', 'CSM Sentiment',
      'Totango Matched', 'Enriched At', 'Account SF Record ID'
    ],
    widths: [250, 60, 80, 100, 110, 110, 90, 90, 150, 110, 140, 120, 100, 120, 70, 180, 100, 60, 100, 100, 80, 100, 80, 140, 160]
  };

  // ── 2. CSM Portfolios ──────────────────────────────────────────────────
  defs[TABS.PORTFOLIOS] = {
    headers: [
      'CSM', 'Email', 'Title', 'Start Date', 'Manager', 'New Hire?',
      'Account Count', 'Total ARR', 'At Risk Count', 'At Risk %',
      'Health Green', 'Health Yellow', 'Health Red', 'Health Unknown',
      'Avg REACH Index', 'Renewal Q Current', 'Renewal Q Next',
      'Renewal Q+2', 'Renewal Q+3',
      'Score Volume', 'Score ARR', 'Score Renewal', 'Score Risk',
      'Composite Score', 'Last Updated'
    ],
    widths: [160, 200, 180, 90, 110, 70, 90, 110, 80, 70, 70, 70, 70, 80, 90, 90, 90, 90, 90, 80, 80, 80, 80, 90, 140]
  };

  // ── 3. Totango Accounts (raw dump) ─────────────────────────────────────
  defs[TABS.TOTANGO_RAW] = {
    headers: [
      'Account Name', 'CSM', 'ARR', 'Renewal Date', 'Health',
      'Risk Status', 'Segment', 'Region', 'REACH Index', 'CSM Sentiment',
      'Name Normalized', 'Fetched At', 'SF Account ID'
    ],
    widths: [250, 160, 100, 100, 70, 100, 100, 70, 80, 100, 200, 140, 160]
  };

  // ── 4. Assignment History ──────────────────────────────────────────────
  defs[TABS.HISTORY] = {
    headers: [
      'Timestamp', 'Account Name', 'ARR', 'Segment', 'Region',
      'Assigned To', 'Assigned By', 'Composite Score', 'Reason/Notes',
      'Previous CSM', 'Partner Channel'
    ],
    widths: [160, 250, 100, 100, 70, 160, 140, 100, 300, 160, 110]
  };

  // ── 5. Assignment Staging ──────────────────────────────────────────────
  defs[TABS.STAGING] = {
    headers: [
      'Account Name', 'ARR', 'Segment', 'Region', 'Partner Channel',
      'Recommended CSM', 'Composite Score', 'Override CSM', 'Notes',
      'Status', 'Staged At', 'Staged By'
    ],
    widths: [250, 100, 100, 70, 110, 160, 100, 160, 300, 80, 140, 140]
  };

  // ── 6. Config & Weights ────────────────────────────────────────────────
  defs[TABS.CONFIG] = {
    headers: ['Setting', 'Value', 'Description'],
    widths: [200, 100, 400],
    defaults: [
      ['weight_volume',           '0.35',    'Weight for account volume dimension (0-1)'],
      ['weight_arr',              '0.25',    'Weight for ARR capacity dimension (0-1)'],
      ['weight_renewal',          '0.25',    'Weight for renewal balance dimension (0-1)'],
      ['weight_risk',             '0.15',    'Weight for book risk dimension (0-1)'],
      ['max_accounts',            '65',      'Target max accounts per CSM'],
      ['max_arr',                 '6000000', 'Target max ARR per CSM ($)'],
      ['renewals_per_quarter',    '8',       'Target renewals per quarter per CSM'],
      ['new_hire_months',         '6',       'Months before new hire is fully ramped'],
      ['exclude_smb',             'true',    'Exclude SMB accounts (<$40K) from pool'],
      ['arr_band_strategic_min',  '226000',  'Strategic segment minimum ARR'],
      ['arr_band_enterprise_min', '105000',  'Enterprise segment minimum ARR'],
      ['arr_band_major_min',      '40000',   'Major segment minimum ARR'],
      ['totango_refresh_hour',    '6',       'Hour (ET) to run daily Totango refresh'],
      ['totango_page_size',       '1000',    'Accounts per Totango API page']
    ]
  };

  // ── 7. Partner Pipeline ────────────────────────────────────────────────
  defs[TABS.PARTNER_PIPELINE] = {
    headers: [
      'Account Name', 'Partner Channel', 'Partner (Raw)', 'ARR',
      'Region', 'Segment (Derived)', 'Status', 'Notes', 'First Seen', 'Last Updated'
    ],
    widths: [250, 120, 180, 100, 70, 110, 80, 300, 100, 140]
  };

  // ── 8. CSM Roster ─────────────────────────────────────────────────────
  defs[TABS.ROSTER] = {
    headers: ['CSM', 'Email', 'Title', 'Start Date', 'Manager', 'Active'],
    widths: [160, 220, 200, 100, 120, 60],
    defaults: buildRosterDefaults_()
  };

  // ── 9. Totango API Settings ───────────────────────────────────────────
  defs[TABS.TOTANGO_SETTINGS] = {
    headers: ['Setting', 'Value', 'Description'],
    widths: [200, 400, 400],
    defaults: [
      ['api_url',          TOTANGO_URL,                              'Totango Search API endpoint'],
      ['token_stored_in',  'ScriptProperties (run setTotangoToken)', 'Token storage location — do NOT paste token here'],
      ['page_size',        '1000',                                    'Accounts per API page'],
      ['query_scope',      'all',                                     'Query scope (all or specific)'],
      ['last_full_sync',   '',                                        'Timestamp of last successful full sync'],
      ['last_sync_count',  '',                                        'Number of accounts fetched in last sync'],
      ['checkpoint_offset','',                                        'Resume offset if last sync was interrupted']
    ]
  };

  // ── 10. CSV Upload Log ────────────────────────────────────────────────
  defs[TABS.CSV_LOG] = {
    headers: [
      'Timestamp', 'Filename', 'Total Rows', 'Assigned', 'Unassigned',
      'Skipped SMB', 'Skipped No Name', 'Segment Mismatches', 'Partner Accounts',
      'Uploaded By'
    ],
    widths: [160, 200, 80, 80, 80, 80, 90, 110, 100, 140]
  };

  // ── 11. Scoring Debug ─────────────────────────────────────────────────
  defs[TABS.SCORING_DEBUG] = {
    headers: [
      'Account Name', 'CSM', 'Score Volume', 'Score ARR', 'Score Renewal',
      'Score Risk', 'Composite', 'Account Count', 'Total ARR',
      'Renewals This Q', 'At Risk %', 'New Hire?', 'Scored At'
    ],
    widths: [250, 160, 80, 80, 90, 80, 80, 90, 100, 90, 70, 70, 140]
  };

  // ── 12. Logs ──────────────────────────────────────────────────────────
  defs[TABS.LOGS] = {
    headers: ['Timestamp', 'Message'],
    widths: [160, 800]
  };

  return defs;
}

function buildRosterDefaults_() {
  var rows = [];
  var names = Object.keys(TEAM_ROSTER);
  for (var i = 0; i < names.length; i++) {
    var n = names[i];
    var r = TEAM_ROSTER[n];
    rows.push([n, r.email, r.title, r.startDate, r.manager, 'Yes']);
  }
  return rows;
}

/**
 * Get or create a named sheet. Returns the Sheet object.
 */
function getTab_(name) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    setupAllTabs();
    sheet = ss.getSheetByName(name);
  }
  return sheet;
}

/**
 * Clear data rows (preserve header) in a tab.
 */
function clearTabData_(name) {
  var sheet = getTab_(name);
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).clearContent();
  }
  return sheet;
}

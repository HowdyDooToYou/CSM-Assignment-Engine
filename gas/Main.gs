/**
 * Main.gs — CSM Assignment Engine orchestrator.
 *
 * Top-level entry points for the full pipeline.
 * Individual modules can be called independently, but these
 * functions run the standard workflows end-to-end.
 *
 * ─── Quick Start ────────────────────────────────────────────────
 * 1. Open the Google Sheet bound to this script
 * 2. Run setupAllTabs() — creates all 12 tabs
 * 3. Run setTotangoToken() — stores API token in ScriptProperties
 * 4. Run initialSetup() — fetches Totango, populates roster/config
 * 5. Paste SF CSV export into a new tab, run processCSVFromSheet('tabname')
 * 6. Use the "Assignment Engine" menu for daily operations
 * ────────────────────────────────────────────────────────────────
 *
 * File inventory:
 *   Config.gs            — Constants, ARR bands, partner channels, roster, helpers
 *   SheetSetup.gs        — Tab creation/validation, header formatting
 *   TotangoAPI.gs        — Paginated fetch with checkpoint/resume
 *   CSVImport.gs         — SF CSV parsing, segment derivation, enrichment
 *   ScoringEngine.gs     — 4-dimension scorer, CSM ranking
 *   AssignmentWorkflow.gs — Staging → commit → history
 *   Triggers.gs          — Daily triggers, menu setup (onOpen)
 *   Main.gs              — This file: orchestrator entry points
 */

/**
 * First-time setup: create tabs, fetch Totango, populate roster.
 * Run this once when setting up the sheet.
 */
function initialSetup() {
  log_('═══ Initial Setup Started ═══');

  // 1. Create all tabs
  setupAllTabs();

  // 2. Verify token exists
  try {
    getTotangoToken_();
  } catch (e) {
    SpreadsheetApp.getUi().alert(
      'Totango API token not found.\n\n' +
      'Run setTotangoToken() from the Script Editor first,\n' +
      'or use the menu: Assignment Engine → Admin → Store Totango Token'
    );
    return;
  }

  // 3. Fetch Totango data
  SpreadsheetApp.getActiveSpreadsheet().toast('Fetching Totango data...', 'Setup', -1);
  var accounts = refreshTotangoData();

  if (accounts) {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Setup complete! ' + accounts.length + ' Totango accounts loaded.\n' +
      'Next: paste your SF CSV into a new tab and run "Process CSV".',
      'Done', 10
    );
  } else {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Totango fetch started but hitting checkpoint. Will resume automatically.',
      'In Progress', 5
    );
  }

  log_('═══ Initial Setup Complete ═══');
}

/**
 * Full refresh: Totango + re-enrich + re-score.
 * Use this for a manual end-to-end refresh without re-importing CSV.
 */
function fullRefresh() {
  log_('═══ Full Refresh Started ═══');
  SpreadsheetApp.getActiveSpreadsheet().toast('Running full refresh...', 'Refresh', -1);

  var accounts = refreshTotangoData();
  if (accounts) {
    enrichUnassignedFromTotango_();
    scoreAllCSMs_();
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Full refresh complete: ' + accounts.length + ' Totango accounts, pool enriched, CSMs scored.',
      'Done', 5
    );
  } else {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Totango fetch checkpointed — will resume. Enrichment + scoring deferred.',
      'In Progress', 5
    );
  }

  log_('═══ Full Refresh Complete ═══');
}

/**
 * Quick score refresh — re-reads portfolio data and re-scores.
 * Use after manually editing the Portfolios or Config tabs.
 */
function quickScore() {
  scoreAllCSMs_();
  SpreadsheetApp.getActiveSpreadsheet().toast('Scoring complete.', 'Done', 3);
}

/**
 * Export assignment history as a formatted summary.
 * Returns a string suitable for pasting into Slack/email.
 */
function exportHistorySummary() {
  var sheet = getTab_(TABS.HISTORY);
  var data = sheet.getDataRange().getValues();

  if (data.length < 2) {
    SpreadsheetApp.getUi().alert('No assignment history to export.');
    return;
  }

  var lines = ['CSM Assignment History — ' + timestamp_(), ''];

  // Group by assigned CSM
  var byCSM = {};
  for (var i = 1; i < data.length; i++) {
    var csm = data[i][5] || 'Unassigned';
    if (!byCSM[csm]) byCSM[csm] = [];
    byCSM[csm].push({
      date: data[i][0],
      account: data[i][1],
      arr: data[i][2],
      segment: data[i][3]
    });
  }

  var csmNames = Object.keys(byCSM).sort();
  for (var j = 0; j < csmNames.length; j++) {
    var name = csmNames[j];
    var accts = byCSM[name];
    lines.push(name + ' (' + accts.length + ' assigned):');
    for (var k = 0; k < accts.length; k++) {
      var a = accts[k];
      lines.push('  • ' + a.account + ' — $' + Math.round(a.arr).toLocaleString() + ' (' + a.segment + ')');
    }
    lines.push('');
  }

  // Show in a dialog (user can copy-paste)
  var html = HtmlService.createHtmlOutput(
    '<pre style="font-family:monospace;font-size:12px;white-space:pre-wrap;">' +
    lines.join('\n') +
    '</pre>'
  ).setWidth(600).setHeight(400);

  SpreadsheetApp.getUi().showModalDialog(html, 'Assignment History Summary');
}

/**
 * Debug: dump current state to the Logs tab.
 */
function dumpState() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var uSheet = ss.getSheetByName(TABS.UNASSIGNED);
  var uCount = uSheet ? Math.max(uSheet.getLastRow() - 1, 0) : 0;

  var pSheet = ss.getSheetByName(TABS.PORTFOLIOS);
  var pCount = pSheet ? Math.max(pSheet.getLastRow() - 1, 0) : 0;

  var tSheet = ss.getSheetByName(TABS.TOTANGO_RAW);
  var tCount = tSheet ? Math.max(tSheet.getLastRow() - 1, 0) : 0;

  var hSheet = ss.getSheetByName(TABS.HISTORY);
  var hCount = hSheet ? Math.max(hSheet.getLastRow() - 1, 0) : 0;

  var sSheet = ss.getSheetByName(TABS.STAGING);
  var sCount = sSheet ? Math.max(sSheet.getLastRow() - 1, 0) : 0;

  log_('STATE DUMP: Unassigned=' + uCount + ', Portfolios=' + pCount +
       ', Totango=' + tCount + ', History=' + hCount + ', Staging=' + sCount);
}

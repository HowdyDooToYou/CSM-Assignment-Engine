/**
 * Triggers.gs — Time-based triggers and menu setup.
 *
 * Daily Totango refresh runs at the configured hour (default 6 AM ET).
 * Menu items exposed via onOpen for manual operations.
 */

/**
 * onOpen trigger — creates the custom menu.
 * Must be named exactly "onOpen" for GAS simple trigger.
 */
function onOpen() {
  var ui = SpreadsheetApp.getUi();

  ui.createMenu('Assignment Engine')
    .addItem('Setup All Tabs', 'setupAllTabs')
    .addSeparator()
    .addSubMenu(ui.createMenu('Data')
      .addItem('Refresh Totango Data', 'menuRefreshTotango')
      .addItem('Process CSV (from active tab)', 'menuProcessCSV')
      .addItem('Re-enrich Unassigned Pool', 'menuReEnrich')
      .addItem('Re-score All CSMs', 'menuReScore')
    )
    .addSeparator()
    .addSubMenu(ui.createMenu('Assignments')
      .addItem('Show Rankings for Selected', 'showRankingsForSelected')
      .addItem('Stage Selected Account(s)', 'stageSelectedAccounts')
      .addItem('Commit Staged Assignments', 'commitAssignments')
      .addItem('Clear Staging', 'clearStaging')
    )
    .addSeparator()
    .addSubMenu(ui.createMenu('Book Builder')
      .addItem('Build New Hire Books', 'menuBuildBooks')
      .addItem('Preview (Dry Run)', 'menuPreviewBooks')
      .addItem('Export Active Book Tab', 'menuExportBook')
      .addSeparator()
      .addItem('Build CSM Assignment List', 'menuBuildAssignmentList')
      .addItem('Build CSM Review Sheets', 'menuBuildCSMReviewSheets')
      .addItem('Miranda Transition Plan', 'menuBuildMirandaTransition')
      .addSeparator()
      .addItem('Build SFDC Import List', 'menuBuildSFDCImport')
      .addItem('Build SFDC Import Report', 'menuBuildSFDCReport')
      .addSeparator()
      .addItem('Build Rep Notification Sheets', 'menuBuildRepNotifications')
    )
    .addSeparator()
    .addSubMenu(ui.createMenu('Admin')
      .addItem('Validate Data Integrity', 'validateIntegrity')
      .addItem('Setup Daily Trigger', 'setupDailyTrigger')
      .addItem('Remove All Triggers', 'removeAllTriggers')
      .addItem('Store Totango Token', 'menuSetToken')
      .addItem('Configure Glean API', 'setGleanConfig_')
      .addItem('Enrich Pool with SF IDs (Glean)', 'menuEnrichSFIds')
      .addItem('View Logs', 'menuViewLogs')
    )
    .addToUi();
}

// ── Menu handlers ───────────────────────────────────────────────────────────
// Wrapped in menu* functions so the menu items have clean display names
// and we can add progress toasts.

function menuRefreshTotango() {
  SpreadsheetApp.getActiveSpreadsheet().toast('Fetching Totango data...', 'Refresh', -1);
  var accounts = refreshTotangoData();
  if (accounts) {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Fetched ' + accounts.length + ' accounts from Totango.', 'Done', 5
    );
  } else {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Totango fetch in progress (checkpoint saved). Will resume automatically.', 'In Progress', 5
    );
  }
}

function menuProcessCSV() {
  var ui = SpreadsheetApp.getUi();
  var activeSheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  var sheetName = activeSheet.getName();

  // Don't process our own tabs
  var protectedTabs = Object.keys(TABS).map(function(k) { return TABS[k]; });
  if (protectedTabs.indexOf(sheetName) >= 0) {
    ui.alert(
      'Cannot import from "' + sheetName + '".\n\n' +
      'Paste your SF CSV data into a new tab (e.g., "SF Import"), then run this ' +
      'with that tab active.'
    );
    return;
  }

  var confirm = ui.alert(
    'Process CSV',
    'Import SF data from "' + sheetName + '" tab?\n\n' +
    'This will:\n' +
    '• Parse all rows and derive segments\n' +
    '• Update the Unassigned Pool\n' +
    '• Enrich from Totango\n' +
    '• Re-score all CSMs',
    ui.ButtonSet.YES_NO
  );

  if (confirm !== ui.Button.YES) return;

  SpreadsheetApp.getActiveSpreadsheet().toast('Processing CSV...', 'Import', -1);
  processCSVFromSheet(sheetName);
  SpreadsheetApp.getActiveSpreadsheet().toast('CSV import complete!', 'Done', 5);
}

function menuReEnrich() {
  SpreadsheetApp.getActiveSpreadsheet().toast('Enriching from Totango...', 'Enrich', -1);
  enrichUnassignedFromTotango_();
  SpreadsheetApp.getActiveSpreadsheet().toast('Enrichment complete.', 'Done', 5);
}

function menuReScore() {
  SpreadsheetApp.getActiveSpreadsheet().toast('Scoring CSMs...', 'Score', -1);
  scoreAllCSMs_();
  SpreadsheetApp.getActiveSpreadsheet().toast('Scoring complete.', 'Done', 5);
}

function menuSetToken() {
  var ui = SpreadsheetApp.getUi();
  var result = ui.prompt(
    'Store Totango API Token',
    'Paste your Totango API token below.\nIt will be stored securely in ScriptProperties (not in the sheet).',
    ui.ButtonSet.OK_CANCEL
  );

  if (result.getSelectedButton() === ui.Button.OK) {
    var token = result.getResponseText().trim();
    if (token) {
      setProperty_('TOTANGO_API_TOKEN', token);
      ui.alert('Token stored successfully.');
      log_('Totango API token updated via menu');
    }
  }
}

function menuViewLogs() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var logSheet = ss.getSheetByName(TABS.LOGS);
  if (logSheet) {
    ss.setActiveSheet(logSheet);
  } else {
    SpreadsheetApp.getUi().alert('Logs tab not found. Run "Setup All Tabs" first.');
  }
}

// ── Daily trigger management ────────────────────────────────────────────────

/**
 * Set up the daily Totango refresh trigger.
 * Runs at the hour specified in Config tab (default 6 AM ET).
 */
function setupDailyTrigger() {
  // Remove existing daily triggers first
  removeTotangoTriggers_();

  var hour = parseInt(getConfigValue_('totango_refresh_hour') || '6', 10);

  ScriptApp.newTrigger('dailyRefresh')
    .timeBased()
    .everyDays(1)
    .atHour(hour)
    .nearMinute(0)
    .inTimezone('America/New_York')
    .create();

  SpreadsheetApp.getUi().alert(
    'Daily trigger set: Totango refresh at ' + hour + ':00 AM ET.\n' +
    'Change the hour in the Config tab (totango_refresh_hour).'
  );
  log_('Daily trigger configured for ' + hour + ':00 ET');
}

/**
 * Daily refresh entry point — called by the time trigger.
 * Refreshes Totango, then re-enriches the unassigned pool + re-scores.
 */
function dailyRefresh() {
  log_('Daily refresh triggered');
  var accounts = refreshTotangoData();
  if (accounts) {
    // Only proceed if the full fetch completed (no checkpoint)
    enrichUnassignedFromTotango_();
    scoreAllCSMs_();
    log_('Daily refresh complete');
  }
  // If checkpoint was saved, the continuation trigger will handle the rest.
  // enrichment + scoring will happen on the next manual run or next day.
}

/**
 * Remove all project triggers.
 */
function removeAllTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    ScriptApp.deleteTrigger(triggers[i]);
  }
  SpreadsheetApp.getUi().alert('Removed ' + triggers.length + ' trigger(s).');
  log_('Removed all triggers');
}

/**
 * Remove only Totango-related triggers (daily + continuation).
 */
function removeTotangoTriggers_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    var fn = triggers[i].getHandlerFunction();
    if (fn === 'dailyRefresh' || fn === 'refreshTotangoData') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

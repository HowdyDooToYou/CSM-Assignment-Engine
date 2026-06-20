/**
 * AssignmentWorkflow.gs — Staging tray → commit to history → remove from pool.
 *
 * Workflow:
 *   1. User selects account in Unassigned Pool, runs "Stage Assignment"
 *   2. Engine recommends top CSM, user can override
 *   3. Staged assignments sit in the Staging tab for review
 *   4. "Commit Assignments" writes to History, removes from Unassigned Pool,
 *      and re-scores affected CSMs
 *
 * Phase 1: menu-driven (select row → menu action)
 * Phase 2: web app UI with drag-drop
 */

/**
 * Stage the currently selected account for assignment.
 * Reads the selected row from Unassigned Pool, ranks CSMs, writes to Staging tab.
 */
function stageSelectedAccount() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var activeSheet = ss.getActiveSheet();

  if (activeSheet.getName() !== TABS.UNASSIGNED) {
    SpreadsheetApp.getUi().alert(
      'Select a row in the "' + TABS.UNASSIGNED + '" tab first.'
    );
    return;
  }

  var row = activeSheet.getActiveRange().getRow();
  if (row < 2) {
    SpreadsheetApp.getUi().alert('Select an account row (not the header).');
    return;
  }

  var data = activeSheet.getRange(row, 1, 1, activeSheet.getLastColumn()).getValues()[0];
  // Columns: 0=Name, 1=Region, 2=SubRegion, 3=ARR, 4=Segment, ..., 9=PartnerChannel, ..., 16=ManagerView

  var accountName    = data[0];
  var arr            = data[3];
  var segment        = data[4];
  var region         = data[1];
  var partnerChannel = data[9];
  var managerView    = data[16];

  if (!accountName) {
    SpreadsheetApp.getUi().alert('No account name found in this row.');
    return;
  }

  // Enterprise/Strategic accounts are alert-only — no CSMs in engine yet
  if (managerView === 'Enterprise Alert') {
    SpreadsheetApp.getUi().alert(
      'ENTERPRISE ALERT\n\n' +
      accountName + ' — $' + arr + ' ARR (' + segment + ')\n\n' +
      'This account is above the Mid-Market threshold.\n' +
      'Route to Manager B\'s Enterprise reps (not yet in the engine).'
    );
    log_('Enterprise alert: ' + accountName + ' ($' + arr + ')');
    return;
  }

  // Rank CSMs for this account's manager view
  var rankings = rankCSMsForAccount_({ managerView: managerView }, managerView);
  var recommended = rankings.length > 0 ? rankings[0].csm : '';
  var score = rankings.length > 0 ? rankings[0].composite : '';

  var user = '';
  try { user = Session.getActiveUser().getEmail(); } catch (e) { user = 'unknown'; }

  // Write to staging tab
  var staging = getTab_(TABS.STAGING);
  staging.appendRow([
    accountName, arr, segment, region, partnerChannel,
    recommended, score, '',  // Override CSM
    '',                       // Notes
    'Staged', timestamp_(), user
  ]);

  SpreadsheetApp.getUi().alert(
    'Staged: ' + accountName + '\n' +
    'Recommended CSM: ' + recommended + ' (score: ' + score + ')\n\n' +
    'Override in the Staging tab if needed, then run "Commit Assignments".'
  );

  log_('Staged account: ' + accountName + ' → recommended: ' + recommended);
}

/**
 * Stage multiple selected accounts at once.
 */
function stageSelectedAccounts() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var activeSheet = ss.getActiveSheet();

  if (activeSheet.getName() !== TABS.UNASSIGNED) {
    SpreadsheetApp.getUi().alert(
      'Select rows in the "' + TABS.UNASSIGNED + '" tab first.'
    );
    return;
  }

  var range = activeSheet.getActiveRange();
  var startRow = range.getRow();
  var numRows = range.getNumRows();

  if (startRow < 2) {
    startRow = 2;
    numRows = numRows - 1;
  }

  var user = '';
  try { user = Session.getActiveUser().getEmail(); } catch (e) { user = 'unknown'; }
  var staging = getTab_(TABS.STAGING);
  var staged = 0;

  for (var i = 0; i < numRows; i++) {
    var row = startRow + i;
    var data = activeSheet.getRange(row, 1, 1, activeSheet.getLastColumn()).getValues()[0];
    var accountName = data[0];
    if (!accountName) continue;

    var arr            = data[3];
    var segment        = data[4];
    var region         = data[1];
    var partnerChannel = data[9];
    var managerView    = data[16];

    var rankings = rankCSMsForAccount_({ managerView: managerView }, managerView);
    var recommended = rankings.length > 0 ? rankings[0].csm : '';
    var score = rankings.length > 0 ? rankings[0].composite : '';

    staging.appendRow([
      accountName, arr, segment, region, partnerChannel,
      recommended, score, '', '', 'Staged', timestamp_(), user
    ]);
    staged++;
  }

  SpreadsheetApp.getUi().alert('Staged ' + staged + ' accounts for assignment.');
  log_('Bulk staged ' + staged + ' accounts');
}

/**
 * Commit all staged assignments.
 * Moves from Staging → History, removes from Unassigned Pool, re-scores.
 */
function commitAssignments() {
  var staging = getTab_(TABS.STAGING);
  var sData = staging.getDataRange().getValues();

  if (sData.length < 2) {
    SpreadsheetApp.getUi().alert('No staged assignments to commit.');
    return;
  }

  // Confirm with user
  var ui = SpreadsheetApp.getUi();
  var confirm = ui.alert(
    'Commit Assignments',
    'This will commit ' + (sData.length - 1) + ' staged assignment(s) to history ' +
    'and remove them from the unassigned pool.\n\nContinue?',
    ui.ButtonSet.YES_NO
  );

  if (confirm !== ui.Button.YES) return;

  var history = getTab_(TABS.HISTORY);
  var unassigned = getTab_(TABS.UNASSIGNED);
  var uData = unassigned.getDataRange().getValues();
  var user = '';
  try { user = Session.getActiveUser().getEmail(); } catch (e) { user = 'unknown'; }

  var committed = 0;
  var accountsToRemove = [];

  // Headers: 0=Account, 1=ARR, 2=Segment, 3=Region, 4=Partner, 5=Recommended,
  //          6=Score, 7=Override, 8=Notes, 9=Status, 10=StagedAt, 11=StagedBy
  for (var i = 1; i < sData.length; i++) {
    var status = String(sData[i][9] || '');
    if (status !== 'Staged') continue; // skip already committed rows

    var accountName = sData[i][0];
    var arr         = sData[i][1];
    var segment     = sData[i][2];
    var region      = sData[i][3];
    var partner     = sData[i][4];
    var recommended = sData[i][5];
    var score       = sData[i][6];
    var override    = String(sData[i][7] || '').trim();
    var notes       = sData[i][8];

    // Use override if provided, otherwise use recommendation
    var assignedTo = override || recommended;

    // Write to history
    history.appendRow([
      timestamp_(), accountName, arr, segment, region,
      assignedTo, user, score, notes, '', partner
    ]);

    // Mark as committed in staging
    staging.getRange(i + 1, 10).setValue('Committed');

    accountsToRemove.push(normalizeName_(accountName));
    committed++;
  }

  // Remove committed accounts from unassigned pool
  if (accountsToRemove.length > 0) {
    var rowsToDelete = [];
    for (var j = uData.length - 1; j >= 1; j--) {
      var uName = normalizeName_(String(uData[j][0] || ''));
      if (accountsToRemove.indexOf(uName) >= 0) {
        rowsToDelete.push(j + 1); // 1-indexed
      }
    }
    // Delete from bottom up to preserve row indices
    for (var k = 0; k < rowsToDelete.length; k++) {
      unassigned.deleteRow(rowsToDelete[k]);
    }
  }

  // Re-score CSMs with updated pool
  scoreAllCSMs_();

  SpreadsheetApp.getUi().alert(
    'Committed ' + committed + ' assignment(s) to history.\n' +
    'Removed ' + accountsToRemove.length + ' account(s) from unassigned pool.\n' +
    'CSM scores updated.'
  );

  log_('Committed ' + committed + ' assignments: ' + accountsToRemove.join(', '));
}

/**
 * Clear all staged (uncommitted) assignments.
 */
function clearStaging() {
  var staging = getTab_(TABS.STAGING);
  var data = staging.getDataRange().getValues();

  // Only clear rows with status = 'Staged'
  var cleared = 0;
  for (var i = data.length - 1; i >= 1; i--) {
    if (String(data[i][9] || '') === 'Staged') {
      staging.deleteRow(i + 1);
      cleared++;
    }
  }

  if (cleared > 0) {
    SpreadsheetApp.getUi().alert('Cleared ' + cleared + ' staged assignment(s).');
    log_('Cleared ' + cleared + ' staged assignments');
  } else {
    SpreadsheetApp.getUi().alert('No staged assignments to clear.');
  }
}

/**
 * Show rankings for the currently selected unassigned account.
 * Displays a dialog with all CSMs ranked by composite score.
 */
function showRankingsForSelected() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var activeSheet = ss.getActiveSheet();

  if (activeSheet.getName() !== TABS.UNASSIGNED) {
    SpreadsheetApp.getUi().alert('Select a row in the "' + TABS.UNASSIGNED + '" tab.');
    return;
  }

  var row = activeSheet.getActiveRange().getRow();
  if (row < 2) {
    SpreadsheetApp.getUi().alert('Select an account row (not the header).');
    return;
  }

  var data = activeSheet.getRange(row, 1, 1, activeSheet.getLastColumn()).getValues()[0];
  var accountName = data[0];
  var arr         = parseFloat(data[3]) || 0;
  var managerView = data[16];

  var rankings = rankCSMsForAccount_({ managerView: managerView }, managerView);

  var lines = [
    accountName + ' — $' + arr.toLocaleString() + ' ARR',
    'Manager view: ' + managerView,
    '─────────────────────────────────────',
    ''
  ];

  for (var i = 0; i < rankings.length; i++) {
    var r = rankings[i];
    var projected = simulateAssignment_(r.csm, arr);
    lines.push(
      (i + 1) + '. ' + r.csm +
      '  [' + r.composite + ' → ' + projected + ']' +
      '  (' + r.count + ' accts, $' + Math.round(r.arr / 1000) + 'K ARR)' +
      (r.newHire ? ' ★ new hire' : '')
    );
  }

  SpreadsheetApp.getUi().alert('CSM Rankings', lines.join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
}

/**
 * Validate data integrity between tabs.
 * Checks for orphaned accounts, missing enrichment, stale data.
 */
function validateIntegrity() {
  var issues = [];

  // Check: Unassigned Pool has enrichment data
  var uSheet = getTab_(TABS.UNASSIGNED);
  var uData = uSheet.getDataRange().getValues();
  var unenriched = 0;
  for (var i = 1; i < uData.length; i++) {
    if (String(uData[i][22]) !== 'YES') unenriched++;
  }
  if (unenriched > 0) {
    issues.push(unenriched + ' unassigned accounts missing Totango enrichment');
  }

  // Check: Totango data freshness
  var tSettings = getTab_(TABS.TOTANGO_SETTINGS);
  var tData = tSettings.getDataRange().getValues();
  for (var j = 1; j < tData.length; j++) {
    if (tData[j][0] === 'last_full_sync' && tData[j][1]) {
      var lastSync = new Date(tData[j][1]);
      var hoursSince = (new Date().getTime() - lastSync.getTime()) / (1000 * 60 * 60);
      if (hoursSince > 48) {
        issues.push('Totango data is ' + Math.round(hoursSince) + ' hours old (>48h stale)');
      }
    }
  }

  // Check: All CSMs in roster have portfolio data
  var pSheet = getTab_(TABS.PORTFOLIOS);
  var pData = pSheet.getDataRange().getValues();
  var pCsms = [];
  for (var k = 1; k < pData.length; k++) {
    pCsms.push(pData[k][0]);
  }
  var rosterNames = Object.keys(TEAM_ROSTER);
  for (var m = 0; m < rosterNames.length; m++) {
    if (pCsms.indexOf(rosterNames[m]) < 0) {
      issues.push('CSM "' + rosterNames[m] + '" in roster but missing from Portfolios tab');
    }
  }

  // Check: Scoring weights sum
  var wSum = parseFloat(getConfigValue_('weight_volume') || WEIGHTS.volume) +
             parseFloat(getConfigValue_('weight_arr') || WEIGHTS.arr) +
             parseFloat(getConfigValue_('weight_renewal') || WEIGHTS.renewal) +
             parseFloat(getConfigValue_('weight_risk') || WEIGHTS.risk);
  if (Math.abs(wSum - 1.0) > 0.01) {
    issues.push('Scoring weights sum to ' + wSum + ' (should be 1.0)');
  }

  if (issues.length === 0) {
    SpreadsheetApp.getUi().alert('✓ All integrity checks passed.');
    log_('Integrity validation passed');
  } else {
    SpreadsheetApp.getUi().alert(
      'Data Integrity Issues (' + issues.length + '):\n\n• ' + issues.join('\n• ')
    );
    log_('Integrity issues found: ' + issues.join('; '));
  }
}

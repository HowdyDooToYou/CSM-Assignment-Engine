/**
 * GleanEnrich.gs — Enrich the Unassigned Pool with SFDC Account IDs via Glean search.
 *
 * How it works:
 *   1. Reads every row in the Unassigned Pool that is missing an SF Record ID
 *   2. Searches Glean (Salesforce app) for the account name
 *   3. Finds the Account record URL (pattern: /r/Account/{ID}/view)
 *   4. Writes the ID back to the pool row
 *
 * Setup (run once):
 *   Assignment Engine → Admin → Configure Glean API
 *   You'll need:
 *     • Glean backend URL  — e.g. https://docebo-be.glean.com
 *     • Glean API token    — generated from Glean Settings → API Tokens
 */

// ── Glean API config helpers ───────────────────────────────────────────────

var GLEAN_SEARCH_PATH = '/rest/api/v1/search';

function setGleanConfig_() {
  var ui = SpreadsheetApp.getUi();

  var urlResp = ui.prompt(
    'Glean API Setup (1/2)',
    'Enter your Glean backend URL.\n\n' +
    'Format: https://{company}-be.glean.com\n' +
    'Example: https://docebo-be.glean.com',
    ui.ButtonSet.OK_CANCEL
  );
  if (urlResp.getSelectedButton() !== ui.Button.OK) return;
  var backendUrl = urlResp.getResponseText().trim().replace(/\/$/, '');
  if (!backendUrl) return;

  var tokenResp = ui.prompt(
    'Glean API Setup (2/2)',
    'Enter your Glean API token.\n\n' +
    'Generate one at: Glean → Settings → API Tokens\n' +
    '(Needs "Search" scope)',
    ui.ButtonSet.OK_CANCEL
  );
  if (tokenResp.getSelectedButton() !== ui.Button.OK) return;
  var token = tokenResp.getResponseText().trim();
  if (!token) return;

  setProperty_('GLEAN_BACKEND_URL', backendUrl);
  setProperty_('GLEAN_API_TOKEN', token);

  ui.alert('Glean API configured. Run "Enrich Pool with SF IDs" to test.');
  log_('Glean API config stored in ScriptProperties.');
}

function getGleanToken_() {
  var token = getProperty_('GLEAN_API_TOKEN');
  if (!token) throw new Error('Glean API token not found. Run Admin → Configure Glean API first.');
  return token;
}

function getGleanBackendUrl_() {
  var url = getProperty_('GLEAN_BACKEND_URL');
  if (!url) throw new Error('Glean backend URL not found. Run Admin → Configure Glean API first.');
  return url;
}


// ── Core lookup ────────────────────────────────────────────────────────────

/**
 * Search Glean for an account by name and return the SFDC Account Record ID.
 * Parses the 15/18-char ID directly from the Salesforce Account URL.
 *
 * @param  {string} accountName
 * @returns {string} SF Account Record ID, or '' if not found
 */
function searchGleanForSFAccountId_(accountName) {
  try {
    var token   = getGleanToken_();
    var baseUrl = getGleanBackendUrl_();

    var payload = JSON.stringify({
      query:            accountName,
      datasourceFilter: 'salescloud',
      pageSize:         10
    });

    var response = UrlFetchApp.fetch(baseUrl + GLEAN_SEARCH_PATH, {
      method:          'POST',
      contentType:     'application/json',
      headers:         { 'Authorization': 'Bearer ' + token },
      payload:         payload,
      muteHttpExceptions: true
    });

    if (response.getResponseCode() !== 200) {
      log_('Glean: HTTP ' + response.getResponseCode() + ' for "' + accountName + '"');
      return '';
    }

    var data = JSON.parse(response.getContentText());

    // Glean REST API returns { results: [{ document: { url, title, ... } }] }
    var results = data.results || data.documents || [];

    var accountUrlRe = /\/r\/Account\/([A-Za-z0-9]{15,18})\/view/;

    for (var i = 0; i < results.length; i++) {
      var doc = results[i].document || results[i];
      var url = doc.url || '';
      var m   = url.match(accountUrlRe);
      if (m) return m[1];
    }

    log_('Glean: no Account URL found for "' + accountName + '"');
    return '';

  } catch (e) {
    log_('Glean enrichment error for "' + accountName + '": ' + e.message);
    return '';
  }
}


// ── Pool enrichment ────────────────────────────────────────────────────────

/**
 * Iterate the Unassigned Pool, find rows missing an SF Record ID,
 * look each up via Glean, and write the ID back.
 *
 * SF Record ID is the last column in the pool tab (added by writeUnassignedPool_).
 * Sleeps 400ms between Glean calls to respect rate limits.
 */
function enrichPoolWithSFIds_() {
  var ss    = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(TABS.UNASSIGNED);
  if (!sheet || sheet.getLastRow() < 2) {
    log_('Glean enrichment: Unassigned Pool is empty — skipping.');
    return;
  }

  var data      = sheet.getDataRange().getValues();
  var headers   = data[0];
  var sfIdCol   = -1;
  var nameCol   = -1;

  // Find column indices by header name
  for (var h = 0; h < headers.length; h++) {
    var hStr = String(headers[h]).toLowerCase().trim();
    if (hStr === 'account sf record id' || hStr === 'sf record id' || hStr === 'account id') sfIdCol = h;
    if (hStr === 'account name' || hStr === 'name') nameCol = h;
  }

  if (sfIdCol < 0) {
    log_('Glean enrichment: "Account SF Record ID" column not found in Unassigned Pool — run Setup All Tabs first.');
    return;
  }
  if (nameCol < 0) {
    log_('Glean enrichment: "Account Name" column not found in Unassigned Pool.');
    return;
  }

  var enriched = 0;
  var skipped  = 0;

  for (var r = 1; r < data.length; r++) {
    var row       = data[r];
    var name      = String(row[nameCol] || '').trim();
    var existingId = String(row[sfIdCol] || '').trim();

    if (!name)       { skipped++; continue; }
    if (existingId)  { skipped++; continue; }  // already have it

    var sfId = searchGleanForSFAccountId_(name);

    if (sfId) {
      // Write just the SF ID cell for this row (r+1 because sheet is 1-indexed, +1 for header)
      sheet.getRange(r + 1, sfIdCol + 1).setValue(sfId);
      enriched++;
      log_('Glean: ' + name + ' → ' + sfId);
    }

    // Pause between calls to respect Glean rate limits
    Utilities.sleep(400);
  }

  log_('Glean enrichment complete: ' + enriched + ' IDs found, ' + skipped + ' skipped.');
  return { enriched: enriched, skipped: skipped };
}


// ── Menu handler ───────────────────────────────────────────────────────────

function menuEnrichSFIds() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.toast('Looking up SFDC Account IDs via Glean...', 'Glean Enrichment', -1);

  try {
    var r = enrichPoolWithSFIds_();
    ss.toast(
      (r ? r.enriched : 0) + ' Account IDs filled in from Glean.',
      'Done', 8
    );
  } catch (e) {
    SpreadsheetApp.getUi().alert('Glean Enrichment Error:\n\n' + e.message);
  }
}

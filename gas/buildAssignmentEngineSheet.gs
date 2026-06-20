/**
 * CSM Assignment Engine — Google Apps Script
 * Bound to the "CSM Assignment Engine" spreadsheet.
 * Run buildAssignmentEngineSheet() to pull live Totango data.
 */

// ─── CONFIG ──────────────────────────────────────────────────────────
var TOTANGO_TOKEN = '{bcrypt}$REPLACE_WITH_YOUR_TOTANGO_TOKEN';
var TOTANGO_URL = 'https://api.totango.com/api/v1/search/accounts';

var TEAM_ROSTER = {
  // ── Manager A's direct reports ──
  'Alex Rivera':            { email: 'alex.rivera@example-csm.com',         title: 'Customer Success Manager - Major',      startDate: '2023-01-17', manager: 'Manager A' },
  'Jordan Ellis':      { email: 'jordan.ellis@example-csm.com',   title: 'Customer Success Manager',              startDate: '2024-09-13', manager: 'Manager A' },
  'Morgan Blake':         { email: 'morgan.blake@example-csm.com',      title: 'Customer Success Manager',              startDate: '2025-08-22', manager: 'Manager A' },
  'Taylor Nguyen':         { email: 'taylor.nguyen@example-csm.com',      title: 'Customer Success Manager',              startDate: '2024-10-25', manager: 'Manager A' },
  'Casey Patel':    { email: 'casey.patel@example-csm.com', title: 'Customer Success Manager',              startDate: '2024-01-02', manager: 'Manager A' },
  'Dana Okafor':       { email: 'dana.okafor@example-csm.com',    title: 'Customer Success Associate',            startDate: '2021-11-09', manager: 'Manager A' },
  'Riley Chen':         { email: 'riley.chen@example-csm.com',      title: 'Customer Success Manager',              startDate: '2026-02-18', manager: 'Manager A' },
  'Skyler Romero': { email: 'skyler.romero@example-csm.com',      title: 'Customer Success Manager - Mid-Market', startDate: '2026-02-26', manager: 'Manager A' },
  // ── Manager B's direct reports ──
  'Quinn Hartley':        { email: 'quinn.hartley@example-csm.com',     title: 'Customer Success Manager, Major',       startDate: '2024-04-02', manager: 'Manager B' },
  'Reese Nakamura':     { email: 'reese.nakamura@example-csm.com',  title: 'Customer Success Manager',              startDate: '2024-10-15', manager: 'Manager B' },
  'Jamie Cortez':       { email: 'jamie.cortez@example-csm.com',     title: 'Customer Success Manager - Major',      startDate: '2023-02-14', manager: 'Manager B' },
  'Drew Sandoval':         { email: 'drew.sandoval@example-csm.com',      title: 'Senior Customer Success Manager',       startDate: '2023-04-04', manager: 'Manager B' }
};

var POOL_NAMES = ['CSM NA POOL', 'CSM EMEA POOL'];

var QUERY_FIELDS = [
  { type: 'owner', account_role: 'Success Manager', field_display_name: 'Customer Success Manager' },
  { type: 'string_attribute', attribute: 'Customer_Segment__c', field_display_name: 'Customer Segment' },
  { type: 'simple_date_attribute', attribute: 'Contract Renewal Date', field_display_name: 'Contract Renewal Date' },
  { type: 'lifecycle_attribute', attribute: 'Risk Status', field_display_name: 'Risk Status' },
  { type: 'string_attribute', attribute: 'Status', field_display_name: 'Status' },
  { type: 'number_attribute', attribute: 'Contract Value', field_display_name: 'Customer ARR' },
  { type: 'health_score', field_display_name: 'Health Score' },
  { type: 'string_attribute', attribute: 'RegionMetadata__c', field_display_name: 'Region' },
  { type: 'number_metric', metric: 'growth_propensity_reach_index_1745290480189', field_display_name: 'REACH Index', source: 'userdef' },
  { type: 'list_attribute', attribute: 'CSM Sentiment', field_display_name: 'CSM Sentiment' }
];

var QUERY_TERMS = [
  { type: 'string_attribute', attribute: 'Account Type', in_list: ['Customer'] },
  { type: 'string_attribute', attribute: 'Status', in_list: ['Paying'] },
  { type: 'string_attribute', attribute: 'Customer_Segment__c', in_list: ['Enterprise', 'Major', 'Strategic'] }
];

function fetchAllAccounts_() {
  var allHits = [];
  var offset = 0;
  var pageSize = 1000;

  while (true) {
    var query = {
      terms: QUERY_TERMS,
      fields: QUERY_FIELDS,
      offset: offset,
      count: pageSize,
      scope: 'all'
    };

    var payload = 'query=' + encodeURIComponent(JSON.stringify(query));
    var options = {
      method: 'post',
      contentType: 'application/x-www-form-urlencoded',
      headers: { 'app-token': TOTANGO_TOKEN },
      payload: payload,
      muteHttpExceptions: true
    };

    var response = UrlFetchApp.fetch(TOTANGO_URL, options);
    var json = JSON.parse(response.getContentText());
    var hits = (json.response && json.response.accounts && json.response.accounts.hits) || [];

    if (!hits.length) break;
    allHits = allHits.concat(hits);
    Logger.log('Fetched ' + hits.length + ' accounts (offset=' + offset + ', total=' + allHits.length + ')');

    if (hits.length < pageSize) break;
    offset += pageSize;
  }

  return allHits;
}

function extractField_(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number' || typeof val === 'string') return val;
  if (Array.isArray(val)) return val.join(', ');
  if (typeof val === 'object') {
    if (Object.keys(val).length === 0) return null;
    if ('owner_value' in val) return val.owner_value || null;
    if ('display_name' in val) return val.display_name || null;
    if ('value' in val) return val.value;
    return JSON.stringify(val);
  }
  return String(val);
}

function parseHit_(hit) {
  var fields = hit.selected_fields || [];

  var csmRaw = extractField_(fields[0]);
  var segmentRaw = extractField_(fields[1]);
  var renewalRaw = extractField_(fields[2]);
  var riskRaw = extractField_(fields[3]);
  var statusRaw = extractField_(fields[4]);
  var arrRaw = extractField_(fields[5]);
  var healthRaw = extractField_(fields[6]);
  var regionRaw = extractField_(fields[7]);
  var reachRaw = extractField_(fields[8]);
  var sentimentRaw = extractField_(fields[9]);

  // Parse ARR
  var arr = null;
  if (arrRaw !== null) {
    var parsed = parseFloat(String(arrRaw).replace(/,/g, ''));
    if (!isNaN(parsed)) arr = parsed;
  }

  // Parse renewal date (Totango may return epoch ms)
  var renewalDate = null;
  if (renewalRaw !== null) {
    if (typeof renewalRaw === 'number' && renewalRaw > 1000000000) {
      renewalDate = Utilities.formatDate(new Date(renewalRaw), 'America/New_York', 'yyyy-MM-dd');
    } else if (typeof renewalRaw === 'string') {
      renewalDate = renewalRaw.substring(0, 10);
    }
  }

  // Parse health
  var health = null;
  if (healthRaw !== null) {
    var h = String(healthRaw).toLowerCase().trim();
    if (h === 'green' || h === 'yellow' || h === 'red') {
      health = h;
    } else {
      var score = parseFloat(h);
      if (!isNaN(score)) {
        health = score >= 70 ? 'green' : (score >= 40 ? 'yellow' : 'red');
      } else {
        health = 'unknown';
      }
    }
  }

  // Parse REACH index
  var reachIndex = null;
  if (reachRaw !== null) {
    var rp = parseFloat(reachRaw);
    if (!isNaN(rp)) reachIndex = Math.round(rp * 100) / 100;
  }

  return {
    accountName: hit.display_name || 'Unknown',
    csm: csmRaw,
    arr: arr,
    renewalDate: renewalDate,
    health: health,
    risk: riskRaw,
    segment: segmentRaw,
    region: regionRaw,
    reachIndex: reachIndex,
    sentiment: sentimentRaw
  };
}

function getQuarter_(dateStr) {
  if (!dateStr) return null;
  var d = new Date(dateStr);
  if (isNaN(d.getTime())) return null;
  return d.getFullYear() + '-Q' + (Math.floor(d.getMonth() / 3) + 1);
}

function buildAssignmentEngineSheet() {
  // Use the spreadsheet this script is bound to
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // 1. Fetch all accounts from Totango
  var hits = fetchAllAccounts_();
  if (!hits.length) {
    Logger.log('No accounts returned from Totango.');
    return;
  }

  // 2. Parse all hits
  var accounts = [];
  for (var i = 0; i < hits.length; i++) {
    accounts.push(parseHit_(hits[i]));
  }
  Logger.log('Parsed ' + accounts.length + ' accounts');

  // 3. Partition: team / unassigned / other
  var teamAccounts = [];
  var unassigned = [];
  var teamNames = Object.keys(TEAM_ROSTER);

  for (var j = 0; j < accounts.length; j++) {
    var a = accounts[j];
    if (!a.csm || POOL_NAMES.indexOf(a.csm) >= 0) {
      unassigned.push(a);
    } else if (teamNames.indexOf(a.csm) >= 0) {
      teamAccounts.push(a);
    }
  }

  // 4. Build portfolio summaries
  var portfolios = [];
  for (var k = 0; k < teamNames.length; k++) {
    var name = teamNames[k];
    var info = TEAM_ROSTER[name];
    var accts = teamAccounts.filter(function(x) { return x.csm === name; });

    var totalArr = 0;
    var arrWithData = 0;
    var atRisk = 0;
    var healthDist = { green: 0, yellow: 0, red: 0, unknown: 0 };
    var qDist = {};

    for (var m = 0; m < accts.length; m++) {
      var ac = accts[m];
      if (ac.arr !== null && ac.arr > 0) { totalArr += ac.arr; arrWithData++; }
      if (ac.risk && String(ac.risk).indexOf('At Risk') >= 0 && String(ac.risk).indexOf('Not At Risk') < 0) atRisk++;
      healthDist[ac.health || 'unknown']++;
      var q = getQuarter_(ac.renewalDate);
      if (q) qDist[q] = (qDist[q] || 0) + 1;
    }

    var reachVals = accts.filter(function(x) { return x.reachIndex !== null; }).map(function(x) { return x.reachIndex; });
    var avgReach = reachVals.length > 0 ? Math.round(reachVals.reduce(function(a, b) { return a + b; }, 0) / reachVals.length * 100) / 100 : null;

    portfolios.push([
      name, info.email, info.title, info.startDate, info.manager || '', accts.length,
      Math.round(totalArr * 100) / 100, arrWithData, atRisk,
      healthDist.green, healthDist.yellow, healthDist.red, healthDist.unknown,
      JSON.stringify(qDist), avgReach
    ]);
  }

  // 5. Write sheets
  var now = new Date().toLocaleString();

  // ── portfolios tab ──
  var pSheet = ss.getSheetByName('portfolios') || ss.insertSheet('portfolios');
  pSheet.clearContents();
  var pHeaders = ['CSM', 'Email', 'Title', 'Start Date', 'Manager', 'Account Count', 'Total ARR', 'ARR Accounts With Data', 'At Risk Count', 'Health Green', 'Health Yellow', 'Health Red', 'Health Unknown', 'Renewal Quarters (JSON)', 'Avg REACH Index'];
  pSheet.getRange(1, 1, 1, pHeaders.length).setValues([pHeaders]).setFontWeight('bold');
  if (portfolios.length) {
    pSheet.getRange(2, 1, portfolios.length, pHeaders.length).setValues(portfolios);
  }
  pSheet.getRange(1, pHeaders.length + 2).setValue('Last sync: ' + now);

  // ── accounts tab ──
  var aSheet = ss.getSheetByName('accounts') || ss.insertSheet('accounts');
  aSheet.clearContents();
  var aHeaders = ['Account Name', 'CSM', 'ARR', 'Renewal Date', 'Health', 'Risk Status', 'Segment', 'Region', 'REACH Index', 'CSM Sentiment'];
  aSheet.getRange(1, 1, 1, aHeaders.length).setValues([aHeaders]).setFontWeight('bold');
  if (teamAccounts.length) {
    var aRows = teamAccounts.map(function(x) {
      return [x.accountName, x.csm, x.arr, x.renewalDate, x.health, x.risk, x.segment, x.region, x.reachIndex, x.sentiment];
    });
    aSheet.getRange(2, 1, aRows.length, aHeaders.length).setValues(aRows);
  }
  aSheet.getRange(1, aHeaders.length + 2).setValue('Last sync: ' + now + ' | ' + teamAccounts.length + ' accounts');

  // ── unassigned tab ──
  var uSheet = ss.getSheetByName('unassigned') || ss.insertSheet('unassigned');
  uSheet.clearContents();
  var uHeaders = ['Account Name', 'CSM (Pool)', 'ARR', 'Renewal Date', 'Health', 'Risk Status', 'Segment', 'Region', 'REACH Index', 'CSM Sentiment'];
  uSheet.getRange(1, 1, 1, uHeaders.length).setValues([uHeaders]).setFontWeight('bold');
  if (unassigned.length) {
    var uRows = unassigned.map(function(x) {
      return [x.accountName, x.csm || 'Unassigned', x.arr, x.renewalDate, x.health, x.risk, x.segment, x.region, x.reachIndex, x.sentiment];
    });
    uSheet.getRange(2, 1, uRows.length, uHeaders.length).setValues(uRows);
  }
  uSheet.getRange(1, uHeaders.length + 2).setValue('Last sync: ' + now + ' | ' + unassigned.length + ' accounts');

  // Clean up default Sheet1
  var sheet1 = ss.getSheetByName('Sheet1');
  if (sheet1 && sheet1.getLastRow() === 0) {
    ss.deleteSheet(sheet1);
  }

  Logger.log('Done! Portfolios: ' + portfolios.length + ' CSMs, Team: ' + teamAccounts.length + ', Unassigned: ' + unassigned.length);
}

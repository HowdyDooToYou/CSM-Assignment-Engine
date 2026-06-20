/**
 * CSVImport.gs — Process SF CSV exports into the Unassigned Pool tab.
 *
 * Expects the same unfiltered SF CSV that import_sf_csv.py handles.
 * Derives segment from ARR, normalizes partners, tags manager view,
 * then enriches from the Totango Accounts tab.
 *
 * Usage: Paste CSV content into a scratch sheet, or use the file picker
 * (Phase 2 will add a proper upload UI via HtmlService).
 *
 * For Phase 1, call processCSVFromSheet(sheetName) where sheetName is
 * a tab containing raw CSV data pasted from Excel/Sheets.
 */

// ── Column aliases (SF reports rename columns) ──────────────────────────────
var SF_COL_ALIASES = {
  sf_id:           ['Account ID', 'Account SF Record ID', 'SF Record ID', 'Record ID', 'Salesforce ID', 'Id'],
  account_name:    ['Account Name', 'Name', 'Account'],
  region:          ['Region'],
  sub_region:      ['Sub Region', 'Sub-Region', 'SubRegion'],
  arr_usd:         ['Current ARR (USD)', 'ARR (USD)', 'Current ARR', 'ARR'],
  segment:         ['Customer Segment', 'Segment', 'Customer_Segment__c'],
  employee_count:  ['ZI Employee Count', 'Employee Count', 'Employees'],
  partner:         ['Partner Account', 'Partner'],
  account_owner:   ['Account Owner', 'Owner'],
  industry:        ['Industry'],
  company_size:    ['Company Size'],
  billing_country: ['Billing Country', 'Billing Country/Territory'],
  open_opps:       ['# Of Open Opportunities', 'Open Opportunities', 'Open Opps'],
  parent_account:  ['Parent Account'],
  csm:             ['Customer Success Manager', 'CSM', 'Success Manager']
};

/**
 * Process CSV data from a sheet tab (paste your SF export into a temp tab).
 * @param {string} sourceName — name of the sheet tab containing raw CSV data
 */
function processCSVFromSheet(sourceName) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var source = ss.getSheetByName(sourceName);
  if (!source) {
    log_('ERROR: Sheet "' + sourceName + '" not found');
    return;
  }

  var data = source.getDataRange().getValues();
  if (data.length < 2) {
    log_('ERROR: Sheet "' + sourceName + '" has no data rows');
    return;
  }

  log_('Processing CSV from "' + sourceName + '": ' + (data.length - 1) + ' rows');
  var result = processSFData_(data);

  // Write to Unassigned Pool tab
  writeUnassignedPool_(result.unassigned);

  // Write partner pipeline
  writePartnerPipeline_(result.partnerPipeline);

  // Build CSM portfolio summaries from assigned accounts + Totango data
  buildPortfolios_(result.assigned);

  // Log the upload
  logCSVUpload_(sourceName, result);

  // Enrich from Totango
  enrichUnassignedFromTotango_();

  // Score all CSMs against the new pool
  scoreAllCSMs_();

  log_('CSV import complete. ' + result.unassigned.length + ' unassigned, ' +
       result.assigned.length + ' assigned, ' + result.skippedSMB + ' SMB skipped.');
}

/**
 * Process raw SF data array (first row = headers).
 * Returns { assigned, unassigned, partnerPipeline, stats }.
 */
function processSFData_(data) {
  var headers = data[0];
  var colMap = buildColMap_(headers);

  var missing = [];
  if (colMap.account_name === undefined) missing.push('account_name');
  if (colMap.csm === undefined) missing.push('csm');
  if (colMap.arr_usd === undefined) missing.push('arr_usd');
  if (missing.length) {
    throw new Error('Missing required columns: ' + missing.join(', ') +
                    '. Found ' + headers.length + ' columns. ColMap: ' + JSON.stringify(colMap));
  }

  // Read config for SMB exclusion
  var excludeSMB = getConfigValue_('exclude_smb') !== 'false';

  var assigned = [];
  var unassigned = [];
  var partnerPipeline = [];
  var skippedSMB = 0;
  var skippedNoName = 0;
  var segmentMismatches = 0;

  for (var i = 1; i < data.length; i++) {
    var row = data[i];

    var name = getCol_(row, colMap, 'account_name');
    if (!name) { skippedNoName++; continue; }

    // Skip known test/fake accounts
    if (name === 'Ringo') { skippedNoName++; continue; }

    var csm         = getCol_(row, colMap, 'csm');
    var sfSegment   = getCol_(row, colMap, 'segment');
    var region      = getCol_(row, colMap, 'region');
    var subRegion   = getCol_(row, colMap, 'sub_region');
    var arrRaw      = getCol_(row, colMap, 'arr_usd');
    var partnerRaw  = getCol_(row, colMap, 'partner');

    var arr = parseARR_(arrRaw);
    var derivedSeg = deriveSegment_(arr);
    var mismatch = sfSegment && sfSegment !== derivedSeg;
    if (mismatch) segmentMismatches++;

    var partnerChannel = normalizePartner_(partnerRaw);
    var mgrView = managerView_(region, derivedSeg);

    var acct = {
      sfId:           getCol_(row, colMap, 'sf_id'),
      accountName:    name,
      csm:            csm,
      region:         region,
      subRegion:      subRegion,
      arrUsd:         arr,
      segment:        derivedSeg,
      segmentSF:      sfSegment,
      segmentMismatch: mismatch ? 'YES' : '',
      employeeCount:  getCol_(row, colMap, 'employee_count'),
      partnerRaw:     partnerRaw,
      partnerChannel: partnerChannel,
      accountOwner:   getCol_(row, colMap, 'account_owner'),
      industry:       getCol_(row, colMap, 'industry'),
      companySize:    getCol_(row, colMap, 'company_size'),
      billingCountry: getCol_(row, colMap, 'billing_country'),
      openOpps:       parseInt(getCol_(row, colMap, 'open_opps') || '0', 10) || 0,
      parentAccount:  getCol_(row, colMap, 'parent_account'),
      managerView:    mgrView
    };

    if (csm) {
      assigned.push(acct);
    } else {
      if (excludeSMB && derivedSeg === 'SMB') {
        skippedSMB++;
        // Track named partner accounts even if sub-threshold
        if (partnerChannel && name && name.indexOf('Company') !== 0) {
          partnerPipeline.push(acct);
        }
        continue;
      }
      unassigned.push(acct);
    }
  }

  // Sort unassigned by ARR descending
  unassigned.sort(function(a, b) { return b.arrUsd - a.arrUsd; });

  return {
    assigned: assigned,
    unassigned: unassigned,
    partnerPipeline: partnerPipeline,
    totalRows: data.length - 1,
    skippedSMB: skippedSMB,
    skippedNoName: skippedNoName,
    segmentMismatches: segmentMismatches
  };
}

// ── Column mapping ──────────────────────────────────────────────────────────

function buildColMap_(headers) {
  var colMap = {};

  // Aggressively normalize: lowercase, strip ALL non-alphanumeric chars
  // This handles BOM, zero-width chars, NBSP, rich text artifacts, etc.
  function crush(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  var cleanHeaders = [];
  for (var h = 0; h < headers.length; h++) {
    cleanHeaders.push(crush(headers[h]));
  }

  for (var field in SF_COL_ALIASES) {
    var aliases = SF_COL_ALIASES[field];
    for (var j = 0; j < aliases.length; j++) {
      var target = crush(aliases[j]);
      for (var k = 0; k < cleanHeaders.length; k++) {
        if (cleanHeaders[k] === target) {
          colMap[field] = k;
          break;
        }
      }
      if (colMap[field] !== undefined) break;
    }
  }
  return colMap;
}

function getCol_(row, colMap, field) {
  var idx = colMap[field];
  if (idx === undefined) return '';
  var val = row[idx];
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

function parseARR_(raw) {
  if (!raw && raw !== 0) return 0;
  var s = String(raw).replace(/\$/g, '').replace(/,/g, '').trim();
  var n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

// ── Write results to tabs ───────────────────────────────────────────────────

function writeUnassignedPool_(accounts) {
  var sheet = clearTabData_(TABS.UNASSIGNED);
  if (!accounts.length) return;

  var rows = [];
  for (var i = 0; i < accounts.length; i++) {
    var a = accounts[i];
    rows.push([
      a.accountName, a.region, a.subRegion, a.arrUsd, a.segment,
      a.segmentSF, a.segmentMismatch, a.employeeCount, a.partnerRaw,
      a.partnerChannel, a.accountOwner, a.industry, a.companySize,
      a.billingCountry, a.openOpps, a.parentAccount, a.managerView,
      '', '', '', '', '',  // Health, Renewal, Risk, REACH, Sentiment — filled by enrichment
      '', '',              // Totango Matched, Enriched At
      a.sfId || ''         // Account SF Record ID
    ]);
  }

  sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
  log_('Wrote ' + rows.length + ' accounts to ' + TABS.UNASSIGNED);
}

function writePartnerPipeline_(accounts) {
  var sheet = clearTabData_(TABS.PARTNER_PIPELINE);
  if (!accounts.length) return;

  var now = timestamp_();
  var rows = [];
  for (var i = 0; i < accounts.length; i++) {
    var a = accounts[i];
    rows.push([
      a.accountName, a.partnerChannel, a.partnerRaw, a.arrUsd,
      a.region, a.segment, 'Monitoring', '', now, now
    ]);
  }

  sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
  log_('Wrote ' + rows.length + ' partner pipeline accounts');
}

/**
 * Build CSM portfolio summaries from assigned accounts + Totango enrichment.
 * Uses SF account count/ARR as source of truth, Totango for health/renewal/risk.
 */
function buildPortfolios_(assignedAccounts) {
  var totangoLookup = buildTotangoLookup_();
  var sheet = clearTabData_(TABS.PORTFOLIOS);

  var csmNames = Object.keys(TEAM_ROSTER);
  var rows = [];

  for (var c = 0; c < csmNames.length; c++) {
    var name = csmNames[c];
    var info = TEAM_ROSTER[name];
    var newHire = isNewHire_(info.startDate);

    // Find accounts assigned to this CSM (csm field from SF CSV)
    var sfAccts = [];
    for (var i = 0; i < assignedAccounts.length; i++) {
      if (assignedAccounts[i].csm === name) {
        sfAccts.push(assignedAccounts[i]);
      }
    }

    // Build portfolio stats from SF (count + ARR) + Totango (health/risk/renewal)
    var totalArr = 0;
    var atRisk = 0;
    var healthDist = { green: 0, yellow: 0, red: 0, unknown: 0 };
    var renewalQs = {};
    var reachVals = [];

    for (var j = 0; j < sfAccts.length; j++) {
      var a = sfAccts[j];
      totalArr += a.arrUsd || 0;

      // Enrich from Totango lookup
      var norm = normalizeName_(a.accountName);
      var t = totangoLookup[norm];
      if (t) {
        var h = String(t.health || 'unknown').toLowerCase();
        healthDist[h] = (healthDist[h] || 0) + 1;
        if (String(t.risk || '').indexOf('At Risk') >= 0 &&
            String(t.risk || '').indexOf('Not At Risk') < 0) atRisk++;
        var q = getQuarter_(t.renewalDate);
        if (q) renewalQs[q] = (renewalQs[q] || 0) + 1;
        if (t.reachIndex !== null && t.reachIndex !== '' && !isNaN(parseFloat(t.reachIndex))) {
          reachVals.push(parseFloat(t.reachIndex));
        }
      } else {
        healthDist.unknown++;
      }
    }

    var count = sfAccts.length;
    var avgReach = reachVals.length > 0 ?
      Math.round(reachVals.reduce(function(a, b) { return a + b; }, 0) / reachVals.length * 100) / 100 : '';

    // Get current + next 3 quarters
    var now = new Date();
    var currentQ = getQuarter_(now.toISOString());
    var qLabels = [];
    var qm = now.getMonth();
    var qy = now.getFullYear();
    for (var qi = 0; qi < 4; qi++) {
      var qStart = Math.floor(qm / 3) + 1 + qi;
      var qYear = qy;
      if (qStart > 4) { qStart -= 4; qYear++; }
      qLabels.push(qYear + '-Q' + qStart);
    }

    rows.push([
      name, info.email, info.title, info.startDate, info.manager, newHire ? 'YES' : '',
      count, Math.round(totalArr * 100) / 100, atRisk,
      count > 0 ? Math.round(atRisk / count * 100) + '%' : '0%',
      healthDist.green || 0, healthDist.yellow || 0, healthDist.red || 0, healthDist.unknown || 0,
      avgReach,
      renewalQs[qLabels[0]] || 0, renewalQs[qLabels[1]] || 0,
      renewalQs[qLabels[2]] || 0, renewalQs[qLabels[3]] || 0,
      '', '', '', '', '',  // Scores — filled by scoreAllCSMs_()
      timestamp_()
    ]);
  }

  sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
  log_('Built portfolio summaries for ' + rows.length + ' CSMs');
}

/**
 * Enrich unassigned pool accounts from the Totango Accounts tab.
 * Matches by normalized name, fills Health/Renewal/Risk/REACH/Sentiment.
 */
function enrichUnassignedFromTotango_() {
  var lookup = buildTotangoLookup_();
  var sheet = getTab_(TABS.UNASSIGNED);
  var data = sheet.getDataRange().getValues();

  if (data.length < 2) {
    log_('No unassigned accounts to enrich');
    return;
  }

  var matched = 0;
  var now = timestamp_();

  // Columns: 0=Name, ..., 17=Health, 18=Renewal, 19=Risk, 20=REACH, 21=Sentiment, 22=Matched, 23=EnrichedAt
  for (var i = 1; i < data.length; i++) {
    var name = String(data[i][0] || '');
    var norm = normalizeName_(name);
    var hit = lookup[norm];

    if (hit) {
      sheet.getRange(i + 1, 18).setValue(hit.health);      // Health
      sheet.getRange(i + 1, 19).setValue(hit.renewalDate);  // Renewal Date
      sheet.getRange(i + 1, 20).setValue(hit.risk);         // Risk Status
      sheet.getRange(i + 1, 21).setValue(hit.reachIndex);   // REACH Index
      sheet.getRange(i + 1, 22).setValue(hit.sentiment);    // CSM Sentiment
      sheet.getRange(i + 1, 23).setValue('YES');             // Totango Matched
      sheet.getRange(i + 1, 24).setValue(now);               // Enriched At
      if (hit.accountId && !String(data[i][24] || '').trim()) {
        sheet.getRange(i + 1, 25).setValue(hit.accountId);  // SF Account ID (from Totango)
      }
      matched++;
    } else {
      sheet.getRange(i + 1, 23).setValue('NO');
      sheet.getRange(i + 1, 24).setValue(now);
    }
  }

  log_('Enriched ' + matched + '/' + (data.length - 1) + ' unassigned accounts from Totango');
}

/**
 * Log a CSV upload to the CSV Upload Log tab.
 */
function logCSVUpload_(filename, result) {
  var sheet = getTab_(TABS.CSV_LOG);
  var user = '';
  try { user = Session.getActiveUser().getEmail(); } catch (e) { user = 'unknown'; }

  sheet.appendRow([
    timestamp_(), filename, result.totalRows,
    result.assigned.length, result.unassigned.length,
    result.skippedSMB, result.skippedNoName, result.segmentMismatches,
    result.partnerPipeline.length, user
  ]);
}

/**
 * Read a config value from the Config & Weights tab.
 */
function getConfigValue_(key) {
  var sheet = getTab_(TABS.CONFIG);
  var data = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === key) return String(data[i][1]);
  }
  return null;
}

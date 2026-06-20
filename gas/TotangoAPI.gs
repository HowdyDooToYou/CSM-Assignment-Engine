/**
 * TotangoAPI.gs — Paginated Totango fetch with 6-minute checkpoint/resume.
 *
 * GAS has a hard 6-minute execution limit. With ~1825 accounts at 1000/page,
 * we usually finish in 1 pass (2 pages). But if the dataset grows or the API
 * is slow, the checkpoint system saves progress and picks up on the next run.
 *
 * Flow:
 *   1. Check for checkpoint offset in ScriptProperties
 *   2. Fetch pages until done or 5-minute wall
 *   3. If interrupted → save checkpoint, schedule continuation trigger
 *   4. If complete → write to Totango Accounts tab, clear checkpoint
 */

var TOTANGO_EXECUTION_LIMIT_MS = 5 * 60 * 1000; // 5 min safety margin (limit is 6)
var TOTANGO_PAGE_SIZE = 1000;

/**
 * Main entry: fetch all Totango accounts, write to sheet.
 * Returns the parsed account array (or null if checkpoint saved for resume).
 */
function refreshTotangoData() {
  var startTime = new Date().getTime();
  log_('Totango refresh started');

  var token = getTotangoToken_();
  var checkpointKey = 'TOTANGO_CHECKPOINT_OFFSET';
  var bufferKey = 'TOTANGO_CHECKPOINT_BUFFER';

  // Check for resume checkpoint
  var resumeOffset = parseInt(getProperty_(checkpointKey) || '0', 10);
  var existingBuffer = [];
  if (resumeOffset > 0) {
    var bufRaw = getProperty_(bufferKey);
    if (bufRaw) {
      try { existingBuffer = JSON.parse(bufRaw); } catch (e) { existingBuffer = []; }
    }
    log_('Resuming from checkpoint offset=' + resumeOffset + ', buffered=' + existingBuffer.length);
  }

  var allHits = existingBuffer;
  var offset = resumeOffset;
  var interrupted = false;

  while (true) {
    // Check time remaining
    var elapsed = new Date().getTime() - startTime;
    if (elapsed > TOTANGO_EXECUTION_LIMIT_MS) {
      interrupted = true;
      log_('Approaching execution limit at offset=' + offset + ', saving checkpoint');
      break;
    }

    var query = {
      terms: TOTANGO_QUERY_TERMS,
      fields: TOTANGO_QUERY_FIELDS,
      offset: offset,
      count: TOTANGO_PAGE_SIZE,
      scope: 'all'
    };

    var payload = 'query=' + encodeURIComponent(JSON.stringify(query));
    var options = {
      method: 'post',
      contentType: 'application/x-www-form-urlencoded',
      headers: { 'app-token': token },
      payload: payload,
      muteHttpExceptions: true
    };

    var response;
    try {
      response = UrlFetchApp.fetch(TOTANGO_URL, options);
    } catch (e) {
      log_('ERROR: Totango API request failed: ' + e.message);
      if (allHits.length > 0) {
        interrupted = true; // save what we have
      }
      break;
    }

    var code = response.getResponseCode();
    if (code !== 200) {
      log_('ERROR: Totango API returned ' + code + ': ' + response.getContentText().substring(0, 500));
      break;
    }

    var json;
    try {
      json = JSON.parse(response.getContentText());
    } catch (e) {
      log_('ERROR: Failed to parse Totango response: ' + e.message);
      break;
    }

    var hits = (json.response && json.response.accounts && json.response.accounts.hits) || [];
    if (!hits.length) break;

    // Parse this page
    for (var i = 0; i < hits.length; i++) {
      allHits.push(parseTotangoHit_(hits[i]));
    }

    log_('Fetched page: offset=' + offset + ', page=' + hits.length + ', total=' + allHits.length);

    if (hits.length < TOTANGO_PAGE_SIZE) break; // last page
    offset += TOTANGO_PAGE_SIZE;
  }

  if (interrupted) {
    // Save checkpoint for resume
    // Note: ScriptProperties has a 9KB/value limit. If buffer exceeds ~8KB,
    // we write partial results to the sheet and only save the offset.
    setProperty_(checkpointKey, String(offset));

    // Buffer might be too large for ScriptProperties — write to sheet instead
    if (allHits.length > 50) {
      writeTotangoToSheet_(allHits, true); // partial=true
      setProperty_(bufferKey, '[]');
    } else {
      setProperty_(bufferKey, JSON.stringify(allHits));
    }

    // Schedule a continuation trigger in 1 minute
    ScriptApp.newTrigger('refreshTotangoData')
      .timeBased()
      .after(60 * 1000)
      .create();
    log_('Checkpoint saved. Continuation trigger set for 1 minute.');
    return null;
  }

  // Complete — write to sheet and clear checkpoint
  deleteProperty_(checkpointKey);
  deleteProperty_(bufferKey);
  writeTotangoToSheet_(allHits, false);
  updateTotangoSettings_(allHits.length);
  log_('Totango refresh complete: ' + allHits.length + ' accounts');
  return allHits;
}

/**
 * Parse a single Totango API hit into a flat object.
 */
function parseTotangoHit_(hit) {
  var fields = hit.selected_fields || [];

  var csmRaw       = extractField_(fields[0]);
  var segmentRaw   = extractField_(fields[1]);
  var renewalRaw   = extractField_(fields[2]);
  var riskRaw      = extractField_(fields[3]);
  var statusRaw    = extractField_(fields[4]);
  var arrRaw       = extractField_(fields[5]);
  var healthRaw    = extractField_(fields[6]);
  var regionRaw    = extractField_(fields[7]);
  var reachRaw     = extractField_(fields[8]);
  var sentimentRaw = extractField_(fields[9]);

  // Parse ARR
  var arr = null;
  if (arrRaw !== null) {
    var parsed = parseFloat(String(arrRaw).replace(/,/g, ''));
    if (!isNaN(parsed)) arr = parsed;
  }

  // Parse renewal date (Totango returns epoch ms for dates)
  var renewalDate = null;
  if (renewalRaw !== null) {
    if (typeof renewalRaw === 'number' && renewalRaw > 1000000000) {
      renewalDate = Utilities.formatDate(new Date(renewalRaw), 'America/New_York', 'yyyy-MM-dd');
    } else if (typeof renewalRaw === 'string') {
      renewalDate = renewalRaw.substring(0, 10);
    }
  }

  // Parse health to green/yellow/red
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
    accountName:    hit.display_name || 'Unknown',
    nameNormalized: normalizeName_(hit.display_name || ''),
    accountId:      hit.name || '',  // SFDC Account ID — Totango stores it in hit.name
    csm:            csmRaw,
    arr:            arr,
    renewalDate:    renewalDate,
    health:         health,
    risk:           riskRaw,
    segment:        segmentRaw,
    region:         regionRaw,
    reachIndex:     reachIndex,
    sentiment:      sentimentRaw
  };
}

/**
 * Extract a value from Totango's nested field format.
 */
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

/**
 * Write Totango accounts to the Totango Accounts tab.
 * If partial=true, appends to existing data (checkpoint scenario).
 */
function writeTotangoToSheet_(accounts, partial) {
  var sheet = getTab_(TABS.TOTANGO_RAW);
  var now = timestamp_();

  if (!partial) {
    clearTabData_(TABS.TOTANGO_RAW);
  }

  if (!accounts.length) return;

  var startRow = partial ? Math.max(sheet.getLastRow() + 1, 2) : 2;

  var rows = [];
  for (var i = 0; i < accounts.length; i++) {
    var a = accounts[i];
    rows.push([
      a.accountName, a.csm, a.arr, a.renewalDate, a.health,
      a.risk, a.segment, a.region, a.reachIndex, a.sentiment,
      a.nameNormalized, now, a.accountId || ''
    ]);
  }

  sheet.getRange(startRow, 1, rows.length, rows[0].length).setValues(rows);
  log_('Wrote ' + rows.length + ' accounts to ' + TABS.TOTANGO_RAW + (partial ? ' (partial)' : ''));
}

/**
 * Update the Totango API Settings tab after a successful sync.
 */
function updateTotangoSettings_(count) {
  var sheet = getTab_(TABS.TOTANGO_SETTINGS);
  var data = sheet.getDataRange().getValues();
  var now = timestamp_();

  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === 'last_full_sync') {
      sheet.getRange(i + 1, 2).setValue(now);
    }
    if (data[i][0] === 'last_sync_count') {
      sheet.getRange(i + 1, 2).setValue(String(count));
    }
    if (data[i][0] === 'checkpoint_offset') {
      sheet.getRange(i + 1, 2).setValue('');
    }
  }
}

/**
 * Build a lookup map from the Totango Accounts tab: normalizedName → row data.
 * Used by the enrichment step after CSV import.
 */
function buildTotangoLookup_() {
  var sheet = getTab_(TABS.TOTANGO_RAW);
  var data = sheet.getDataRange().getValues();
  var lookup = {};

  // headers: Account Name, CSM, ARR, Renewal Date, Health, Risk Status,
  //          Segment, Region, REACH Index, CSM Sentiment, Name Normalized, Fetched At, SF Account ID
  for (var i = 1; i < data.length; i++) {
    var norm = String(data[i][10] || '').trim(); // Name Normalized column
    if (norm) {
      lookup[norm] = {
        health:      data[i][4] || '',
        renewalDate: data[i][3] || '',
        risk:        data[i][5] || '',
        reachIndex:  data[i][8],
        sentiment:   data[i][9] || '',
        totangoArr:  data[i][2],
        accountId:   data[i][12] || ''  // SFDC Account ID (col 13)
      };
    }
  }
  return lookup;
}

/**
 * Clean up any one-time continuation triggers we created.
 */
function cleanupContinuationTriggers_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'refreshTotangoData' &&
        triggers[i].getTriggerSource() === ScriptApp.TriggerSource.CLOCK) {
      // Only delete one-time triggers (not the daily cron)
      try {
        var evType = triggers[i].getEventType();
        // One-time triggers created by .after() — we can't easily distinguish,
        // so we check if there's a checkpoint. If no checkpoint, this is leftover.
        if (!getProperty_('TOTANGO_CHECKPOINT_OFFSET')) {
          ScriptApp.deleteTrigger(triggers[i]);
        }
      } catch (e) {
        // Ignore
      }
    }
  }
}

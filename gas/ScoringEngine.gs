/**
 * ScoringEngine.gs — 4-dimension scorer for CSM assignment recommendations.
 *
 * Dimensions (weights from Config tab):
 *   Volume  (35%) — how close to account cap (65)
 *   ARR     (25%) — how close to ARR cap ($6M)
 *   Renewal (25%) — quarterly renewal distribution balance
 *   Risk    (15%) — proportion of at-risk accounts in book
 *
 * Higher composite = more capacity = better candidate for new accounts.
 * New hires get a flat volume boost (score=85) to accelerate ramp.
 */

/**
 * Score all CSMs using current portfolio data. Writes scores to
 * CSM Portfolios tab and Scoring Debug tab.
 */
function scoreAllCSMs_() {
  var sheet = getTab_(TABS.PORTFOLIOS);
  var data = sheet.getDataRange().getValues();
  if (data.length < 2) {
    log_('No CSM data to score');
    return;
  }

  // Read weights from Config tab (fall back to defaults)
  var wVol     = parseFloat(getConfigValue_('weight_volume') || WEIGHTS.volume);
  var wArr     = parseFloat(getConfigValue_('weight_arr') || WEIGHTS.arr);
  var wRenewal = parseFloat(getConfigValue_('weight_renewal') || WEIGHTS.renewal);
  var wRisk    = parseFloat(getConfigValue_('weight_risk') || WEIGHTS.risk);
  var maxAccts = parseInt(getConfigValue_('max_accounts') || WEIGHTS.max_accounts, 10);
  var maxArr   = parseFloat(getConfigValue_('max_arr') || WEIGHTS.max_arr);
  var rPerQ    = parseInt(getConfigValue_('renewals_per_quarter') || WEIGHTS.renewals_per_quarter, 10);

  var debugRows = [];

  // Headers: 0=CSM, ..., 5=NewHire, 6=Count, 7=ARR, 8=AtRisk, 9=AtRisk%,
  //          10-13=Health, 14=AvgREACH, 15-18=RenewalQs,
  //          19=ScoreVol, 20=ScoreARR, 21=ScoreRenewal, 22=ScoreRisk, 23=Composite, 24=Updated
  for (var i = 1; i < data.length; i++) {
    var csmName  = data[i][0];
    var newHire  = String(data[i][5]).toUpperCase() === 'YES';
    var count    = parseInt(data[i][6], 10) || 0;
    var totalArr = parseFloat(data[i][7]) || 0;
    var atRisk   = parseInt(data[i][8], 10) || 0;

    // Renewal quarters (columns 15-18)
    var renewalThisQ = parseInt(data[i][15], 10) || 0;
    var renewalNextQ = parseInt(data[i][16], 10) || 0;

    // ── Score Volume ──────────────────────────────────────────────────
    var sVol = scoreVolume_(count, maxAccts, newHire);

    // ── Score ARR ─────────────────────────────────────────────────────
    var sArr = scoreARR_(totalArr, maxArr);

    // ── Score Renewal Balance ─────────────────────────────────────────
    var sRen = scoreRenewal_(renewalThisQ, renewalNextQ, rPerQ);

    // ── Score Risk ────────────────────────────────────────────────────
    var sRisk = scoreRisk_(atRisk, count);

    // ── Composite ─────────────────────────────────────────────────────
    var composite = Math.round(
      (sVol * wVol + sArr * wArr + sRen * wRenewal + sRisk * wRisk) * 100
    ) / 100;

    // Write scores to the portfolio row
    sheet.getRange(i + 1, 20).setValue(sVol);
    sheet.getRange(i + 1, 21).setValue(sArr);
    sheet.getRange(i + 1, 22).setValue(sRen);
    sheet.getRange(i + 1, 23).setValue(sRisk);
    sheet.getRange(i + 1, 24).setValue(composite);
    sheet.getRange(i + 1, 25).setValue(timestamp_());

    debugRows.push([
      '', // placeholder for account name — filled per-account in rankCSMsForAccount_
      csmName, sVol, sArr, sRen, sRisk, composite,
      count, totalArr, renewalThisQ,
      count > 0 ? Math.round(atRisk / count * 100) + '%' : '0%',
      newHire ? 'YES' : '', timestamp_()
    ]);
  }

  // Write debug data
  var debugSheet = clearTabData_(TABS.SCORING_DEBUG);
  if (debugRows.length) {
    debugSheet.getRange(2, 1, debugRows.length, debugRows[0].length).setValues(debugRows);
  }

  log_('Scored ' + (data.length - 1) + ' CSMs');
}

// ── Dimension scorers ───────────────────────────────────────────────────────

/**
 * Volume score: how much room does this CSM have?
 * New hires get a flat 85 to accelerate ramp.
 */
function scoreVolume_(count, maxAccts, newHire) {
  if (newHire) return 85;
  var u = count / maxAccts;
  if (u >= 1.0)  return 0;
  if (u >= 0.90) return 10;
  if (u >= 0.75) return 40;
  if (u >= 0.50) return 70;
  return 100;
}

/**
 * ARR score: how close to ARR ceiling?
 * Linear scale — 100 at $0, 0 at $maxArr.
 */
function scoreARR_(totalArr, maxArr) {
  if (totalArr >= maxArr) return 0;
  return Math.round((1 - totalArr / maxArr) * 100);
}

/**
 * Renewal balance score: are renewals overconcentrated this quarter?
 * Checks current + next quarter vs target per quarter.
 */
function scoreRenewal_(thisQ, nextQ, target) {
  // Average of current and next quarter deviation
  var avg = (thisQ + nextQ) / 2;
  if (avg <= target * 0.5) return 100;  // way under target = lots of room
  if (avg <= target * 0.75) return 80;
  if (avg <= target) return 60;
  if (avg <= target * 1.25) return 40;
  if (avg <= target * 1.5) return 20;
  return 0; // severely overloaded
}

/**
 * Risk score: what % of book is at risk?
 * Lower risk % = higher score = more stable book = can absorb new accounts.
 */
function scoreRisk_(atRisk, total) {
  if (total === 0) return 80;
  var pct = atRisk / total;
  if (pct >= 0.30) return 10;
  if (pct >= 0.20) return 30;
  if (pct >= 0.10) return 60;
  if (pct >= 0.05) return 80;
  return 100;
}

// ── Ranking ─────────────────────────────────────────────────────────────────

/**
 * Rank all CSMs for a given unassigned account.
 * Returns array of { csm, composite, sVol, sArr, sRen, sRisk } sorted desc.
 *
 * @param {Object} account — account from unassigned pool
 * @param {string} filterView — 'Mid-Market', 'Enterprise Alert', 'Manager C', 'Manager A', 'Manager B', or 'all'
 */
function rankCSMsForAccount_(account, filterView) {
  var sheet = getTab_(TABS.PORTFOLIOS);
  var data = sheet.getDataRange().getValues();
  var results = [];

  for (var i = 1; i < data.length; i++) {
    var csmName = data[i][0];
    var manager = data[i][4];

    // Filter by view
    if (filterView && filterView !== 'all' && filterView !== 'Mid-Market') {
      // Mid-Market = all 12 pilot CSMs (both managers), no filter needed
      if (filterView === 'Manager A' && manager !== 'Manager A') continue;
      if (filterView === 'Manager B' && manager !== 'Manager B') continue;
      if (filterView === 'Enterprise Alert') continue; // no CSMs to rank — alert only
      // Manager C's team isn't in the roster currently — skip filter
    }

    results.push({
      csm:       csmName,
      composite: parseFloat(data[i][23]) || 0,
      sVol:      parseFloat(data[i][19]) || 0,
      sArr:      parseFloat(data[i][20]) || 0,
      sRen:      parseFloat(data[i][21]) || 0,
      sRisk:     parseFloat(data[i][22]) || 0,
      count:     parseInt(data[i][6], 10) || 0,
      arr:       parseFloat(data[i][7]) || 0,
      newHire:   String(data[i][5]).toUpperCase() === 'YES'
    });
  }

  // Sort by composite descending
  results.sort(function(a, b) { return b.composite - a.composite; });
  return results;
}

/**
 * Simulate what scores would look like if account were assigned to a CSM.
 * Returns the new composite score. Useful for "projected impact" in UI.
 */
function simulateAssignment_(csmName, accountArr) {
  var sheet = getTab_(TABS.PORTFOLIOS);
  var data = sheet.getDataRange().getValues();

  for (var i = 1; i < data.length; i++) {
    if (data[i][0] !== csmName) continue;

    var newHire  = String(data[i][5]).toUpperCase() === 'YES';
    var count    = (parseInt(data[i][6], 10) || 0) + 1;
    var totalArr = (parseFloat(data[i][7]) || 0) + (accountArr || 0);
    var atRisk   = parseInt(data[i][8], 10) || 0;
    var thisQ    = parseInt(data[i][15], 10) || 0;
    var nextQ    = parseInt(data[i][16], 10) || 0;

    var maxAccts = parseInt(getConfigValue_('max_accounts') || WEIGHTS.max_accounts, 10);
    var maxArr   = parseFloat(getConfigValue_('max_arr') || WEIGHTS.max_arr);
    var rPerQ    = parseInt(getConfigValue_('renewals_per_quarter') || WEIGHTS.renewals_per_quarter, 10);
    var wVol     = parseFloat(getConfigValue_('weight_volume') || WEIGHTS.volume);
    var wArr     = parseFloat(getConfigValue_('weight_arr') || WEIGHTS.arr);
    var wRenewal = parseFloat(getConfigValue_('weight_renewal') || WEIGHTS.renewal);
    var wRisk    = parseFloat(getConfigValue_('weight_risk') || WEIGHTS.risk);

    var sVol  = scoreVolume_(count, maxAccts, newHire);
    var sArr  = scoreARR_(totalArr, maxArr);
    var sRen  = scoreRenewal_(thisQ, nextQ, rPerQ);
    var sRisk = scoreRisk_(atRisk, count);

    return Math.round((sVol * wVol + sArr * wArr + sRen * wRenewal + sRisk * wRisk) * 100) / 100;
  }

  return null;
}

/**
 * BookBuilder.gs — Build starter portfolios for new CSM hires.
 *
 * Reads the BoB Assessment data from a pasted tab (like CSVImport does),
 * applies moveability constraints, scores moveable accounts, and distributes
 * them across new hires using greedy ARR balancing.
 *
 * Outputs 3 new tabs (one per hire) with the exact 29-column BoB Assessment
 * header format so John can drop rows directly into Srishti's sheet.
 *
 * Constraints (match portfolio_builder.py):
 *   1. ARR >= $40K (below = Scaled, out of scope)
 *   2. Renewal > 12 months out (protect renewals)
 *   3. CSM transitions <= 3 (avoid churn)
 *   4. CSM Review != "do not move" (respect flags)
 *   5. Totango health != red (protect escalated accounts)
 *
 * Usage: Paste BoB Assessment data into a tab, then
 *   Assignment Engine → Book Builder → Build New Hire Books
 */

// ── Constants ──────────────────────────────────────────────────────────────

var BOOK_ARR_FLOOR    = 40000;   // Below this = Scaled, out of scope
var BOOK_ARR_CEILING  = 104999;  // Above this = Enterprise+, stays with tenured rep
var BOOK_RENEWAL_HORIZON_MONTHS = 12;
var BOOK_MAX_TRANSITIONS = 1;
var BOOK_MAX_PCT_GIVE = 0.35;    // No rep gives up more than 35% of their Major+ ARR
var BOOK_BLOCK_HEALTH = ['red'];
var BOOK_BLOCK_REVIEW = ['do not move to new csm', 'do not move'];

// Installation stages that indicate the account is still in onboarding.
// These accounts need a tenured rep — too critical to hand to a new hire.
var BOOK_BLOCK_INSTALL_STAGES = ['learn & onboard', 'learn and onboard'];

// Parent accounts where ALL children (and the parent itself) must stay with their current CSM.
// Matched against "Ultimate Parent: Account Name" column (case-insensitive, contains match).
var BOOK_BLOCK_PARENTS = ['example-blocked-parent'];

var BOOK_DEFAULT_PER_HIRE = 55;

// Departed CSM → specific new hire routing.
// Miranda's moveable accounts go exclusively to Katie (Srishti's directive).
// Any departed CSM NOT listed here has their accounts balanced across all new hires.
var BOOK_DEPARTED_ROUTING = {
  'Sample User': 'Skyler Romero'
};

// CSMs who were explicitly asked to review accounts — blank review = do not move
var BOOK_REVIEW_REQUIRED_CSMS = ['Jordan Ellis', 'Quinn Hartley'];

// Departed CSMs: all eligible accounts are freely available — no 35% ARR cap, no review block
var BOOK_DEPARTED_CSMS = ['Sample User', 'John Patrick Kipe'];

var BOOK_EXISTING_CSMS = [
  'Alex Rivera', 'Jordan Ellis', 'Morgan Blake', 'Taylor Nguyen',
  'Casey Patel', 'Dana Okafor', 'Quinn Hartley',
  'Reese Nakamura', 'Jamie Cortez', 'Drew Sandoval',
  'Sample User', 'John Patrick Kipe'
];

// Pull weights: higher = contributes more accounts to new hires (smaller post-rebalance book)
// Ben (Sr. CSM, responsibilities beyond book) and Guy (Enterprise-heavy logos) get 1.5x
// Departed holders (Miranda, John) get 2.0x — prioritize clearing orphaned accounts first
var BOOK_PULL_WEIGHTS = {
  'Alex Rivera':           1.5,
  'Drew Sandoval':        1.5,
  'Jordan Ellis':     1.0,
  'Morgan Blake':        1.0,
  'Taylor Nguyen':        1.0,
  'Casey Patel':   1.0,
  'Dana Okafor':      1.0,
  'Quinn Hartley':       1.0,
  'Reese Nakamura':    1.0,
  'Jamie Cortez':      1.0,
  'Sample User':    2.0,
  'John Patrick Kipe':  2.0
};

var BOOK_NEW_HIRES = [
  { name: 'Riley Chen',          wave: 1 },
  { name: 'Skyler Romero',  wave: 1 },
  { name: 'Avery Kim',  wave: 2 }
];

// ── BoB Assessment headers (exact 29 columns) ─────────────────────────────

var BOB_HEADERS = [
  'Account SF Record ID',
  'Account Name',
  'Current ARR (converted)',
  'CSM Segment',
  'Next Up For Renewal Date\n(from Tableau to account for customers with multiple contracts)',
  'Next Up for Renewal Quarter',
  'Last CSM Transition Date',
  '# of CSM Transitions',
  'Customer Success Manager: Full Name',
  'Industry',
  'Account Owner: Full Name',
  'Region',
  'Sub Region',
  'Most Recent Onboarding Closing Date',
  'CSM Review Column',
  'New CSM',
  'First Onboarding Closing Date',
  'Installation Stage',
  'Customer Segment',
  'Shipping State/Province',
  'Customer Type',
  'Account Owner: Selling Segment',
  'Executive Sponsor: Full Name',
  'Commercial Segment',
  'Use Case Category',
  'Ultimate Parent: Account Name',
  'ZI Employee Count',
  'Employees',
  'Shipping Country'
];

// Simplified header names for column matching (crush-normalized)
var BOB_COL_MAP_KEYS = {
  sf_id:         ['Account SF Record ID', 'SF Record ID', 'Account ID', 'Record ID', 'Salesforce ID'],
  name:          ['Account Name'],
  arr:           ['Current ARR (converted)', 'Current ARR', 'ARR'],
  segment:       ['CSM Segment'],
  renewal:       ['Next Up For Renewal Date'],
  renewal_q:     ['Next Up for Renewal Quarter', 'Renewal Quarter'],
  last_trans:    ['Last CSM Transition Date'],
  transitions:   ['# of CSM Transitions', 'CSM Transitions'],
  csm:           ['Customer Success Manager: Full Name', 'Customer Success Manager', 'CSM'],
  industry:      ['Industry'],
  owner:         ['Account Owner: Full Name', 'Account Owner'],
  region:        ['Region'],
  sub_region:    ['Sub Region'],
  onboard_recent:['Most Recent Onboarding Closing Date'],
  review:        ['CSM Review Column', 'CSM Review'],
  new_csm:       ['New CSM'],
  onboard_first: ['First Onboarding Closing Date'],
  install_stage: ['Installation Stage'],
  cust_segment:  ['Customer Segment'],
  state:         ['Shipping State/Province'],
  cust_type:     ['Customer Type'],
  selling_seg:   ['Account Owner: Selling Segment'],
  exec_sponsor:  ['Executive Sponsor: Full Name'],
  comm_segment:  ['Commercial Segment'],
  use_case:      ['Use Case Category'],
  parent:        ['Ultimate Parent: Account Name'],
  zi_employees:  ['ZI Employee Count'],
  employees:     ['Employees'],
  country:       ['Shipping Country']
};


// ── Entry point (menu handler) ─────────────────────────────────────────────

/**
 * Main menu handler: reads BoB data from a source tab, runs constraint engine,
 * distributes accounts, writes 3 new hire tabs + summary.
 */
function menuBuildBooks() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // Ask for source tab
  var sourceResp = ui.prompt(
    'Build New Hire Books',
    'Enter the tab name containing the BoB Assessment data (pasted from Srishti\'s sheet):\n\n' +
    'Note: The tab should have the standard BoB Assessment headers\n' +
    '(Account SF Record ID, Account Name, Current ARR, etc.)',
    ui.ButtonSet.OK_CANCEL
  );
  if (sourceResp.getSelectedButton() !== ui.Button.OK) return;
  var sourceName = sourceResp.getResponseText().trim();
  if (!sourceName) {
    ui.alert('No tab name provided.');
    return;
  }

  var sourceSheet = ss.getSheetByName(sourceName);
  if (!sourceSheet) {
    ui.alert('Tab "' + sourceName + '" not found.');
    return;
  }

  // Ask for accounts per new hire
  var targetResp = ui.prompt(
    'Accounts per New Hire',
    'How many accounts should each new hire receive?\n\n' +
    'Default: ' + BOOK_DEFAULT_PER_HIRE + '\n' +
    '(Total needed = this × 3 new hires)\n\n' +
    'The engine will pull proportionally from all 10 existing CSMs,\n' +
    'respecting constraints. CSMs with more moveable accounts contribute more.',
    ui.ButtonSet.OK_CANCEL
  );
  if (targetResp.getSelectedButton() !== ui.Button.OK) return;
  var targetStr = targetResp.getResponseText().trim();
  var perHire = parseInt(targetStr, 10);
  if (isNaN(perHire) || perHire < 1) perHire = BOOK_DEFAULT_PER_HIRE;
  var totalNeeded = perHire * BOOK_NEW_HIRES.length;

  // Confirm
  var confirm = ui.alert(
    'Build New Hire Books',
    'Source tab: "' + sourceName + '"\n' +
    'Accounts per new hire: ' + perHire + ' (' + totalNeeded + ' total)\n' +
    'New hires: Riley Chen, Skyler Romero, Avery Kim\n\n' +
    'Constraints (hard filters — accounts that fail these stay put):\n' +
    '  • ARR >= $40,000\n' +
    '  • Renewal > 12 months out\n' +
    '  • CSM transitions <= 1\n' +
    '  • No "do not move" flags\n' +
    '  • No red Totango health\n\n' +
    'Scoring (soft rank — best candidates move first):\n' +
    '  • Distant renewals preferred\n' +
    '  • Fewer prior transitions preferred\n' +
    '  • "Good to move" flag = big boost\n\n' +
    'This will create/overwrite 3 New Hire tabs + a Book Builder Summary tab.\n\n' +
    'Proceed?',
    ui.ButtonSet.YES_NO
  );
  if (confirm !== ui.Button.YES) return;

  ss.toast('Building new hire books...', 'Book Builder', -1);
  log_('Book Builder: starting with source="' + sourceName + '", perHire=' + perHire);

  try {
    var result = runBookBuilder_(sourceSheet, perHire);
    writeBookTabs_(result);
    writeBookSummary_(result);

    ss.toast(
      'Done! ' + result.totalMoved + ' accounts across 3 new hires.',
      'Book Builder', 10
    );
    log_('Book Builder complete: ' + result.totalMoved + ' accounts distributed');

    // Show summary dialog
    showBookSummaryDialog_(result);
  } catch (e) {
    log_('Book Builder ERROR: ' + e.message);
    ui.alert('Book Builder Error:\n\n' + e.message);
  }
}


// ── Core engine ────────────────────────────────────────────────────────────

/**
 * Run the full book-building pipeline.
 * @param {Sheet} sourceSheet — tab with BoB Assessment data
 * @param {number} perHire — target accounts per new hire
 * @returns {Object} result with books, stats, blocked accounts
 */
function runBookBuilder_(sourceSheet, perHire) {
  var totalNeeded = perHire * BOOK_NEW_HIRES.length;
  var data = sourceSheet.getDataRange().getValues();

  // Find header row (may have instruction rows above)
  var headerRow = -1;
  for (var r = 0; r < Math.min(data.length, 10); r++) {
    for (var c = 0; c < data[r].length; c++) {
      if (String(data[r][c]).indexOf('Account Name') >= 0) {
        headerRow = r;
        break;
      }
    }
    if (headerRow >= 0) break;
  }
  if (headerRow < 0) {
    throw new Error('Could not find header row with "Account Name" in the source tab.');
  }

  // Build column map using crush normalization (same as CSVImport)
  var headers = data[headerRow];
  var colMap = buildBobColMap_(headers);

  // Verify required columns
  var required = ['name', 'arr', 'csm', 'transitions'];
  var missing = [];
  for (var q = 0; q < required.length; q++) {
    if (colMap[required[q]] === undefined) missing.push(required[q]);
  }
  if (missing.length) {
    throw new Error('Missing required columns: ' + missing.join(', '));
  }

  // Parse accounts
  var accounts = [];
  for (var i = headerRow + 1; i < data.length; i++) {
    var row = data[i];
    var name = getBobCol_(row, colMap, 'name');
    if (!name) continue;

    var acct = {
      _row: row,          // keep full row for output
      _colMap: colMap,    // keep col map for output
      name: name,
      csm: getBobCol_(row, colMap, 'csm'),
      arrRaw: getBobCol_(row, colMap, 'arr'),
      arrNum: parseBobARR_(getBobCol_(row, colMap, 'arr')),
      segment: deriveSegment_(parseBobARR_(getBobCol_(row, colMap, 'arr'))),
      renewal: getBobCol_(row, colMap, 'renewal'),
      renewalQ: getBobCol_(row, colMap, 'renewal_q'),
      transitions: parseInt(getBobCol_(row, colMap, 'transitions') || '0', 10) || 0,
      review: getBobCol_(row, colMap, 'review'),
      installStage: getBobCol_(row, colMap, 'install_stage'),
      industry: getBobCol_(row, colMap, 'industry'),
      owner: getBobCol_(row, colMap, 'owner'),
      region: getBobCol_(row, colMap, 'region'),
      subRegion: getBobCol_(row, colMap, 'sub_region'),
      parent: getBobCol_(row, colMap, 'parent'),
      country: getBobCol_(row, colMap, 'country')
    };

    // Parse dates
    acct.renewalDate  = parseBobDate_(acct.renewal);
    acct.onboardDate  = parseBobDate_(getBobCol_(row, colMap, 'onboard_recent'));

    accounts.push(acct);
  }

  log_('Book Builder: parsed ' + accounts.length + ' accounts from source');

  // Load Totango health lookup
  var totangoLookup = buildTotangoLookup_();

  // Partition by existing CSM
  var csmAccounts = {};
  for (var e = 0; e < BOOK_EXISTING_CSMS.length; e++) {
    csmAccounts[BOOK_EXISTING_CSMS[e]] = [];
  }
  for (var j = 0; j < accounts.length; j++) {
    var csmName = accounts[j].csm;
    if (csmAccounts[csmName] !== undefined) {
      csmAccounts[csmName].push(accounts[j]);
    }
  }

  // Evaluate moveability and build pool
  var cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() + Math.round(BOOK_RENEWAL_HORIZON_MONTHS * 30.44));

  var moveablePool = [];
  var blockedAccounts = [];
  var csmStats = {};

  for (var k = 0; k < BOOK_EXISTING_CSMS.length; k++) {
    var csm = BOOK_EXISTING_CSMS[k];
    var accts = csmAccounts[csm] || [];

    // Filter to Major+ band
    var majorPlus = [];
    for (var m = 0; m < accts.length; m++) {
      if (accts[m].arrNum >= BOOK_ARR_FLOOR) majorPlus.push(accts[m]);
    }

    var moveable = [];
    var staying = [];
    var blockReasons = {};

    for (var n = 0; n < majorPlus.length; n++) {
      var evalResult = evaluateMoveability_(majorPlus[n], cutoffDate, totangoLookup);
      if (evalResult.canMove) {
        moveable.push(majorPlus[n]);
      } else {
        staying.push(majorPlus[n]);
        for (var br = 0; br < evalResult.reasons.length; br++) {
          var reason = evalResult.reasons[br];
          blockReasons[reason] = (blockReasons[reason] || 0) + 1;
        }
        majorPlus[n]._blockReasons = evalResult.reasons;
        majorPlus[n]._sourceCSM = csm;
        blockedAccounts.push(majorPlus[n]);
      }
    }

    // Score all moveable accounts (pull selection happens after we know total pool)
    for (var p = 0; p < moveable.length; p++) {
      moveable[p]._moveScore = scoreMoveability_(moveable[p], cutoffDate);
      moveable[p]._sourceCSM = csm;
    }

    // Sort by move score descending
    moveable.sort(function(a, b) { return (b._moveScore || 0) - (a._moveScore || 0); });

    var totalMajorArr = 0;
    for (var ta = 0; ta < majorPlus.length; ta++) totalMajorArr += majorPlus[ta].arrNum;

    csmStats[csm] = {
      totalPre: accts.length,
      majorPlus: majorPlus.length,
      moveable: moveable.length,
      moveableList: moveable,       // keep for proportional pull
      staying: staying.length,
      giving: 0,                    // will be set after proportional pull
      givingArr: 0,
      postCount: majorPlus.length,  // will be adjusted
      postArr: totalMajorArr,       // will be adjusted
      totalMajorArr: totalMajorArr,
      blockReasons: blockReasons
    };
  }

  // ── Weighted proportional pull from each CSM ──────────────────────────
  // Calculate weighted moveable: moveable × pull weight
  // Higher weight = CSM contributes more (ends up with smaller book)
  var totalMoveable = 0;
  var totalWeightedMoveable = 0;
  for (var tm = 0; tm < BOOK_EXISTING_CSMS.length; tm++) {
    var tmCSM = BOOK_EXISTING_CSMS[tm];
    var tmMoveable = csmStats[tmCSM].moveable || 0;
    var tmWeight = BOOK_PULL_WEIGHTS[tmCSM] || 1.0;
    totalMoveable += tmMoveable;
    totalWeightedMoveable += (tmMoveable * tmWeight);
  }

  // Cap totalNeeded at available
  var actualNeeded = Math.min(totalNeeded, totalMoveable);
  log_('Book Builder: ' + totalMoveable + ' moveable accounts available, need ' + totalNeeded + ', pulling ' + actualNeeded);

  // Pull proportionally: weighted share per CSM
  // CSMs with weight > 1.0 get a larger share of the pull
  var pullCounts = {};
  var pullSoFar = 0;
  for (var pc = 0; pc < BOOK_EXISTING_CSMS.length; pc++) {
    var pcCSM = BOOK_EXISTING_CSMS[pc];
    var pcMoveable = csmStats[pcCSM].moveable;
    var pcWeight = BOOK_PULL_WEIGHTS[pcCSM] || 1.0;
    if (totalWeightedMoveable === 0) {
      pullCounts[pcCSM] = 0;
      continue;
    }
    // Weighted fair share
    var fairShare = ((pcMoveable * pcWeight) / totalWeightedMoveable) * actualNeeded;
    // Round, but don't exceed their moveable count
    var pull = Math.min(Math.round(fairShare), pcMoveable);
    pullCounts[pcCSM] = pull;
    pullSoFar += pull;
  }

  // Adjust for rounding drift (add/remove 1 from CSMs with room, prefer weighted)
  var drift = actualNeeded - pullSoFar;
  if (drift !== 0) {
    // Sort by weighted moveable descending (bigger weighted pools absorb rounding)
    var sortedCSMs = BOOK_EXISTING_CSMS.slice().sort(function(a, b) {
      var wA = (csmStats[a].moveable || 0) * (BOOK_PULL_WEIGHTS[a] || 1.0);
      var wB = (csmStats[b].moveable || 0) * (BOOK_PULL_WEIGHTS[b] || 1.0);
      return wB - wA;
    });
    for (var dr = 0; dr < sortedCSMs.length && drift !== 0; dr++) {
      var drCSM = sortedCSMs[dr];
      if (drift > 0 && pullCounts[drCSM] < csmStats[drCSM].moveable) {
        pullCounts[drCSM]++;
        drift--;
      } else if (drift < 0 && pullCounts[drCSM] > 0) {
        pullCounts[drCSM]--;
        drift++;
      }
    }
  }

  // Now take the top-scored accounts from each CSM
  // Apply BOOK_MAX_PCT_GIVE cap: no rep gives up more than 35% of their Major+ ARR
  for (var tk = 0; tk < BOOK_EXISTING_CSMS.length; tk++) {
    var tkCSM = BOOK_EXISTING_CSMS[tk];
    var toPull = pullCounts[tkCSM] || 0;
    var moveableList = csmStats[tkCSM].moveableList || [];

    // Cap by ARR percentage: trim from bottom (lowest-scored) until under cap
    // Departed CSMs have no cap — all eligible accounts must be redistributed
    var isDeparted = BOOK_DEPARTED_CSMS.indexOf(tkCSM) >= 0;
    var capArr = isDeparted ? Infinity : csmStats[tkCSM].totalMajorArr * BOOK_MAX_PCT_GIVE;
    var tentative = moveableList.slice(0, toPull);
    var tentativeArr = 0;
    for (var ca = 0; ca < tentative.length; ca++) tentativeArr += tentative[ca].arrNum;
    while (tentativeArr > capArr && tentative.length > 0) {
      var removed = tentative.pop();
      tentativeArr -= removed.arrNum;
    }
    toPull = tentative.length;

    var pullList = moveableList.slice(0, toPull);

    for (var pl = 0; pl < pullList.length; pl++) {
      moveablePool.push(pullList[pl]);
    }

    var givingArr = 0;
    for (var ga = 0; ga < pullList.length; ga++) givingArr += pullList[ga].arrNum;

    csmStats[tkCSM].giving = pullList.length;
    csmStats[tkCSM].givingArr = givingArr;
    csmStats[tkCSM].postCount = csmStats[tkCSM].majorPlus - pullList.length;
    csmStats[tkCSM].postArr = csmStats[tkCSM].totalMajorArr - givingArr;
    // Clean up the list reference to save memory
    delete csmStats[tkCSM].moveableList;
  }

  log_('Book Builder: ' + moveablePool.length + ' accounts in moveable pool');

  // Distribute to new hires
  // Step 1: Route departed CSM accounts to their designated new hire (if configured)
  // Step 2: Balance remaining accounts across all new hires via greedy ARR

  var books = {};
  var bookArr = {};
  for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
    books[BOOK_NEW_HIRES[h].name] = [];
    bookArr[BOOK_NEW_HIRES[h].name] = 0;
  }

  var hireNames = [];
  for (var hn = 0; hn < BOOK_NEW_HIRES.length; hn++) {
    hireNames.push(BOOK_NEW_HIRES[hn].name);
  }

  // Step 1: Direct routing for departed CSM accounts (e.g., Miranda → Katie)
  var remainingPool = [];
  for (var dr = 0; dr < moveablePool.length; dr++) {
    var routedHire = BOOK_DEPARTED_ROUTING[moveablePool[dr]._sourceCSM];
    if (routedHire && books[routedHire] !== undefined) {
      books[routedHire].push(moveablePool[dr]);
      bookArr[routedHire] += moveablePool[dr].arrNum;
    } else {
      remainingPool.push(moveablePool[dr]);
    }
  }

  var routedCount = moveablePool.length - remainingPool.length;
  if (routedCount > 0) {
    log_('Book Builder: routed ' + routedCount + ' departed-CSM accounts to designated hires');
  }

  // Step 2: Greedy ARR-balanced distribution for remaining accounts
  remainingPool.sort(function(a, b) { return b.arrNum - a.arrNum; });

  // Only balance across hires that are NOT receiving routed books (they already have a full load)
  // Unless they have fewer accounts than others, in which case they can still receive
  for (var d = 0; d < remainingPool.length; d++) {
    // Find hire with lowest total ARR
    var minHire = hireNames[0];
    var minArr = bookArr[hireNames[0]];
    for (var mh = 1; mh < hireNames.length; mh++) {
      if (bookArr[hireNames[mh]] < minArr) {
        minArr = bookArr[hireNames[mh]];
        minHire = hireNames[mh];
      }
    }
    books[minHire].push(remainingPool[d]);
    bookArr[minHire] += remainingPool[d].arrNum;
  }

  var totalMoved = 0;
  for (var tm = 0; tm < hireNames.length; tm++) {
    totalMoved += books[hireNames[tm]].length;
  }

  return {
    books: books,
    bookArr: bookArr,
    csmStats: csmStats,
    blockedAccounts: blockedAccounts,
    totalMoved: totalMoved,
    perHire: perHire,
    totalNeeded: totalNeeded,
    totalMoveable: totalMoveable,
    moveablePoolSize: moveablePool.length,
    sourceAccounts: accounts.length,
    headerRow: headerRow,
    colMap: colMap
  };
}


// ── Constraint evaluation ──────────────────────────────────────────────────

/**
 * Evaluate if an account can be moved to a new CSM.
 * Returns { canMove: bool, reasons: string[] }
 */
function evaluateMoveability_(acct, cutoffDate, totangoLookup) {
  var reasons = [];

  // 0. Parent account block — all children of blocked parents stay put
  var parentName = (acct.parent || '').toLowerCase().trim();
  var acctNameLower = (acct.name || '').toLowerCase().trim();
  for (var bp = 0; bp < BOOK_BLOCK_PARENTS.length; bp++) {
    var blocked = BOOK_BLOCK_PARENTS[bp];
    if ((parentName && parentName.indexOf(blocked) >= 0) || acctNameLower.indexOf(blocked) >= 0) {
      return { canMove: false, reasons: ['parent_blocked_' + blocked] };
    }
  }

  // 0b. Onboarding block — accounts still in onboarding need tenured reps
  var installStage = (acct.installStage || '').toLowerCase().trim();
  for (var is_ = 0; is_ < BOOK_BLOCK_INSTALL_STAGES.length; is_++) {
    if (installStage === BOOK_BLOCK_INSTALL_STAGES[is_]) {
      return { canMove: false, reasons: ['in_onboarding'] };
    }
  }

  // 1. ARR band — must be Major ($40K–$105K); Enterprise+ stays with tenured reps
  if (acct.arrNum < BOOK_ARR_FLOOR) {
    return { canMove: false, reasons: ['arr_below_40000'] };
  }
  if (acct.arrNum > BOOK_ARR_CEILING) {
    return { canMove: false, reasons: ['arr_enterprise_plus'] };
  }

  // 2. Renewal within horizon
  if (acct.renewalDate && acct.renewalDate.getTime() <= cutoffDate.getTime()) {
    reasons.push('renewal_within_12mo');
  }

  // 3. Too many transitions
  if (acct.transitions > BOOK_MAX_TRANSITIONS) {
    reasons.push('transitions_' + acct.transitions);
  }

  // 4. CSM review check
  var review = (acct.review || '').toLowerCase().trim();
  var reviewRequired = BOOK_REVIEW_REQUIRED_CSMS.indexOf(acct.csm) >= 0;
  if (!review && reviewRequired) {
    // Brandy/Claudia were explicitly asked to review — blank = do not move
    reasons.push('no_csm_review');
  } else if (review) {
    for (var i = 0; i < BOOK_BLOCK_REVIEW.length; i++) {
      if (review.indexOf(BOOK_BLOCK_REVIEW[i]) >= 0) {
        reasons.push('csm_flagged_keep');
        break;
      }
    }
  }

  // 5. Health check from Totango
  if (totangoLookup) {
    var norm = normalizeName_(acct.name);
    var hit = totangoLookup[norm];
    if (hit) {
      var health = String(hit.health || '').toLowerCase();
      for (var b = 0; b < BOOK_BLOCK_HEALTH.length; b++) {
        if (health === BOOK_BLOCK_HEALTH[b]) {
          reasons.push('health_red');
          break;
        }
      }
    }
  }

  return {
    canMove: reasons.length === 0,
    reasons: reasons
  };
}


/**
 * Score how "good" an account is to move. Higher = better candidate.
 */
function scoreMoveability_(acct, cutoffDate) {
  var score = 0;

  // Distant renewal = higher priority (more ramp time for new CSM)
  if (acct.renewalDate) {
    var monthsOut = (acct.renewalDate.getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24 * 30.44);
    score += Math.min(monthsOut, 36) * 2;  // cap at 36 months
  } else {
    score += 24;  // unknown renewal = medium priority
  }

  // Fewer transitions = better candidate
  score += (4 - acct.transitions) * 5;

  // Review flag boost
  var review = (acct.review || '').toLowerCase();
  if (review.indexOf('good to move') >= 0) {
    score += 50;
  }

  // Onboarding recency: newer customers are better fits for new hire reps
  // (less entrenched history, more runway for the rep to grow with the account)
  if (acct.onboardDate) {
    var monthsSinceOnboard = (new Date().getTime() - acct.onboardDate.getTime()) / (1000 * 60 * 60 * 24 * 30.44);
    if (monthsSinceOnboard <= 12) {
      score += 40;   // onboarded within 1 year — maximum runway
    } else if (monthsSinceOnboard <= 24) {
      score += 20;   // within 2 years — still fairly fresh
    } else if (monthsSinceOnboard <= 36) {
      score += 8;    // within 3 years — modest preference
    }
    // older than 3 years = no boost (entrenched, needs senior touch)
  }

  return Math.round(score * 100) / 100;
}


// ── Output: Write book tabs ────────────────────────────────────────────────

/**
 * Write 3 new hire tabs with exact 29-column BoB Assessment format.
 * Column 15 (New CSM) = the new hire name.
 * Column 8 (CSM) = the previous CSM (source).
 */
function writeBookTabs_(result) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
    var hire = BOOK_NEW_HIRES[h];
    var tabName = TABS.BOOK_PREFIX + hire.name;
    var book = result.books[hire.name] || [];

    // Archive existing tab (rename with datestamp), then create fresh
    archiveTabIfExists_(ss, tabName);
    var sheet = ss.insertSheet(tabName);

    // Write BoB headers (exact 29 columns)
    // Clean header for display (replace newlines with spaces for the sheet)
    var displayHeaders = [];
    for (var dh = 0; dh < BOB_HEADERS.length; dh++) {
      displayHeaders.push(BOB_HEADERS[dh].replace(/\n/g, ' '));
    }
    sheet.getRange(1, 1, 1, displayHeaders.length).setValues([displayHeaders]).setFontWeight('bold');
    sheet.setFrozenRows(1);

    if (book.length === 0) continue;

    // Sort by ARR descending
    book.sort(function(a, b) { return b.arrNum - a.arrNum; });

    // Write rows: rebuild the full 29-column row from the original data
    var rows = [];
    for (var a = 0; a < book.length; a++) {
      var acct = book[a];
      var row = buildBobOutputRow_(acct, hire.name);
      rows.push(row);
    }

    sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows);

    // Set column widths for key columns
    sheet.setColumnWidth(1, 120);  // SF ID
    sheet.setColumnWidth(2, 250);  // Account Name
    sheet.setColumnWidth(3, 120);  // ARR
    sheet.setColumnWidth(4, 100);  // Segment
    sheet.setColumnWidth(5, 120);  // Renewal Date
    sheet.setColumnWidth(9, 180);  // CSM
    sheet.setColumnWidth(10, 140); // Industry
    sheet.setColumnWidth(15, 180); // CSM Review
    sheet.setColumnWidth(16, 180); // New CSM

    log_('Book Builder: wrote ' + book.length + ' accounts to "' + tabName + '"');
  }
}


/**
 * Build a 29-column output row matching BoB Assessment format.
 * Uses original row data where available, fills New CSM (col 15).
 */
function buildBobOutputRow_(acct, newHireName) {
  var colMap = acct._colMap;
  var origRow = acct._row;

  // Map from BoB column key → original row value
  var keyOrder = [
    'sf_id', 'name', 'arr', 'segment', 'renewal', 'renewal_q',
    'last_trans', 'transitions', 'csm', 'industry', 'owner',
    'region', 'sub_region', 'onboard_recent', 'review', 'new_csm',
    'onboard_first', 'install_stage', 'cust_segment', 'state',
    'cust_type', 'selling_seg', 'exec_sponsor', 'comm_segment',
    'use_case', 'parent', 'zi_employees', 'employees', 'country'
  ];

  var row = [];
  for (var i = 0; i < keyOrder.length; i++) {
    var key = keyOrder[i];
    if (key === 'new_csm') {
      row.push(newHireName);
    } else {
      var idx = colMap[key];
      if (idx !== undefined && origRow[idx] !== null && origRow[idx] !== undefined) {
        row.push(origRow[idx]);
      } else {
        row.push('');
      }
    }
  }

  return row;
}


// ── Output: Summary tab ────────────────────────────────────────────────────

function writeBookSummary_(result) {
  var tabName = TABS.BOOK_SUMMARY;
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  archiveTabIfExists_(ss, tabName);
  var sheet = ss.insertSheet(tabName);

  var rows = [];

  // Header section
  rows.push(['Book Builder Summary', '', '', '', '', '', timestamp_()]);
  rows.push(['Per new hire:', result.perHire, '', 'Total moved:', result.totalMoved, '', 'Moveable pool: ' + result.totalMoveable]);
  rows.push(['']);

  // ── Section 1: Existing CSM impact ────────────────────────────────────────
  var COL_COUNT = 9;
  rows.push(['TENURED REP IMPACT', '', '', '', '', '', '', '', '']);
  rows.push(['CSM', 'Title', 'Tenure (mo)', 'Pre-Count', 'Pre-ARR', 'Gave (#)', 'Gave (ARR)', '% ARR Given', 'Block Reasons']);

  var now = new Date();
  for (var i = 0; i < BOOK_EXISTING_CSMS.length; i++) {
    var csm = BOOK_EXISTING_CSMS[i];
    var s = result.csmStats[csm];
    if (!s) continue;

    var isDepartedCSM = BOOK_DEPARTED_CSMS.indexOf(csm) >= 0;
    var roster = TEAM_ROSTER[csm] || {};
    var tenureMonths = isDepartedCSM ? 'DEPARTED' : '';
    if (!isDepartedCSM && roster.startDate) {
      var startD = new Date(roster.startDate);
      tenureMonths = Math.round((now.getTime() - startD.getTime()) / (1000 * 60 * 60 * 24 * 30.44));
    }

    var pctArr = s.totalMajorArr > 0 ? Math.round((s.givingArr / s.totalMajorArr) * 100) + '%' : '0%';

    var reasonStrs = [];
    var rKeys = Object.keys(s.blockReasons);
    for (var rk = 0; rk < rKeys.length; rk++) {
      reasonStrs.push(rKeys[rk] + ': ' + s.blockReasons[rKeys[rk]]);
    }

    rows.push([
      csm,
      roster.title || '',
      tenureMonths,
      s.majorPlus,
      Math.round(s.totalMajorArr),
      s.giving,
      Math.round(s.givingArr),
      pctArr,
      reasonStrs.join(', ')
    ]);
  }

  rows.push(['']);

  // ── Section 2: New hire book quality audit ─────────────────────────────────
  rows.push(['NEW HIRE BOOK QUALITY', '', '', '', '', '', '', '', '']);
  rows.push(['New Hire', 'Wave', 'Accts', 'Total ARR', 'Avg ARR', 'Major Accts', 'Avg Customer Age (mo)', 'Renewal Quarters', '']);

  for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
    var hire = BOOK_NEW_HIRES[h];
    var book = result.books[hire.name] || [];
    var totalArr = result.bookArr[hire.name] || 0;
    var avgArr = book.length > 0 ? Math.round(totalArr / book.length) : 0;

    var majorCount = 0;
    var onboardAges = [];
    var renewalQtrCounts = {};

    for (var b = 0; b < book.length; b++) {
      var acct = book[b];
      // All accounts should be Major given the ARR ceiling, but count to confirm
      if (acct.arrNum >= BOOK_ARR_FLOOR && acct.arrNum <= BOOK_ARR_CEILING) majorCount++;
      if (acct.onboardDate) {
        var ageMonths = (now.getTime() - acct.onboardDate.getTime()) / (1000 * 60 * 60 * 24 * 30.44);
        onboardAges.push(ageMonths);
      }
      if (acct.renewalQ) {
        renewalQtrCounts[acct.renewalQ] = (renewalQtrCounts[acct.renewalQ] || 0) + 1;
      }
    }

    var avgAge = '';
    if (onboardAges.length > 0) {
      var sum = 0;
      for (var oa = 0; oa < onboardAges.length; oa++) sum += onboardAges[oa];
      avgAge = Math.round(sum / onboardAges.length);
    }

    // Renewal quarter summary (sorted)
    var qKeys = Object.keys(renewalQtrCounts).sort();
    var qSummary = qKeys.map(function(q) { return q + ': ' + renewalQtrCounts[q]; }).join(', ');

    rows.push([
      hire.name, hire.wave, book.length,
      Math.round(totalArr), avgArr,
      majorCount, avgAge, qSummary, ''
    ]);
  }

  rows.push(['']);

  // ── Section 3: Source CSM breakdown per new hire ───────────────────────────
  rows.push(['SOURCE CSM BREAKDOWN', '', '', '', '', '', '', '', '']);
  rows.push(['New Hire', 'Source CSM', 'Accounts', 'ARR from CSM', '', '', '', '', '']);

  for (var nh = 0; nh < BOOK_NEW_HIRES.length; nh++) {
    var nhire = BOOK_NEW_HIRES[nh];
    var nhBook = result.books[nhire.name] || [];
    var srcMap = {};
    for (var nb = 0; nb < nhBook.length; nb++) {
      var src = nhBook[nb]._sourceCSM || 'Unknown';
      if (!srcMap[src]) srcMap[src] = { count: 0, arr: 0 };
      srcMap[src].count++;
      srcMap[src].arr += nhBook[nb].arrNum;
    }
    var srcKeys2 = Object.keys(srcMap).sort();
    for (var sk = 0; sk < srcKeys2.length; sk++) {
      rows.push([
        nhire.name, srcKeys2[sk],
        srcMap[srcKeys2[sk]].count,
        Math.round(srcMap[srcKeys2[sk]].arr),
        '', '', '', '', ''
      ]);
    }
  }

  // Pad all rows to COL_COUNT columns
  for (var pr = 0; pr < rows.length; pr++) {
    while (rows[pr].length < COL_COUNT) rows[pr].push('');
  }

  sheet.getRange(1, 1, rows.length, COL_COUNT).setValues(rows);

  // Format headers
  var boldRows = [1, 4, 5];
  var newHireQualityStart = 5 + BOOK_EXISTING_CSMS.length + 2;
  boldRows.push(newHireQualityStart, newHireQualityStart + 1);
  var srcBreakdownStart = newHireQualityStart + 1 + BOOK_NEW_HIRES.length + 2;
  boldRows.push(srcBreakdownStart, srcBreakdownStart + 1);

  for (var br = 0; br < boldRows.length; br++) {
    sheet.getRange(boldRows[br], 1, 1, COL_COUNT).setFontWeight('bold');
  }
  sheet.getRange(1, 1, 1, COL_COUNT).setFontSize(12);

  sheet.setColumnWidth(1, 210);  // CSM / New Hire name
  sheet.setColumnWidth(2, 160);  // Title / Wave
  sheet.setColumnWidth(3, 100);  // Tenure / Accts
  sheet.setColumnWidth(4, 110);  // Pre-Count / Total ARR
  sheet.setColumnWidth(5, 120);  // Pre-ARR / Avg ARR
  sheet.setColumnWidth(6, 90);   // Gave # / Strategic
  sheet.setColumnWidth(7, 110);  // Gave ARR / Enterprise
  sheet.setColumnWidth(8, 100);  // % ARR Given / Major
  sheet.setColumnWidth(9, 160);  // Block Reasons / Avg Customer Age

  log_('Book Builder: wrote summary to "' + tabName + '"');
}


// ── Output: CSM Assignment Queue tab ──────────────────────────────────────

/**
 * Write the "CSM Assignment Queue" tab — all accounts from departed CSMs
 * that were blocked from new hire books and need assignment to a tenured rep.
 *
 * Columns: Urgency | Block Reason | Source CSM | Assign To | + 29 BoB columns
 * Rows sorted by renewal date ascending (most urgent first, no-date at end).
 * Rows color-coded by urgency: CRITICAL=red, HIGH=orange, MEDIUM=yellow, LOW=green
 */
function writeTenuredCsmQueue_(result) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tabName = TABS.CSM_QUEUE;

  archiveTabIfExists_(ss, tabName);
  var sheet = ss.insertSheet(tabName);

  // ── Collect accounts from departed CSMs that were blocked from new hire books ──
  var queueAccts = [];
  for (var i = 0; i < result.blockedAccounts.length; i++) {
    var acct = result.blockedAccounts[i];
    if (BOOK_DEPARTED_CSMS.indexOf(acct._sourceCSM) >= 0) {
      queueAccts.push(acct);
    }
  }

  // Sort by renewal date ascending (soonest first), no-date at end
  queueAccts.sort(function(a, b) {
    var aDate = a.renewalDate ? a.renewalDate.getTime() : Infinity;
    var bDate = b.renewalDate ? b.renewalDate.getTime() : Infinity;
    return aDate - bDate;
  });

  // ── Headers: management columns first, then 29 BoB columns ──
  var mgmtHeaders = ['Urgency', 'Block Reason', 'Source CSM', 'Assign To'];
  var displayBobHeaders = [];
  for (var dh = 0; dh < BOB_HEADERS.length; dh++) {
    displayBobHeaders.push(BOB_HEADERS[dh].replace(/\n/g, ' '));
  }
  var allHeaders = mgmtHeaders.concat(displayBobHeaders);
  var totalCols = allHeaders.length;

  sheet.getRange(1, 1, 1, totalCols).setValues([allHeaders]).setFontWeight('bold');
  sheet.setFrozenRows(1);

  // ── Urgency thresholds ──
  var now = new Date();
  var MS_PER_DAY = 1000 * 60 * 60 * 24;

  function getUrgency(acct) {
    if (!acct.renewalDate) return 'NO DATE';
    var daysOut = Math.round((acct.renewalDate.getTime() - now.getTime()) / MS_PER_DAY);
    if (daysOut <= 91)  return 'CRITICAL';   // ≤3 months
    if (daysOut <= 182) return 'HIGH';        // ≤6 months
    if (daysOut <= 365) return 'MEDIUM';      // ≤12 months
    return 'LOW';
  }

  // Row background colors by urgency
  var URGENCY_COLORS = {
    'CRITICAL': '#fce8e6',   // light red
    'HIGH':     '#fef3cd',   // light orange/amber
    'MEDIUM':   '#fff9c4',   // light yellow
    'LOW':      '#e8f5e9',   // light green
    'NO DATE':  '#f3f3f3'    // light grey
  };

  if (queueAccts.length === 0) {
    sheet.getRange(2, 1).setValue('No blocked accounts from departed CSMs.');
    log_('CSM Queue: no accounts to write (no blocked departed-CSM accounts)');
    return;
  }

  // ── Build rows ──
  var rows = [];
  var urgencies = [];

  for (var r = 0; r < queueAccts.length; r++) {
    var a = queueAccts[r];
    var urgency = getUrgency(a);
    var blockStr = (a._blockReasons || []).join(', ');
    var bobRow = buildBobOutputRow_(a, '');   // Assign To is blank — manager fills it

    var fullRow = [urgency, blockStr, a._sourceCSM || '', ''].concat(bobRow);
    rows.push(fullRow);
    urgencies.push(urgency);
  }

  sheet.getRange(2, 1, rows.length, totalCols).setValues(rows);

  // ── Color rows by urgency ──
  for (var cr = 0; cr < rows.length; cr++) {
    var color = URGENCY_COLORS[urgencies[cr]] || '#ffffff';
    sheet.getRange(cr + 2, 1, 1, totalCols).setBackground(color);
  }

  // ── Column widths ──
  sheet.setColumnWidth(1, 90);   // Urgency
  sheet.setColumnWidth(2, 200);  // Block Reason
  sheet.setColumnWidth(3, 160);  // Source CSM
  sheet.setColumnWidth(4, 180);  // Assign To
  sheet.setColumnWidth(5, 120);  // SF ID
  sheet.setColumnWidth(6, 250);  // Account Name
  sheet.setColumnWidth(7, 110);  // ARR
  sheet.setColumnWidth(8, 100);  // Segment
  sheet.setColumnWidth(9, 120);  // Renewal Date
  sheet.setColumnWidth(13, 170); // CSM (source)

  log_('CSM Queue: wrote ' + rows.length + ' accounts needing tenured CSM assignment');
}


// ── Summary dialog ─────────────────────────────────────────────────────────

function showBookSummaryDialog_(result) {
  var lines = [];
  lines.push('BOOK BUILDER COMPLETE');
  lines.push('');
  lines.push('Target: ' + result.perHire + ' accounts per new hire (' + result.totalNeeded + ' total)');
  lines.push('Moveable pool: ' + result.totalMoveable + ' accounts passed constraints');
  lines.push('Total moved: ' + result.totalMoved + ' accounts');
  lines.push('');

  for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
    var hire = BOOK_NEW_HIRES[h];
    var book = result.books[hire.name] || [];
    var arr = result.bookArr[hire.name] || 0;
    lines.push(hire.name + ': ' + book.length + ' accounts, $' + formatNumber_(arr) + ' ARR');
  }

  lines.push('');
  lines.push('New tabs created:');
  for (var t = 0; t < BOOK_NEW_HIRES.length; t++) {
    lines.push('  • ' + TABS.BOOK_PREFIX + BOOK_NEW_HIRES[t].name);
  }
  lines.push('  • ' + TABS.BOOK_SUMMARY);
  lines.push('  • ' + TABS.CSM_QUEUE + ' (Miranda/John accounts needing tenured CSM)');
  lines.push('');
  lines.push('Fill the "Assign To" column in the CSM Queue tab, then upload to SFDC.');

  SpreadsheetApp.getUi().alert(lines.join('\n'));
}


// ── Export menu handler ────────────────────────────────────────────────────

/**
 * Export a new hire book tab to a downloadable CSV.
 * Uses the BoB Assessment headers so it can be pasted directly.
 */
function menuExportBook() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var active = ss.getActiveSheet();
  var sheetName = active.getName();

  // Check if this is a book tab
  var isBookTab = false;
  for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
    if (sheetName === TABS.BOOK_PREFIX + BOOK_NEW_HIRES[h].name) {
      isBookTab = true;
      break;
    }
  }

  if (!isBookTab) {
    ui.alert(
      'Export Book',
      'Please navigate to a New Hire book tab first:\n\n' +
      BOOK_NEW_HIRES.map(function(nh) { return '  • ' + TABS.BOOK_PREFIX + nh.name; }).join('\n') +
      '\n\nThen run this again.',
      ui.ButtonSet.OK
    );
    return;
  }

  // The tab already has BoB-format data — user can right-click → Download as CSV
  // Or we can create a cleaner export via HtmlService
  var data = active.getDataRange().getValues();
  if (data.length < 2) {
    ui.alert('No data in this tab to export.');
    return;
  }

  ui.alert(
    'Export Book: ' + sheetName,
    'This tab has ' + (data.length - 1) + ' accounts in BoB Assessment format.\n\n' +
    'To export:\n' +
    '1. File → Download → Comma Separated Values (.csv)\n' +
    '   (or right-click the tab name → Download as CSV)\n\n' +
    '2. Open Srishti\'s BoB Assessment sheet\n' +
    '3. Paste rows into the appropriate New Hire tab\n\n' +
    'Columns match exactly — no reformatting needed.',
    ui.ButtonSet.OK
  );
}


// ── Preview (dry run) ──────────────────────────────────────────────────────

/**
 * Preview what the book builder would do without writing tabs.
 */
function menuPreviewBooks() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var sourceResp = ui.prompt(
    'Preview Book Builder',
    'Enter the tab name containing the BoB Assessment data:',
    ui.ButtonSet.OK_CANCEL
  );
  if (sourceResp.getSelectedButton() !== ui.Button.OK) return;
  var sourceName = sourceResp.getResponseText().trim();
  if (!sourceName) return;

  var sourceSheet = ss.getSheetByName(sourceName);
  if (!sourceSheet) {
    ui.alert('Tab "' + sourceName + '" not found.');
    return;
  }

  var targetResp = ui.prompt(
    'Accounts per New Hire',
    'Default: ' + BOOK_DEFAULT_PER_HIRE + '\n(Total = this × 3 new hires)',
    ui.ButtonSet.OK_CANCEL
  );
  if (targetResp.getSelectedButton() !== ui.Button.OK) return;
  var perHire = parseInt(targetResp.getResponseText().trim(), 10) || BOOK_DEFAULT_PER_HIRE;

  ss.toast('Running preview...', 'Book Builder', -1);

  try {
    var result = runBookBuilder_(sourceSheet, perHire);

    var lines = [];
    lines.push('BOOK BUILDER PREVIEW (DRY RUN)');
    lines.push('Target: ' + perHire + ' per new hire (' + result.totalNeeded + ' total)');
    lines.push('Moveable pool: ' + result.totalMoveable + ' passed constraints');
    lines.push('');
    lines.push('EXISTING CSMs (proportional pull):');
    for (var i = 0; i < BOOK_EXISTING_CSMS.length; i++) {
      var csm = BOOK_EXISTING_CSMS[i];
      var s = result.csmStats[csm];
      if (!s) continue;
      lines.push('  ' + csm + ': ' + s.majorPlus + ' total, ' +
                  s.moveable + ' moveable → giving ' + s.giving +
                  ' ($' + formatNumber_(s.givingArr) + '), ' +
                  s.postCount + ' remain');
    }
    lines.push('');
    lines.push('NEW HIRE BOOKS:');
    for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
      var hire = BOOK_NEW_HIRES[h];
      var book = result.books[hire.name] || [];
      var arr = result.bookArr[hire.name] || 0;
      lines.push('  ' + hire.name + ': ' + book.length + ' accts, $' +
                  formatNumber_(arr) + ' ARR');
    }
    lines.push('');
    lines.push('Run "Build New Hire Books" to write the tabs.');

    ss.toast('Preview complete.', 'Book Builder', 3);
    ui.alert(lines.join('\n'));
  } catch (e) {
    ui.alert('Preview Error:\n\n' + e.message);
  }
}


// ── Tab archiving helper ───────────────────────────────────────────────────

/**
 * If a tab with `name` already exists and has data, rename it with a
 * datestamp so it's preserved. Then return null (caller creates fresh tab).
 * If the tab is empty (newly created stub), just clear it and return it.
 */
function archiveTabIfExists_(ss, name) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) return;
  // Only archive if the tab actually has data beyond the header
  if (sheet.getLastRow() > 1) {
    var stamp = Utilities.formatDate(new Date(), 'America/New_York', 'MMdd HHmm');
    var archived = name + ' (' + stamp + ')';
    sheet.setName(archived);
    log_('Book Builder: archived "' + name + '" → "' + archived + '"');
  } else {
    sheet.clear();
  }
}


// ── Column mapping helpers ─────────────────────────────────────────────────

function buildBobColMap_(headers) {
  var colMap = {};

  function crush(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  var cleanHeaders = [];
  for (var h = 0; h < headers.length; h++) {
    cleanHeaders.push(crush(headers[h]));
  }

  for (var field in BOB_COL_MAP_KEYS) {
    var aliases = BOB_COL_MAP_KEYS[field];
    for (var j = 0; j < aliases.length; j++) {
      var target = crush(aliases[j]);
      for (var k = 0; k < cleanHeaders.length; k++) {
        if (cleanHeaders[k] === target || cleanHeaders[k].indexOf(target) === 0) {
          colMap[field] = k;
          break;
        }
      }
      if (colMap[field] !== undefined) break;
    }
  }
  return colMap;
}

function getBobCol_(row, colMap, field) {
  var idx = colMap[field];
  if (idx === undefined) return '';
  var val = row[idx];
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

function parseBobARR_(raw) {
  if (!raw) return 0;
  var s = String(raw).replace(/USD\s*/i, '').replace(/\$/g, '').replace(/,/g, '').trim();
  var n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

function parseBobDate_(raw) {
  if (!raw || raw === '#N/A' || raw === 'N/A') return null;

  // If it's already a Date object (Sheets can return native dates)
  if (raw instanceof Date) {
    return isNaN(raw.getTime()) ? null : raw;
  }

  var s = String(raw).trim();

  // Try common date formats
  var formats = [
    // DD/MM/YYYY
    { regex: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, parse: function(m) { return new Date(parseInt(m[3],10), parseInt(m[2],10)-1, parseInt(m[1],10)); } },
    // MM/DD/YYYY
    { regex: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, parse: function(m) { return new Date(parseInt(m[3],10), parseInt(m[1],10)-1, parseInt(m[2],10)); } },
    // YYYY-MM-DD
    { regex: /^(\d{4})-(\d{1,2})-(\d{1,2})/, parse: function(m) { return new Date(parseInt(m[1],10), parseInt(m[2],10)-1, parseInt(m[3],10)); } }
  ];

  // Try YYYY-MM-DD first (unambiguous)
  var isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    var d = new Date(parseInt(isoMatch[1],10), parseInt(isoMatch[2],10)-1, parseInt(isoMatch[3],10));
    return isNaN(d.getTime()) ? null : d;
  }

  // For ambiguous formats, try JS native parsing as fallback
  var fallback = new Date(s);
  return isNaN(fallback.getTime()) ? null : fallback;
}

function formatNumber_(n) {
  if (!n) return '0';
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}


// ── Standalone: Build CSM Assignment List ─────────────────────────────────

// Accounts with onboarding closing date older than this many months are not
// eligible for new hires (still ramping — needs a tenured rep)
var ASSIGNMENT_NEW_HIRE_MAX_ONBOARD_MONTHS = 6;

/**
 * Standalone menu handler — builds a pre-populated CSM Assignment List.
 *
 * Sources:
 *   1. BoB Assessment tab → departed CSM accounts blocked from new hire books
 *   2. Unassigned Pool tab → net-new $40K+ accounts without a CSM
 *
 * Eligibility rule:
 *   • Account onboarded within 6 months → all CSMs eligible (new hires too)
 *   • Account older than 6 months, or Enterprise+ → tenured CSMs only
 *   • Enterprise+ (arr_enterprise_plus block) → flagged for Enterprise team, not auto-assigned
 *
 * Assignment logic:
 *   Greedy ARR balancing across eligible CSMs using post-book-builder capacity
 *   (tenured reps' reduced books + new hires' received books).
 *
 * Output: "CSM Assignment List [date]" tab with recommended Assign To pre-filled.
 */
function menuBuildAssignmentList() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // ── 1. Ask for BoB source tab ──
  var sourceResp = ui.prompt(
    'Build CSM Assignment List',
    'Enter the tab name with the BoB Assessment data\n(same tab used for the Book Builder):',
    ui.ButtonSet.OK_CANCEL
  );
  if (sourceResp.getSelectedButton() !== ui.Button.OK) return;
  var sourceName = sourceResp.getResponseText().trim();
  if (!sourceName) return;

  var sourceSheet = ss.getSheetByName(sourceName);
  if (!sourceSheet) {
    ui.alert('Tab "' + sourceName + '" not found.');
    return;
  }

  ss.toast('Building CSM assignment list...', 'Assignment List', -1);

  // ── 2. Run engine silently to get post-redistribution capacity ──
  var result;
  try {
    result = runBookBuilder_(sourceSheet, BOOK_DEFAULT_PER_HIRE);
  } catch (e) {
    ui.alert('Error reading BoB data:\n\n' + e.message);
    return;
  }

  // ── 3. Build capacity map (ARR) for all active CSMs ──
  // Tenured reps: post-give ARR from csmStats
  // New hires: ARR of their new book from the builder
  var capacity = {};  // csm name → current ARR load

  var activeTenured = [];
  for (var t = 0; t < BOOK_EXISTING_CSMS.length; t++) {
    var tcsm = BOOK_EXISTING_CSMS[t];
    if (BOOK_DEPARTED_CSMS.indexOf(tcsm) >= 0) continue;
    activeTenured.push(tcsm);
    capacity[tcsm] = (result.csmStats[tcsm] && result.csmStats[tcsm].postArr) || 0;
  }

  var newHireNames = [];
  for (var nh = 0; nh < BOOK_NEW_HIRES.length; nh++) {
    var nhName = BOOK_NEW_HIRES[nh].name;
    newHireNames.push(nhName);
    capacity[nhName] = result.bookArr[nhName] || 0;
  }

  // ── 4. Collect accounts needing assignment ──
  var toAssign = [];
  var now = new Date();
  var MS_PER_MONTH = 1000 * 60 * 60 * 24 * 30.44;

  // 4a. Miranda/John accounts blocked from new hire books
  for (var i = 0; i < result.blockedAccounts.length; i++) {
    var acct = result.blockedAccounts[i];
    if (BOOK_DEPARTED_CSMS.indexOf(acct._sourceCSM) < 0) continue;

    var blockReasons = acct._blockReasons || [];
    var isEnterprisePlus = blockReasons.indexOf('arr_enterprise_plus') >= 0;

    var monthsSinceOnboard = null;
    if (acct.onboardDate) {
      monthsSinceOnboard = (now.getTime() - acct.onboardDate.getTime()) / MS_PER_MONTH;
    }

    toAssign.push({
      name:             acct.name,
      arr:              acct.arrNum,
      segment:          acct.segment,
      renewal:          acct.renewal,
      renewalQ:         acct.renewalQ,
      renewalDate:      acct.renewalDate,
      onboardDate:      acct.onboardDate,
      monthsSinceOnboard: monthsSinceOnboard,
      source:           acct._sourceCSM,
      blockReasons:     blockReasons,
      isEnterprisePlus: isEnterprisePlus,
      sfId:             getBobCol_(acct._row, acct._colMap, 'sf_id')
    });
  }

  // 4b. Unassigned Pool accounts
  var poolSheet = ss.getSheetByName(TABS.UNASSIGNED);
  if (poolSheet && poolSheet.getLastRow() > 1) {
    var poolData = poolSheet.getDataRange().getValues();
    var pMap = buildBobColMap_(poolData[0]);

    for (var p = 1; p < poolData.length; p++) {
      var pRow = poolData[p];
      var pName = getBobCol_(pRow, pMap, 'name');
      if (!pName) continue;
      var pArr = parseBobARR_(getBobCol_(pRow, pMap, 'arr'));
      if (pArr < BOOK_ARR_FLOOR) continue;

      var pOnboardRaw = getBobCol_(pRow, pMap, 'onboard_recent');
      var pOnboardDate = parseBobDate_(pOnboardRaw);
      var pMonths = pOnboardDate
        ? (now.getTime() - pOnboardDate.getTime()) / MS_PER_MONTH
        : null;
      var pRenewalRaw  = getBobCol_(pRow, pMap, 'renewal');
      var pRenewalDate = parseBobDate_(pRenewalRaw);
      var pArr2 = parseBobARR_(getBobCol_(pRow, pMap, 'arr'));
      var isEntPlus = pArr2 > BOOK_ARR_CEILING;

      toAssign.push({
        name:             pName,
        arr:              pArr,
        segment:          deriveSegment_(pArr),
        renewal:          pRenewalRaw,
        renewalQ:         getBobCol_(pRow, pMap, 'renewal_q'),
        renewalDate:      pRenewalDate,
        onboardDate:      pOnboardDate,
        monthsSinceOnboard: pMonths,
        source:           'Unassigned Pool',
        blockReasons:     ['unassigned_pool'],
        isEnterprisePlus: isEntPlus,
        sfId:             getBobCol_(pRow, pMap, 'sf_id')
      });
    }
  }

  if (toAssign.length === 0) {
    ui.alert('No accounts found. Check that the BoB source tab has Miranda/John accounts and that the Unassigned Pool tab exists.');
    return;
  }

  // ── 4c. Backfill missing SF IDs from Totango lookup ──
  var totangoLookup = buildTotangoLookup_();
  var sfIdBackfilled = 0;
  for (var bf = 0; bf < toAssign.length; bf++) {
    if (!toAssign[bf].sfId) {
      var norm = normalizeName_(toAssign[bf].name);
      var tHit = totangoLookup[norm];
      if (tHit && tHit.accountId) {
        toAssign[bf].sfId = tHit.accountId;
        sfIdBackfilled++;
      }
    }
  }
  if (sfIdBackfilled > 0) {
    log_('Assignment List: backfilled ' + sfIdBackfilled + ' SF IDs from Totango');
  }

  // ── 5. Sort by ARR descending for greedy balancing, then assign ──
  toAssign.sort(function(a, b) { return b.arr - a.arr; });

  for (var a = 0; a < toAssign.length; a++) {
    var item = toAssign[a];

    if (item.isEnterprisePlus) {
      item.assignTo = '→ Enterprise team';
      continue;
    }

    // Determine eligible CSMs based on account age
    var newHireEligible = item.monthsSinceOnboard !== null
      ? item.monthsSinceOnboard <= ASSIGNMENT_NEW_HIRE_MAX_ONBOARD_MONTHS
      : false;  // unknown age → tenured only (safer)

    var eligible = activeTenured.slice();
    if (newHireEligible) {
      for (var ne = 0; ne < newHireNames.length; ne++) eligible.push(newHireNames[ne]);
    }

    // Pick eligible CSM with lowest ARR load
    var pick = eligible[0];
    var pickArr = capacity[eligible[0]] !== undefined ? capacity[eligible[0]] : Infinity;
    for (var e = 1; e < eligible.length; e++) {
      var eArr = capacity[eligible[e]] !== undefined ? capacity[eligible[e]] : Infinity;
      if (eArr < pickArr) { pick = eligible[e]; pickArr = eArr; }
    }

    item.assignTo = pick || '';
    if (pick) capacity[pick] = (capacity[pick] || 0) + item.arr;
  }

  // ── 6. Re-sort by renewal date for output (most urgent first) ──
  toAssign.sort(function(a, b) {
    var aT = a.renewalDate ? a.renewalDate.getTime() : Infinity;
    var bT = b.renewalDate ? b.renewalDate.getTime() : Infinity;
    return aT - bT;
  });

  // ── 7. Write output tab ──
  var stamp = Utilities.formatDate(new Date(), 'America/New_York', 'MMdd');
  var tabName = 'CSM Assignment List ' + stamp;
  var existing = ss.getSheetByName(tabName);
  if (existing) existing.clear();
  var outSheet = existing || ss.insertSheet(tabName);

  var HEADERS = [
    'Urgency', 'Recommended CSM', 'Account Name', 'Current ARR',
    'Segment', 'Renewal Date', 'Renewal Quarter',
    'Source / Current CSM', 'New Hire Eligible?', 'Reason', 'Account SF Record ID'
  ];
  outSheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  outSheet.setFrozenRows(1);

  var URGENCY_COLORS = {
    'CRITICAL': '#fce8e6',
    'HIGH':     '#fef3cd',
    'MEDIUM':   '#fff9c4',
    'LOW':      '#e8f5e9',
    'NO DATE':  '#f3f3f3'
  };

  var outRows = [];
  var rowUrgencies = [];

  for (var r = 0; r < toAssign.length; r++) {
    var item2 = toAssign[r];
    var urg = urgencyLabel_(item2.renewalDate);
    var newHireFlag = item2.isEnterprisePlus ? 'N/A'
      : (item2.monthsSinceOnboard === null ? 'Unknown'
      : (item2.monthsSinceOnboard <= ASSIGNMENT_NEW_HIRE_MAX_ONBOARD_MONTHS ? 'Yes (' + Math.round(item2.monthsSinceOnboard) + 'mo)' : 'No (' + Math.round(item2.monthsSinceOnboard) + 'mo)'));

    outRows.push([
      urg,
      item2.assignTo || '',
      item2.name,
      item2.arr,
      item2.segment,
      item2.renewal,
      item2.renewalQ,
      item2.source,
      newHireFlag,
      item2.blockReasons.join(', '),
      item2.sfId
    ]);
    rowUrgencies.push(urg);
  }

  outSheet.getRange(2, 1, outRows.length, HEADERS.length).setValues(outRows);

  for (var cr = 0; cr < outRows.length; cr++) {
    var color = URGENCY_COLORS[rowUrgencies[cr]] || '#ffffff';
    outSheet.getRange(cr + 2, 1, 1, HEADERS.length).setBackground(color);
  }

  outSheet.getRange(2, 4, outRows.length, 1).setNumberFormat('"$"#,##0');

  outSheet.setColumnWidth(1, 90);   // Urgency
  outSheet.setColumnWidth(2, 200);  // Recommended CSM
  outSheet.setColumnWidth(3, 260);  // Account Name
  outSheet.setColumnWidth(4, 110);  // ARR
  outSheet.setColumnWidth(5, 90);   // Segment
  outSheet.setColumnWidth(6, 120);  // Renewal Date
  outSheet.setColumnWidth(7, 120);  // Renewal Quarter
  outSheet.setColumnWidth(8, 180);  // Source CSM
  outSheet.setColumnWidth(9, 130);  // New Hire Eligible?
  outSheet.setColumnWidth(10, 200); // Reason
  outSheet.setColumnWidth(11, 150); // SF ID

  ss.setActiveSheet(outSheet);

  // ── 8. Write Portfolio Projection tab ──
  writePortfolioProjection_(ss, result, capacity, toAssign, activeTenured, newHireNames);

  ss.toast(toAssign.length + ' accounts with recommended assignments.', 'Done', 8);
  log_('Assignment List: wrote ' + toAssign.length + ' accounts to "' + tabName + '"');
}


/**
 * Write a "Portfolio Projection" tab showing every CSM's book before and after
 * the full shuffle (new hire redistribution + tenured CSM assignments).
 *
 * Columns: CSM | Role | Pre-Shuffle Accts | Pre-Shuffle ARR |
 *          Giving | Receiving | Post-Shuffle Accts | Post-Shuffle ARR | Δ ARR
 */
function writePortfolioProjection_(ss, result, finalCapacity, toAssign, activeTenured, newHireNames) {
  var tabName = 'Portfolio Projection';
  var existing = ss.getSheetByName(tabName);
  if (existing) existing.clear();
  var sheet = existing || ss.insertSheet(tabName);

  // Count assignments per CSM from the toAssign list
  var receiving = {};   // csm → { count, arr }
  for (var a = 0; a < toAssign.length; a++) {
    var csm = toAssign[a].assignTo || '';
    if (!csm || csm.indexOf('→') === 0) continue;  // skip Enterprise team flags
    if (!receiving[csm]) receiving[csm] = { count: 0, arr: 0 };
    receiving[csm].count++;
    receiving[csm].arr += toAssign[a].arr;
  }

  // Build rows for all CSMs
  var COL_COUNT = 10;
  var rows = [];

  rows.push([
    'Portfolio Projection — Post-Shuffle',
    '', '', '', '', '', '', '', '',
    timestamp_()
  ]);
  rows.push([
    'CSM', 'Role', 'Manager',
    'Pre-Shuffle Accts', 'Pre-Shuffle ARR',
    'Giving to New Hires', 'Receiving',
    'Post-Shuffle Accts', 'Post-Shuffle ARR',
    'Δ ARR'
  ]);

  // ── Tenured CSMs ──
  rows.push(['── TENURED REPS ──', '', '', '', '', '', '', '', '', '']);

  var tenuredTotalPre = 0;
  var tenuredTotalPost = 0;

  for (var t = 0; t < activeTenured.length; t++) {
    var tcsm = activeTenured[t];
    var stats = result.csmStats[tcsm] || {};
    var roster = TEAM_ROSTER[tcsm] || {};
    var recv = receiving[tcsm] || { count: 0, arr: 0 };

    var preAccts = stats.majorPlus || 0;
    var preArr   = stats.totalMajorArr || 0;
    var giving   = stats.giving || 0;
    var postAccts = preAccts - giving + recv.count;
    var postArr  = finalCapacity[tcsm] || 0;
    var deltaArr = postArr - preArr;

    tenuredTotalPre += preArr;
    tenuredTotalPost += postArr;

    rows.push([
      tcsm,
      roster.title || '',
      roster.manager || '',
      preAccts,
      Math.round(preArr),
      giving > 0 ? '-' + giving : '0',
      recv.count > 0 ? '+' + recv.count : '0',
      postAccts,
      Math.round(postArr),
      Math.round(deltaArr)
    ]);
  }

  // ── New Hires ──
  rows.push(['── NEW HIRES ──', '', '', '', '', '', '', '', '', '']);

  var newHireTotalPost = 0;

  for (var nh = 0; nh < BOOK_NEW_HIRES.length; nh++) {
    var hire = BOOK_NEW_HIRES[nh];
    var nhName = hire.name;
    var nhRoster = TEAM_ROSTER[nhName] || {};
    var nhBook = result.books[nhName] || [];
    var nhRecv = receiving[nhName] || { count: 0, arr: 0 };

    var nhBookArr = result.bookArr[nhName] || 0;
    var nhPostArr = finalCapacity[nhName] || 0;
    var nhPostAccts = nhBook.length + nhRecv.count;

    newHireTotalPost += nhPostArr;

    rows.push([
      nhName,
      nhRoster.title || 'New Hire (Wave ' + hire.wave + ')',
      nhRoster.manager || '',
      0,         // pre-shuffle: new hires start at 0
      0,
      '',
      '+' + nhPostAccts,
      nhPostAccts,
      Math.round(nhPostArr),
      Math.round(nhPostArr)
    ]);
  }

  // ── Departed (for reference) ──
  rows.push(['── DEPARTED / HOLDING ──', '', '', '', '', '', '', '', '', '']);
  for (var d = 0; d < BOOK_DEPARTED_CSMS.length; d++) {
    var dcsm = BOOK_DEPARTED_CSMS[d];
    var dStats = result.csmStats[dcsm] || {};
    rows.push([
      dcsm,
      'DEPARTED',
      '',
      dStats.majorPlus || 0,
      Math.round(dStats.totalMajorArr || 0),
      '-' + (dStats.giving || 0),
      '',
      0,
      0,
      -Math.round(dStats.totalMajorArr || 0)
    ]);
  }

  // ── Totals ──
  rows.push(['', '', '', '', '', '', '', '', '', '']);
  rows.push([
    'TOTAL (Active)',
    '', '',
    '', Math.round(tenuredTotalPre),
    '', '',
    '', Math.round(tenuredTotalPost + newHireTotalPost),
    ''
  ]);

  // ── Balance check ──
  var allPostArr = [];
  for (var bc = 0; bc < activeTenured.length; bc++) {
    allPostArr.push(finalCapacity[activeTenured[bc]] || 0);
  }
  for (var bn = 0; bn < newHireNames.length; bn++) {
    allPostArr.push(finalCapacity[newHireNames[bn]] || 0);
  }
  if (allPostArr.length > 0) {
    var avgArr = allPostArr.reduce(function(a, b) { return a + b; }, 0) / allPostArr.length;
    var minArr = Math.min.apply(null, allPostArr);
    var maxArr = Math.max.apply(null, allPostArr);
    var spread = maxArr - minArr;

    rows.push(['', '', '', '', '', '', '', '', '', '']);
    rows.push(['BALANCE CHECK', '', '', '', '', '', '', '', '', '']);
    rows.push(['Avg Post-Shuffle ARR', '', '', '', '', '', '', '', '$' + formatNumber_(avgArr), '']);
    rows.push(['Min', '', '', '', '', '', '', '', '$' + formatNumber_(minArr), '']);
    rows.push(['Max', '', '', '', '', '', '', '', '$' + formatNumber_(maxArr), '']);
    rows.push(['Spread (Max - Min)', '', '', '', '', '', '', '', '$' + formatNumber_(spread), '']);
  }

  // Pad rows
  for (var pr = 0; pr < rows.length; pr++) {
    while (rows[pr].length < COL_COUNT) rows[pr].push('');
  }

  sheet.getRange(1, 1, rows.length, COL_COUNT).setValues(rows);

  // Formatting
  sheet.getRange(1, 1, 1, COL_COUNT).setFontSize(12).setFontWeight('bold');
  sheet.getRange(2, 1, 1, COL_COUNT).setFontWeight('bold');

  // Section headers bold
  for (var sr = 0; sr < rows.length; sr++) {
    if (String(rows[sr][0]).indexOf('──') === 0 || rows[sr][0] === 'BALANCE CHECK' || rows[sr][0] === 'TOTAL (Active)') {
      sheet.getRange(sr + 1, 1, 1, COL_COUNT).setFontWeight('bold');
    }
  }

  // Currency format for ARR columns (5, 9, 10)
  sheet.getRange(3, 5, rows.length - 2, 1).setNumberFormat('"$"#,##0');
  sheet.getRange(3, 9, rows.length - 2, 1).setNumberFormat('"$"#,##0');
  sheet.getRange(3, 10, rows.length - 2, 1).setNumberFormat('"$"#,##0');

  // Column widths
  sheet.setColumnWidth(1, 210);  // CSM
  sheet.setColumnWidth(2, 190);  // Role
  sheet.setColumnWidth(3, 120);  // Manager
  sheet.setColumnWidth(4, 120);  // Pre Accts
  sheet.setColumnWidth(5, 130);  // Pre ARR
  sheet.setColumnWidth(6, 130);  // Giving
  sheet.setColumnWidth(7, 100);  // Receiving
  sheet.setColumnWidth(8, 130);  // Post Accts
  sheet.setColumnWidth(9, 140);  // Post ARR
  sheet.setColumnWidth(10, 110); // Δ ARR

  sheet.setFrozenRows(2);
  log_('Portfolio Projection: wrote ' + activeTenured.length + ' tenured + ' + newHireNames.length + ' new hires');
}


/**
 * Return urgency label based on renewal date proximity.
 */
function urgencyLabel_(renewalDate) {
  if (!renewalDate) return 'NO DATE';
  var daysOut = Math.round((renewalDate.getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24));
  if (daysOut <= 91)  return 'CRITICAL';
  if (daysOut <= 182) return 'HIGH';
  if (daysOut <= 365) return 'MEDIUM';
  return 'LOW';
}


// ── Standalone: CSM Review Sheets ───────────────────────────────────────────

/**
 * Build a NEW standalone Google Sheet with one tab per tenured CSM.
 * Each tab shows the CSM's full current book from the BoB Assessment,
 * with accounts flagged for moving to a new hire highlighted and
 * an Approve (Y/N) column so reps can greenlight the suggested moves.
 *
 * Srishti's request: "Could we have Claude spin up a sheet with separate
 * tabs for each MM rep? We need their full current books, but with the
 * 'moving to a new hire' accounts clearly highlighted."
 */
function menuBuildCSMReviewSheets() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // ── 1. Ask for BoB source tab ──
  var sourceResp = ui.prompt(
    'Build CSM Review Sheets',
    'Enter the tab name with the BoB Assessment data\n(same tab used for the Book Builder):\n\n' +
    'This will create a NEW standalone Google Sheet with one tab per CSM,\n' +
    'showing their full book with flagged moves highlighted.',
    ui.ButtonSet.OK_CANCEL
  );
  if (sourceResp.getSelectedButton() !== ui.Button.OK) return;
  var sourceName = sourceResp.getResponseText().trim();
  if (!sourceName) return;

  var sourceSheet = ss.getSheetByName(sourceName);
  if (!sourceSheet) {
    ui.alert('Tab "' + sourceName + '" not found.');
    return;
  }

  ss.toast('Building CSM review sheets...', 'Review Sheets', -1);
  log_('CSM Review Sheets: starting with source="' + sourceName + '"');

  try {
    // ── 2. Run Book Builder silently to get move decisions ──
    var result = runBookBuilder_(sourceSheet, BOOK_DEFAULT_PER_HIRE);

    // Build a quick lookup: accountName → { newHire, moveScore }
    var movingAccounts = {};
    for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
      var hireName = BOOK_NEW_HIRES[h].name;
      var book = result.books[hireName] || [];
      for (var b = 0; b < book.length; b++) {
        movingAccounts[book[b].name] = {
          newHire: hireName,
          moveScore: book[b]._moveScore || 0
        };
      }
    }

    // ── 3. Parse all accounts from source grouped by CSM ──
    var data = sourceSheet.getDataRange().getValues();
    var headerRow = -1;
    for (var r = 0; r < Math.min(data.length, 10); r++) {
      for (var c = 0; c < data[r].length; c++) {
        if (String(data[r][c]).indexOf('Account Name') >= 0) {
          headerRow = r;
          break;
        }
      }
      if (headerRow >= 0) break;
    }
    if (headerRow < 0) throw new Error('Could not find header row with "Account Name" in the source tab.');

    var headers = data[headerRow];
    var colMap = buildBobColMap_(headers);

    // Group all accounts by CSM (only active tenured CSMs, not departed)
    var csmBooks = {};
    for (var t = 0; t < BOOK_EXISTING_CSMS.length; t++) {
      var csm = BOOK_EXISTING_CSMS[t];
      if (BOOK_DEPARTED_CSMS.indexOf(csm) >= 0) continue;
      csmBooks[csm] = [];
    }

    for (var i = headerRow + 1; i < data.length; i++) {
      var row = data[i];
      var acctName = getBobCol_(row, colMap, 'name');
      if (!acctName) continue;
      var acctCSM = getBobCol_(row, colMap, 'csm');
      if (csmBooks[acctCSM] !== undefined) {
        csmBooks[acctCSM].push({
          _row: row,
          _colMap: colMap,
          name: acctName,
          csm: acctCSM,
          arrNum: parseBobARR_(getBobCol_(row, colMap, 'arr'))
        });
      }
    }

    // ── 4. Create the standalone Google Sheet ──
    var stamp = Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd');
    var newSS = SpreadsheetApp.create('CSM Review — The Great Shuffle (' + stamp + ')');
    var newSSUrl = newSS.getUrl();
    log_('CSM Review Sheets: created standalone sheet → ' + newSSUrl);

    // Remove default Sheet1
    var sheet1 = newSS.getSheetByName('Sheet1');

    // ── 5. Build review headers ──
    // Use simplified headers from BoB + management columns appended
    var reviewHeaders = [
      'Account Name', 'Current ARR', 'CSM Segment', 'Renewal Date', 'Renewal Quarter',
      '# CSM Transitions', 'Industry', 'Region', 'Sub Region', 'Parent Account',
      'Installation Stage', 'CSM Review Column',
      '──', 'Moving To', 'Approve (Y/N)', 'Notes'
    ];
    var REVIEW_COL_COUNT = reviewHeaders.length;

    // Map from review header position → BoB colMap key
    var reviewKeyMap = [
      'name', 'arr', 'segment', 'renewal', 'renewal_q',
      'transitions', 'industry', 'region', 'sub_region', 'parent',
      'install_stage', 'review'
    ];

    var csmsWritten = 0;
    var totalFlagged = 0;
    var csmNames = Object.keys(csmBooks).sort();

    for (var ci = 0; ci < csmNames.length; ci++) {
      var cName = csmNames[ci];
      var accts = csmBooks[cName];
      if (accts.length === 0) continue;

      // Tab name: "FirstName LastName"
      var tabName = cName;
      var sheet = newSS.insertSheet(tabName);

      // Sort: flagged accounts at top (by ARR desc), then remaining (by ARR desc)
      var flagged = [];
      var staying = [];
      for (var a = 0; a < accts.length; a++) {
        if (movingAccounts[accts[a].name]) {
          flagged.push(accts[a]);
        } else {
          staying.push(accts[a]);
        }
      }
      flagged.sort(function(x, y) { return y.arrNum - x.arrNum; });
      staying.sort(function(x, y) { return y.arrNum - x.arrNum; });
      var sorted = flagged.concat(staying);

      // Write headers
      sheet.getRange(1, 1, 1, REVIEW_COL_COUNT).setValues([reviewHeaders]).setFontWeight('bold');
      sheet.setFrozenRows(1);

      // Header colors
      sheet.getRange(1, 1, 1, 12).setBackground('#e8eaf6');  // data cols — light indigo
      sheet.getRange(1, 13, 1, 1).setBackground('#9e9e9e');   // separator
      sheet.getRange(1, 14, 1, 3).setBackground('#fff3e0');   // action cols — light orange

      // Write rows
      var rows = [];
      for (var ri = 0; ri < sorted.length; ri++) {
        var acct = sorted[ri];
        var oRow = acct._row;
        var oMap = acct._colMap;
        var moveInfo = movingAccounts[acct.name];

        var rowData = [];
        for (var rk = 0; rk < reviewKeyMap.length; rk++) {
          var key = reviewKeyMap[rk];
          var idx = oMap[key];
          if (idx !== undefined && oRow[idx] !== null && oRow[idx] !== undefined) {
            rowData.push(oRow[idx]);
          } else {
            rowData.push('');
          }
        }

        // Separator column
        rowData.push('');

        // Moving To
        rowData.push(moveInfo ? moveInfo.newHire : '');

        // Approve (Y/N) — pre-fill Y for flagged
        rowData.push(moveInfo ? 'Y' : '');

        // Notes
        rowData.push('');

        rows.push(rowData);
      }

      sheet.getRange(2, 1, rows.length, REVIEW_COL_COUNT).setValues(rows);

      // ── Highlight flagged rows ──
      var flagColor = '#fff9c4';   // warm yellow highlight
      for (var fi = 0; fi < flagged.length; fi++) {
        sheet.getRange(fi + 2, 1, 1, REVIEW_COL_COUNT).setBackground(flagColor);
      }

      // Bold the "Moving To" and "Approve" cells for flagged rows
      if (flagged.length > 0) {
        sheet.getRange(2, 14, flagged.length, 2).setFontWeight('bold');
      }

      // Add a visual separator row between flagged and staying if both exist
      if (flagged.length > 0 && staying.length > 0) {
        sheet.getRange(flagged.length + 2, 1, 1, REVIEW_COL_COUNT).setBorder(true, null, null, null, null, null, '#ff9800', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
      }

      // ARR column currency format
      sheet.getRange(2, 2, rows.length, 1).setNumberFormat('"$"#,##0');

      // Column widths
      sheet.setColumnWidth(1, 260);  // Account Name
      sheet.setColumnWidth(2, 110);  // ARR
      sheet.setColumnWidth(3, 100);  // Segment
      sheet.setColumnWidth(4, 110);  // Renewal Date
      sheet.setColumnWidth(5, 110);  // Renewal Quarter
      sheet.setColumnWidth(6, 80);   // Transitions
      sheet.setColumnWidth(7, 130);  // Industry
      sheet.setColumnWidth(8, 70);   // Region
      sheet.setColumnWidth(9, 80);   // Sub Region
      sheet.setColumnWidth(10, 180); // Parent Account
      sheet.setColumnWidth(11, 120); // Installation Stage
      sheet.setColumnWidth(12, 150); // CSM Review Column
      sheet.setColumnWidth(13, 20);  // Separator
      sheet.setColumnWidth(14, 180); // Moving To
      sheet.setColumnWidth(15, 100); // Approve (Y/N)
      sheet.setColumnWidth(16, 250); // Notes

      // Add tab summary in cell at top-right
      var summaryText = flagged.length + ' of ' + sorted.length + ' accounts flagged for move';
      sheet.getRange(1, REVIEW_COL_COUNT + 1).setValue(summaryText).setFontStyle('italic').setFontColor('#666666');

      csmsWritten++;
      totalFlagged += flagged.length;
    }

    // Delete the default Sheet1 now that we have real tabs
    if (sheet1 && newSS.getSheets().length > 1) {
      try { newSS.deleteSheet(sheet1); } catch (e) { /* ignore */ }
    }

    // ── 6. Add an Instructions tab ──
    var instrSheet = newSS.insertSheet('Instructions', 0);
    var instrRows = [
      ['CSM Book Review — The Great Shuffle', '', '', ''],
      ['Generated: ' + timestamp_(), '', '', ''],
      ['', '', '', ''],
      ['HOW TO USE THIS SHEET', '', '', ''],
      ['', '', '', ''],
      ['Each tab = one CSM\'s full current book.', '', '', ''],
      ['Highlighted rows (yellow) are accounts the engine recommends moving to a new hire.', '', '', ''],
      ['', '', '', ''],
      ['For each highlighted account:', '', '', ''],
      ['  • "Moving To" column shows which new hire would receive this account', '', '', ''],
      ['  • "Approve (Y/N)" column is pre-filled with Y', '', '', ''],
      ['  • Change to N if you want to KEEP this account with the current CSM', '', '', ''],
      ['  • Use "Notes" for any context (e.g., "relationship too strong to move")', '', '', ''],
      ['', '', '', ''],
      ['SUMMARY', '', '', ''],
      ['CSMs with review tabs: ' + csmsWritten, '', '', ''],
      ['Total accounts flagged for move: ' + totalFlagged, '', '', ''],
      ['Total accounts moved to new hires: ' + result.totalMoved, '', '', ''],
      ['', '', '', ''],
      ['New hires receiving accounts:', '', '', ''],
    ];
    for (var hn = 0; hn < BOOK_NEW_HIRES.length; hn++) {
      var hName = BOOK_NEW_HIRES[hn].name;
      var hBook = result.books[hName] || [];
      instrRows.push(['  • ' + hName + ': ' + hBook.length + ' accounts, $' + formatNumber_(result.bookArr[hName] || 0) + ' ARR', '', '', '']);
    }
    instrRows.push(['', '', '', '']);
    instrRows.push(['Once reviews are complete, notify John/Srishti and we\'ll finalize the moves.', '', '', '']);

    instrSheet.getRange(1, 1, instrRows.length, 4).setValues(instrRows);
    instrSheet.getRange(1, 1, 1, 4).setFontSize(14).setFontWeight('bold');
    instrSheet.getRange(4, 1, 1, 4).setFontSize(11).setFontWeight('bold');
    instrSheet.getRange(15, 1, 1, 4).setFontWeight('bold');
    instrSheet.setColumnWidth(1, 600);

    ss.toast('Review sheet created! Check the link in the dialog.', 'Done', 8);
    log_('CSM Review Sheets: complete — ' + csmsWritten + ' CSM tabs, ' + totalFlagged + ' flagged accounts');

    // Show URL to user
    ui.alert(
      'CSM Review Sheet Created!',
      csmsWritten + ' CSM tabs with ' + totalFlagged + ' accounts flagged for move.\n\n' +
      'Sheet URL:\n' + newSSUrl + '\n\n' +
      'Share this with Srishti and the team.\n' +
      'CSMs change "Approve (Y/N)" to N for any accounts they want to keep.',
      ui.ButtonSet.OK
    );

  } catch (e) {
    log_('CSM Review Sheets ERROR: ' + e.message);
    ui.alert('Error building review sheets:\n\n' + e.message);
  }
}


// ── Standalone: CSM Rep Notification Sheets ─────────────────────────────────

/**
 * Build a standalone Google Sheet with one tab per CSM showing their full book
 * with moves marked. Uses the SFDC Import Report as source of truth for moves
 * (not the engine), so manual edits are respected.
 *
 * Each CSM tab shows:
 *   - Full current book from the BoB Assessment
 *   - "Outgoing" accounts highlighted yellow with destination CSM
 *   - "Incoming" accounts highlighted green with source CSM
 *   - Summary row counts
 */
function menuBuildRepNotifications() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // ── 1. Find SFDC Import Report tab (latest) ──
  var sheets = ss.getSheets();
  var reportTab = null;
  var reportTabName = '';
  for (var s = 0; s < sheets.length; s++) {
    var sName = sheets[s].getName();
    if (sName.indexOf('SFDC Import Report') === 0) {
      if (!reportTab || sName > reportTabName) {
        reportTab = sheets[s];
        reportTabName = sName;
      }
    }
  }
  // Fall back to SFDC Import tab if no Report exists
  if (!reportTab) {
    for (var s2 = 0; s2 < sheets.length; s2++) {
      var sName2 = sheets[s2].getName();
      if (sName2.indexOf('SFDC Import') === 0 && sName2.indexOf('Report') < 0) {
        if (!reportTab || sName2 > reportTabName) {
          reportTab = sheets[s2];
          reportTabName = sName2;
        }
      }
    }
  }

  if (!reportTab) {
    ui.alert('No SFDC Import or SFDC Import Report tab found.\nRun "Build SFDC Import List" or "Build SFDC Import Report" first.');
    return;
  }

  // ── 2. Ask for BoB source tab ──
  var sourceResp = ui.prompt(
    'Build Rep Notification Sheets',
    'Enter the tab name with the BoB Assessment data:\n\n' +
    'Moves will be sourced from "' + reportTabName + '".\n' +
    'This creates a standalone Google Sheet with one tab per CSM.',
    ui.ButtonSet.OK_CANCEL
  );
  if (sourceResp.getSelectedButton() !== ui.Button.OK) return;
  var sourceName = sourceResp.getResponseText().trim();
  if (!sourceName) return;

  var sourceSheet = ss.getSheetByName(sourceName);
  if (!sourceSheet) {
    ui.alert('Tab "' + sourceName + '" not found.');
    return;
  }

  ss.toast('Building rep notification sheets...', 'Rep Notifications', -1);
  log_('Rep Notifications: starting with source="' + sourceName + '", moves from "' + reportTabName + '"');

  try {
    // ── 3. Parse moves from SFDC Import Report ──
    var reportData = reportTab.getDataRange().getValues();

    // Find the IMPORT DATA header row (skip summary/notes sections)
    var importHeaderRow = -1;
    for (var rh = 0; rh < reportData.length; rh++) {
      var firstCell = String(reportData[rh][0] || '').trim();
      if (firstCell === 'SF Record ID' || firstCell === 'Account SF Record ID') {
        // Check if this is the import data section (not excluded/drift)
        // The import data header comes after "IMPORT DATA" label
        var prevCell = rh > 0 ? String(reportData[rh - 1][0] || '') : '';
        if (prevCell.indexOf('IMPORT DATA') >= 0 || prevCell.indexOf('EXCLUDED') < 0) {
          importHeaderRow = rh;
        }
      }
    }

    // If we're reading from SFDC Import (non-report), header is row 0
    if (importHeaderRow < 0) {
      importHeaderRow = 0;
    }

    // Map report columns
    var rc = {};
    var rHeaders = reportData[importHeaderRow];
    for (var ri = 0; ri < rHeaders.length; ri++) {
      var rh2 = String(rHeaders[ri]).trim();
      if (rh2 === 'Account Name') rc.name = ri;
      if (rh2 === 'Current CSM' || rh2 === 'Current CSM (BoB)') rc.currentCSM = ri;
      if (rh2 === 'New CSM') rc.newCSM = ri;
      if (rh2 === 'Current ARR') rc.arr = ri;
      if (rh2 === 'Segment') rc.segment = ri;
    }

    // Build move lookup: accountName (lowercase) → { from, to }
    var outgoing = {};  // currentCSM's account leaving: name → newCSM
    var incoming = {};  // newCSM receiving: name → fromCSM
    var moveCount = 0;

    for (var mr = importHeaderRow + 1; mr < reportData.length; mr++) {
      var mRow = reportData[mr];
      var mName = String(mRow[rc.name] || '').trim();
      var mFrom = String(mRow[rc.currentCSM] || '').trim();
      var mTo = String(mRow[rc.newCSM] || '').trim();

      if (!mName || !mTo) continue;
      // Stop if we hit another section header (e.g., blank rows followed by non-data)
      if (mName === 'SF Record ID' || mName === 'Account SF Record ID') break;

      var mNameLower = mName.toLowerCase();
      outgoing[mNameLower] = { name: mName, to: mTo };
      if (!incoming[mNameLower]) {
        incoming[mNameLower] = { name: mName, from: mFrom };
      }
      moveCount++;
    }

    log_('Rep Notifications: parsed ' + moveCount + ' moves from "' + reportTabName + '"');

    // ── 4. Parse all accounts from BoB grouped by CSM ──
    var data = sourceSheet.getDataRange().getValues();
    var headerRow = -1;
    for (var r = 0; r < Math.min(data.length, 10); r++) {
      for (var c = 0; c < data[r].length; c++) {
        if (String(data[r][c]).indexOf('Account Name') >= 0) {
          headerRow = r;
          break;
        }
      }
      if (headerRow >= 0) break;
    }
    if (headerRow < 0) throw new Error('Could not find header row with "Account Name" in "' + sourceName + '".');

    var headers = data[headerRow];
    var colMap = buildBobColMap_(headers);

    // Build tenured CSM list (exclude departed)
    var activeTenured = [];
    for (var t = 0; t < BOOK_EXISTING_CSMS.length; t++) {
      if (BOOK_DEPARTED_CSMS.indexOf(BOOK_EXISTING_CSMS[t]) < 0) {
        activeTenured.push(BOOK_EXISTING_CSMS[t]);
      }
    }

    // Group accounts by CSM
    var csmBooks = {};
    for (var at = 0; at < activeTenured.length; at++) {
      csmBooks[activeTenured[at]] = [];
    }
    // Also init new hire buckets
    for (var nh = 0; nh < BOOK_NEW_HIRES.length; nh++) {
      csmBooks[BOOK_NEW_HIRES[nh].name] = [];
    }

    for (var i = headerRow + 1; i < data.length; i++) {
      var row = data[i];
      var acctName = getBobCol_(row, colMap, 'name');
      if (!acctName) continue;
      var acctCSM = getBobCol_(row, colMap, 'csm');
      if (csmBooks[acctCSM] !== undefined) {
        csmBooks[acctCSM].push({
          _row: row,
          _colMap: colMap,
          name: acctName,
          csm: acctCSM,
          arrNum: parseBobARR_(getBobCol_(row, colMap, 'arr'))
        });
      }
    }

    // ── 5. Create the standalone Google Sheet ──
    var stamp = Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd');
    var newSS = SpreadsheetApp.create('CSM Book Changes — The Great Shuffle (' + stamp + ')');
    var newSSUrl = newSS.getUrl();
    log_('Rep Notifications: created standalone sheet → ' + newSSUrl);

    var sheet1 = newSS.getSheetByName('Sheet1');

    // ── 6. Review headers ──
    var reviewHeaders = [
      'Account Name', 'Current ARR', 'Segment', 'Renewal Date', 'Renewal Quarter',
      '# CSM Transitions', 'Industry', 'Region', 'Installation Stage', 'Parent Account',
      '──', 'Status', 'Moving To / From', 'Notes'
    ];
    var COL_COUNT = reviewHeaders.length;

    var reviewKeyMap = [
      'name', 'arr', 'segment', 'renewal', 'renewal_q',
      'transitions', 'industry', 'region', 'install_stage', 'parent'
    ];

    var csmsWritten = 0;
    var csmNames = activeTenured.slice();
    // Add new hires at the end
    for (var nh2 = 0; nh2 < BOOK_NEW_HIRES.length; nh2++) {
      csmNames.push(BOOK_NEW_HIRES[nh2].name);
    }

    for (var ci = 0; ci < csmNames.length; ci++) {
      var cName = csmNames[ci];
      var accts = csmBooks[cName] || [];
      var isNewHire = BOOK_DEPARTED_CSMS.indexOf(cName) < 0 && activeTenured.indexOf(cName) < 0;

      // Build outgoing list (accounts leaving this CSM)
      var leaving = [];
      var staying = [];
      for (var a = 0; a < accts.length; a++) {
        var nameLower = accts[a].name.toLowerCase();
        if (outgoing[nameLower]) {
          leaving.push({ acct: accts[a], dest: outgoing[nameLower].to });
        } else {
          staying.push(accts[a]);
        }
      }

      // Build incoming list (accounts arriving to this CSM from the import)
      var arriving = [];
      for (var mk in incoming) {
        if (outgoing[mk] && outgoing[mk].to === cName) {
          arriving.push({
            name: incoming[mk].name,
            from: incoming[mk].from
          });
        }
      }

      // Skip CSMs with no accounts and no incoming
      if (accts.length === 0 && arriving.length === 0) continue;

      var tabName = cName;
      var sheet = newSS.insertSheet(tabName);

      // ── Summary header rows ──
      var summaryRows = [
        [cName + ' — Book Changes', '', '', '', '', '', '', '', '', '', '', '', '', ''],
        ['', '', '', '', '', '', '', '', '', '', '', '', '', ''],
        ['Current book: ' + accts.length + ' accounts', '',
         'Leaving: ' + leaving.length, '',
         'Arriving: ' + arriving.length, '',
         'Post-shuffle: ' + (accts.length - leaving.length + arriving.length) + ' accounts',
         '', '', '', '', '', '', ''],
        ['', '', '', '', '', '', '', '', '', '', '', '', '', '']
      ];
      sheet.getRange(1, 1, summaryRows.length, COL_COUNT).setValues(summaryRows);
      sheet.getRange(1, 1, 1, COL_COUNT).setFontSize(13).setFontWeight('bold');
      sheet.getRange(3, 1, 1, COL_COUNT).setFontWeight('bold').setFontColor('#555555');

      // ── Column headers ──
      var headerRowNum = 5;
      sheet.getRange(headerRowNum, 1, 1, COL_COUNT).setValues([reviewHeaders]).setFontWeight('bold');
      sheet.getRange(headerRowNum, 1, 1, 10).setBackground('#e8eaf6');
      sheet.getRange(headerRowNum, 11, 1, 1).setBackground('#9e9e9e');
      sheet.getRange(headerRowNum, 12, 1, 3).setBackground('#fff3e0');
      sheet.setFrozenRows(headerRowNum);

      var writeRow = headerRowNum + 1;

      // ── LEAVING section (yellow) ──
      if (leaving.length > 0) {
        leaving.sort(function(x, y) { return y.acct.arrNum - x.acct.arrNum; });

        // Section label
        sheet.getRange(writeRow, 1, 1, COL_COUNT).setValues([
          ['▼ LEAVING YOUR BOOK (' + leaving.length + ')', '', '', '', '', '', '', '', '', '', '', '', '', '']
        ]);
        sheet.getRange(writeRow, 1).setFontWeight('bold').setFontColor('#b71c1c');
        writeRow++;

        var leavingRows = [];
        for (var li = 0; li < leaving.length; li++) {
          var lAcct = leaving[li].acct;
          var lRow = [];
          for (var rk = 0; rk < reviewKeyMap.length; rk++) {
            var key = reviewKeyMap[rk];
            var idx = lAcct._colMap[key];
            lRow.push(idx !== undefined ? lAcct._row[idx] : '');
          }
          lRow.push('');  // separator
          lRow.push('LEAVING');
          lRow.push('→ ' + leaving[li].dest);
          lRow.push('');
          leavingRows.push(lRow);
        }

        sheet.getRange(writeRow, 1, leavingRows.length, COL_COUNT).setValues(leavingRows);
        sheet.getRange(writeRow, 1, leavingRows.length, COL_COUNT).setBackground('#fff9c4');
        sheet.getRange(writeRow, 2, leavingRows.length, 1).setNumberFormat('"$"#,##0');
        writeRow += leavingRows.length;

        // Spacer
        writeRow++;
      }

      // ── ARRIVING section (green) ──
      if (arriving.length > 0) {
        sheet.getRange(writeRow, 1, 1, COL_COUNT).setValues([
          ['▲ ARRIVING TO YOUR BOOK (' + arriving.length + ')', '', '', '', '', '', '', '', '', '', '', '', '', '']
        ]);
        sheet.getRange(writeRow, 1).setFontWeight('bold').setFontColor('#1b5e20');
        writeRow++;

        // For arriving accounts, we need to find them in the BoB data by name
        // They may be under a different CSM's book
        var arrivingRows = [];
        for (var ai = 0; ai < arriving.length; ai++) {
          var aNameLower = arriving[ai].name.toLowerCase();
          var foundRow = null;
          var foundMap = null;

          // Search all BoB data for this account
          for (var si = headerRow + 1; si < data.length; si++) {
            var sName = getBobCol_(data[si], colMap, 'name');
            if (sName && sName.toLowerCase() === aNameLower) {
              foundRow = data[si];
              foundMap = colMap;
              break;
            }
          }

          var aRow = [];
          var aIsOnboarding = false;
          if (foundRow) {
            for (var rk2 = 0; rk2 < reviewKeyMap.length; rk2++) {
              var key2 = reviewKeyMap[rk2];
              var idx2 = foundMap[key2];
              aRow.push(idx2 !== undefined ? foundRow[idx2] : '');
            }
            var aInstallStage = getBobCol_(foundRow, foundMap, 'install_stage');
            aIsOnboarding = aInstallStage && aInstallStage.toLowerCase().indexOf('learn') >= 0;
          } else {
            // Account not in BoB (e.g., from unassigned pool) — minimal row
            aRow.push(arriving[ai].name);
            for (var pad = 1; pad < reviewKeyMap.length; pad++) aRow.push('');
          }

          aRow.push('');  // separator
          aRow.push(aIsOnboarding ? 'ARRIVING + ONBOARDING' : 'ARRIVING');
          aRow.push('← ' + arriving[ai].from + (aIsOnboarding ? ' ⚠ Align with AM + intro to customer' : ''));
          aRow.push('');
          aRow._isOnboarding = aIsOnboarding;
          arrivingRows.push(aRow);
        }

        // Sort by ARR descending
        arrivingRows.sort(function(x, y) {
          var xArr = parseBobARR_(x[1]);
          var yArr = parseBobARR_(y[1]);
          return yArr - xArr;
        });

        sheet.getRange(writeRow, 1, arrivingRows.length, COL_COUNT).setValues(arrivingRows);
        for (var ahi = 0; ahi < arrivingRows.length; ahi++) {
          var arrColor = arrivingRows[ahi]._isOnboarding ? '#e3f2fd' : '#e8f5e9';  // blue if onboarding, green otherwise
          sheet.getRange(writeRow + ahi, 1, 1, COL_COUNT).setBackground(arrColor);
        }
        sheet.getRange(writeRow, 2, arrivingRows.length, 1).setNumberFormat('"$"#,##0');
        writeRow += arrivingRows.length;

        // Spacer
        writeRow++;
      }

      // ── STAYING section (no highlight) ──
      if (staying.length > 0) {
        staying.sort(function(x, y) { return y.arrNum - x.arrNum; });

        sheet.getRange(writeRow, 1, 1, COL_COUNT).setValues([
          ['● STAYING ON YOUR BOOK (' + staying.length + ')', '', '', '', '', '', '', '', '', '', '', '', '', '']
        ]);
        sheet.getRange(writeRow, 1).setFontWeight('bold').setFontColor('#37474f');
        writeRow++;

        // Split staying into onboarding vs regular
        var onboarding = [];
        var regular = [];
        for (var si2 = 0; si2 < staying.length; si2++) {
          var sAcct = staying[si2];
          var sInstallStage = getBobCol_(sAcct._row, sAcct._colMap, 'install_stage');
          var sIsOnboarding = sInstallStage && sInstallStage.toLowerCase().indexOf('learn') >= 0;
          if (sIsOnboarding) {
            onboarding.push(sAcct);
          } else {
            regular.push(sAcct);
          }
        }

        // Write onboarding accounts first (blue highlight)
        if (onboarding.length > 0) {
          onboarding.sort(function(x, y) { return y.arrNum - x.arrNum; });

          sheet.getRange(writeRow, 1, 1, COL_COUNT).setValues([
            ['◆ EXITING ONBOARDING — ACTION NEEDED (' + onboarding.length + ')', '', '', '', '', '', '', '', '', '', '', '', '', '']
          ]);
          sheet.getRange(writeRow, 1).setFontWeight('bold').setFontColor('#0d47a1');
          writeRow++;

          var onboardRows = [];
          for (var ob = 0; ob < onboarding.length; ob++) {
            var obAcct = onboarding[ob];
            var obRow = [];
            for (var rk4 = 0; rk4 < reviewKeyMap.length; rk4++) {
              var key4 = reviewKeyMap[rk4];
              var idx4 = obAcct._colMap[key4];
              obRow.push(idx4 !== undefined ? obAcct._row[idx4] : '');
            }
            obRow.push('');  // separator
            obRow.push('ONBOARDING');
            obRow.push('Align with AM + intro to customer');
            obRow.push('');
            onboardRows.push(obRow);
          }

          sheet.getRange(writeRow, 1, onboardRows.length, COL_COUNT).setValues(onboardRows);
          sheet.getRange(writeRow, 1, onboardRows.length, COL_COUNT).setBackground('#e3f2fd');
          sheet.getRange(writeRow, 2, onboardRows.length, 1).setNumberFormat('"$"#,##0');
          writeRow += onboardRows.length;
          writeRow++;
        }

        // Write regular staying accounts
        if (regular.length > 0) {
          regular.sort(function(x, y) { return y.arrNum - x.arrNum; });

          sheet.getRange(writeRow, 1, 1, COL_COUNT).setValues([
            ['● STAYING ON YOUR BOOK (' + regular.length + ')', '', '', '', '', '', '', '', '', '', '', '', '', '']
          ]);
          sheet.getRange(writeRow, 1).setFontWeight('bold').setFontColor('#37474f');
          writeRow++;
        }

        var stayingRows = [];
        for (var si3 = 0; si3 < regular.length; si3++) {
          var rAcct = regular[si3];
          var sRow = [];
          for (var rk3 = 0; rk3 < reviewKeyMap.length; rk3++) {
            var key3 = reviewKeyMap[rk3];
            var idx3 = rAcct._colMap[key3];
            sRow.push(idx3 !== undefined ? rAcct._row[idx3] : '');
          }
          sRow.push('');  // separator
          sRow.push('');  // status
          sRow.push('');  // moving to/from
          sRow.push('');  // notes
          stayingRows.push(sRow);
        }

        if (stayingRows.length > 0) {
          sheet.getRange(writeRow, 1, stayingRows.length, COL_COUNT).setValues(stayingRows);
          sheet.getRange(writeRow, 2, stayingRows.length, 1).setNumberFormat('"$"#,##0');
          writeRow += stayingRows.length;
        }
      }

      // ── Column widths ──
      sheet.setColumnWidth(1, 280);  // Account Name
      sheet.setColumnWidth(2, 110);  // ARR
      sheet.setColumnWidth(3, 100);  // Segment
      sheet.setColumnWidth(4, 110);  // Renewal Date
      sheet.setColumnWidth(5, 110);  // Renewal Quarter
      sheet.setColumnWidth(6, 80);   // Transitions
      sheet.setColumnWidth(7, 140);  // Industry
      sheet.setColumnWidth(8, 70);   // Region
      sheet.setColumnWidth(9, 120);  // Installation Stage
      sheet.setColumnWidth(10, 180); // Parent Account
      sheet.setColumnWidth(11, 20);  // Separator
      sheet.setColumnWidth(12, 90);  // Status
      sheet.setColumnWidth(13, 200); // Moving To/From
      sheet.setColumnWidth(14, 250); // Notes

      csmsWritten++;
    }

    // Delete default Sheet1
    if (sheet1 && newSS.getSheets().length > 1) {
      try { newSS.deleteSheet(sheet1); } catch (e) { /* ignore */ }
    }

    // ── 7. Instructions tab ──
    var instrSheet = newSS.insertSheet('Overview', 0);
    var instrRows = [
      ['CSM Book Changes — The Great Shuffle', '', '', '', ''],
      ['Generated: ' + timestamp_(), '', '', '', ''],
      ['Source of truth for moves: ' + reportTabName, '', '', '', ''],
      ['', '', '', '', ''],
      ['WHAT IS THIS?', '', '', '', ''],
      ['', '', '', '', ''],
      ['This sheet shows every CSM\'s book with changes from the Mid-Market rebalance.', '', '', '', ''],
      ['Each tab = one CSM. Sections within each tab:', '', '', '', ''],
      ['', '', '', '', ''],
      ['  ▼ LEAVING YOUR BOOK (yellow) — accounts moving to another CSM', '', '', '', ''],
      ['  ▲ ARRIVING TO YOUR BOOK (green) — accounts you\'re receiving', '', '', '', ''],
      ['  ◆ EXITING ONBOARDING (blue) — accounts in "Learn & Onboard" stage, need AM alignment + customer intro', '', '', '', ''],
      ['  ● STAYING ON YOUR BOOK (no highlight) — no change', '', '', '', ''],
      ['', '', '', '', ''],
      ['WHAT TO DO', '', '', '', ''],
      ['', '', '', '', ''],
      ['  1. Review your tab for the accounts leaving and arriving', '', '', '', ''],
      ['  2. Use the "Notes" column if you need to flag anything', '', '', '', ''],
      ['  3. SFDC updates will be handled by Alison — you do NOT need to change anything in Salesforce', '', '', '', ''],
      ['  4. For accounts LEAVING: prepare a brief handoff if the incoming CSM needs context', '', '', '', ''],
      ['  5. For accounts ARRIVING: review the account details and prepare for introductions', '', '', '', ''],
      ['', '', '', '', ''],
      ['SUMMARY', '', '', '', ''],
      ['Total moves: ' + moveCount, '', '', '', ''],
      ['', '', '', '', ''],
      ['Questions? Reach out to Manager A or Manager B.', '', '', '', ''],
    ];

    instrSheet.getRange(1, 1, instrRows.length, 5).setValues(instrRows);
    instrSheet.getRange(1, 1, 1, 5).setFontSize(14).setFontWeight('bold');
    instrSheet.getRange(5, 1, 1, 5).setFontSize(11).setFontWeight('bold');
    instrSheet.getRange(14, 1, 1, 5).setFontSize(11).setFontWeight('bold');
    instrSheet.getRange(22, 1, 1, 5).setFontSize(11).setFontWeight('bold');
    instrSheet.setColumnWidth(1, 700);

    ss.toast('Rep notification sheets created!', 'Done', 8);
    log_('Rep Notifications: complete — ' + csmsWritten + ' CSM tabs, ' + moveCount + ' moves');

    ui.alert(
      'Rep Notification Sheets Created!',
      csmsWritten + ' CSM tabs generated.\n' +
      moveCount + ' account moves sourced from "' + reportTabName + '".\n\n' +
      'Sheet URL:\n' + newSSUrl + '\n\n' +
      'Share individual tabs with each CSM or share the whole sheet with the team.',
      ui.ButtonSet.OK
    );

  } catch (e) {
    log_('Rep Notifications ERROR: ' + e.message);
    ui.alert('Error building rep notifications:\n\n' + e.message);
  }
}


// ── Standalone: Miranda Transition Plan ─────────────────────────────────────

/**
 * Build a standalone sheet showing where every one of Miranda's accounts is going.
 * Consolidates:
 *   1. Accounts moved to new hires (from book builder)
 *   2. Blocked accounts assigned to tenured CSMs (from assignment list logic)
 *   3. Accounts below ARR floor (Scaled — out of scope)
 *   4. Accounts blocked by parent rule or other constraints
 *
 * Output: one sheet Miranda/Taylor can use to track the full offload.
 */
function menuBuildMirandaTransition() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var sourceResp = ui.prompt(
    'Miranda Transition Plan',
    'Enter the tab name with the BoB Assessment data:',
    ui.ButtonSet.OK_CANCEL
  );
  if (sourceResp.getSelectedButton() !== ui.Button.OK) return;
  var sourceName = sourceResp.getResponseText().trim();
  if (!sourceName) return;

  var sourceSheet = ss.getSheetByName(sourceName);
  if (!sourceSheet) {
    ui.alert('Tab "' + sourceName + '" not found.');
    return;
  }

  ss.toast('Building Miranda transition plan...', 'Transition Plan', -1);
  log_('Miranda Transition: starting');

  try {
    // ── 1. Run book builder to get move decisions ──
    var result = runBookBuilder_(sourceSheet, BOOK_DEFAULT_PER_HIRE);

    // Map: account name → new hire name (for accounts that moved to new hires)
    var movedToNewHire = {};
    for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
      var hireName = BOOK_NEW_HIRES[h].name;
      var book = result.books[hireName] || [];
      for (var b = 0; b < book.length; b++) {
        if (book[b]._sourceCSM === 'Sample User') {
          movedToNewHire[book[b].name] = hireName;
        }
      }
    }

    // Map: account name → block reasons (for Miranda's blocked accounts)
    var blockedMap = {};
    for (var bl = 0; bl < result.blockedAccounts.length; bl++) {
      var ba = result.blockedAccounts[bl];
      if (ba._sourceCSM === 'Sample User') {
        blockedMap[ba.name] = {
          reasons: ba._blockReasons || [],
          renewalDate: ba.renewalDate,
          arrNum: ba.arrNum
        };
      }
    }

    // ── 2. Run assignment list logic for blocked accounts ──
    // Build capacity map same as menuBuildAssignmentList
    var capacity = {};
    var activeTenured = [];
    for (var t = 0; t < BOOK_EXISTING_CSMS.length; t++) {
      var tcsm = BOOK_EXISTING_CSMS[t];
      if (BOOK_DEPARTED_CSMS.indexOf(tcsm) >= 0) continue;
      activeTenured.push(tcsm);
      capacity[tcsm] = (result.csmStats[tcsm] && result.csmStats[tcsm].postArr) || 0;
    }
    var newHireNames = [];
    for (var nh = 0; nh < BOOK_NEW_HIRES.length; nh++) {
      newHireNames.push(BOOK_NEW_HIRES[nh].name);
      capacity[BOOK_NEW_HIRES[nh].name] = result.bookArr[BOOK_NEW_HIRES[nh].name] || 0;
    }

    var now = new Date();
    var MS_PER_MONTH = 1000 * 60 * 60 * 24 * 30.44;

    // Collect Miranda's blocked accounts for greedy assignment
    var toAssign = [];
    for (var acctName in blockedMap) {
      var info = blockedMap[acctName];
      var isEntPlus = info.reasons.indexOf('arr_enterprise_plus') >= 0;
      toAssign.push({
        name: acctName,
        arr: info.arrNum,
        renewalDate: info.renewalDate,
        reasons: info.reasons,
        isEnterprisePlus: isEntPlus
      });
    }

    // Sort by ARR desc for greedy balancing
    toAssign.sort(function(a, b) { return b.arr - a.arr; });

    var assignedTo = {};  // account name → CSM
    for (var a = 0; a < toAssign.length; a++) {
      var item = toAssign[a];
      if (item.isEnterprisePlus) {
        assignedTo[item.name] = '→ Enterprise team';
        continue;
      }
      // Below ARR floor — not assignable through normal channels
      if (item.arr < BOOK_ARR_FLOOR) {
        assignedTo[item.name] = '→ Scaled CS / TBD';
        continue;
      }
      // Greedy: pick CSM with lowest ARR load
      var pick = activeTenured[0];
      var pickArr = capacity[activeTenured[0]];
      for (var e = 1; e < activeTenured.length; e++) {
        if (capacity[activeTenured[e]] < pickArr) {
          pick = activeTenured[e];
          pickArr = capacity[activeTenured[e]];
        }
      }
      assignedTo[item.name] = pick;
      capacity[pick] += item.arr;
    }

    // ── 3. Parse ALL Miranda accounts from source ──
    // First pass: collect all accounts with ARR so we can greedy-assign unplaced ones
    var data = sourceSheet.getDataRange().getValues();
    var headerRow = -1;
    for (var r = 0; r < Math.min(data.length, 10); r++) {
      for (var c = 0; c < data[r].length; c++) {
        if (String(data[r][c]).indexOf('Account Name') >= 0) { headerRow = r; break; }
      }
      if (headerRow >= 0) break;
    }
    var headers = data[headerRow];
    var colMap = buildBobColMap_(headers);

    // Totango lookup for SF IDs
    var totangoLookup = buildTotangoLookup_();

    // Pre-scan to find unplaced accounts (moveable but not pulled into new hire books)
    // and assign them via greedy balancing before building the final output
    var unplacedAccts = [];
    for (var pre = headerRow + 1; pre < data.length; pre++) {
      var preRow = data[pre];
      var preCSM = getBobCol_(preRow, colMap, 'csm');
      if (preCSM !== 'Sample User') continue;
      var preName = getBobCol_(preRow, colMap, 'name');
      if (!preName) continue;
      var preArr = parseBobARR_(getBobCol_(preRow, colMap, 'arr'));
      // If not in new hire books AND not in blocked map AND >= ARR floor → unplaced moveable
      if (!movedToNewHire[preName] && !blockedMap[preName] && preArr >= BOOK_ARR_FLOOR) {
        unplacedAccts.push({ name: preName, arr: preArr });
      }
    }
    // Greedy-assign unplaced moveable accounts (these passed constraints but weren't pulled)
    unplacedAccts.sort(function(a, b) { return b.arr - a.arr; });
    for (var up = 0; up < unplacedAccts.length; up++) {
      var upAcct = unplacedAccts[up];
      if (upAcct.arr > BOOK_ARR_CEILING) {
        assignedTo[upAcct.name] = '→ Enterprise team';
        continue;
      }
      var upPick = activeTenured[0];
      var upPickArr = capacity[activeTenured[0]];
      for (var ue = 1; ue < activeTenured.length; ue++) {
        if (capacity[activeTenured[ue]] < upPickArr) {
          upPick = activeTenured[ue];
          upPickArr = capacity[activeTenured[ue]];
        }
      }
      assignedTo[upAcct.name] = upPick;
      capacity[upPick] += upAcct.arr;
    }

    var mirandaAccounts = [];
    for (var i = headerRow + 1; i < data.length; i++) {
      var row = data[i];
      var acctCSM = getBobCol_(row, colMap, 'csm');
      if (acctCSM !== 'Sample User') continue;

      var name = getBobCol_(row, colMap, 'name');
      if (!name) continue;

      var arr = parseBobARR_(getBobCol_(row, colMap, 'arr'));
      var renewalRaw = getBobCol_(row, colMap, 'renewal');
      var renewalDate = parseBobDate_(renewalRaw);
      var sfId = getBobCol_(row, colMap, 'sf_id');

      // Backfill SF ID from Totango
      if (!sfId) {
        var norm = normalizeName_(name);
        var tHit = totangoLookup[norm];
        if (tHit && tHit.accountId) sfId = tHit.accountId;
      }

      // Determine destination and type
      var destination = '';
      var transitionType = '';
      var blockReason = '';

      if (movedToNewHire[name]) {
        destination = movedToNewHire[name];
        transitionType = 'New Hire Book';
      } else if (assignedTo[name]) {
        destination = assignedTo[name];
        if (destination.indexOf('Enterprise') >= 0) {
          transitionType = 'Enterprise Escalation';
          blockReason = 'ARR > $105K';
        } else if (destination.indexOf('Scaled') >= 0) {
          transitionType = 'Scaled / Out of Scope';
          blockReason = 'ARR < $40K';
        } else {
          transitionType = 'Tenured CSM Assignment';
          var reasons = (blockedMap[name] && blockedMap[name].reasons) || [];
          blockReason = reasons.length > 0 ? reasons.map(function(r) {
            if (r === 'renewal_within_12mo') return 'Renewal < 12mo';
            if (r.indexOf('transitions') === 0) return 'Too many transitions';
            if (r === 'health_red') return 'Red health';
            if (r === 'csm_flagged_keep') return 'Flagged do-not-move';
            if (r.indexOf('parent_blocked') === 0) return 'Parent account blocked';
            return r;
          }).join(', ') : 'Moveable — excess capacity';
        }
      } else if (arr < BOOK_ARR_FLOOR) {
        destination = '→ Scaled CS / TBD';
        transitionType = 'Scaled / Out of Scope';
        blockReason = 'ARR < $40K';
      }

      mirandaAccounts.push({
        name: name,
        arr: arr,
        segment: deriveSegment_(arr),
        renewal: renewalRaw,
        renewalQ: getBobCol_(row, colMap, 'renewal_q'),
        renewalDate: renewalDate,
        destination: destination,
        transitionType: transitionType,
        blockReason: blockReason,
        industry: getBobCol_(row, colMap, 'industry'),
        parent: getBobCol_(row, colMap, 'parent'),
        sfId: sfId
      });
    }

    if (mirandaAccounts.length === 0) {
      ui.alert('No Sample User accounts found in the source tab.');
      return;
    }

    // ── 4. Sort by urgency then ARR ──
    mirandaAccounts.sort(function(a, b) {
      var aT = a.renewalDate ? a.renewalDate.getTime() : Infinity;
      var bT = b.renewalDate ? b.renewalDate.getTime() : Infinity;
      if (aT !== bT) return aT - bT;
      return b.arr - a.arr;
    });

    // ── 5. Create standalone sheet ──
    var stamp = Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd');
    var newSS = SpreadsheetApp.create('Sample User — Transition Plan (' + stamp + ')');
    var newSSUrl = newSS.getUrl();

    var sheet1 = newSS.getSheetByName('Sheet1');
    if (sheet1) sheet1.setName('Transition Plan');
    var sheet = newSS.getSheetByName('Transition Plan');

    // Headers
    var HEADERS = [
      'Urgency', 'Account Name', 'Current ARR', 'Segment',
      'Renewal Date', 'Renewal Quarter', 'Destination CSM',
      'Transition Type', 'Reason / Constraint', 'Industry',
      'Parent Account', 'Account SF Record ID', 'Status'
    ];
    var COL_COUNT = HEADERS.length;

    sheet.getRange(1, 1, 1, COL_COUNT).setValues([HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);

    // Urgency colors
    var URGENCY_COLORS = {
      'CRITICAL': '#fce8e6',
      'HIGH':     '#fef3cd',
      'MEDIUM':   '#fff9c4',
      'LOW':      '#e8f5e9',
      'NO DATE':  '#f3f3f3'
    };

    // Transition type colors (for Destination CSM column background)
    var TYPE_COLORS = {
      'New Hire Book':           '#c8e6c9',   // green — moving to new hire
      'Tenured CSM Assignment':  '#bbdefb',   // blue — going to existing rep
      'Enterprise Escalation':   '#e1bee7',   // purple — Enterprise team
      'Scaled / Out of Scope':   '#d7ccc8',   // brown/grey — out of scope
      'Needs Manual Review':     '#ffcdd2'    // red — unresolved
    };

    var rows = [];
    for (var ri = 0; ri < mirandaAccounts.length; ri++) {
      var ma = mirandaAccounts[ri];
      var urg = urgencyLabel_(ma.renewalDate);

      rows.push([
        urg,
        ma.name,
        ma.arr,
        ma.segment,
        ma.renewal,
        ma.renewalQ,
        ma.destination,
        ma.transitionType,
        ma.blockReason,
        ma.industry,
        ma.parent,
        ma.sfId,
        ''   // Status — Miranda/Taylor fill this (e.g., "Intro sent", "Handed off")
      ]);
    }

    sheet.getRange(2, 1, rows.length, COL_COUNT).setValues(rows);

    // Color rows by urgency
    for (var cr = 0; cr < rows.length; cr++) {
      var urgColor = URGENCY_COLORS[rows[cr][0]] || '#ffffff';
      sheet.getRange(cr + 2, 1, 1, 1).setBackground(urgColor);
    }

    // Color destination column by transition type
    for (var ct = 0; ct < rows.length; ct++) {
      var typeColor = TYPE_COLORS[rows[ct][7]] || '#ffffff';
      sheet.getRange(ct + 2, 7, 1, 2).setBackground(typeColor);
    }

    // Currency format
    sheet.getRange(2, 3, rows.length, 1).setNumberFormat('"$"#,##0');

    // Column widths
    sheet.setColumnWidth(1, 90);    // Urgency
    sheet.setColumnWidth(2, 260);   // Account Name
    sheet.setColumnWidth(3, 110);   // ARR
    sheet.setColumnWidth(4, 90);    // Segment
    sheet.setColumnWidth(5, 110);   // Renewal Date
    sheet.setColumnWidth(6, 110);   // Renewal Quarter
    sheet.setColumnWidth(7, 200);   // Destination CSM
    sheet.setColumnWidth(8, 170);   // Transition Type
    sheet.setColumnWidth(9, 200);   // Reason
    sheet.setColumnWidth(10, 140);  // Industry
    sheet.setColumnWidth(11, 180);  // Parent Account
    sheet.setColumnWidth(12, 160);  // SF ID
    sheet.setColumnWidth(13, 120);  // Status

    // ── 6. Add summary tab ──
    var summSheet = newSS.insertSheet('Summary', 0);

    // Count by transition type
    var typeCounts = {};
    var typeArr = {};
    for (var tc = 0; tc < mirandaAccounts.length; tc++) {
      var tt = mirandaAccounts[tc].transitionType;
      typeCounts[tt] = (typeCounts[tt] || 0) + 1;
      typeArr[tt] = (typeArr[tt] || 0) + mirandaAccounts[tc].arr;
    }

    // Count by urgency
    var urgCounts = {};
    for (var uc = 0; uc < mirandaAccounts.length; uc++) {
      var u = urgencyLabel_(mirandaAccounts[uc].renewalDate);
      urgCounts[u] = (urgCounts[u] || 0) + 1;
    }

    var summRows = [
      ['Sample User — Transition Plan', '', '', ''],
      ['Generated: ' + timestamp_(), '', '', ''],
      ['Total accounts: ' + mirandaAccounts.length, '', '', ''],
      ['', '', '', ''],
      ['TRANSITION BREAKDOWN', '', '', ''],
      ['Type', 'Accounts', 'Total ARR', '']
    ];

    var typeKeys = Object.keys(typeCounts).sort();
    for (var tk = 0; tk < typeKeys.length; tk++) {
      summRows.push([typeKeys[tk], typeCounts[typeKeys[tk]], '$' + formatNumber_(typeArr[typeKeys[tk]]), '']);
    }

    summRows.push(['', '', '', '']);
    summRows.push(['URGENCY BREAKDOWN', '', '', '']);
    var urgOrder = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'NO DATE'];
    for (var uo = 0; uo < urgOrder.length; uo++) {
      if (urgCounts[urgOrder[uo]]) {
        summRows.push([urgOrder[uo], urgCounts[urgOrder[uo]], '', '']);
      }
    }

    summRows.push(['', '', '', '']);
    summRows.push(['NEXT STEPS', '', '', '']);
    summRows.push(['1. CRITICAL/HIGH accounts — schedule intros ASAP', '', '', '']);
    summRows.push(['2. New Hire Book accounts — intros after new hires start', '', '', '']);
    summRows.push(['3. Enterprise/Scaled — coordinate with respective teams', '', '', '']);
    summRows.push(['4. Use "Status" column on Transition Plan tab to track handoffs', '', '', '']);

    summSheet.getRange(1, 1, summRows.length, 4).setValues(summRows);
    summSheet.getRange(1, 1, 1, 4).setFontSize(14).setFontWeight('bold');
    summSheet.getRange(5, 1, 1, 4).setFontWeight('bold');
    summSheet.getRange(6, 1, 1, 4).setFontWeight('bold');
    var urgBreakdownRow = 6 + typeKeys.length + 2;
    summSheet.getRange(urgBreakdownRow, 1, 1, 4).setFontWeight('bold');
    var nextStepsRow = urgBreakdownRow + urgOrder.length + 2;
    summSheet.getRange(nextStepsRow, 1, 1, 4).setFontWeight('bold');
    summSheet.setColumnWidth(1, 350);
    summSheet.setColumnWidth(2, 100);
    summSheet.setColumnWidth(3, 120);

    log_('Miranda Transition: complete — ' + mirandaAccounts.length + ' accounts, sheet → ' + newSSUrl);
    ss.toast('Miranda transition plan created!', 'Done', 8);

    ui.alert(
      'Miranda Transition Plan Created!',
      mirandaAccounts.length + ' accounts mapped.\n\n' +
      'Breakdown:\n' +
      typeKeys.map(function(k) { return '  • ' + k + ': ' + typeCounts[k] + ' accounts ($' + formatNumber_(typeArr[k]) + ')'; }).join('\n') +
      '\n\nSheet URL:\n' + newSSUrl + '\n\n' +
      'Share with Miranda and Taylor.\n' +
      'Use the "Status" column to track handoff progress.',
      ui.ButtonSet.OK
    );

  } catch (e) {
    log_('Miranda Transition ERROR: ' + e.message);
    ui.alert('Error building transition plan:\n\n' + e.message);
  }
}


// ═══════════════════════════════════════════════════════════════════════════
// SFDC IMPORT CONSOLIDATION
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Build a single "SFDC Import" tab consolidating all CSM reassignments from:
 *   1. New Hire Book tabs (3 tabs × ~52-59 accounts)
 *   2. CSM Assignment List 0420 tab (86+ accounts assigned to CSMs)
 *
 * Reads directly from the existing generated tabs — does NOT re-run any engine logic.
 *
 * Output columns:
 *   Account SF Record ID | Account Name | Current ARR | Current CSM | New CSM |
 *   New CSM Email | Source Tab | Segment | Region
 */
function menuBuildSFDCImport() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // ── 1. Find the CSM Assignment List tab (latest dated one) ──
  var sheets = ss.getSheets();
  var assignListTab = null;
  var assignListName = '';
  for (var s = 0; s < sheets.length; s++) {
    var sName = sheets[s].getName();
    if (sName.indexOf('CSM Assignment List') === 0) {
      // Pick the latest one (highest date suffix)
      if (!assignListTab || sName > assignListName) {
        assignListTab = sheets[s];
        assignListName = sName;
      }
    }
  }

  if (!assignListTab) {
    ui.alert('No "CSM Assignment List" tab found.\nRun "Build CSM Assignment List" first.');
    return;
  }

  // ── 2. Build email lookup from TEAM_ROSTER ──
  var emailLookup = {};
  var rosterNames = Object.keys(TEAM_ROSTER);
  for (var rn = 0; rn < rosterNames.length; rn++) {
    emailLookup[rosterNames[rn]] = TEAM_ROSTER[rosterNames[rn]].email;
  }

  // ── 3. Collect all records ──
  var allRows = [];     // each: { sfId, name, arr, currentCSM, newCSM, email, sourceTab, segment, region }
  var seen = {};        // sfId → true (dedup)

  // 3a. New Hire Book tabs
  for (var h = 0; h < BOOK_NEW_HIRES.length; h++) {
    var hireName = BOOK_NEW_HIRES[h].name;
    var tabName = TABS.BOOK_PREFIX + hireName;
    var bookSheet = ss.getSheetByName(tabName);
    if (!bookSheet || bookSheet.getLastRow() < 2) continue;

    var bookData = bookSheet.getDataRange().getValues();
    var bookColMap = buildBobColMap_(bookData[0]);

    for (var br = 1; br < bookData.length; br++) {
      var bRow = bookData[br];
      var bSfId = getBobCol_(bRow, bookColMap, 'sf_id');
      var bName = getBobCol_(bRow, bookColMap, 'name');
      if (!bName) continue;

      var bArr = parseBobARR_(getBobCol_(bRow, bookColMap, 'arr'));
      var bCurrentCSM = getBobCol_(bRow, bookColMap, 'csm');
      var bSegment = getBobCol_(bRow, bookColMap, 'segment') || getBobCol_(bRow, bookColMap, 'cust_segment');
      var bRegion = getBobCol_(bRow, bookColMap, 'region');

      var key = bSfId || bName;
      if (seen[key]) continue;
      seen[key] = true;

      allRows.push({
        sfId:       bSfId || '',
        name:       bName,
        arr:        bArr,
        currentCSM: bCurrentCSM || '',
        newCSM:     hireName,
        email:      emailLookup[hireName] || '',
        sourceTab:  tabName,
        segment:    bSegment || '',
        region:     bRegion || ''
      });
    }
  }

  // 3b. CSM Assignment List tab
  var alData = assignListTab.getDataRange().getValues();
  var alHeaders = alData[0];

  // Find column indices by header name
  var alCols = {};
  for (var ac = 0; ac < alHeaders.length; ac++) {
    var hdr = String(alHeaders[ac]).trim();
    if (hdr === 'Account SF Record ID') alCols.sfId = ac;
    if (hdr === 'Account Name') alCols.name = ac;
    if (hdr === 'Current ARR') alCols.arr = ac;
    if (hdr === 'Recommended CSM') alCols.newCSM = ac;
    if (hdr === 'Source / Current CSM') alCols.source = ac;
    if (hdr === 'Segment') alCols.segment = ac;
    if (hdr === 'Urgency') alCols.urgency = ac;
  }

  for (var ar = 1; ar < alData.length; ar++) {
    var aRow = alData[ar];
    var aNewCSM = String(aRow[alCols.newCSM] || '').trim();

    // Skip Enterprise team flags — those need manual routing, not SFDC bulk import
    if (!aNewCSM || aNewCSM.indexOf('→') === 0) continue;

    var aSfId = String(aRow[alCols.sfId] || '').trim();
    var aName = String(aRow[alCols.name] || '').trim();
    if (!aName) continue;

    var aKey = aSfId || aName;
    if (seen[aKey]) continue;
    seen[aKey] = true;

    var aArr = aRow[alCols.arr];
    if (typeof aArr === 'string') aArr = parseBobARR_(aArr);

    allRows.push({
      sfId:       aSfId,
      name:       aName,
      arr:        aArr || 0,
      currentCSM: String(aRow[alCols.source] || '').trim(),
      newCSM:     aNewCSM,
      email:      emailLookup[aNewCSM] || '',
      sourceTab:  assignListName,
      segment:    String(aRow[alCols.segment] || '').trim(),
      region:     ''
    });
  }

  if (allRows.length === 0) {
    ui.alert('No reassignment records found. Check that new hire book tabs and the assignment list exist.');
    return;
  }

  // ── 4. Sort: by New CSM, then ARR descending ──
  allRows.sort(function(a, b) {
    if (a.newCSM < b.newCSM) return -1;
    if (a.newCSM > b.newCSM) return 1;
    return b.arr - a.arr;
  });

  // ── 5. Write the SFDC Import tab ──
  var stamp = Utilities.formatDate(new Date(), 'America/New_York', 'MMdd');
  var outTabName = 'SFDC Import ' + stamp;
  archiveTabIfExists_(ss, outTabName);
  var outSheet = ss.insertSheet(outTabName);

  var HEADERS = [
    'Account SF Record ID', 'Account Name', 'Current ARR',
    'Current CSM', 'New CSM', 'New CSM Email',
    'Source Tab', 'Segment', 'Region'
  ];
  outSheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  outSheet.setFrozenRows(1);

  var outData = [];
  for (var o = 0; o < allRows.length; o++) {
    var rec = allRows[o];
    outData.push([
      rec.sfId, rec.name, rec.arr,
      rec.currentCSM, rec.newCSM, rec.email,
      rec.sourceTab, rec.segment, rec.region
    ]);
  }

  outSheet.getRange(2, 1, outData.length, HEADERS.length).setValues(outData);

  // Currency format for ARR
  outSheet.getRange(2, 3, outData.length, 1).setNumberFormat('"$"#,##0');

  // Column widths
  outSheet.setColumnWidth(1, 170);  // SF ID
  outSheet.setColumnWidth(2, 260);  // Account Name
  outSheet.setColumnWidth(3, 110);  // ARR
  outSheet.setColumnWidth(4, 180);  // Current CSM
  outSheet.setColumnWidth(5, 180);  // New CSM
  outSheet.setColumnWidth(6, 230);  // Email
  outSheet.setColumnWidth(7, 220);  // Source Tab
  outSheet.setColumnWidth(8, 100);  // Segment
  outSheet.setColumnWidth(9, 80);   // Region

  // Highlight rows missing SF ID
  var missingSfId = 0;
  for (var m = 0; m < outData.length; m++) {
    if (!outData[m][0]) {
      outSheet.getRange(m + 2, 1, 1, HEADERS.length).setBackground('#fce8e6');
      missingSfId++;
    }
  }

  ss.setActiveSheet(outSheet);

  // ── 6. Summary stats ──
  var csmCounts = {};
  var totalArr = 0;
  for (var sc = 0; sc < allRows.length; sc++) {
    var csm = allRows[sc].newCSM;
    if (!csmCounts[csm]) csmCounts[csm] = { count: 0, arr: 0 };
    csmCounts[csm].count++;
    csmCounts[csm].arr += allRows[sc].arr;
    totalArr += allRows[sc].arr;
  }

  var summaryLines = Object.keys(csmCounts).sort().map(function(c) {
    return '  • ' + c + ': ' + csmCounts[c].count + ' accounts ($' + formatNumber_(csmCounts[c].arr) + ')';
  });

  log_('SFDC Import: wrote ' + allRows.length + ' records to "' + outTabName + '"');

  ui.alert(
    'SFDC Import Complete',
    'Tab: "' + outTabName + '"\n\n' +
    'Total records: ' + allRows.length + '\n' +
    'Total ARR moving: $' + formatNumber_(totalArr) + '\n' +
    (missingSfId > 0 ? 'Missing SF IDs: ' + missingSfId + ' (highlighted red)\n\n' : '\n') +
    'By CSM:\n' + summaryLines.join('\n') + '\n\n' +
    'Send this tab to Alison for SFDC import.',
    ui.ButtonSet.OK
  );
}


/**
 * Build an "SFDC Import Report" tab — a cleaned-up, Alison-ready snapshot that:
 *   1. Reads the existing SFDC Import tab
 *   2. Removes known exclusions (no-ops, churned, etc.)
 *   3. Flags drift accounts with notes
 *   4. Adds a summary header and findings section
 *
 * Does NOT re-run any engine logic — reads only from existing tabs.
 */
function menuBuildSFDCReport() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // ── 1. Find the latest SFDC Import tab ──
  var sheets = ss.getSheets();
  var importTab = null;
  var importTabName = '';
  for (var s = 0; s < sheets.length; s++) {
    var sName = sheets[s].getName();
    if (sName.indexOf('SFDC Import') === 0 && sName.indexOf('Report') < 0) {
      if (!importTab || sName > importTabName) {
        importTab = sheets[s];
        importTabName = sName;
      }
    }
  }

  if (!importTab) {
    ui.alert('No "SFDC Import" tab found. Run "Build SFDC Import List" first.');
    return;
  }

  ss.toast('Building SFDC Import Report...', 'Report', -1);

  var importData = importTab.getDataRange().getValues();
  var importHeaders = importData[0];

  // Map column indices
  var ic = {};
  for (var ih = 0; ih < importHeaders.length; ih++) {
    var hdr = String(importHeaders[ih]).trim();
    if (hdr === 'Account SF Record ID') ic.sfId = ih;
    if (hdr === 'Account Name') ic.name = ih;
    if (hdr === 'Current ARR') ic.arr = ih;
    if (hdr === 'Current CSM') ic.currentCSM = ih;
    if (hdr === 'New CSM') ic.newCSM = ih;
    if (hdr === 'New CSM Email') ic.email = ih;
    if (hdr === 'Source Tab') ic.source = ih;
    if (hdr === 'Segment') ic.segment = ih;
    if (hdr === 'Region') ic.region = ih;
  }

  // ── 2. Define exclusions and flags ──
  // Accounts to REMOVE (no-ops, churned, no longer in SFDC)
  var REMOVE = {
    'example-account-01':  'No-op: already assigned to Morgan Blake (urgent assignment 4/20)',
    'varsity spirit':       'No-op: staying with Sample User per risk/relationship hold',
    'example-account-02': 'Churned: removed from SFDC (was on Dana Okafor book)',
    'moore belgium':        'Churned: ex-customer, no longer active',
    'example-account-03':     'No-op: example parent family — hard-assigned to Alex Rivera in SFDC (4/21)',
  };

  // Partial match removals (for names that may differ slightly)
  var REMOVE_SF_IDS = {
    '0013s00001B0qE6AAJ': "Churned: Lowe's Home Centers, LLC — ex-customer"
  };

  // Accounts to FLAG (drift — CSM changed since BoB was pulled)
  var DRIFT = {
    'example-account-04': 'DRIFT: Was Sample User → moved to Taylor Nguyen since BoB pull. Reassigning to Dana Okafor per plan.',
    'example-account-05': 'DRIFT: Was Unassigned Pool → picked up by Taylor Nguyen since BoB pull. Reassigning to Reese Nakamura per plan.',
    'example-account-06':                 'DRIFT: Was Unassigned Pool → assigned to Example CSM since BoB pull. Reassigning to Jamie Cortez per plan.'
  };

  // ── 3. Process rows ──
  var cleanRows = [];
  var removedRows = [];
  var flaggedRows = [];
  var csmCounts = {};
  var csmArr = {};
  var totalArr = 0;

  for (var r = 1; r < importData.length; r++) {
    var row = importData[r];
    var sfId = String(row[ic.sfId] || '').trim();
    var name = String(row[ic.name] || '').trim();
    var nameLower = name.toLowerCase();
    var arr = row[ic.arr] || 0;
    if (typeof arr === 'string') arr = parseFloat(arr.replace(/[$,]/g, '')) || 0;
    var newCSM = String(row[ic.newCSM] || '').trim();

    // Check removals
    var removeReason = REMOVE[nameLower] || REMOVE_SF_IDS[sfId] || null;
    if (removeReason) {
      removedRows.push([sfId, name, arr, String(row[ic.currentCSM] || ''), newCSM, removeReason]);
      continue;
    }

    // Check drift flags
    var driftNote = DRIFT[nameLower] || '';

    var outRow = [
      sfId,
      name,
      arr,
      String(row[ic.currentCSM] || ''),
      newCSM,
      String(row[ic.email] || ''),
      String(row[ic.segment] || ''),
      driftNote
    ];
    cleanRows.push(outRow);

    if (driftNote) flaggedRows.push(outRow);

    // Stats
    if (!csmCounts[newCSM]) { csmCounts[newCSM] = 0; csmArr[newCSM] = 0; }
    csmCounts[newCSM]++;
    csmArr[newCSM] += arr;
    totalArr += arr;
  }

  // ── 4. Write the report tab ──
  var stamp = Utilities.formatDate(new Date(), 'America/New_York', 'MMdd');
  var reportTabName = 'SFDC Import Report ' + stamp;
  archiveTabIfExists_(ss, reportTabName);
  var sheet = ss.insertSheet(reportTabName);

  var rowNum = 1;
  var MAX_COLS = 8;

  // ── Section 1: Header ──
  var pad = function(arr) { while (arr.length < MAX_COLS) arr.push(''); return arr; };

  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['SFDC Import Report — CSM Assignment Shuffle'])]);
  sheet.getRange(rowNum, 1).setFontSize(14).setFontWeight('bold');
  rowNum++;

  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['Generated: ' + timestamp_()])]);
  rowNum++;
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['Source: ' + importTabName])]);
  rowNum++;
  rowNum++;

  // ── Section 2: Summary Stats ──
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['SUMMARY'])]);
  sheet.getRange(rowNum, 1).setFontSize(12).setFontWeight('bold');
  rowNum++;

  var summaryRows = [
    pad(['Total records for import', cleanRows.length]),
    pad(['Total ARR moving', totalArr]),
    pad(['Records removed (see below)', removedRows.length]),
    pad(['Records flagged — CSM drift', flaggedRows.length]),
    pad(['']),
    pad(['CSM', 'Accounts', 'ARR'])
  ];

  // Sort CSMs by count descending
  var csmNames = Object.keys(csmCounts).sort(function(a, b) { return csmCounts[b] - csmCounts[a]; });
  for (var cn = 0; cn < csmNames.length; cn++) {
    summaryRows.push(pad([csmNames[cn], csmCounts[csmNames[cn]], csmArr[csmNames[cn]]]));
  }
  summaryRows.push(pad(['']));

  sheet.getRange(rowNum, 1, summaryRows.length, MAX_COLS).setValues(summaryRows);

  // Bold the CSM sub-header
  sheet.getRange(rowNum + 5, 1, 1, MAX_COLS).setFontWeight('bold');

  // Currency format for summary ARR
  sheet.getRange(rowNum, 2, 1, 1).setNumberFormat('"$"#,##0');
  for (var sf = 6; sf < summaryRows.length; sf++) {
    sheet.getRange(rowNum + sf, 3, 1, 1).setNumberFormat('"$"#,##0');
  }

  rowNum += summaryRows.length;

  // ── Section 3: Removed Records ──
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['EXCLUDED FROM IMPORT'])]);
  sheet.getRange(rowNum, 1).setFontSize(12).setFontWeight('bold');
  rowNum++;

  var removeHeaders = pad(['SF Record ID', 'Account Name', 'ARR', 'Current CSM', 'Was Assigned To', 'Reason']);
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([removeHeaders]).setFontWeight('bold');
  rowNum++;

  if (removedRows.length > 0) {
    var removeData = [];
    for (var rm = 0; rm < removedRows.length; rm++) {
      removeData.push(pad(removedRows[rm]));
    }
    sheet.getRange(rowNum, 1, removeData.length, MAX_COLS).setValues(removeData);
    // Highlight removed rows in light gray
    sheet.getRange(rowNum, 1, removeData.length, MAX_COLS).setBackground('#f3f3f3');
    sheet.getRange(rowNum, 3, removeData.length, 1).setNumberFormat('"$"#,##0');
    rowNum += removeData.length;
  }
  rowNum++;

  // ── Section 4: Drift Flags ──
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['CSM DRIFT — VERIFY BEFORE IMPORT'])]);
  sheet.getRange(rowNum, 1).setFontSize(12).setFontWeight('bold');
  rowNum++;

  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad([
    'These accounts changed CSM in SFDC since the BoB was pulled (April 8).',
    '', '', '', '', '', '', 'Review and confirm the new assignment is still desired.'
  ])]);
  rowNum++;

  var driftHeaders = pad(['SF Record ID', 'Account Name', 'ARR', 'Current CSM (BoB)', 'New CSM', 'Email', 'Segment', 'Note']);
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([driftHeaders]).setFontWeight('bold');
  rowNum++;

  if (flaggedRows.length > 0) {
    sheet.getRange(rowNum, 1, flaggedRows.length, MAX_COLS).setValues(flaggedRows);
    sheet.getRange(rowNum, 1, flaggedRows.length, MAX_COLS).setBackground('#fef3cd');
    sheet.getRange(rowNum, 3, flaggedRows.length, 1).setNumberFormat('"$"#,##0');
    rowNum += flaggedRows.length;
  }
  rowNum++;

  // ── Section 5: Context Notes ──
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['CONTEXT & NOTES'])]);
  sheet.getRange(rowNum, 1).setFontSize(12).setFontWeight('bold');
  rowNum++;

  var notes = [
    pad(['This import covers the "Great Shuffle" — redistributing CSM accounts across the NA Mid-Market team.']),
    pad(['']),
    pad(['What happened:']),
    pad(['  • 3 new hires (Riley Chen, Skyler Romero, Avery Kim) received starter books']),
    pad(['  • Sample User (departing) — 22 moveable accounts routed to Katie; blocked accounts to tenured reps']),
    pad(['  • John Patrick Kipe — 7 accounts assigned manually to Katie (not in this import)']),
    pad(['  • Unassigned Pool — 74 accounts distributed across tenured CSMs by ARR-balanced greedy algorithm']),
    pad(['']),
    pad(['Key constraints enforced:']),
    pad(['  • "Learn & Onboard" accounts (still in implementation) → tenured reps only']),
    pad(['  • example parent account family → no movement']),
    pad(['  • Enterprise/Strategic accounts ($105K+) → flagged for Enterprise team, not in this import']),
    pad(['  • Accounts with 4+ CSM transitions → blocked from movement']),
    pad(['  • Renewals within 12 months → weighted against movement']),
    pad(['']),
    pad(['Action for Alison:']),
    pad(['  1. Update "Customer Success Manager" field in SFDC for all records in the IMPORT DATA section below']),
    pad(['  2. Use the "New CSM" column as the target value']),
    pad(['  3. SF Record IDs are in column A for matching (1 record has no SF ID — match by name)']),
    pad(['  4. Drift accounts (yellow) — confirm with Manager A before updating if unsure']),
    pad(['  5. 8 Enterprise team accounts are NOT included — those are handled separately']),
  ];

  sheet.getRange(rowNum, 1, notes.length, MAX_COLS).setValues(notes);
  rowNum += notes.length;
  rowNum++;

  // ── Section 6: Import Data ──
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([pad(['IMPORT DATA (' + cleanRows.length + ' records)'])]);
  sheet.getRange(rowNum, 1).setFontSize(12).setFontWeight('bold');
  rowNum++;

  var dataHeaders = ['SF Record ID', 'Account Name', 'Current ARR', 'Current CSM', 'New CSM', 'New CSM Email', 'Segment', 'Notes'];
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setValues([dataHeaders]).setFontWeight('bold');
  sheet.getRange(rowNum, 1, 1, MAX_COLS).setBackground('#d9ead3');
  rowNum++;

  if (cleanRows.length > 0) {
    sheet.getRange(rowNum, 1, cleanRows.length, MAX_COLS).setValues(cleanRows);
    sheet.getRange(rowNum, 3, cleanRows.length, 1).setNumberFormat('"$"#,##0');

    // Highlight drift rows yellow
    for (var dr = 0; dr < cleanRows.length; dr++) {
      if (cleanRows[dr][7]) {  // has drift note
        sheet.getRange(rowNum + dr, 1, 1, MAX_COLS).setBackground('#fef3cd');
      }
    }

    // Highlight missing SF IDs red
    for (var mi = 0; mi < cleanRows.length; mi++) {
      if (!cleanRows[mi][0]) {
        sheet.getRange(rowNum + mi, 1, 1, 1).setBackground('#fce8e6');
      }
    }
  }

  // ── Formatting ──
  sheet.setColumnWidth(1, 170);  // SF ID
  sheet.setColumnWidth(2, 280);  // Account Name
  sheet.setColumnWidth(3, 110);  // ARR
  sheet.setColumnWidth(4, 180);  // Current CSM
  sheet.setColumnWidth(5, 180);  // New CSM
  sheet.setColumnWidth(6, 240);  // Email
  sheet.setColumnWidth(7, 100);  // Segment
  sheet.setColumnWidth(8, 400);  // Notes

  ss.setActiveSheet(sheet);
  log_('SFDC Import Report: wrote ' + cleanRows.length + ' clean records + ' + removedRows.length + ' excluded to "' + reportTabName + '"');

  ui.alert(
    'SFDC Import Report Complete',
    'Tab: "' + reportTabName + '"\n\n' +
    'Clean records for import: ' + cleanRows.length + '\n' +
    'Excluded: ' + removedRows.length + '\n' +
    'Flagged (drift): ' + flaggedRows.length + '\n\n' +
    'Share this tab with Alison.',
    ui.ButtonSet.OK
  );
}

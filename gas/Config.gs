/**
 * Config.gs — CSM Assignment Engine constants and configuration
 *
 * Central source of truth for ARR bands, partner channels, team roster,
 * scoring weights, and ScriptProperties helpers.
 *
 * Token storage: Totango API token lives in ScriptProperties (not source).
 * Run setTotangoToken() once from the Script Editor to store it.
 */

// ─── ScriptProperties helpers ───────────────────────────────────────────────

function getProperty_(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

function setProperty_(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, value);
}

function deleteProperty_(key) {
  PropertiesService.getScriptProperties().deleteProperty(key);
}

/**
 * Run once from Script Editor → Run → setTotangoToken_
 * Stores the token securely in ScriptProperties.
 */
function setTotangoToken() {
  var token = '{bcrypt}$REPLACE_WITH_YOUR_TOTANGO_TOKEN';
  setProperty_('TOTANGO_API_TOKEN', token);
  Logger.log('Totango API token stored in ScriptProperties.');
}

function getTotangoToken_() {
  var token = getProperty_('TOTANGO_API_TOKEN');
  if (!token) {
    throw new Error('Totango API token not found. Run setTotangoToken() first.');
  }
  return token;
}

// ─── API Config ─────────────────────────────────────────────────────────────

var TOTANGO_URL = 'https://api.totango.com/api/v1/search/accounts';

// ─── ARR-based segment bands ────────────────────────────────────────────────
// Source of truth for classification — matches import_sf_csv.py
var ARR_BANDS = [
  { label: 'Strategic',  min: 226000, max: null },
  { label: 'Enterprise', min: 105000, max: 225999 },
  { label: 'Major',      min:  40000, max: 104999 },
  { label: 'SMB',        min:      0, max:  39999 }
];

function deriveSegment_(arr) {
  if (arr === null || arr === undefined || isNaN(arr)) return 'Unknown';
  for (var i = 0; i < ARR_BANDS.length; i++) {
    var b = ARR_BANDS[i];
    if (arr >= b.min && (b.max === null || arr <= b.max)) return b.label;
  }
  return 'SMB';
}

// ─── Partner channel normalization ──────────────────────────────────────────
var PARTNER_CHANNELS = {
  'aws':          'AWS',
  'amazon':       'AWS',
  'ceridian':     'Dayforce',
  'dayforce':     'Dayforce',
  'carahsoft':    'Carahsoft',
  'atalent':      'aTalent',
  'up learning':  'Up Learning',
  'eskillz':      'eSkillz',
  'elb learning': 'ELB Learning',
  'opensesame':   'OpenSesame',
  'skillable':    'Skillable',
  'bluewater':    'Bluewater',
  'administrate': 'Administrate',
  'guykat':       'Guykat'
};

function normalizePartner_(raw) {
  if (!raw) return '';
  var p = raw.toLowerCase();
  var keys = Object.keys(PARTNER_CHANNELS);
  for (var i = 0; i < keys.length; i++) {
    if (p.indexOf(keys[i]) >= 0) return PARTNER_CHANNELS[keys[i]];
  }
  return 'Other Partner';
}

// ─── Manager view routing ───────────────────────────────────────────────────
// Pilot: All 12 CSMs are Mid-Market (John's 8 + Srishti's 4), handling Major accounts
// Enterprise/Strategic accounts → alert only (Srishti has unlisted Enterprise reps)
// Manager C → EMEA + APAC (all segments, not in pilot)

function managerView_(region, segment) {
  var r = (region || '').toUpperCase().trim();
  if (r === 'EMEA' || r === 'APAC') return 'Manager C';
  if (r === 'NA') {
    var s = (segment || '').trim();
    if (s === 'Enterprise' || s === 'Strategic') return 'Enterprise Alert';
    return 'Mid-Market';  // Major and below → pilot pool (both John + Srishti teams)
  }
  return 'Unknown';
}

// ─── Scoring weights ────────────────────────────────────────────────────────
var WEIGHTS = {
  volume:       0.35,
  arr:          0.25,
  renewal:      0.25,
  risk:         0.15,
  max_accounts: 65,
  max_arr:      6000000,
  renewals_per_quarter: 8,
  new_hire_months: 6
};

// ─── Team Roster ────────────────────────────────────────────────────────────
var TEAM_ROSTER = {
  'Alex Rivera':            { email: 'alex.rivera@example-csm.com',         title: 'CSM - Major',            startDate: '2023-01-17', manager: 'Manager A' },
  'Jordan Ellis':      { email: 'jordan.ellis@example-csm.com',   title: 'CSM',                    startDate: '2024-09-13', manager: 'Manager A' },
  'Morgan Blake':         { email: 'morgan.blake@example-csm.com',      title: 'CSM',                    startDate: '2025-08-22', manager: 'Manager A' },
  'Taylor Nguyen':         { email: 'taylor.nguyen@example-csm.com',      title: 'CSM',                    startDate: '2024-10-25', manager: 'Manager A' },
  'Casey Patel':    { email: 'casey.patel@example-csm.com', title: 'CSM',                    startDate: '2024-01-02', manager: 'Manager A' },
  'Dana Okafor':       { email: 'dana.okafor@example-csm.com',    title: 'CSA',                    startDate: '2021-11-09', manager: 'Manager A' },
  'Riley Chen':         { email: 'riley.chen@example-csm.com',      title: 'CSM (new hire)',         startDate: '2026-02-18', manager: 'Manager A' },
  'Skyler Romero': { email: 'skyler.romero@example-csm.com',      title: 'CSM - Mid-Market (new)', startDate: '2026-02-26', manager: 'Manager A' },
  'Avery Kim': { email: 'avery.kim@example-csm.com', title: 'CSM - Mid-Market (new)', startDate: '2026-03-11', manager: 'Manager A' },
  'Quinn Hartley':        { email: 'quinn.hartley@example-csm.com',     title: 'CSM - Major',            startDate: '2024-04-02', manager: 'Manager B' },
  'Reese Nakamura':     { email: 'reese.nakamura@example-csm.com',  title: 'CSM',                    startDate: '2024-10-15', manager: 'Manager B' },
  'Jamie Cortez':       { email: 'jamie.cortez@example-csm.com',     title: 'CSM - Major',            startDate: '2023-02-14', manager: 'Manager B' },
  'Drew Sandoval':         { email: 'drew.sandoval@example-csm.com',      title: 'Sr. CSM',                startDate: '2023-04-04', manager: 'Manager B' }
};

var POOL_NAMES = ['CSM NA POOL', 'CSM EMEA POOL'];

// ─── Totango query config ───────────────────────────────────────────────────
var TOTANGO_QUERY_FIELDS = [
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

var TOTANGO_QUERY_TERMS = [
  { type: 'string_attribute', attribute: 'Account Type', in_list: ['Customer'] },
  { type: 'string_attribute', attribute: 'Status', in_list: ['Paying'] },
  { type: 'string_attribute', attribute: 'Customer_Segment__c', in_list: ['Enterprise', 'Major', 'Strategic'] }
];

// ─── Tab names (single source of truth for all modules) ─────────────────────
var TABS = {
  UNASSIGNED:       'Unassigned Pool',
  PORTFOLIOS:       'CSM Portfolios',
  TOTANGO_RAW:      'Totango Accounts',
  HISTORY:          'Assignment History',
  STAGING:          'Assignment Staging',
  CONFIG:           'Config & Weights',
  PARTNER_PIPELINE: 'Partner Pipeline',
  ROSTER:           'CSM Roster',
  TOTANGO_SETTINGS: 'Totango API Settings',
  CSV_LOG:          'CSV Upload Log',
  SCORING_DEBUG:    'Scoring Debug',
  LOGS:             'Logs',
  BOOK_PREFIX:      'New Hire Book — ',
  BOOK_SUMMARY:     'Book Builder Summary',
  CSM_QUEUE:        'CSM Assignment Queue',
  PROJECTION:       'Portfolio Projection'
};

// ─── Utility: date helpers ──────────────────────────────────────────────────

function getQuarter_(dateStr) {
  if (!dateStr) return null;
  var d = new Date(dateStr);
  if (isNaN(d.getTime())) return null;
  return d.getFullYear() + '-Q' + (Math.floor(d.getMonth() / 3) + 1);
}

function isNewHire_(startDate) {
  if (!startDate) return false;
  var start = new Date(startDate);
  var now = new Date();
  var diffMs = now.getTime() - start.getTime();
  var diffMonths = diffMs / (1000 * 60 * 60 * 24 * 30.44);
  return diffMonths < WEIGHTS.new_hire_months;
}

function normalizeName_(name) {
  if (!name) return '';
  return name.toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function timestamp_() {
  return Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd HH:mm:ss');
}

function log_(message) {
  Logger.log(message);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(TABS.LOGS);
    if (sheet) {
      sheet.appendRow([timestamp_(), message]);
    }
  } catch (e) {
    // Silent — logs tab may not exist yet
  }
}

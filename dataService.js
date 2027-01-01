'use strict';
require('dotenv').config();

const axios = require('axios');
const AdmZip = require('adm-zip');
const xml2js = require('xml2js');
const { parseReport } = require('./parser');
const { createInsights } = require('./insights');
const { fetchSenate } = require('./senate');
// No yahoo-finance2 — use Yahoo Finance chart API directly via axios
const fs = require('fs');
const path = require('path');

// ─── Config ────────────────────────────────────────────────────────────────

const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
// Bump when parsing changes: older trades are then re-read from their PDFs.
const PARSER_VERSION = 2;
const FETCH_CONCURRENCY = parseInt(process.env.FETCH_CONCURRENCY || '6'); // filings at once
const SAVE_EVERY = 25;
const CACHE_FILE = path.join(CACHE_DIR, 'trades.json');
const LEGISLATORS_FILE = path.join(CACHE_DIR, 'legislators.json');
const PROCESSED_FILE = path.join(CACHE_DIR, `processed-v${PARSER_VERSION}.json`); // tracks which docIds are done
const PAPER_FILE = path.join(CACHE_DIR, 'paper.json'); // scanned filings with no text

const YEARS_START = parseInt(process.env.YEARS_START || '2025');
// Unset = the current year, worked out on each use so a long-running server rolls over.
const yearsEnd = () => parseInt(process.env.YEARS_END || new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date()));
const CACHE_REFRESH_HOURS = parseFloat(process.env.CACHE_REFRESH_HOURS || '0');
const FETCH_DELAY_MS = parseInt(process.env.FETCH_DELAY_MS || '500');
const PRICE_CONCURRENCY = parseInt(process.env.PRICE_CONCURRENCY || '3');

const BASE_URL = 'https://disclosures-clerk.house.gov/public_disc';
const LEGISLATORS_CURRENT_URL = 'https://unitedstates.github.io/congress-legislators/legislators-current.json';
const LEGISLATORS_HISTORICAL_URL = 'https://unitedstates.github.io/congress-legislators/legislators-historical.json';

// ─── State ─────────────────────────────────────────────────────────────────

let fetchStatus = { running: false, progress: '', error: null, startedAt: null };
let priceCache = {}; // in-memory: ticker+date -> price

// ─── Helpers ───────────────────────────────────────────────────────────────

function ensureCacheDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function loadJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (_) {}
  return fallback;
}

function saveJson(file, data) {
  // Write then rename, so a restart mid-write can't leave a truncated file.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), 'utf-8');
  fs.renameSync(`${file}.tmp`, file);
}

// House reports use fixed bands. When a range wraps onto a second line in the PDF
// only its lower bound is parsed, so restore the band from that.
const AMOUNT_BANDS = {
  '$1,001': '$15,000', '$15,001': '$50,000', '$50,001': '$100,000', '$100,001': '$250,000',
  '$250,001': '$500,000', '$500,001': '$1,000,000', '$1,000,001': '$5,000,000',
  '$5,000,001': '$25,000,000', '$25,000,001': '$50,000,000',
};

function completeAmount(trade) {
  const tx = trade.transaction;
  const low = tx?.amount?.replace(/\s*-\s*$/, '').trim();
  const high = AMOUNT_BANDS[low];
  if (!high) return trade;
  const amount = `${low} - ${high}`;
  const { min, max } = parseAmountRange(amount);
  return { ...trade, transaction: { ...tx, amount, amountMin: min, amountMax: max } };
}

// Parse "$1,001 - $15,000" or "Over $5,000,000" into { min, max }
function parseAmountRange(str) {
  if (!str) return { min: null, max: null };
  str = str.replace(/,/g, '');
  const over = str.match(/[Oo]ver\s*\$?([\d]+)/);
  if (over) return { min: parseInt(over[1]), max: null };
  const range = str.match(/\$([\d]+)\s*-\s*\$([\d]+)/);
  if (range) return { min: parseInt(range[1]), max: parseInt(range[2]) };
  const single = str.match(/\$([\d]+)/);
  if (single) return { min: parseInt(single[1]), max: parseInt(single[1]) };
  return { min: null, max: null };
}

// Parse "MM/DD/YYYY" -> "YYYY-MM-DD"
function normalizeDate(str) {
  if (!str) return null;
  const m = str.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

// ─── Asset Types (from tradetypes.csv) ─────────────────────────────────────

function loadAssetTypes() {
  const csvPath = path.join(__dirname, 'tradetypes.csv');
  const types = {};
  if (!fs.existsSync(csvPath)) return types;
  const lines = fs.readFileSync(csvPath, 'utf-8').split('\n').slice(1); // skip header
  for (const line of lines) {
    if (!line.trim()) continue;
    // format: symbol,type  (type may contain commas, so only split on first)
    const idx = line.indexOf(',');
    if (idx < 0) continue;
    const symbol = line.slice(0, idx).trim();
    const type = line.slice(idx + 1).trim();
    types[symbol] = type;
  }
  return types;
}

// ─── Transaction Types (hardcoded — these never change) ─────────────────────
// These are the action codes that appear in the PTR PDF (P, S, E, etc.)

const TX_TYPES = {
  'P':           { description: 'Purchase',                              category: 'buy' },
  'S':           { description: 'Sale (Full)',                           category: 'sell' },
  'S (partial)': { description: 'Sale (Partial)',                        category: 'sell' },
  'E':           { description: 'Exchange',                              category: 'exchange' },
  'G':           { description: 'Gift',                                  category: 'gift' },
  'M':           { description: 'Merger / Acquisition',                  category: 'corporate_action' },
  'C':           { description: 'Conversion',                            category: 'corporate_action' },
  'T':           { description: 'Transfer',                              category: 'transfer' },
  'D':           { description: 'Dividend Reinvestment',                 category: 'dividend' },
  'W':           { description: 'Will / Inheritance / Trust Distribution', category: 'inheritance' },
  'HS':          { description: 'Hard Sale',                             category: 'sell' },
  'HE':          { description: 'Hard Exchange',                         category: 'exchange' },
  'HP':          { description: 'Hard Purchase',                         category: 'buy' },
  'O':           { description: 'Other',                                 category: 'other' },
};

let ASSET_TYPES = {};

// ─── Legislators ───────────────────────────────────────────────────────────

async function fetchLegislators() {
  fetchStatus.progress = 'Fetching legislators data...';
  console.log('[legislators] Downloading current + historical legislator data...');
  try {
    const [current, historical] = await Promise.all([
      axios.get(LEGISLATORS_CURRENT_URL, { timeout: 30000 }),
      axios.get(LEGISLATORS_HISTORICAL_URL, { timeout: 30000 }),
    ]);
    const combined = [...current.data, ...historical.data];
    ensureCacheDir();
    saveJson(LEGISLATORS_FILE, combined);
    console.log(`[legislators] Loaded ${current.data.length} current + ${historical.data.length} historical = ${combined.length} total`);
    return combined;
  } catch (err) {
    console.warn('[legislators] Fetch failed, using cached if available:', err.message);
    const cached = loadJson(LEGISLATORS_FILE, []);
    console.log(`[legislators] Using cached: ${cached.length} records`);
    return cached;
  }
}

function parseLegislatorState(stateDst) {
  if (!stateDst) return { state: null, district: null };
  const m = stateDst.match(/^([A-Z]{2})(\d+)?$/);
  if (!m) return { state: stateDst.slice(0, 2), district: null };
  return { state: m[1], district: m[2] ? parseInt(m[2]) : null };
}

function matchLegislator(legislators, firstName, lastName, stateDst) {
  if (!legislators || !legislators.length) return null;
  const { state, district } = parseLegislatorState(stateDst);
  const lastLower = (lastName || '').toLowerCase().trim();
  const firstLower = (firstName || '').toLowerCase().trim().split(/[\s.]+/)[0]; // first token

  // Score each legislator
  let best = null;
  let bestScore = 0;

  for (const leg of legislators) {
    const legLast = (leg.name.last || '').toLowerCase();
    const legFirst = (leg.name.first || '').toLowerCase().split(/[\s.]+/)[0];

    if (legLast !== lastLower) continue;

    let score = 1;
    if (legFirst === firstLower || legFirst.startsWith(firstLower) || firstLower.startsWith(legFirst)) score += 2;

    const terms = leg.terms || [];
    for (const t of terms) {
      if (t.state === state) {
        score += 1;
        if (district && t.district === district) score += 2;
        break;
      }
    }

    if (score > bestScore) { bestScore = score; best = leg; }
  }

  if (bestScore >= 2) return best;

  // Filers add titles, accents and married names ("Neal Dunn MD, FACS"), so fall
  // back to a surname found anywhere in the name, within the same seat.
  const plain = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[^a-z ]/g, '');
  const name = ` ${plain(`${firstName} ${lastName}`)} `;
  const seated = legislators.filter((leg) => leg.terms?.some((t) => t.type === 'rep' && t.state === state && (t.district || 0) === (district || 0) && t.end >= '2020') && name.includes(` ${plain(leg.name.last)} `));
  return seated.length === 1 ? seated[0] : null;
}

function extractLegislatorInfo(leg, stateDst) {
  if (!leg) return null;
  const { state, district } = parseLegislatorState(stateDst);

  // Find most recent term with a phone number
  const terms = (leg.terms || []).slice().reverse();
  const latestTerm = terms[0] || {};
  const termWithPhone = terms.find(t => t.phone) || {};

  // Find party from most recent term
  const party = latestTerm.party || null;

  return {
    bioguideId: leg.id?.bioguide || null,
    name: leg.name?.official_full || `${leg.name?.first} ${leg.name?.last}`,
    firstName: leg.name?.first || null,
    lastName: leg.name?.last || null,
    state: state || latestTerm.state || null,
    district: district || latestTerm.district || null,
    party,
    phone: termWithPhone.phone || null,
    gender: leg.bio?.gender || null,
    birthday: leg.bio?.birthday || null,
    terms: leg.terms || [],
  };
}

// ─── PDF Parsing ────────────────────────────────────────────────────────────

async function downloadPdf(docId, year) {
  const url = `${BASE_URL}/ptr-pdfs/${year}/${docId}.pdf`;
  try {
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
    return Buffer.from(res.data);
  } catch (err) {
    if (err.response?.status === 404) return null; // not a PTR filing
    throw err;
  }
}

async function parseFiling(pdfBuffer, filingInfo) {
  const { hasText, rows } = await parseReport(pdfBuffer);
  const trades = rows.filter(r => r.assetType).map((row, i) => {
    const typeInfo = TX_TYPES[row.type] || { description: row.type, category: 'other' };
    const { min, max } = parseAmountRange(row.amount);
    return {
      id: `${filingInfo.docId}-${i + 1}`,
      v: PARSER_VERSION,
      owner: row.owner,
      asset: { name: row.name, ticker: row.ticker, type: row.assetType, typeDescription: ASSET_TYPES[row.assetType] || null },
      transaction: {
        type: row.type,
        description: typeInfo.description,
        category: typeInfo.category,
        tradeDate: normalizeDate(row.tradeDate),
        notificationDate: normalizeDate(row.notificationDate),
        filingDate: normalizeDate(filingInfo.filingDate),
        amount: row.amount,
        amountMin: min,
        amountMax: max,
        capitalGains: null,
        price: null,
        note: row.note,
        amended: row.amended,
      },
      filing: { docId: filingInfo.docId, year: filingInfo.year, pdfUrl: `${BASE_URL}/ptr-pdfs/${filingInfo.year}/${filingInfo.docId}.pdf` },
      person: filingInfo.legislatorInfo || null,
    };
  });
  return { hasText, trades };
}

// An amended row replaces the same trade in an earlier filing.
function dropAmended(trades) {
  const key = t => [t.person?.bioguideId || t.person?.name, t.asset.name, t.transaction.tradeDate, t.transaction.type].join('|');
  const latest = new Map();
  for (const t of trades) if (t.transaction.amended && (!latest.has(key(t)) || t.filing.docId > latest.get(key(t)))) latest.set(key(t), t.filing.docId);
  return latest.size ? trades.filter(t => !(t.filing.docId < latest.get(key(t)))) : trades;
}

// ─── Yahoo Finance (direct chart API) ──────────────────────────────────────

async function getStockPrice(ticker, dateStr) {
  if (!ticker || !dateStr) return null;
  const key = `${ticker}:${dateStr}`;
  if (priceCache[key] !== undefined) return priceCache[key];

  // Yahoo Finance uses hyphens for class shares: BRK.B → BRK-B, BF.B → BF-B
  const yhTicker = ticker.replace(/\.([A-Z])$/, '-$1');

  try {
    // Search a 6-day window centred around the trade date to catch weekends/holidays
    const date = new Date(dateStr + 'T12:00:00Z');
    const p1 = Math.floor(date.getTime() / 1000) - 86400;       // 1 day before
    const p2 = Math.floor(date.getTime() / 1000) + (5 * 86400); // 5 days after
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yhTicker)}?interval=1d&period1=${p1}&period2=${p2}`;

    const res = await axios.get(url, {
      timeout: 15000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; traded-on-the-hill/1.0)' },
    });

    const result = res.data?.chart?.result?.[0];
    if (!result) { priceCache[key] = null; return null; }

    const timestamps = result.timestamp || [];
    const closes = result.indicators?.quote?.[0]?.close || [];
    const targetTs = Math.floor(date.getTime() / 1000);

    // Find the first trading day on or after the target date (within window)
    for (let i = 0; i < timestamps.length; i++) {
      if (timestamps[i] >= targetTs - 86400 && closes[i] != null) {
        const price = Math.round(closes[i] * 100) / 100;
        priceCache[key] = price;
        return price;
      }
    }

    priceCache[key] = null;
    return null;
  } catch (err) {
    if (process.env.DEBUG) console.warn(`  [price] ${ticker} fetch error: ${err.message}`);
    priceCache[key] = null;
    return null;
  }
}

// Fetch prices in batches to avoid rate limiting
async function enrichPrices(trades) {
  const stockTrades = trades.filter(t => t.asset.ticker && t.transaction.tradeDate);
  if (stockTrades.length === 0) return;
  console.log(`  [prices] Fetching prices for ${stockTrades.length} stock trades...`);
  let i = 0;
  let fetched = 0;
  let failed = 0;
  while (i < stockTrades.length) {
    const batch = stockTrades.slice(i, i + PRICE_CONCURRENCY);
    await Promise.all(batch.map(async t => {
      const price = await getStockPrice(t.asset.ticker, t.transaction.tradeDate);
      t.transaction.price = price;
      if (price !== null) {
        fetched++;
        console.log(`  [price] ${t.asset.ticker} on ${t.transaction.tradeDate} → $${price.toFixed(2)}`);
      } else {
        failed++;
        console.log(`  [price] ${t.asset.ticker} on ${t.transaction.tradeDate} → not found`);
      }
    }));
    i += PRICE_CONCURRENCY;
    if (i < stockTrades.length) await sleep(300);
  }
  console.log(`  [prices] Done: ${fetched} fetched, ${failed} not found`);
}

// ─── Fetching Pipeline ──────────────────────────────────────────────────────

async function fetchAndParseYear(year, legislators, processedIds) {
  const trades = [];
  fetchStatus.progress = `Downloading ${year} disclosure index...`;

  let xmlContent;
  try {
    const res = await axios.get(`${BASE_URL}/financial-pdfs/${year}FD.zip`, {
      responseType: 'arraybuffer',
      timeout: 60000,
    });
    const zip = new AdmZip(Buffer.from(res.data));
    const xmlEntry = zip.getEntries().find(e => e.entryName.endsWith('.xml') || e.entryName.endsWith('FD.xml'));
    if (!xmlEntry) { console.warn(`No XML found in ${year} zip`); return trades; }
    xmlContent = xmlEntry.getData().toString('utf-8');
  } catch (err) {
    console.warn(`Failed to download ${year} zip:`, err.message);
    return trades;
  }

  // Parse XML
  const parsed = await xml2js.parseStringPromise(xmlContent, { explicitArray: false, trim: true });
  const root = parsed?.FinancialDisclosure || parsed?.NewDataSet || parsed;
  let members = root?.Member || [];
  if (!Array.isArray(members)) members = [members];

  // Only PTR filings (FilingType = P) have trade-level data in ptr-pdfs
  const ptrMembers = members.filter(m => m.FilingType === 'P' && m.DocID);
  const skipCount = ptrMembers.filter(m => processedIds.has(String(m.DocID).trim())).length;
  console.log(`\n[${year}] ${ptrMembers.length} PTR filings found, ${skipCount} already cached, ${ptrMembers.length - skipCount} to process`);
  fetchStatus.progress = `${year}: 0/${ptrMembers.length} PTR filings processed`;

  let yearTradeCount = 0;
  let yearProcessed = 0;

  const queue = ptrMembers.filter(m => !processedIds.has(String(m.DocID).trim()));
  const store = loadJson(CACHE_FILE, { metadata: {}, trades: [] });
  let unsaved = [];

  // The cache is large, so it's written once per batch, not once per filing.
  function flush() {
    const ids = new Set(unsaved.map(u => u.docId));
    // Replaces any rows an older parser saved for these filings.
    store.trades = store.trades.filter(t => !ids.has(t.filing?.docId)).concat(unsaved.flatMap(u => u.trades));
    store.metadata.status = 'in_progress';
    store.metadata.lastUpdated = new Date().toISOString();
    saveJson(CACHE_FILE, store);
    saveJson(PROCESSED_FILE, [...processedIds]);
    unsaved = [];
  }

  async function processFiling(m) {
    const docId = String(m.DocID).trim();
    const label = `${m.First} ${m.Last} (${m.StateDst || '?'})`;
    try {
      const pdfBuffer = await downloadPdf(docId, year);
      if (!pdfBuffer) return console.log(`[${year}] ${docId} — ${label}: PDF 404 (skip)`);

      const legislator = matchLegislator(legislators, m.First, m.Last, m.StateDst);
      const person = extractLegislatorInfo(legislator, m.StateDst) || {
        bioguideId: null,
        name: `${m.Prefix || ''} ${m.First} ${m.Last}`.trim(),
        firstName: m.First,
        lastName: m.Last,
        state: m.StateDst?.slice(0, 2) || null,
        district: m.StateDst?.length > 2 ? parseInt(m.StateDst.slice(2)) : null,
        party: null,
        phone: null,
        gender: null,
        birthday: null,
        terms: [],
      };

      const filingInfo = { docId, year, filingDate: m.FilingDate, legislatorInfo: person };
      const { hasText, trades: fileTrades } = await parseFiling(pdfBuffer, filingInfo);
      if (!hasText) recordPaper(filingInfo, person);
      await enrichPrices(fileTrades);

      unsaved.push({ docId, trades: fileTrades });
      processedIds.add(docId);
      trades.push(...fileTrades);
      yearTradeCount += fileTrades.length;
      yearProcessed++;
      fetchStatus.progress = `${year}: ${yearProcessed}/${queue.length} — ${label}`;
      console.log(`[${year}] [${yearProcessed}/${queue.length}] ${docId} — ${label}: ${fileTrades.length} trade(s) parsed`);
      if (unsaved.length >= SAVE_EVERY) flush();
    } catch (err) {
      console.log(`[${year}] ${docId} — ${label}: ERROR: ${err.message}`);
      if (process.env.DEBUG) console.error(err.stack);
      // Not marked processed, so the next refresh retries it.
    }
  }

  let next = 0;
  await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, async () => {
    while (next < queue.length) {
      await processFiling(queue[next++]);
      await sleep(FETCH_DELAY_MS);
    }
  }));
  if (unsaved.length) flush();

  console.log(`\n[${year}] Complete: ${yearTradeCount} total trades from ${yearProcessed} filings\n`);
  return trades;
}

// refetch: read every filing in the year range again, not just new ones.
async function runFullFetch({ refetch = false } = {}) {
  if (fetchStatus.running) return;
  fetchStatus.running = true;
  fetchStatus.error = null;
  fetchStatus.startedAt = new Date().toISOString();

  ASSET_TYPES = loadAssetTypes();
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`Traded on the Hill — Starting data fetch`);
  console.log(`Years: ${YEARS_START}–${yearsEnd()} | Delay: ${FETCH_DELAY_MS}ms between PDFs`);
  console.log(`Asset types loaded: ${Object.keys(ASSET_TYPES).length} | Transaction types: ${Object.keys(TX_TYPES).length}`);
  console.log('─'.repeat(60));

  try {
    const legislators = await fetchLegislators();
    const years = [];
    for (let y = YEARS_START; y <= yearsEnd(); y++) years.push(y);

    // Prices already looked up are reused when a filing is re-read.
    for (const t of loadJson(CACHE_FILE, { trades: [] }).trades) {
      if (t.asset?.ticker && t.transaction?.price != null) priceCache[`${t.asset.ticker}:${t.transaction.tradeDate}`] = t.transaction.price;
    }

    // Load any existing processed set so we can resume an in-progress fetch
    const processedArray = refetch ? [] : loadJson(PROCESSED_FILE, []);
    const processedIds = new Set(processedArray);

    // Seed processedIds from docIds already represented in the cache — this
    // makes incremental refreshes efficient: only new filings are downloaded
    // instead of re-processing everything from scratch.
    ensureCacheDir();
    const existingCache = loadJson(CACHE_FILE, { metadata: {}, trades: [] });
    let seededFromCache = 0;
    for (const trade of refetch ? [] : existingCache.trades || []) {
      if (trade.v === PARSER_VERSION && trade.filing?.docId && !processedIds.has(trade.filing.docId)) {
        processedIds.add(trade.filing.docId);
        seededFromCache++;
      }
    }

    if (processedIds.size > 0) {
      console.log(`[incremental] Skipping ${processedIds.size} already-processed filings (${seededFromCache} from cache, ${processedIds.size - seededFromCache} from resume file)`);
    }

    // Init cache metadata (keep existing trades — incremental mode)
    const cacheData = {
      metadata: {
        ...existingCache.metadata,
        // Includes years cached earlier that are outside the configured range.
        years: [...new Set([...(existingCache.metadata?.years || []), ...years])].sort(),
        status: 'in_progress',
        lastUpdated: new Date().toISOString(),
      },
      trades: existingCache.trades || [],
    };
    saveJson(CACHE_FILE, cacheData);

    for (const year of years) {
      // prices are now enriched per-filing inside fetchAndParseYear
      await fetchAndParseYear(year, legislators, processedIds);
    }

    try {
      await runSenateFetch(legislators);
    } catch (err) {
      console.warn('Senate fetch failed:', err.message);
    }

    // Final save with complete status
    const finalCache = loadJson(CACHE_FILE, { metadata: {}, trades: [] });
    finalCache.metadata.status = 'complete';
    finalCache.metadata.lastUpdated = new Date().toISOString();
    saveJson(CACHE_FILE, finalCache);

    // Kept between runs so filings with no trades aren't downloaded again.
    saveJson(PROCESSED_FILE, [...processedIds]);

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`Fetch complete. ${finalCache.trades.length} total trades cached.`);
    console.log('─'.repeat(60));
    fetchStatus.progress = `Complete — ${finalCache.trades.length} trades cached.`;
    insights.fillSectors().catch(err => console.warn('Sector lookup failed:', err.message));
  } catch (err) {
    fetchStatus.error = err.message;
    console.error('Fetch failed:', err);
  } finally {
    fetchStatus.running = false;
  }
}

function recordPaper(filing, person) {
  const list = loadJson(PAPER_FILE, []).filter(p => p.docId !== filing.docId);
  list.push({ docId: filing.docId, name: person.name, state: person.state, filingDate: normalizeDate(filing.filingDate), pdfUrl: `${BASE_URL}/ptr-pdfs/${filing.year}/${filing.docId}.pdf` });
  saveJson(PAPER_FILE, list);
}

function getPaperFilings() {
  return loadJson(PAPER_FILE, []).sort((a, b) => (b.filingDate || '').localeCompare(a.filingDate || ''));
}

// ─── Senate ─────────────────────────────────────────────────────────────────

const SENATE_FILE = path.join(CACHE_DIR, 'senate.json');

async function runSenateFetch(legislators) {
  const data = loadJson(SENATE_FILE, { trades: [], done: [] });
  const done = new Set(data.done);
  await fetchSenate({
    sinceYear: YEARS_START,
    legislators,
    done,
    delayMs: FETCH_DELAY_MS,
    progress: (text) => { fetchStatus.progress = text; },
    save(trades, paper) {
      if (paper) {
        const list = loadJson(PAPER_FILE, []).filter(p => p.docId !== paper.docId);
        saveJson(PAPER_FILE, [...list, paper]);
        done.add(paper.docId);
      } else if (trades.length) {
        data.trades.push(...trades);
        done.add(trades[0].filing.docId);
      }
      data.done = [...done];
      saveJson(SENATE_FILE, data);
    },
  });
}

// ─── Public API ─────────────────────────────────────────────────────────────

async function initialize() {
  ASSET_TYPES = loadAssetTypes();
  ensureCacheDir();
  insights.fillSectors().catch(() => {});

  // Scheduled before the early returns below, so a stale or empty cache at
  // startup doesn't leave the server without a timer.
  if (CACHE_REFRESH_HOURS > 0) {
    setInterval(() => {
      console.log('Scheduled cache refresh starting...');
      runFullFetch();
    }, CACHE_REFRESH_HOURS * 3600000);
  }

  const cache = loadJson(CACHE_FILE, null);

  if (!cache || !cache.trades || cache.trades.length === 0) {
    console.log('No cache found. Starting initial data fetch...');
    runFullFetch(); // non-blocking
    return;
  }

  if (CACHE_REFRESH_HOURS > 0 && cache.metadata?.lastUpdated) {
    const age = (Date.now() - new Date(cache.metadata.lastUpdated).getTime()) / 3600000;
    if (age >= CACHE_REFRESH_HOURS) {
      console.log(`Cache is ${age.toFixed(1)}h old (limit ${CACHE_REFRESH_HOURS}h). Refreshing...`);
      runFullFetch();
      return;
    }
  }

  console.log(`Cache loaded: ${cache.trades.length} trades.`);
}

function startFetch() {
  runFullFetch();
}

// Cached trades are only replaced as their filings are re-read, so other years,
// and filings that fail to download, are kept.
function startFullRefetch() {
  runFullFetch({ refetch: true });
}

function excludeFutureTrades(trades) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return trades.filter(trade => {
    const date = trade.transaction?.tradeDate;
    return !(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date > today);
  });
}

// Parsing the cache on every request blocks the server, so reuse it until the
// file changes. Read-only: the fetcher keeps using loadJson.
let readCache = { stamp: '', loadedAt: 0, data: null };
function loadCacheForRead() {
  // A refresh rewrites the files after every filing; re-read once a minute at most.
  if (readCache.data && Date.now() - readCache.loadedAt < 60000) return readCache.data;
  try {
    const stamp = [CACHE_FILE, SENATE_FILE].map(f => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0)).join();
    if (stamp !== readCache.stamp) {
      if (!fs.existsSync(CACHE_FILE) && !fs.existsSync(SENATE_FILE)) return (readCache = { stamp, loadedAt: 0, data: null }).data;
      const read = f => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : { trades: [] });
      const house = read(CACHE_FILE);
      const senate = read(SENATE_FILE);
      const trades = dropAmended((house.trades || []).concat(senate.trades || [])).map(completeAmount);
      readCache = { stamp, loadedAt: Date.now(), data: { metadata: house.metadata, trades } };
    }
  } catch {
    // A file is mid-write; serve the last good copy.
  }
  return readCache.data;
}

// compact=1 drops all but each member's latest term, most of the payload.
function compactTrade(trade) {
  const terms = trade.person?.terms;
  return terms?.length > 1 ? { ...trade, person: { ...trade.person, terms: terms.slice(-1) } } : trade;
}

function getStatus() {
  const cache = loadCacheForRead();
  return {
    fetchRunning: fetchStatus.running,
    fetchProgress: fetchStatus.progress,
    fetchError: fetchStatus.error,
    fetchStartedAt: fetchStatus.startedAt,
    cacheStatus: cache?.metadata?.status || 'none',
    cacheLastUpdated: cache?.metadata?.lastUpdated || null,
    cacheYears: cache?.metadata?.years || [],
    totalTrades: excludeFutureTrades(cache?.trades || []).length,
    config: {
      yearsStart: YEARS_START,
      yearsEnd: yearsEnd(),
      cacheRefreshHours: CACHE_REFRESH_HOURS,
    },
  };
}

// ─── Query / Filter ─────────────────────────────────────────────────────────

function applyFilters(trades, query) {
  let result = excludeFutureTrades(trades);

  if (query.docId) {
    result = result.filter(t => t.filing?.docId === query.docId);
  }

  if (query.bioguideId) {
    result = result.filter(t => t.person?.bioguideId === query.bioguideId);
  }

  if (query.chamber) {
    result = result.filter(t => (t.chamber || 'house') === query.chamber.toLowerCase());
  }

  if (query.state) {
    const s = query.state.toUpperCase();
    result = result.filter(t => t.person?.state?.toUpperCase() === s);
  }

  if (query.party) {
    const p = query.party.toLowerCase();
    result = result.filter(t => t.person?.party?.toLowerCase().includes(p));
  }

  if (query.person) {
    const p = query.person.toLowerCase();
    result = result.filter(t => t.person?.name?.toLowerCase().includes(p));
  }

  if (query.ticker) {
    const tk = query.ticker.toUpperCase();
    result = result.filter(t => t.asset?.ticker?.toUpperCase() === tk);
  }

  if (query.type) {
    const ty = query.type.toUpperCase();
    result = result.filter(t =>
      t.transaction?.type?.toUpperCase() === ty ||
      t.transaction?.category?.toLowerCase() === query.type.toLowerCase()
    );
  }

  if (query.assetType) {
    const at = query.assetType.toUpperCase();
    result = result.filter(t => t.asset?.type?.toUpperCase() === at);
  }

  if (query.from) {
    result = result.filter(t => t.transaction?.tradeDate >= query.from);
  }

  if (query.to) {
    result = result.filter(t => t.transaction?.tradeDate <= query.to);
  }

  if (query.category) {
    result = result.filter(t => t.transaction?.category === query.category.toLowerCase());
  }

  return result;
}

function applySort(trades, query) {
  const sort = query.sort || 'date';
  const order = query.order?.toLowerCase() === 'asc' ? 1 : -1;

  return trades.slice().sort((a, b) => {
    switch (sort) {
      case 'date':
      case 'newest':
      case 'oldest':
        return order * ((a.transaction?.tradeDate || '') > (b.transaction?.tradeDate || '') ? 1 : -1);
      case 'amount':
      case 'largest':
        return order * ((a.transaction?.amountMin || 0) - (b.transaction?.amountMin || 0));
      case 'name':
        return order * ((a.person?.name || '').localeCompare(b.person?.name || ''));
      case 'ticker':
        return order * ((a.asset?.ticker || '').localeCompare(b.asset?.ticker || ''));
      case 'filingdate':
        return order * ((a.transaction?.filingDate || '') > (b.transaction?.filingDate || '') ? 1 : -1);
      default:
        return 0;
    }
  });
}

function getTrades(query) {
  let trades = loadCacheForRead()?.trades || [];

  trades = applyFilters(trades, query);
  trades = applySort(trades, query);

  // recent=N returns the N most recently filed trades
  if (query.recent) {
    const n = parseInt(query.recent) || 20;
    trades = trades
      .slice()
      .sort((a, b) => // newest first, keeping each filing's trades together
        (b.transaction?.filingDate || '').localeCompare(a.transaction?.filingDate || '') ||
        (b.filing?.docId || '').localeCompare(a.filing?.docId || ''))
      .slice(0, n);
    return { total: trades.length, offset: 0, limit: n, returned: trades.length, trades: query.compact ? trades.map(compactTrade) : trades };
  }

  const total = trades.length;
  const limit = query.limit ? parseInt(query.limit) : undefined;
  const offset = parseInt(query.offset || '0');
  const paginated = limit ? trades.slice(offset, offset + limit) : trades.slice(offset);

  return {
    total,
    offset,
    limit: limit || null,
    returned: paginated.length,
    trades: query.compact ? paginated.map(compactTrade) : paginated,
  };
}

// ─── Price change since a trade ─────────────────────────────────────────────

const PRICE_TTL_MS = 12 * 3600000;
const priceSeries = new Map(); // ticker -> { at, promise }

function loadSeries(ticker) {
  const cached = priceSeries.get(ticker);
  if (cached && Date.now() - cached.at < PRICE_TTL_MS) return cached.promise;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker.replace('.', '-'))}?interval=1d&range=5y`;
  const promise = axios.get(url, { timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0' } })
    .then(({ data }) => {
      const chart = data?.chart?.result?.[0];
      const closes = chart?.indicators?.quote?.[0]?.close || [];
      return (chart?.timestamp || [])
        .map((time, i) => ({ date: new Date(time * 1000).toISOString().slice(0, 10), close: closes[i] }))
        .filter(day => day.close > 0);
    })
    .catch(() => {
      priceSeries.delete(ticker); // try again next time
      return [];
    });
  priceSeries.set(ticker, { at: Date.now(), promise });
  return promise;
}

// Change in the stock's price from the trade date to the latest close. Both come
// from one split-adjusted series. Only tickers that appear as stock trades.
async function getReturn(ticker, date) {
  const none = { change: null, asOf: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return none;
  const known = loadCacheForRead()?.trades.some(t => t.asset?.type === 'ST' && t.asset.ticker === ticker);
  if (!known) return none;
  const series = await loadSeries(ticker);
  const start = series.find(day => day.date >= date);
  const end = series[series.length - 1];
  // A gap of over a week means the series doesn't cover the trade date.
  if (!start || Date.parse(start.date) - Date.parse(date) > 7 * 86400000) return none;
  return { change: end.close / start.close - 1, asOf: end.date };
}

const insights = createInsights({ cacheDir: CACHE_DIR, getTrades: () => excludeFutureTrades(loadCacheForRead()?.trades || []), getReturn });

module.exports = { matchLegislator, extractLegislatorInfo, insights, getPaperFilings, parseFiling, dropAmended, getReturn, initialize, startFetch, startFullRefetch, getStatus, getTrades };

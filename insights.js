'use strict';
// Leaderboards, committee overlaps and the search index.
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const MEMBERSHIP_URL = 'https://unitedstates.github.io/congress-legislators/committee-membership-current.json';

// Which industries each committee oversees. Deliberately narrow.
const OVERSIGHT = {
  HSAS: { name: 'Armed Services', industry: /aerospace & defense/i },
  HSBA: { name: 'Financial Services', industry: /^(banks|capital markets|insurance|credit services|asset management|mortgage)/i },
  HSIF: { name: 'Energy and Commerce', industry: /drug manufacturers|biotechnology|healthcare plans|medical|telecom|utilities|oil & gas|internet content/i },
  HSAG: { name: 'Agriculture', industry: /farm products|agricultural inputs|packaged foods/i },
  HSPW: { name: 'Transportation and Infrastructure', industry: /airlines|railroads|trucking|marine shipping|integrated freight|engineering & construction/i },
  HSSY: { name: 'Science, Space, and Technology', industry: /aerospace & defense|semiconductor/i },
  SSAS: { name: 'Senate Armed Services', industry: /aerospace & defense/i },
  SSBK: { name: 'Senate Banking', industry: /^(banks|capital markets|insurance|credit services|asset management|mortgage)/i },
  SSCM: { name: 'Senate Commerce', industry: /airlines|railroads|trucking|marine shipping|integrated freight|telecom|internet content/i },
  SSAF: { name: 'Senate Agriculture', industry: /farm products|agricultural inputs|packaged foods/i },
  SSEG: { name: 'Senate Energy and Natural Resources', industry: /oil & gas|utilities|uranium|coal|copper|industrial metals/i },
  SSHR: { name: 'Senate Health, Education, Labor and Pensions', industry: /drug manufacturers|biotechnology|healthcare plans|medical/i },
  HSII: { name: 'Natural Resources', industry: /oil & gas|gold|copper|coal|uranium|industrial metals|lumber/i },
};

// Start of the Congress sitting now; committee lists only describe that one.
function congressStart(now = new Date()) {
  let year = now.getUTCFullYear();
  if (year % 2 === 0) year -= 1;
  else if (now.getUTCMonth() === 0 && now.getUTCDate() < 3) year -= 2;
  return `${year}-01-03`;
}

function createInsights({ cacheDir, getTrades, getReturn }) {
  const sectorsFile = path.join(cacheDir, 'sectors.json');
  const read = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return fallback; } };
  let sectors = read(sectorsFile, {});
  let membership = null;
  let membershipAt = 0;
  let filling = false;

  const stockTrades = (trades) => trades.filter((t) => t.asset?.type === 'ST' && t.asset.ticker);

  // Looks up industries for tickers not seen before, a few per second.
  async function fillSectors() {
    if (filling) return;
    filling = true;
    try {
      const missing = [...new Set(stockTrades(getTrades()).map((t) => t.asset.ticker))].filter((t) => !(t in sectors));
      for (let i = 0; i < missing.length; i++) {
        try {
          const symbol = missing[i].replace('.', '-');
          const { data } = await axios.get('https://query2.finance.yahoo.com/v1/finance/search', { params: { q: symbol, quotesCount: 3, newsCount: 0 }, timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0' } });
          sectors[missing[i]] = data.quotes?.find((q) => q.symbol === symbol)?.industry || null;
        } catch { /* try again next time */ }
        if (i % 25 === 24 || i === missing.length - 1) fs.writeFileSync(sectorsFile, JSON.stringify(sectors));
        await new Promise((r) => setTimeout(r, 300));
      }
    } finally {
      filling = false;
    }
  }

  async function overlaps() {
    if (!membership || Date.now() - membershipAt > 86400000) {
      membership = (await axios.get(MEMBERSHIP_URL, { timeout: 20000 })).data;
      membershipAt = Date.now();
    }
    const seats = new Map();
    for (const code of Object.keys(OVERSIGHT)) {
      for (const member of membership[code] || []) {
        if (!seats.has(member.bioguide)) seats.set(member.bioguide, []);
        seats.get(member.bioguide).push(OVERSIGHT[code]);
      }
    }
    const since = congressStart();
    const matches = [];
    for (const trade of stockTrades(getTrades())) {
      if (trade.transaction.tradeDate < since) continue;
      const industry = sectors[trade.asset.ticker];
      const committee = industry && seats.get(trade.person?.bioguideId)?.find((c) => c.industry.test(industry));
      if (committee) matches.push({ trade, committee: committee.name, industry });
    }
    matches.sort((a, b) => b.trade.transaction.tradeDate.localeCompare(a.trade.transaction.tradeDate));
    const pending = stockTrades(getTrades()).filter((t) => !(t.asset.ticker in sectors)).length;
    return { since, total: matches.length, pending, matches: matches.slice(0, 200) };
  }

  function rank(trades, key, describe) {
    const groups = new Map();
    for (const trade of trades) {
      const id = key(trade);
      if (!id) continue;
      if (!groups.has(id)) groups.set(id, { ...describe(trade), trades: 0, buys: 0, sells: 0, members: new Set() });
      const group = groups.get(id);
      group.trades++;
      if (trade.transaction.category === 'buy') group.buys++;
      if (trade.transaction.category === 'sell') group.sells++;
      group.members.add(trade.person?.bioguideId || trade.person?.name);
    }
    return [...groups.values()].map((g) => ({ ...g, members: g.members.size }));
  }

  const person = (t) => ({ id: t.person.bioguideId, name: t.person.name, party: t.person.party, state: t.person.state });
  const stock = (t) => ({ ticker: t.asset.ticker, name: t.asset.name });

  let movers = { at: 0, value: [], running: null };
  // Largest price moves since members bought, over the last 180 days of trades.
  function refreshMovers() {
    movers.running ||= (async () => {
      const from = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
      const first = new Map(); // ticker -> earliest buy in the window
      for (const t of stockTrades(getTrades())) {
        const { tradeDate, category } = t.transaction;
        if (category === 'buy' && tradeDate >= from && (!first.has(t.asset.ticker) || tradeDate < first.get(t.asset.ticker).transaction.tradeDate)) first.set(t.asset.ticker, t);
      }
      const list = [...first.values()];
      const value = [];
      for (let i = 0; i < list.length; i += 5) {
        await Promise.all(list.slice(i, i + 5).map(async (t) => {
          const { change } = await getReturn(t.asset.ticker, t.transaction.tradeDate);
          if (change !== null) value.push({ ...stock(t), date: t.transaction.tradeDate, change, member: person(t) });
        }));
      }
      value.sort((a, b) => b.change - a.change);
      movers = { at: Date.now(), value, running: null };
    })().catch(() => { movers.running = null; });
  }

  // Each member's most overdue trade. Amendments are left out: they are filed
  // long after an original that may have been on time.
  function latest(trades) {
    const worst = new Map();
    // Trades from before a member took office aren't reportable, so a date that
    // old is a typo ("2015" for "2025").
    const sworn = new Map(read(path.join(cacheDir, 'legislators.json'), []).map((l) => [l.id?.bioguide, l.terms?.[0]?.start]));
    for (const t of trades) {
      const { tradeDate, filingDate, amended } = t.transaction;
      const id = t.person?.bioguideId;
      const days = Math.round((Date.parse(filingDate) - Date.parse(tradeDate)) / 86400000);
      // The STOCK Act dates from 2012.
      if (!id || amended || !(days > 0) || tradeDate < '2012' || tradeDate < (sworn.get(id) || '')) continue;
      if (!worst.has(id) || days > worst.get(id).days) {
        worst.set(id, { ...person(t), days, tradeDate, filingDate, asset: t.asset.ticker || t.asset.name, docId: t.filing.docId });
      }
    }
    return [...worst.values()].sort((a, b) => b.days - a.days).slice(0, 25);
  }

  // The summary shown when hovering a member or ticker.
  function card({ member, ticker }) {
    const trades = getTrades().filter((t) => (member ? t.person?.bioguideId === member : ticker && t.asset?.type === 'ST' && t.asset.ticker === ticker));
    if (!trades.length) return null;
    const newest = trades.reduce((a, b) => (b.transaction.tradeDate > a.transaction.tradeDate ? b : a));
    const top = member
      ? rank(stockTrades(trades), (t) => t.asset.ticker, (t) => ({ label: t.asset.ticker }))
      : rank(trades, (t) => t.person?.bioguideId || t.person?.name, (t) => ({ label: t.person.name }));
    return {
      ...(member ? person(newest) : stock(newest)),
      trades: trades.length,
      buys: trades.filter((t) => t.transaction.category === 'buy').length,
      sells: trades.filter((t) => t.transaction.category === 'sell').length,
      members: new Set(trades.map((t) => t.person?.bioguideId || t.person?.name)).size,
      top: top.sort((a, b) => b.trades - a.trades).slice(0, 3).map((g) => g.label),
      last: newest.transaction.tradeDate,
    };
  }

  function leaderboards() {
    const trades = getTrades();
    if (Date.now() - movers.at > 12 * 3600000) refreshMovers();
    return {
      members: rank(trades.filter((t) => t.person?.bioguideId), (t) => t.person.bioguideId, person).sort((a, b) => b.trades - a.trades).slice(0, 25),
      stocks: rank(stockTrades(trades), (t) => t.asset.ticker, stock).sort((a, b) => b.members - a.members || b.trades - a.trades).slice(0, 25),
      up: movers.value.slice(0, 10),
      down: movers.value.slice(-10).reverse(),
      moversPending: movers.at === 0,
      late: latest(trades),
    };
  }

  function searchIndex() {
    const trades = getTrades();
    return {
      members: rank(trades.filter((t) => t.person?.bioguideId), (t) => t.person.bioguideId, person).map(({ id, name, party, state }) => ({ id, name, party, state })),
      stocks: rank(stockTrades(trades), (t) => t.asset.ticker, stock).sort((a, b) => b.trades - a.trades).map(({ ticker, name }) => ({ ticker, name })),
    };
  }

  return { fillSectors, overlaps, leaderboards, searchIndex, card };
}

module.exports = { createInsights, congressStart, OVERSIGHT };

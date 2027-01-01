'use strict';
require('dotenv').config();

const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');
const compression = require('compression');
const dataService = require('./dataService');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(compression());
app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Refreshing costs bandwidth (a full refetch downloads every filing), so both
// routes need REFRESH_TOKEN. With no token configured they are disabled.
function requireRefreshToken(req, res, next) {
  const token = process.env.REFRESH_TOKEN;
  const sent = Buffer.from(req.get('authorization') || '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (token && sent.length === expected.length && crypto.timingSafeEqual(sent, expected)) return next();
  res.status(403).json({ error: 'Refresh requires a valid token.' });
}

// Data changes at most every half hour, so let browsers and the CDN reuse it.
app.use((req, res, next) => {
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.setHeader('Vercel-CDN-Cache-Control', req.path === '/api/status'
      ? 'max-age=60, stale-while-revalidate=600'
      : 'max-age=300, stale-while-revalidate=3600');
  }
  next();
});

// ─── Routes ─────────────────────────────────────────────────────────────────

// GET /api/status — cache + fetch status
app.get('/api/status', (req, res) => {
  res.json(dataService.getStatus());
});

// POST /api/refresh — incrementally fetch new PTR filings (skips already-cached)
app.post('/api/refresh', requireRefreshToken, (req, res) => {
  dataService.startFetch();
  res.json({ message: 'Incremental refresh started. Only new PTR filings will be fetched.' });
});

// POST /api/refresh/full — re-read every filing in the configured years
app.post('/api/refresh/full', requireRefreshToken, (req, res) => {
  dataService.startFullRefetch();
  res.json({ message: 'Full re-fetch started.' });
});

/*
  GET /api/trades — main query endpoint
  All params are optional and combinable.

  FILTER params:
    state      — 2-letter state code             e.g. state=CA
    party      — party name or partial            e.g. party=Democrat
    person     — partial name match               e.g. person=Pelosi
    ticker     — exact ticker symbol              e.g. ticker=AAPL
    type       — transaction type code or category e.g. type=P  type=buy
    category   — buy|sell|exchange|gift|etc       e.g. category=sell
    from       — ISO date lower bound (trade date) e.g. from=2025-01-01
    to         — ISO date upper bound (trade date) e.g. to=2025-12-31

  SORT params:
    sort       — date|oldest|newest|amount|largest|name|ticker|filingdate (default: date/newest)
    order      — asc|desc  (default: desc for date/amount, asc for name/ticker)

  PAGINATION params:
    limit      — max results to return
    offset     — skip N results (for pagination)

  SHORTCUT params:
    recent=N   — returns N most recently *filed* trades (overrides sort/pagination)
*/
app.get('/api/trades', (req, res) => {
  try {
    const result = dataService.getTrades(req.query);
    if (!req.query.gz) return res.json(result);
    // The production proxy strips Content-Encoding, so gz=1 sends the gzip
    // bytes as a file and the client unpacks them.
    zlib.gzip(JSON.stringify(result), (err, body) => {
      if (err) return res.status(500).json({ error: err.message });
      res.type('application/gzip').send(body);
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/returns?ticker=NVDA&date=2026-03-02 — price change since a date
app.get('/api/returns', async (req, res) => {
  const { ticker, date } = req.query;
  const result = await dataService.getReturn(String(ticker || '').toUpperCase(), String(date || ''));
  // Daily closes change slowly. Misses keep the short default, so they're retried.
  if (result.change !== null) res.setHeader('Vercel-CDN-Cache-Control', 'max-age=43200, stale-while-revalidate=86400');
  res.json(result);
});

app.get('/api/leaderboards', (req, res) => {
  const result = dataService.insights.leaderboards();
  // Don't let the CDN hold on to a half-built answer.
  if (result.moversPending) res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
  res.json(result);
});

app.get('/api/overlaps', async (req, res) => {
  try {
    const result = await dataService.insights.overlaps();
    if (result.pending) res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.json(result);
  } catch (err) {
    res.set({ 'Cache-Control': 'no-store', 'Vercel-CDN-Cache-Control': 'no-store' });
    res.status(502).json({ error: 'Committee data is unavailable right now.' });
  }
});

app.get('/api/card', (req, res) => {
  const result = dataService.insights.card({ member: String(req.query.member || ''), ticker: String(req.query.ticker || '').toUpperCase() });
  if (!result) return res.status(404).json({ error: 'No trades found.' });
  res.json(result);
});

app.get('/api/search-index', (req, res) => res.json(dataService.insights.searchIndex()));
app.get('/api/paper', (req, res) => res.json(dataService.getPaperFilings()));

// GET /api/trades/download — download full dataset as JSON file
app.get('/api/trades/download', (req, res) => {
  try {
    const result = dataService.getTrades(req.query);
    res.setHeader('Content-Disposition', 'attachment; filename="trades.json"');
    res.setHeader('Content-Type', 'application/json');
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 404 handler
app.use((req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Vercel-CDN-Cache-Control': 'no-store' });
  res.status(404).json({ error: 'Not found. See /api/trades and /api/status.' });
});

// ─── Start ───────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Traded on the Hill listening on http://localhost:${PORT}`);
  const { yearsStart, yearsEnd } = dataService.getStatus().config;
  console.log(`Years: ${yearsStart}–${yearsEnd}`);
  dataService.initialize();
});

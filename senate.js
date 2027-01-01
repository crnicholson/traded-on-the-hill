'use strict';
// Senate periodic transaction reports from efdsearch.senate.gov. The site makes
// visitors accept terms first: reports may not be used for commercial purposes
// (other than news media), credit ratings, or soliciting money.
const axios = require('axios');

const BASE = 'https://efdsearch.senate.gov';
const AGENT = 'traded-on-the-hill (open source disclosure viewer)';
const TYPES = { 'Purchase': ['P', 'buy'], 'Sale (Full)': ['S', 'sell'], 'Sale (Partial)': ['S (partial)', 'sell'], 'Exchange': ['E', 'exchange'] };
const ASSET_CODES = { 'Stock': 'ST', 'Stock Option': 'OP', 'Municipal Security': 'GS', 'Corporate Bond': 'CS', 'Non-Public Stock': 'PS' };
const OWNERS = { Self: 'Self', Spouse: 'SP', Joint: 'JT', Child: 'DC' };
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'", '#x27': "'" };

const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&(#x?\w+|\w+);/g, (all, e) => ENTITIES[e] ?? all).replace(/\s+/g, ' ').trim();
const isoDate = (us) => us.replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, '$3-$1-$2');

// A session that has accepted the terms.
async function openSession() {
  const cookies = new Map();
  async function request(path, form, referer = '/search/home/') {
    const res = await axios({
      url: BASE + path, method: form ? 'post' : 'get', data: form ? new URLSearchParams(form).toString() : undefined,
      timeout: 30000, maxRedirects: 0, validateStatus: (s) => s < 400, responseType: 'text',
      headers: { 'User-Agent': AGENT, Referer: BASE + referer, Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), 'X-CSRFToken': cookies.get('csrftoken') || '' },
    });
    for (const cookie of res.headers['set-cookie'] || []) {
      const [name, ...value] = cookie.split(';')[0].split('=');
      cookies.set(name, value.join('='));
    }
    return res.data;
  }
  const home = await request('/search/home/');
  const token = home.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1];
  if (!token) throw new Error('Senate site: no terms form');
  await request('/search/home/', { csrfmiddlewaretoken: token, prohibition_agreement: '1' });
  return request;
}

async function listReports(request, sinceYear) {
  const reports = [];
  for (let start = 0; ; start += 100) {
    const raw = await request('/search/report/data/', {
      start, length: 100, report_types: '[11]', filer_types: '[]', submitted_start_date: `01/01/${sinceYear} 00:00:00`,
      submitted_end_date: '', candidate_state: '', senator_state: '', office_id: '', first_name: '', last_name: '',
    }, '/search/');
    const page = typeof raw === 'string' ? JSON.parse(raw) : raw;
    for (const [first, last, , link, date] of page.data) {
      const match = link.match(/\/search\/view\/(ptr|paper)\/([0-9a-fA-F-]+)\//);
      if (match) reports.push({ first, last, kind: match[1], docId: match[2], path: match[0], filingDate: isoDate(date), amended: /Amendment/i.test(link) });
    }
    if (start + 100 >= page.recordsTotal) return reports;
  }
}

function findSenator(legislators, first, last, since = 2020) {
  const plain = (s) => s.toLowerCase().normalize('NFD').replace(/[^a-z ]/g, '').replace(/\b(jr|sr|ii|iii|iv)\b/g, '').trim();
  const senators = legislators.filter((l) => l.terms?.some((t) => t.type === 'sen' && t.end >= String(since)));
  const surname = plain(last);
  const same = senators.filter((l) => plain(l.name.last) === surname || surname.endsWith(` ${plain(l.name.last)}`));
  const given = plain(first).split(' ')[0];
  return same.length === 1 ? same[0] : same.find((l) => [l.name.first, l.name.nickname].some((n) => n && plain(n).startsWith(given))) || null;
}

function toPerson(legislator, report) {
  if (!legislator) return { bioguideId: null, name: `${report.first} ${report.last}`, firstName: report.first, lastName: report.last, state: null, district: null, party: null, terms: [] };
  const term = legislator.terms[legislator.terms.length - 1];
  const { name, bio } = legislator;
  return {
    bioguideId: legislator.id.bioguide, name: name.official_full || `${name.first} ${name.last}`, firstName: name.first, lastName: name.last,
    state: term.state, district: null, party: term.party || null, phone: term.phone || null, gender: bio?.gender || null, birthday: bio?.birthday || null, terms: [term],
  };
}

function parseReport(html, report, person) {
  const body = html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] || '';
  return [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].flatMap((row, i) => {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (cells.length < 9) return [];
    const [, date, owner, ticker, asset, assetType, type, amount, comment] = cells;
    const name = text(asset.split(/<div/)[0]);
    const description = text(asset.match(/<em>Description:<\/em>([\s\S]*?)<\/div>/)?.[1] || '');
    const [code, category] = TYPES[text(type)] || [text(type), 'other'];
    const numbers = (text(amount).match(/\$[\d,]+/g) || []).map((n) => Number(n.replace(/\D/g, '')));
    const note = [description, text(comment)].filter((s) => s && s !== '--').join(' · ') || null;
    return [{
      id: `${report.docId}-${i + 1}`,
      chamber: 'senate',
      owner: OWNERS[text(owner)] || 'Self',
      asset: { name, ticker: /^[A-Z][A-Z.\-]{0,9}$/.test(text(ticker)) ? text(ticker) : null, type: ASSET_CODES[text(assetType)] || 'OT', typeDescription: text(assetType) },
      transaction: {
        type: code, description: text(type), category, tradeDate: isoDate(text(date)), notificationDate: null, filingDate: report.filingDate,
        amount: text(amount), amountMin: numbers[0] ?? null, amountMax: /over/i.test(amount) ? null : numbers[1] ?? numbers[0] ?? null,
        capitalGains: null, price: null, note, amended: report.amended,
      },
      filing: { docId: report.docId, year: Number(report.filingDate.slice(0, 4)), pdfUrl: BASE + report.path },
      person,
    }];
  });
}

/** Fetches reports not in `done`. Calls save(trades, paperFiling) after each. */
async function fetchSenate({ sinceYear, legislators, done, save, progress = () => {}, delayMs = 500, concurrency = 4 }) {
  const request = await openSession();
  const reports = (await listReports(request, sinceYear)).filter((r) => !done.has(r.docId));
  let next = 0;
  async function worker() {
    while (next < reports.length) {
      const report = reports[next++];
      progress(`Senate: ${next}/${reports.length}`);
      const person = toPerson(findSenator(legislators, report.first, report.last, sinceYear), report);
      const paper = { docId: report.docId, name: person.name, state: person.state, chamber: 'senate', filingDate: report.filingDate, pdfUrl: BASE + report.path };
      try {
        if (report.kind === 'paper') save([], paper);
        else save(parseReport(await request(report.path, null, '/search/'), report, person), null);
      } catch (err) {
        console.warn(`Senate report ${report.docId}: ${err.message}`); // retried next refresh
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return reports.length;
}

module.exports = { fetchSenate, parseReport, findSenator };

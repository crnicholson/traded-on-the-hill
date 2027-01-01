'use strict';
// Reads the transaction table of a House periodic transaction report using the
// position of each piece of text, so wrapped cells stay in their own column.
const pdfParse = require('pdf-parse');

const DATE = /^\d{1,2}\/\d{1,2}\/\d{4}$/;
// Reports before 2023 spell the note labels out ("F ILINg S TATUS:"), newer ones
// abbreviate them ("F S:").
const LABEL = /^(F\s*(?:ILING\s*)?S(?:\s*TATUS)?|S\s*(?:UBHOLDING\s*)?O(?:\s*F)?|D(?:\s*ESCRIPTION)?|C(?:\s*OMMENTS)?|L(?:\s*OCATION)?)\s*:\s*(.*)$/i;
const END = /^(\*\s*For the complete list|I\s*(?:NITIAL\s+)?P\s*(?:UBLIC\s+)?O\b|C\s+S\b|A\s*SSET\s+C\s*LASS|I CERTIFY)/i;

// Rows of text, top to bottom, page by page.
async function readRows(buffer) {
  const pages = [];
  await pdfParse(buffer, {
    pagerender: async (page) => {
      const number = page.pageIndex;
      const content = await page.getTextContent();
      const rows = [];
      for (const item of content.items) {
        const text = item.str.replace(/\0/g, '');
        if (!text.trim()) continue;
        const x = item.transform[4];
        const y = item.transform[5];
        let row = rows.find((r) => Math.abs(r.y - y) < 3);
        if (!row) rows.push(row = { y, items: [] });
        row.items.push({ x, text });
      }
      rows.sort((a, b) => b.y - a.y);
      for (const row of rows) row.items.sort((a, b) => a.x - b.x);
      pages[number] = rows;
      return '';
    },
  });
  return pages.flat();
}

// Column edges come from the table header, which repeats on each page.
function readHeader(row) {
  const find = (word) => row.items.find((item) => item.text.trim().toLowerCase() === word)?.x;
  const [owner, asset, type, date, notified, amount, cap] = ['owner', 'asset', 'transaction', 'date', 'notification', 'amount', 'cap.'].map(find);
  if ([owner, asset, type, date, notified, amount].some((x) => x === undefined)) return null;
  return [owner, asset, type, date, notified, amount, cap ?? amount + 80].map((x) => x - 4);
}

function cells(row, edges) {
  const out = ['', '', '', '', '', '', ''];
  for (const item of row.items) {
    let column = -1;
    while (column + 1 < edges.length && item.x >= edges[column + 1]) column++;
    if (column >= 0) out[column] += (out[column] ? ' ' : '') + item.text.trim();
  }
  return out;
}

const clean = (text) => text.replace(/\s+/g, ' ').trim();

// The small-capitals font in older reports scrambles letter case ("accenture",
// "uS TREaSuRY"), so capitalise the words of names that came out that way.
function fixCase(name) {
  return name.replace(/[A-Za-z]+/g, (word) => (/^(plc|iShares)$/.test(word) ? word : word[0].toUpperCase() + word.slice(1).replace(/(?<=[a-z])[A-Z]|[A-Z](?=[a-z])/g, (c) => c.toLowerCase())));
}

/** @returns {{ hasText: boolean, rows: object[] }} */
async function parseReport(buffer) {
  let all;
  try {
    all = await readRows(buffer);
  } catch (err) {
    // A complete file that can't be opened counts as unreadable; a cut-off
    // download still throws, so it's fetched again.
    if (!buffer.subarray(-1024).includes('%%EOF')) throw err;
    all = [];
  }
  const transactions = [];
  let edges = null;
  let current = null;
  let label = null; // the note currently being read
  let headerRows = 0;
  let smallCaps = false;

  for (const row of all) {
    const header = readHeader(row);
    if (header) { edges = header;
      smallCaps = row.items.some((item) => item.text.trim() === 'owner');
      headerRows = 2;
      continue; }
    if (!edges) continue;
    const line = clean(row.items.map((item) => item.text).join(' '));
    // "Type", "Date" and "$200?" are the header's second and third lines.
    if (headerRows && /^(Type\b|Gains >|\$200\?|Date$)/i.test(line)) { headerRows--; continue; }
    if (/^(Filing ID #|Gains >|\$200\?$)/i.test(line) || /^Type( |$)/i.test(line)) continue;
    if (END.test(line)) { current = null; edges = null; continue; }

    const [owner, asset, type, date, notified, amount] = cells(row, edges);
    if (DATE.test(date) && DATE.test(notified)) {
      current = { owner, asset, type, date, notified, amount, notes: {} };
      label = null;
      transactions.push(current);
      continue;
    }
    if (!current) continue;

    const note = LABEL.exec(clean(asset));
    if (note) {
      const initial = note[1][0].toUpperCase();
      label = { F: 'FS', S: 'SO' }[initial] || initial;
      current.notes[label] = clean([note[2], type, date, notified, amount].join(' '));
    } else if (label) {
      current.notes[label] = clean(`${current.notes[label]} ${line}`);
    } else {
      current.asset += ` ${asset}`;
      current.type += ` ${type}`;
      current.amount += ` ${amount}`;
    }
  }

  const rows = transactions.map((t) => {
    let name = clean(t.asset);
    const assetType = name.match(/\[([A-Z0-9]{2})\]/i)?.[1].toUpperCase() ?? null;
    name = clean(name.replace(/\[[A-Z0-9]{2}\]/i, ''));
    const ticker = name.match(/\(([A-Za-z][A-Za-z0-9.\-$]{0,7})\)$/);
    if (ticker) name = clean(name.slice(0, -ticker[0].length));
    const owner = clean(t.owner);
    return {
      // A blank owner column means the member's own holding.
      owner: /^(SP|JT|DC)$/.test(owner) ? owner : 'Self',
      name: smallCaps ? fixCase(name) : name,
      ticker: ticker ? ticker[1].toUpperCase() : null,
      assetType,
      type: clean(t.type).replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/partial/i, 'partial'),
      tradeDate: t.date,
      notificationDate: t.notified,
      amount: clean(t.amount),
      note: t.notes.D || null,
      amended: /amended/i.test(t.notes.FS || ''),
    };
  });
  return { hasText: all.length > 0, rows };
}

module.exports = { parseReport };

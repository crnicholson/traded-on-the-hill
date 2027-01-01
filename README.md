# Traded on the Hill

[Try it out!](https://tradedonthehill.crnicholson.com)

A free, open source, and self-hostable API to explore Congressional stock trades.

It parses and serves periodic transaction reports from the US House and Senate. The repo includes more than 46,000 trades from reports filed since 2020, so it works as soon as it starts.

Queries, downloads, and status totals exclude trades dated after the current day in America/New_York. Original cached filings remain unchanged.

![The Charts page on Traded on the Hill](demo.png)

(*This image is from the [sister project](https://github.com/crnicholson/traded-on-the-hill-frontend) that displays the data from this API.*)

---

## Warning

This API is not meant to provide financial advice. Please do not make any financial decisions off it. Please use at your own risk. It can miss trades or provide incorrect information, so check the original filing.

Scanned and handwritten reports can't be parsed. They are listed at `/api/paper` instead.

Senate reports come with [legal limits on their use](https://efdsearch.senate.gov/search/home/). They may not be used for commercial purposes (other than by news media), to set credit ratings, or to solicit money.

---

## Quickstart

### Use the Website

[Traded on the Hill](https://tradedonthehill.crnicholson.com) has an API Explorer for testing queries. Please host your own copy of the API for your projects.

### Run Locally (Recommended)

```bash
git clone https://github.com/crnicholson/traded-on-the-hill.git
cd traded-on-the-hill
npm install
npm start
```

The API starts on `http://localhost:3000` by default.

Verify it is running:

```bash
curl -s http://localhost:3000/api/status | python3 -m json.tool
```

Get 25 most recent trades:

```bash
curl -s "http://localhost:3000/api/trades?recent=25" | python3 -m json.tool
```

---

## Configuration (`.env`)

These are the defaults when a variable isn't set. To change them, copy `.env.example` to `.env`.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `YEARS_START` | `2025` | First year to fetch |
| `YEARS_END` | current year | Last year to fetch |
| `CACHE_REFRESH_HOURS` | `0` | Hours between automatic updates. `0` = never |
| `REFRESH_TOKEN` | unset | Password for the refresh routes. Unset = refresh routes disabled |
| `FETCH_DELAY_MS` | `500` | Delay between filing downloads (ms) |
| `FETCH_CONCURRENCY` | `6` | House filings processed at once |
| `PRICE_CONCURRENCY` | `3` | Parallel price lookups |
| `CACHE_DIR` | `./cache` | Where data is stored |
| `DEBUG` | unset | Set to `1` for more detailed errors |

### Keeping data up to date

The server starts with the data in `cache/` and doesn't update it by default. Set `CACHE_REFRESH_HOURS`, or set `REFRESH_TOKEN` and call `POST /api/refresh`.

The year settings control what gets fetched, not what gets served. Years already in the cache stay available.

If the cache is empty, the server starts fetching right away. Trades are saved as they arrive, so you can query them during the fetch.

---

## Trade Object Schema

```json
{
  "id": "20011070-1",
  "v": 2,
  "owner": "DC",
  "asset": {
    "name": "Amazon.com, Inc.",
    "ticker": "AMZN",
    "type": "ST",
    "typeDescription": "Stocks (including ADRs)"
  },
  "transaction": {
    "type": "P",
    "description": "Purchase",
    "category": "buy",
    "tradeDate": "2019-01-02",
    "notificationDate": "2019-01-02",
    "filingDate": "2019-01-15",
    "amount": "$1,001 - $15,000",
    "amountMin": 1001,
    "amountMax": 15000,
    "capitalGains": null,
    "price": 1629.51,
    "note": null,
    "amended": false
  },
  "filing": {
    "docId": "20011070",
    "year": 2019,
    "pdfUrl": "https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2019/20011070.pdf"
  },
  "person": {
    "bioguideId": "A000367",
    "name": "Justin Amash",
    "firstName": "Justin",
    "lastName": "Amash",
    "state": "MI",
    "district": 3,
    "party": "Republican",
    "phone": "202-225-3831",
    "gender": "M",
    "birthday": "1980-04-18",
    "terms": [ ... ]
  }
}
```

| Field | Meaning |
|---|---|
| `owner` | `Self`, `SP` (spouse), `JT` (joint) or `DC` (dependent child) |
| `chamber` | `senate` for Senate trades. Left out for House trades |
| `v` | Parser version. House trades only |
| `tradeDate` | When the trade happened |
| `notificationDate` | When the member was told about it. Always `null` for the Senate |
| `filingDate` | When the report was submitted |
| `price` | Share price around the trade date, or `null` if unknown |
| `note` | Extra details from the filing, or `null` |
| `amended` | `true` if the trade comes from an amendment. It replaces the earlier version |
| `capitalGains` | Currently always `null` |
| `docId`, `pdfUrl` | The original filing. Senate IDs are UUIDs, and their links open a web page, not a PDF |
| `district` | `null` for senators |

---

## API Reference

### `GET /api/status`

Returns cache state and current fetch progress.

```bash
curl -s http://localhost:3000/api/status | python3 -m json.tool
```

---

Both refresh routes require `REFRESH_TOKEN` to be set on the server and sent as a bearer token. Without it they return 403.

### `POST /api/refresh`

Incrementally fetch new House and Senate filings. Already-cached filings are skipped — only filings not yet in the cache are downloaded and parsed. Runs in the background.

```bash
curl -s -X POST -H "Authorization: Bearer $REFRESH_TOKEN" http://localhost:3000/api/refresh | python3 -m json.tool
```

---

### `POST /api/refresh/full`

Download and parse every House filing from `YEARS_START` to `YEARS_END` again, and fetch new Senate filings. Use this to pick up corrections. Runs in the background.

Cached trades are replaced as each filing is re-read. Other years, and filings that fail to download, are kept.

```bash
curl -s -X POST -H "Authorization: Bearer $REFRESH_TOKEN" http://localhost:3000/api/refresh/full | python3 -m json.tool
```

---

### `GET /api/trades`

Main query endpoint. All parameters are optional and combinable.

#### Filter Parameters

| Param | Example | Description |
|---|---|---|
| `state` | `state=CA` | 2-letter state code |
| `party` | `party=Democrat` | Party (partial match) |
| `person` | `person=Pelosi` | Name (partial match) |
| `ticker` | `ticker=AAPL` | Exact ticker symbol |
| `assetType` | `assetType=ST` | Asset type code (`ST`, `CT`, `OP`, `GS`, etc.) |
| `type` | `type=P` | Transaction type code (`P`, `S`, `E`, etc.) or category |
| `category` | `category=sell` | Trade category (`buy`, `sell`, `exchange`, `gift`, etc.) |
| `chamber` | `chamber=senate` | `house` or `senate` |
| `bioguideId` | `bioguideId=P000197` | One member, by Bioguide ID |
| `docId` | `docId=20037991` | One filing |
| `from` | `from=2025-01-01` | Trade date lower bound (ISO format) |
| `to` | `to=2025-12-31` | Trade date upper bound (ISO format) |

#### Sort Parameters

| Param | Values | Default |
|---|---|---|
| `sort` | `date` \| `oldest` \| `newest` \| `amount` \| `largest` \| `name` \| `ticker` \| `filingdate` | `date` |
| `order` | `asc` \| `desc` | `desc` |

Every sort is descending unless you add `order=asc`, including `name`, `ticker` and `oldest`. For oldest first, use `sort=date&order=asc`.

#### Pagination

| Param | Example | Description |
|---|---|---|
| `limit` | `limit=50` | Max results to return |
| `offset` | `offset=100` | Skip N results |
| `recent` | `recent=25` | Return N most recently *filed* trades (overrides sort/pagination) |

#### Response Size

| Param | Description |
|---|---|
| `compact=1` | Include only each member's latest term |
| `gz=1` | Return the JSON as a gzip file, for when a proxy removes compression |

---

### `GET /api/trades/download`

Same as `/api/trades` but returns a `Content-Disposition: attachment` header so browsers download it as `trades.json`. Accepts the same query parameters, except `gz`.

---

### Other Endpoints

| Endpoint | Returns |
|---|---|
| `GET /api/returns?ticker=NVDA&date=2026-03-02` | Price change since a date, adjusted for splits. `0.1` means up 10%; `null` means unknown. Covers about 5 years |
| `GET /api/leaderboards` | Most active members, most traded stocks, biggest price moves and latest filings |
| `GET /api/overlaps` | Trades in industries the member's committees oversee. Current Congress only, up to 200 trades, and the matching is rough |
| `GET /api/card?member=P000197` | Summary of one member. Use `?ticker=NVDA` for a stock |
| `GET /api/search-index` | All members and stocks, for search boxes |
| `GET /api/paper` | Scanned filings that couldn't be parsed |

`moversPending` in `/api/leaderboards` and `pending` in `/api/overlaps` mean some results are still being worked out. Try again shortly.

---

## Example Curl Commands

```bash
# Check status
curl -s http://localhost:3000/api/status | python3 -m json.tool

# All trades (first page of 20)
curl -s "http://localhost:3000/api/trades?limit=20" | python3 -m json.tool

# 25 most recently filed trades
curl -s "http://localhost:3000/api/trades?recent=25" | python3 -m json.tool

# All purchases sorted by largest amount first
curl -s "http://localhost:3000/api/trades?type=P&sort=largest" | python3 -m json.tool

# All Apple trades
curl -s "http://localhost:3000/api/trades?ticker=AAPL" | python3 -m json.tool

# All sells by California Democrats
curl -s "http://localhost:3000/api/trades?state=CA&party=Democrat&category=sell" | python3 -m json.tool

# Trades by a specific person
curl -s "http://localhost:3000/api/trades?person=Pelosi" | python3 -m json.tool

# Trades in a date range, sorted oldest first
curl -s "http://localhost:3000/api/trades?from=2025-01-01&to=2025-06-30&sort=date&order=asc" | python3 -m json.tool

# All Republican buys with pagination
curl -s "http://localhost:3000/api/trades?party=Republican&category=buy&limit=50&offset=0" | python3 -m json.tool

# Download all California trades as a JSON file
curl -s "http://localhost:3000/api/trades/download?state=CA" -o ca_trades.json

# All trades sorted alphabetically by person name
curl -s "http://localhost:3000/api/trades?sort=name&order=asc&limit=100" | python3 -m json.tool

# Top 10 largest individual trades
curl -s "http://localhost:3000/api/trades?sort=largest&limit=10" | python3 -m json.tool

# All stock trades (asset type ST)
curl -s "http://localhost:3000/api/trades?assetType=ST" | python3 -m json.tool

# All cryptocurrency trades
curl -s "http://localhost:3000/api/trades?assetType=CT" | python3 -m json.tool

# All Senate purchases
curl -s "http://localhost:3000/api/trades?chamber=senate&category=buy" | python3 -m json.tool

# Incrementally fetch only new filings
curl -s -X POST -H "Authorization: Bearer $REFRESH_TOKEN" http://localhost:3000/api/refresh | python3 -m json.tool

# Re-read every filing in the configured years
curl -s -X POST -H "Authorization: Bearer $REFRESH_TOKEN" http://localhost:3000/api/refresh/full | python3 -m json.tool
```

---

## Transaction Action Codes

Transaction action codes describe what happened in the transaction (buy, sell, gift, etc.).
They are different from asset type codes, which describe what the asset *is* (`ST`, `EF`, `MF`, etc.).

### Codes Recognized By This API

Current data only contains `P`, `S`, `S (partial)` and `E`.

| Code | Description | Category |
|---|---|---|
| `P` | Purchase | buy |
| `S` | Sale (Full) | sell |
| `S (partial)` | Sale (Partial) | sell |
| `E` | Exchange | exchange |
| `G` | Gift | gift |
| `M` | Merger / Acquisition | corporate_action |
| `C` | Conversion | corporate_action |
| `T` | Transfer | transfer |
| `D` | Dividend Reinvestment | dividend |
| `W` | Will / Inheritance / Trust Distribution | inheritance |
| `HS` | Hard Sale | sell |
| `HE` | Hard Exchange | exchange |
| `HP` | Hard Purchase | buy |
| `O` | Other | other |

---

## Asset Type Codes

Asset type codes describe what the asset *is*. Use these with the `assetType` filter parameter.

| Code | Description |
|---|---|
| `ST` | Stocks (including ADRs) |
| `CT` | Cryptocurrency |
| `EF` | Exchange Traded Funds (ETF) |
| `MF` | Mutual Funds |
| `CS` | Corporate Securities (Bonds and Notes) |
| `GS` | Government Securities and Agency Debt |
| `OP` | Options |
| `FU` | Futures |
| `RE` | Real Estate Invest. Trust (REIT) |
| `RS` | Restricted Stock Units (RSUs) |
| `PS` | Stock (Not Publicly Traded) |
| `IR` | IRA |
| `OT` | Other |

For the full list of asset type codes, see [tradetypes.csv](tradetypes.csv).

---

## Tests

```bash
node --test tests/*
```

---

## Data Sources

- **House filings index:** `https://disclosures-clerk.house.gov/public_disc/financial-pdfs/{year}FD.zip`
- **House PDFs:** `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/{year}/{docId}.pdf`
- **Senate reports:** `https://efdsearch.senate.gov`
- **Legislators (current):** `https://unitedstates.github.io/congress-legislators/legislators-current.json`
- **Legislators (historical):** `https://unitedstates.github.io/congress-legislators/legislators-historical.json`
- **Committee membership:** `https://unitedstates.github.io/congress-legislators/committee-membership-current.json`
- **Stock prices and industries:** Yahoo Finance

## License

The code is [MIT licensed](LICENSE). The license does not cover the disclosure data, company logos or other third-party material. Federal law restricts some uses of these disclosure reports, including most commercial ones: see [5 U.S.C. § 13107(c)](https://www.law.cornell.edu/uscode/text/5/13107).

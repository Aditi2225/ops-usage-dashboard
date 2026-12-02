# Service health dashboard

The page an operations lead opens first thing in the morning. It covers 30 days of daily usage for eight services and answers three questions in about ten seconds:

1. **Is anything getting worse?** The "Needs attention" count and list flag a service when its recent latency, error rate or cost moves well away from its own normal, and say when the change started.
2. **How are we doing overall?** Error rate, requests per day and spend, each compared with the previous 7 days.
3. **Where does the money go?** Cost per million requests for each service, next to its reliability numbers.

## Run it

Requires Node.js 18.17 or newer. There are no dependencies, so there's nothing to install.

```bash
npm start          # http://localhost:3000  (PORT=4000 npm start to change)
npm test           # 29 tests: data cleaning, metrics, API, uploads
```

To start with a different file: `DATA_FILE=path/to/usage.json npm start`. You can also upload files from the page (see below).

## What's on the page

| Section | What it's for |
|---|---|
| **Morning briefing** | A plain-English summary, e.g. *"search has been getting slower and failing more often since Oct 21 (p95 4.4× normal, errors 3.6× normal). The other 7 services are normal."* A ring shows how many services are healthy, and a status pill for each service jumps to its chart. |
| **Filters** | Period presets (7 days, 14 days, All) or **Custom** for any from–to range (presets longer than the data are disabled), and a multi-select service filter. Every number on the page follows them, and the URL keeps them, so a view can be shared. |
| **Key numbers** | Error rate, requests per day, spend and cost per million requests, each with its change versus the previous 7 days. |
| **Needs attention** | Flags found automatically, e.g. *search: p95 latency 4.4× vs baseline, 1,102 ms recently vs 253 ms before, rising since Oct 21*. "View chart" jumps to the evidence. |
| **Daily trend by service** | One small chart per service (p95, error rate, requests or cost). The dashed line is the baseline median and the shaded band is the recent window. |
| **Service comparison** | A sortable table of totals. On phones it becomes stacked cards. |
| **Daily records** | The cleaned rows, newest first, with search across service, region, date and data flags (try `missing-p95`). |
| **Data notes** | Every problem found in the source data and what was done about it. |
| **Guide** | A 14-step tour that highlights each part of the page and explains what it's for. First-time visitors are offered it once. |
| **Light / dark theme** | Follows the OS by default; the toggle remembers your choice on this device. |
| **Keyboard** | `/` search · `1`–`4` metric · `u` upload · `t` theme · `g` guide · `r` reset · `?` all shortcuts. Charts can be read with ← → once focused. |

## Upload your own data

Use **Upload JSON** or drag a file onto the page. The file goes through the same cleaning and analysis as the sample, and the page switches to it. The file name appears in the header; select × to go back to the sample.

- **Format:** an array of rows, as in [`public/example.json`](public/example.json). Each row needs `date`, `service`, `requests`, `errors`, `p95_ms` and `cost_usd`; `region` is optional. An object wrapping the array (`{"data": [...]}`) also works.
- **Bad files get a reason, not a crash:** invalid JSON, an empty array, or rows with the wrong field names are rejected with a message such as *"missing date, service… Fields found: day, name, count."* Files are limited to 5 MB.
- **Privacy:** uploads are kept in server memory only, never written to disk, and reachable only through a random ID in the URL. The 20 most recent are kept, and all are cleared on restart.

## Rough edges in the data and how they're handled

The rule throughout: **never silently change a number.** Each fix is listed in the page's Data notes panel and flagged on the affected row.

| Found | Handling |
|---|---|
| **`Payments-API` row on Oct 19** (different casing). payments-api already has a row that day, and this one doesn't look like payments traffic: 588k requests vs a ~90k norm, 46 ms p95 vs ~179 ms. It closely matches **web-gateway**, which is the only service missing Oct 19. | Names are compared case-insensitively. When two rows claim the same service and day, the one that fits the service's own history is kept and the other is excluded. The note says it is probably web-gateway's missing day. I deliberately did **not** move it into web-gateway, because that would be a guess. |
| Exact duplicate payments-api row on Oct 12 | Counted once. |
| Negative cost (search, Oct 9: −130.28) | Treated as unknown, not as a refund and not as `abs()`. Spend totals exclude it. |
| `p95_ms: null` (media-resize Oct 5, auth-api Oct 15) | Shown as a gap. Latency medians use the days that have a value. |
| web-gateway has no Oct 19 row (a result of the issue above) | Shown as a gap with a tick on the chart, never filled in. |

The cleaner also handles problems this file doesn't have but a real feed would: invalid or impossible dates, missing service names, negative request counts, more errors than requests, and numeric strings. Each has a unit test.

## How "getting worse" is decided

For each service, the median of the **last 7 days** is compared with the median of **all earlier days** (at least 7). Medians are used so one odd day doesn't trip a flag.

| Metric | Watch | Critical |
|---|---|---|
| p95 latency | ≥ 1.3× | ≥ 2× |
| Error rate | ≥ 1.5× **and** ≥ 0.1 points higher | ≥ 2× |
| Daily cost | ≥ 1.3× | (not used) |

"Rising since" is the first day of the current unbroken run above the Watch threshold.

The comparison always uses the 7 days ending on the selected end date, whatever start date is picked. The period filter only changes the totals, charts and tables. I got this wrong at first: a 7-day view compared 3 days with 4, and because Oct 24–25 was a weekend, three healthy services were flagged for a cost "jump". There is now a regression test for it.

Result on this data: **only search is flagged.** Its p95 went from about 250 ms to 1,100 ms and its error rate from 0.6% to 2.3%, starting **Oct 21**. Before Oct 21, nothing is flagged.

## Design choices

- **Small multiples instead of one 8-line chart.** Services differ by more than 20× in latency and 60× in traffic. Each chart has its own scale starting at zero, so a change in shape stands out and nothing is flattened.
- **Error rate is weighted by requests** (total errors ÷ total requests), not an average of daily percentages.
- **Status always has an icon and a label**, never colour alone. Charts can be used from the keyboard (arrow keys, read out through a live region). Light and dark themes follow the OS.
- **No framework and no dependencies.** `node:http` and `node:test` cover the whole job, so `npm start` works straight after `git clone`.

## Project layout

```
data/service-usage.json   source data, unmodified
src/data.js               loading and cleaning: every fix becomes an "issue"
src/metrics.js            aggregation, baseline/recent comparison, flags
src/server.js             API + static files
public/                   index.html, styles.css, app.js (UI, guide), theme.js, example.json
test/                     node:test suites
```

### API

| Endpoint | Returns |
|---|---|
| `GET /api/meta` | services, date range, data-quality notes |
| `GET /api/summary?services=a,b&from=YYYY-MM-DD&to=YYYY-MM-DD` | key numbers, per-service stats and daily series, insights |
| `GET /api/records?services=&from=&to=&q=&limit=&offset=` | cleaned rows with flags, newest first |
| `POST /api/datasets` (body: the JSON file, optional `X-File-Name` header) | `201` with `{ id, name, recordCount, … }` |

Every `GET` takes `dataset=<id>` to read an uploaded file instead of the sample. Errors return JSON with a readable message:
- `400`: bad filter, for example an unknown service, an invalid date, or `from` after `to`
- `404`: the uploaded file is gone, for example after a restart
- `413`: the file is over 5 MB
- `415`: the file isn't JSON
- `422`: no usable rows, with the expected and found fields

## What I'd change with more time

- **Account for day of week.** Traffic and cost drop at weekends. Comparing each day with the same weekday's baseline, or using a seasonal decomposition, would let the thresholds be tighter without false alarms.
- **Confirm the mislabelled row with the data owner** instead of excluding it, and add a validation step upstream so case-variant service names are rejected at ingest.
- **Per-service thresholds and alert routing.** A 1.3× p95 rise matters more for payments than for reports.
- **Store the data in SQLite or Postgres** once it grows beyond one file, and compute the summary in SQL.

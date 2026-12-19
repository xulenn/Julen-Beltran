# Julen Beltran — personal site

Live at **https://xulenn.github.io/Julen-Beltran/** (served by GitHub Pages from `main`).

Hand-written HTML, CSS and JavaScript — no framework, no build step, no chart library.

## Layout

```
index.html              the page (English)
es/index.html           the same page in Spanish (see "The Spanish version" below)
assets/css/main.css     all styles (light/dark themes, responsive)
assets/js/app.js        UI: theme, the page router, reveals, reading shelf, ⌘K command palette
assets/js/market.js     the Markets page: ticker, canvas chart, summary line, stats, calculator
assets/js/books.js      reading-list data and notes
assets/js/i18n.js       t() + locale helpers shared by every script
assets/js/lang-es.js    Spanish dictionary for the scripts; books-es.js = Spanish book notes
assets/img, fonts, docs optimised images, self-hosted fonts (OFL), CVs and portfolio report
assets/icons            apple-touch / PWA icons (site.webmanifest at the root; no service worker on purpose)
scripts/                market-data fetcher + translation/structure tests
.github/workflows/      scheduled data refresh (market-data.yml) and unit tests (tests.yml)
```

## How the market data works

GitHub Pages is static, so the browser can't call market-data APIs directly (CORS and rate limits).
Instead:

1. `.github/workflows/market-data.yml` runs once each US trading day, in the evening after the close
   (plus an early-morning catch-up run), with no manual work.
2. It runs `scripts/market-data.mjs`, which reads end-of-day values from two free, documented APIs and appends the
   days it does not have yet to the stored series: **FRED** (the St. Louis Fed) for the S&P 500, Dow Jones and VIX,
   and **Massive** (formerly Polygon.io) for the Nasdaq-100 and the ETFs. Massive's free plan does not include the
   S&P 500, Dow, Russell or VIX indices, which is why the Russell 2000 is shown through its ETF, IWM. It writes
   `live.json`, `history.json` (S&P 500), `sessions.json` and one `hist-<id>.json` per other asset in the ticker
   (Nasdaq-100 quote, Dow, Russell 2000 via IWM, VIX, gold, long Treasuries, bitcoin, eurozone, Spain).
   The keys are the repository secrets **`MARKET_API_KEY`** (Massive) and **`FRED_API_KEY`** (FRED), under
   Settings → Secrets and variables → Actions. They are never printed (GitHub also masks them in the logs).
   The older history (S&P 500 since 1975) is kept as it is.
3. The files are force-pushed as a single commit to the **`data`** branch, so `main` history never grows and
   Pages is not rebuilt on every refresh.
4. The page fetches them from `raw.githubusercontent.com/<repo>/data/…` (the URL is in the
   `market-data-base` meta tag in `index.html`).

The chart can switch to any of those assets (each file is fetched only when picked) and **compare** any two on one
rebased chart: both start at 0% on the first date they share, with their correlation, gap, drawdowns and volatility.
Compare mode uses a validated blue/orange categorical pair; `live.json` lists which assets are switchable, so an
older data file simply gives a plain S&P chart.

Things worth knowing:

- Data is **end-of-day**: the page shows the date of the last close and warns if the data is stale. There is no
  intraday (1D / 5D) view.
- **The job fails loudly.** If a key is missing or refused, or any series is more than 6 days old (or no request worked), the
  run publishes whatever it could fetch and then finishes red, so GitHub emails the repository owner. (The previous
  source, Cboe's CDN, started refusing GitHub's runners on 19 Nov 2026 and the old job kept reporting success while the
  site went stale; that is why this check exists.) The unit tests in `scripts/market-data.test.mjs` pin the format.
- To test without publishing: Actions → market-data → *Run workflow* → untick **publish** (dry run; the logs show what
  would be written).
- Nothing is ever fabricated: if data can't be loaded the section says so.
- GitHub pauses scheduled workflows after 60 days without repository activity — re-enable it from the Actions tab.
- Run it locally: `MARKET_API_KEY=… FRED_API_KEY=… node scripts/market-data.mjs out` (Node 18+). Tests: `node --test scripts/market-data.test.mjs`.

## How the site is organised

The home page is the hero, the market ticker and an **index** of seven tiles. Each tile opens one page of the site
(Career, Studies, About me, Portfolio, Markets, Reading, Contact) instead of one long scroll. It is still a single
HTML file per language: the pages are the `<section class="view">` blocks, and `app.js` shows one at a time from the URL
hash (`#experience`, `#markets`, ...), so links, the back button and the ⌘K menu all work, and the browser tab title follows
the page. A tiny script in `<head>` picks the right page before the first paint. Without JavaScript everything is simply
shown as one long page. Old `#lab` links land on Markets (the Risk lab was removed).

The Markets page shows the everyday view first: price, a one-sentence summary of the chosen period, the chart with its
period buttons and four key numbers. Chart types, compare, log scale, the data table and the other four numbers sit behind
"More chart options" and "More numbers". The "what if you had invested" calculator is below.

## The Spanish version

`es/index.html` is the whole site in Spanish, served at `/es/` (so it has its own URL for sharing and search; both pages
declare `hreflang` alternates and are in `sitemap.xml`). What decides which one a visitor sees:

1. The **EN / ES link in the nav** always works and remembers the choice (`localStorage.lang`), keeping the page you were on.
2. On the **first visit** to the English page, a tiny inline script sends Spanish-, Basque-, Catalan- and Galician-language
   browsers to `/es/` (nothing is redirected once a choice is saved, and `?lang=en` opts out). The Spanish page never redirects.

How it is built: the HTML text is translated in `es/index.html`; everything the scripts print (chart labels, tooltips, stat
tiles, the summary sentence, the command palette, toasts) goes through `t('English text {placeholder}')` and is
looked up in `assets/js/lang-es.js`. Numbers, dates and currency use the page locale (`es-ES`: `7.722,72`, `2 oct`, `10.000 $`,
`12,5 %` with a non-breaking space). Book titles stay as they are; categories and notes come from `books-es.js`.

`node --test scripts/i18n.test.mjs` (run in CI) fails if a string used in the scripts has no Spanish entry, if a placeholder
is lost in translation, if a dictionary entry is stale, if the two HTML pages stop having the same structure (so a script
hook can't exist in one language only), or if the hreflang/canonical/sitemap links stop being reciprocal.
To add a text: put it in `index.html` **and** `es/index.html`, or call `t()` in a script and add the entry to `lang-es.js`.

## Editing content

- Text and structure: `index.html` and `es/index.html` (keep them in step; the tests check the structure).
- Books and notes: `assets/js/books.js` (Spanish: `assets/js/books-es.js`).
- CVs and the portfolio PDF: replace the files in `assets/docs/` (keep the names, or update the links).

# eFootball Picks

A feed of upcoming ESportsBattle eFootball matches. Each row shows the pick with its fair odds, the 1X2 probabilities, the H2H W-D-L record and a confidence tier. Picks are settled as WON/LOST once the result is in. The page refreshes itself.

Live board: https://akaloginf.github.io/efootball-board/, published from a home device (see [Deployment](#deployment)).

Needs Node 20 or later. There are no npm dependencies.

```
npm start            # http://localhost:3000
npm run build:static # build site/ (static page + board.json), as CI does
npm run board        # one-off board printed to the terminal
npm run inspect      # probe every ESportsBattle endpoint and print its JSON shape
npm test             # unit tests
npm run backtest     # walk-forward backtest + weight tuning -> reports/backtest.md
npm run backtest:ratings  # goal ratings vs the H2H/form model -> see reports/ratings-backtest.md
npm run backtest:live     # score the live board's settled picks against the backtest on the same matches
```

## Layout

```
src/schema.js                  Provider-neutral types (Match, Result, WDL, Probs, Odds, BoardRow) and normalizers
src/lib/http.js                JSON client: TTL cache, in-flight de-dupe, token-bucket rate limit, concurrency cap, timeout, retry/backoff
src/lib/h2h-store.js           Incremental H2H store persisted to .cache/h2h-store.json
src/providers/esportsbattle.js Direct football.esportsbattle.com JSON API
src/providers/betsapi.js       BetsAPI provider + odds (untested, needs token)
src/providers/index.js         Provider/odds-source factory, odds file, cross-provider fixture matching
src/engine/h2h.js              W-D-L tallies, recency decay
src/engine/probability.js      Laplace smoothing, form model, blend, de-vig (multiplicative/power/Shin), prediction
src/engine/ratings.js          Goal-based player ratings (online Poisson attack/defence model)
src/lib/ratings-loader.js      Replays the last RATINGS_DAYS of finished matches into ratings for the live board
src/lib/picks.js               Picks ledger: stores pre-kickoff picks, settles WON/LOST/VOID
src/lib/history.js             Permanent results archive: .cache/history/YYYY-MM-DD.json + index.json
src/lib/file-store.js          Disk cache for finished tournaments
src/pipeline.js                fixtures -> H2H + form + odds -> board rows
src/build-static.js            One-shot build to site/ for static hosting
src/publish.js                 Build + force-push site/ to gh-pages (home device)
deploy/                        systemd service + timer for the home device
src/backtest/                  dataset download, walk-forward samples, scoring rules, tuner/report CLI
server.js                      Background refresher + GET /api/board + static UI
public/                        Dashboard (vanilla JS, no build step)
```

## ESportsBattle endpoints

Taken from the site's own front-end bundle. All are public `GET`s that return JSON.

| Endpoint | Returns |
|---|---|
| `/api/tournaments/nearest-matches` | next ~15 fixtures across all arenas |
| `/api/tournaments?page=N&dateFrom=2026-12-07T18:00:00Z` | tournaments starting at/after `dateFrom` (20/page) |
| `/api/tournaments/:id/matches` | every match of a tournament, with scores |
| `/api/tournaments/:id/results` | standings |
| `/api/participants/:nick` | career `totalWin/totalDraw/totalLose` |
| `/api/participants/:nick/tournaments?page=N` | player's tournaments, newest first (10/page) |
| `/api/participants/:a/compare/:b/matches?page=N` | H2H meetings, newest first (10/page) |
| `/api/statuses` | status ids: match 1 planned, 2 started, 3 finished, 4 canceled, 5 ready to finish |

Notes:

- `participant1.id` / `participant2.id` are per-tournament entry ids. They change every tournament, so everything keys on the **nickname**.
- Some responses take several seconds. The first build is slow; after that the caches make refreshes cheap.
- H2H history loads progressively, `H2H_PAGES_PER_SYNC` pages (10 meetings each) per refresh, and is stored on disk. A `+` after the record means older meetings are still loading. Once a pair is complete, a refresh costs one request.

## Model

For home player A vs away player B, two models are blended: goal ratings (90%) and an H2H/form model (10%).

**Goal ratings** (`src/engine/ratings.js`). Every player has an attack and a defence rating, and every league (format, e.g. Volta Premier League) has its own scoring rate and home advantage. Expected goals are `λ_A = exp(league + home + attack_A − defence_B)` and `λ_B = exp(league + attack_B − defence_A)`. Goals are treated as Poisson, which gives P(1), P(X), P(2), with the draw share scaled by `drawBoost` (1.1). After every finished match the ratings take a small step toward the actual score, so a 7-1 counts for more than a 4-3. The live board replays the last 12 days (about 14,000 matches) on each build from a disk cache, which takes a few seconds.

**H2H/form model:**

1. **Player rates**: recent W/D/L from A's last `FORM_TOURNAMENTS` tournaments (recency-weighted), shrunk toward the career rate with `FORM_PRIOR_STRENGTH` pseudo-matches.
2. **Form estimate**: `P1 = (A.win + B.loss)/2`, `PX = (A.draw + B.draw)/2`, `P2 = (B.win + A.loss)/2`.
3. **H2H estimate**: Laplace smoothing of the recency-weighted record, `(count + α) / (n + 3α)`.
4. **Blend**: H2H weight `= H2H_MAX_WEIGHT · n / (n + H2H_HALF_SATURATION)`. It grows with sample size and caps out.
5. **Calibration**: `p^SHARPNESS`, renormalized. The backtest found the plain blend under-confident.
6. **Ratings blend**: `model = RATINGS_WEIGHT · ratings + (1 − RATINGS_WEIGHT) · H2H/form`.
7. **Odds** (optional): de-vig with `DEVIG_METHOD`, then `final = MARKET_WEIGHT · market + (1 − MARKET_WEIGHT) · model`.
8. **Badge**: `PREDICTION_MODE=max` shows the most likely outcome. `edge` shows the outcome where the model most exceeds the market (≥ `MIN_EDGE`) and falls back to max.

## Backtest

```
npm run backtest                         # 10 days, 3 warm-up days, tune on first 60%, report on last 40%
npm run backtest -- --days 21 --warmup 5 --no-tune
```

1. Downloads every finished match in the window. Finished tournaments are cached in `.cache/backtest/`, so reruns only fetch new ones.
2. Replays them in time order. Each match is predicted only from results before its kickoff; simultaneous kickoffs can't see each other.
3. Grid-searches the model weights on the earlier slice (minimizing log loss) and scores everything on the later slice. Tuning never sees that later slice.
4. Writes `reports/backtest.md` and `reports/backtest.json`, which contain:
   - log loss, Brier, RPS, accuracy and calibration error for the current defaults, the tuned config and baselines (uniform, base rates, form only, H2H only);
   - a calibration table;
   - the tuned parameters as env vars.

Odds blending isn't covered, because the data has no historical odds.

`npm run backtest:ratings` tunes and scores the goal ratings on the same walk-forward samples. On 12 days (14.2k matches) the 0.9/0.1 blend scored a holdout log loss of 0.987 against 0.994 for the H2H/form model alone. The best ratings move slowly: player strength is stable, and a short-term "today's form" rating added nothing ([reports/ratings-backtest.md](reports/ratings-backtest.md)).

`npm run backtest:live -- .cache/picks.json` checks the live board against the backtest: it rescores the board's settled picks with the backtest pipeline, so a gap between the two would point to a bug in the live data path.

## The feed

- **Day groups** (`TUE 8 DEC`) list upcoming matches. The header shows the number of high-confidence picks, or the number of +EV picks when odds are loaded. Click a header to collapse the group; the choice is remembered.
- **Left:** kickoff time, `Team (Player) vs Team (Player)`, then the tournament and the H2H W-D-L (`+` while older meetings are still loading).
- **Middle:** the pick (`… To Win` or `Draw`) with its fair odds `@1/p` in gold, or the bookmaker price when odds are loaded. Below it, the full 1X2 breakdown.
- **Right:** the tier pill (`HIGH` ≥ 55%, `PICK` ≥ 45%, `LEAN` below) and a metric. Without odds the metric is the pick's margin over the next most likely outcome; with odds it is the expected value against the bookmaker price.
- **Results:** the latest 60 settled picks from the last 12 hours, one compact row each, with the final score and `WON` / `LOST`. In the 1X2 line the outcome that actually happened is highlighted. Chips filter by result (won/lost) and tier, and show each tier's record and the current streak.
  - The record counts **HIGH and PICK picks only** (≥ 45%). Picks under 45% are shown greyed as `NO PICK` and kept out of the record.
  - **Units and ROI**: flat 1u stake at the bookmaker price when odds are loaded, otherwise at the fair price (1 ÷ probability). At fair odds a perfectly calibrated model averages 0% ROI, so the figure shows whether picks won more or less often than the model said. It is a model check, not bookmaker profit.
- **Daily record:** each of the last 14 days: record, hit rate, ROI and units. Click a day for every pick of that day.
- **Results page** (`history.html`): every settled pick of a day with record, hit rate, units, ROI and the no-pick record, the same filters, and every archived day. It refreshes itself every minute and highlights new results. Days run midnight to midnight in the publishing device's time zone.

## Deployment

ESportsBattle's API is behind Cloudflare, which blocks GitHub's servers, so GitHub Actions can't build the board. Instead an always-on device on a home connection runs `npm run publish:board` every 10 minutes. That builds the board and force-pushes `site/` to the `gh-pages` branch, which GitHub Pages serves. The device pulls `main` before each run, so code pushed here goes live on its own.

Setup for a Raspberry Pi / Linux, an Android phone (Termux) or a Windows PC: **[docs/home-device.md](docs/home-device.md)**.

- `npm run publish:board`: build and publish once (for a systemd timer, cron or Task Scheduler).
- `npm run publish:loop`: build and publish every `PUBLISH_INTERVAL_MIN` minutes, forever.
- `.github/workflows/ci.yml`: runs the unit tests on every push. It does not build or deploy.

Every settled pick is archived on the device in `.cache/history/` (one file per day, kept forever) and published with the site under `history/`. Back that folder up if the device's disk is wiped; the published copy on the `gh-pages` branch also has every day.

If a build fails (API down, Cloudflare challenge), the last good board is published again with an error banner. If the device stops publishing, the page shows a "built N minutes ago" warning after 45 minutes.

## Odds

- `ODDS_SOURCE=file`: put odds in `data/odds.json` (see `data/odds.example.json`). The file is re-read on change.
- `ODDS_SOURCE=betsapi BETSAPI_TOKEN=… BETSAPI_LEAGUE_IDS=…`: pulls bet365 1X2 from BetsAPI and matches fixtures by nickname pair and kickoff (±15 min).
- `PROVIDER=betsapi`: uses BetsAPI for fixtures and H2H too (H2H is limited to its last 20 meetings).

## Config (env vars)

`PORT` 3000 · `REFRESH_SEC` 30 · `HORIZON_MIN` 75 · `RATE_PER_SEC` 6 · `HTTP_CONCURRENCY` 8 · `HTTP_TIMEOUT_MS` 20000 · `H2H_MAX_PAGES` 60 · `H2H_PAGES_PER_SYNC` 4 · `FORM_TOURNAMENTS` 4 · `LAPLACE_ALPHA` 2 · `H2H_HALF_LIFE_DAYS` 120 · `FORM_HALF_LIFE_DAYS` 3 · `FORM_PRIOR_STRENGTH` 25 · `H2H_MAX_WEIGHT` 0.8 · `H2H_HALF_SATURATION` 60 · `SHARPNESS` 1.2 · `RATINGS` 1 (0 = off) · `RATINGS_WEIGHT` 0.9 · `RATINGS_DAYS` 12 · `DEVIG_METHOD` power · `MARKET_WEIGHT` 0.65 · `PREDICTION_MODE` max · `MIN_EDGE` 0.02

In the browser, `?lang=pt-BR` switches number and time formatting (e.g. `18,4%`).

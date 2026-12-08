// All tunables in one place; every value can be overridden with an env var.

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);

export function loadConfig(env = process.env) {
  return {
    port: num(env.PORT, 3000),
    refreshSec: num(env.REFRESH_SEC, 30),

    provider: env.PROVIDER || 'esportsbattle', // esportsbattle | betsapi
    oddsSource: env.ODDS_SOURCE || 'none', // none | file | betsapi
    oddsFile: env.ODDS_FILE || 'data/odds.json',

    http: {
      ratePerSec: num(env.RATE_PER_SEC, 6),
      concurrency: num(env.HTTP_CONCURRENCY, 8), // the API is latency-bound (1-5 s per call), not throughput-bound
      timeoutMs: num(env.HTTP_TIMEOUT_MS, 20_000),
      retries: num(env.HTTP_RETRIES, 3),
    },

    betsapi: {
      baseUrl: env.BETSAPI_BASE_URL || 'https://api.b365api.com',
      token: env.BETSAPI_TOKEN || '',
      leagueIds: list(env.BETSAPI_LEAGUE_IDS), // Esoccer Battle league id(s)
      bookmaker: env.BETSAPI_BOOKMAKER || 'bet365',
      ratePerSec: num(env.BETSAPI_RATE_PER_SEC, 1), // default plan: 3600 req/h
    },

    upcoming: {
      lookbackMin: num(env.LOOKBACK_MIN, 240), // tournaments that started this long ago can still have fixtures left
      horizonMin: num(env.HORIZON_MIN, 75), // show kickoffs up to this far ahead
      graceSec: num(env.GRACE_SEC, 60), // keep a row this long after kickoff
    },

    h2h: {
      maxPages: num(env.H2H_MAX_PAGES, 60), // 10 meetings per page; 60 pages is the full history for most pairs
      pagesPerSync: num(env.H2H_PAGES_PER_SYNC, 4), // history loads this many pages per refresh until complete
      storePath: env.H2H_STORE || '.cache/h2h-store.json',
    },
    tournamentCachePath: env.TOURNAMENT_CACHE || '.cache/finished-tournaments.json',
    picksPath: env.PICKS_STORE || '.cache/picks.json',
    historyDir: env.HISTORY_DIR || '.cache/history', // every settled pick, one file per day (kept forever)
    historyDays: num(env.HISTORY_DAYS, 14), // daily records shown on the main page
    settledWindowHours: num(env.SETTLED_WINDOW_HOURS, 12), // how far back the results section reaches

    form: {
      tournaments: num(env.FORM_TOURNAMENTS, 4), // player's most recent tournaments
      maxMatches: num(env.FORM_MAX_MATCHES, 40),
    },

    // Defaults tuned by `npm run backtest` (10 days, 11.8k matches, 2026-12-07); see reports/backtest.md.
    // H2H_HALF_LIFE_DAYS stays at 120: a 10-day window can't measure decay over months.
    model: {
      laplaceAlpha: num(env.LAPLACE_ALPHA, 2), // add-alpha pseudo-count per outcome on the H2H record
      h2hHalfLifeDays: num(env.H2H_HALF_LIFE_DAYS, 120), // recency weighting of H2H meetings (0 = off)
      formHalfLifeDays: num(env.FORM_HALF_LIFE_DAYS, 3),
      formPriorStrength: num(env.FORM_PRIOR_STRENGTH, 25), // pseudo-matches of career rate added to recent form
      h2hMaxWeight: num(env.H2H_MAX_WEIGHT, 0.8), // H2H share of the blend as sample size goes to infinity
      h2hHalfSaturation: num(env.H2H_HALF_SATURATION, 60), // effective meetings at which H2H gets half of max weight
      sharpness: num(env.SHARPNESS, 1.2), // power calibration p^k (1 = off); the untuned blend was under-confident
    },

    // Goal-based player ratings (src/engine/ratings.js), blended with the model above.
    // Tuned by `npm run backtest:ratings`: 0.9 ratings + 0.1 H2H/form had the best holdout log loss.
    ratings: {
      enabled: env.RATINGS !== '0',
      weight: num(env.RATINGS_WEIGHT, 0.9), // share of the goal ratings in the model probability
      days: num(env.RATINGS_DAYS, 12), // history replayed into the ratings
      cachePath: env.RATINGS_CACHE || '.cache/backtest/tournaments.json', // shared with the backtest
      params: {
        ...(env.RATINGS_LR ? { lr: Number(env.RATINGS_LR) } : {}),
        ...(env.RATINGS_DRAW_BOOST ? { drawBoost: Number(env.RATINGS_DRAW_BOOST) } : {}),
      },
    },

    market: {
      devigMethod: env.DEVIG_METHOD || 'power', // multiplicative | power | shin
      weight: num(env.MARKET_WEIGHT, 0.65), // share of de-vigged market in the final probability
    },

    prediction: {
      mode: env.PREDICTION_MODE || 'max', // max | edge
      minEdge: num(env.MIN_EDGE, 0.02),
    },
  };
}

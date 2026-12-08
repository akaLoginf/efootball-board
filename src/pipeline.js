// Upcoming fixtures -> H2H + form + optional odds -> board rows.

import { aggregateH2H, tally } from './engine/h2h.js';
import { blend, devig, modelProbabilities, normalize, pickPrediction } from './engine/probability.js';
import { mapLimit } from './lib/http.js';
import { leagueOf, loadRatings } from './lib/ratings-loader.js';

const r4 = (x) => Math.round(x * 1e4) / 1e4;
const roundProbs = (p) => (p ? { home: r4(p.home), draw: r4(p.draw), away: r4(p.away) } : null);
const roundWdl = (c) => ({ w: r4(c.w), d: r4(c.d), l: r4(c.l), n: r4(c.n) });

/** Score one fixture. Pure apart from the provider/odds calls. */
export async function scoreMatch(match, { provider, oddsSource, cfg, ratings = null, now = Date.now() }) {
  const home = match.home.nickname;
  const away = match.away.nickname;
  const soft = (p, fallback) => p.catch(() => fallback); // form/career/odds are optional inputs

  const [h2hData, homeRecent, awayRecent, homeCareer, awayCareer, odds] = await Promise.all([
    provider.getH2H(match), // required: errors propagate
    soft(provider.getForm(home, { match }), []),
    soft(provider.getForm(away, { match }), []),
    soft(provider.getCareer(home), null),
    soft(provider.getCareer(away), null),
    oddsSource ? soft(oddsSource.getOdds(match), null) : null,
  ]);

  const m = cfg.model;
  const h2h = aggregateH2H(h2hData.results, home, away, { halfLifeDays: m.h2hHalfLifeDays, now });
  const homeForm = tally(homeRecent, home, { halfLifeDays: m.formHalfLifeDays, now });
  const awayForm = tally(awayRecent, away, { halfLifeDays: m.formHalfLifeDays, now });

  const model = modelProbabilities(
    { h2h: h2h.weighted, homeForm: homeForm.weighted, awayForm: awayForm.weighted, homeCareer, awayCareer },
    m,
  );

  // Goal ratings: expected goals from each player's attack/defence, blended in.
  let rated = null;
  let modelProbs = model.probs;
  if (ratings) {
    rated = ratings.predict(home, away, leagueOf(match.tournament), now);
    const w = cfg.ratings.weight;
    modelProbs = normalize({
      home: w * rated.probs.home + (1 - w) * model.probs.home,
      draw: w * rated.probs.draw + (1 - w) * model.probs.draw,
      away: w * rated.probs.away + (1 - w) * model.probs.away,
    });
  }

  let market = null;
  if (odds) {
    try {
      market = devig(odds, cfg.market.devigMethod);
    } catch {
      market = null; // malformed odds: ignore rather than fail the row
    }
  }
  const probs = market ? blend(modelProbs, market, cfg.market.weight) : modelProbs;
  const prediction = pickPrediction(probs, {
    model: modelProbs,
    market,
    mode: cfg.prediction.mode,
    minEdge: cfg.prediction.minEdge,
  });

  return {
    id: match.id,
    startsAt: match.startsAt,
    home: match.home,
    away: match.away,
    tournament: match.tournament,
    location: match.location,
    probs: roundProbs(probs),
    model: roundProbs(modelProbs),
    xg: rated ? { home: Math.round(rated.lh * 100) / 100, away: Math.round(rated.la * 100) / 100 } : null,
    market: market ? { ...roundProbs(market), overround: r4(market.overround), method: market.method } : null,
    odds: odds ?? null,
    prediction: { ...prediction, edge: roundProbs(prediction.edge) },
    h2h: h2h.raw,
    h2hComplete: h2hData.complete,
    detail: {
      h2hWeight: r4(model.components.h2hWeight),
      h2hEffective: r4(h2h.weighted.n),
      h2hProbs: roundProbs(model.components.h2h),
      ratingsProbs: roundProbs(rated?.probs),
      ratingsGames: rated ? { home: rated.nHome, away: rated.nAway } : null,
      h2hFormProbs: roundProbs(model.probs),
      formProbs: roundProbs(model.components.form),
      form: { home: homeForm.raw, away: awayForm.raw },
      formWeighted: { home: roundWdl(homeForm.weighted), away: roundWdl(awayForm.weighted) },
      career: { home: homeCareer, away: awayCareer },
    },
  };
}

export async function buildBoard({ provider, oddsSource, cfg, onProgress, onRow, logger = console }) {
  const started = Date.now();
  const [upcoming, ratings] = await Promise.all([
    provider.getUpcoming(cfg.upcoming),
    cfg.ratings?.enabled && provider.name === 'esportsbattle'
      ? loadRatings(cfg).catch((e) => {
          logger.warn?.(`[board] ratings unavailable, using H2H/form only: ${e.message}`);
          return null;
        })
      : null,
  ]);
  let done = 0;
  onProgress?.(0, upcoming.length);
  onRow?.(null, upcoming); // announce the fixture list so a UI can show it before scoring finishes
  const rows = await mapLimit(upcoming, 3, async (match) => {
    try {
      const row = await scoreMatch(match, { provider, oddsSource, cfg, ratings: ratings?.model });
      onRow?.(row);
      return row;
    } catch (e) {
      logger.warn?.(`[board] ${match.home.nickname} vs ${match.away.nickname}: ${e.message}`);
      return {
        id: match.id,
        startsAt: match.startsAt,
        home: match.home,
        away: match.away,
        tournament: match.tournament,
        location: match.location,
        probs: null,
        model: null,
        market: null,
        odds: null,
        prediction: null,
        h2h: { w: 0, d: 0, l: 0, n: 0 },
        h2hComplete: false,
        detail: {},
        error: e.message,
      };
    } finally {
      onProgress?.(++done, upcoming.length);
    }
  });
  await provider.flush?.().catch((e) => logger.warn?.(`[board] cache flush failed: ${e.message}`));
  return {
    generatedAt: new Date().toISOString(),
    buildMs: Date.now() - started,
    provider: provider.name,
    oddsSource: oddsSource?.name ?? 'none',
    ratings: ratings ? { matches: ratings.matches, players: ratings.players } : null,
    rows,
  };
}

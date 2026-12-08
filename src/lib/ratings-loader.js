// Goal ratings for the live board: replay the last `days` of finished matches.
//
// Finished tournaments are cached on disk (shared with the backtest), so after
// the first run a refresh lists a page or two of new tournaments and fetches
// only the ones that finished since. Replaying ~15k matches takes well under a
// second, so ratings are rebuilt from scratch each time rather than stored.

import { leagueOf, loadDataset } from '../backtest/dataset.js';
import { RatingModel } from '../engine/ratings.js';

export { leagueOf };

/**
 * @param {ReturnType<import('../config.js').loadConfig>} cfg
 * @returns {Promise<{model: RatingModel, matches: number, players: number}>}
 */
export async function loadRatings(cfg, { log = () => {} } = {}) {
  const matches = await loadDataset({
    days: cfg.ratings.days,
    cachePath: cfg.ratings.cachePath,
    incremental: true,
    http: { ...cfg.http, concurrency: Math.min(cfg.http.concurrency, 4) },
    log,
  });
  const model = new RatingModel(cfg.ratings.params);
  for (const m of matches) model.update(m.h, m.a, m.lg, m.t, m.hg, m.ag);
  return { model, matches: matches.length, players: model.players.size };
}

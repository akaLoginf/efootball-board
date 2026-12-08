# Backtest report

Generated 2026-12-07T21:18:12.813Z in 46s.

- Data: 11796 finished ESportsBattle matches, 2026-11-27 22:00 → 2026-12-07 20:58 UTC (10 days).
- Walk-forward: first 3 days build history only; each later match is predicted from data before its kickoff.
- Tune set: 4951 matches. Holdout: 3301 matches from 2026-12-05 02:07 UTC (never used for tuning).
- Outcome rates in holdout: 1 41.7% · X 17.3% · 2 41.0%.

## Holdout scores

Lower is better for log loss, Brier, RPS and ECE (calibration error).

| model | log loss | Brier | RPS | accuracy | ECE | mean P(1)/P(X)/P(2) |
|---|---:|---:|---:|---:|---:|---|
| uniform 1/3 | 1.0986 | 0.6667 | 0.2489 | 41.7% | 0.0% | 33.3% / 33.3% / 33.3% |
| base rates (tune set) | 1.0343 | 0.6284 | 0.2425 | 41.7% | 0.4% | 42.8% / 16.7% / 40.5% |
| form only | 0.9966 | 0.5957 | 0.2257 | 51.2% | 1.9% | 42.5% / 15.1% / 42.4% |
| H2H only (Laplace) | 1.0159 | 0.6072 | 0.2292 | 50.6% | 2.1% | 40.3% / 19.7% / 40.0% |
| current defaults | 0.9925 | 0.5934 | 0.2247 | 52.0% | 1.8% | 42.2% / 15.7% / 42.1% |
| **tuned** | 0.9901 | 0.5919 | 0.2242 | 51.7% | 1.8% | 42.2% / 15.6% / 42.2% |

## By H2H sample size (holdout log loss)

| model | < 5 prior meetings (224) | ≥ 20 prior meetings (1744) |
|---|---:|---:|
| form only | 1.0204 | 0.9961 |
| H2H only (Laplace) | 1.0950 | 1.0092 |
| current defaults | 1.0210 | 0.9917 |
| **tuned** | 1.0163 | 0.9894 |

## Calibration: tuned model, holdout

All three outcomes pooled. Well calibrated means observed ≈ mean predicted in every bin.

| predicted bin | n | mean predicted | observed |
|---|---:|---:|---:|
| 0.0%–10.0% | 312 | 8.3% | 13.8% |
| 10.0%–20.0% | 2635 | 15.0% | 16.7% |
| 20.0%–30.0% | 1200 | 24.5% | 21.1% |
| 30.0%–40.0% | 2073 | 35.5% | 33.2% |
| 40.0%–50.0% | 2132 | 44.8% | 44.9% |
| 50.0%–60.0% | 1107 | 54.0% | 54.6% |
| 60.0%–70.0% | 326 | 63.8% | 66.6% |
| 70.0%–80.0% | 100 | 73.2% | 82.0% |
| 80.0%–90.0% | 18 | 82.3% | 88.9% |

## Tuned parameters

Grid search over 4608 configs, minimizing tune-set log loss (0.9872).

| parameter | env var | current | tuned |
|---|---|---:|---:|
| laplaceAlpha | `LAPLACE_ALPHA` | 2 | 2 |
| h2hMaxWeight | `H2H_MAX_WEIGHT` | 0.8 | 0.8 |
| h2hHalfSaturation | `H2H_HALF_SATURATION` | 60 | 60 |
| formPriorStrength | `FORM_PRIOR_STRENGTH` | 25 | 100 |
| h2hHalfLifeDays | `H2H_HALF_LIFE_DAYS` | 120 | 0 |
| formHalfLifeDays | `FORM_HALF_LIFE_DAYS` | 3 | 3 |
| sharpness | `SHARPNESS` | 1.2 | 1.2 |

```
LAPLACE_ALPHA=2 H2H_MAX_WEIGHT=0.8 H2H_HALF_SATURATION=60 FORM_PRIOR_STRENGTH=100 H2H_HALF_LIFE_DAYS=0 FORM_HALF_LIFE_DAYS=3 SHARPNESS=1.2
```

## Caveats

- H2H and "career" here only see the 10-day window. Live they use the full history, so H2H samples live are larger than in this test.
- Form uses each player's last 30 results; live it uses their last 4 tournaments (about 25–32 results).
- Odds blending is not tested: there are no historical odds in this data.

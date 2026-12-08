# Goal ratings backtest

Output of `npm run backtest:ratings` on 2026-12-08 (12 days of ESportsBattle matches). Lower log loss is better.

```

rating params: {"lr":0.005,"lrNew":0.06,"decayDays":0,"lrLeague":0.001,"drawBoost":1.1}
short-term ratings: {"lr":0.1,"lrNew":0,"decayDays":2,"lrLeague":0.001,"drawBoost":1.1}
blend: ratings 0.9, short-term 0, current 0.1, sharpness 1

| model | holdout log loss | holdout accuracy | last 24h log loss | last 24h accuracy |
|---|---:|---:|---:|---:|
| base rates | 1.0403 | 41.7% | 1.0610 | 40.8% |
| current model | 0.9944 | 51.4% | 1.0187 | 48.1% |
| goal ratings | 0.9879 | 51.1% | 1.0180 | 48.3% |
| current + ratings (0.9 ratings, γ=1) | 0.9873 | 51.1% | 1.0164 | 48.4% |
| current + ratings + today (0.9/0, γ=1) | 0.9873 | 51.1% | 1.0164 | 48.4% |

holdout hit rate of the top pick by confidence:
current model: <45% 43.2% (n=1056) · 45-55% 47.3% (n=1996) · ≥55% 65.7% (n=1190)
goal ratings: <45% 40.3% (n=1095) · 45-55% 48.7% (n=1923) · ≥55% 64.4% (n=1224)
current + ratings (0.9 ratings, γ=1): <45% 40.3% (n=1111) · 45-55% 48.8% (n=1923) · ≥55% 64.7% (n=1208)
current + ratings + today (0.9/0, γ=1): <45% 40.3% (n=1111) · 45-55% 48.8% (n=1923) · ≥55% 64.7% (n=1208)
```

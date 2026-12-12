# Demo

Three minutes, one seeded organization, no auth. Every number comes from the deterministic seed and a synchronous request.

## Preflight

```bash
npm run db:migrate
npm run db:seed
npm run dev
```

Open `http://localhost:3000`. The data screen should show 30,010 transactions, $4,640,582.00 total spend, 107 employees, 207 merchants, feature version `features-v1`, seed `1337`, and the fingerprint beginning `63ada325`.

## Script

| Time | Action |
| --- | --- |
| 0:00 | **Dashboard.** 30,010 transactions; 57.9% baseline review rate; 11.8% bad approvals; 6.1% deny; $212,072 review cost; 2025 window. |
| 0:15 | **Active policy.** Version 1 is active. Show the four limits, near-cap band, rule toggles, blocked categories, and approved-vendor bypass. The editor is a fixed form, not a rule builder. |
| 0:30 | **Simulator.** Run version 1. The request is synchronous; the result is the response body. Show the decision mix and the 57.9% review rate. Use **Build one transaction** for a what-if: change the amount or the occurrence time, evaluate, and show the in-memory action, reason, and checks. Nothing is stored; a reload discards it. |
| 0:50 | **Explanation.** Open the near-cap story (`$480` software renewal). Show the per-transaction limit check, its actual and threshold values, and the review verdict. Open one after-hours or blocked-category row for contrast. |
| 0:55 | **Manual transaction.** On the data screen, pick a seeded employee and merchant, set an amount and occurrence time, and submit. Show the ledger's accepted response next to the pipeline: the ledger count grows immediately, and the feature row appears once lag reaches zero. The row is unlabeled (`unknown`/`pending`), so it is never counted as clean or bad, and the reset removes it. |
| 1:10 | **Optimizer.** Keep the default three knobs: after-hours, weekend, new merchant. Keep the default target (manual approvals) and bad-approval measure (rate). Keep the default caps: manual approvals at most +5% relative, bad approvals at most +5% relative, false rejections +1pp, deny rate +1pp, minimum review cut 20%. The 30% target review cut is a displayed goal only. Run it. |
| 1:35 | **Result.** The search uses 7 evaluations and returns in about 1–2 seconds. Candidate: 20.4% review, 5.8% bad approvals, 6.1% deny. Show train and validation metrics, the target cut, three policy diffs, and 11,246 flips to allow. Optionally switch the target to review cost ($12 per review, $2 per denial) and re-run: same candidate, a cost-normalized score. |
| 2:05 | **Accept.** Accept the candidate. It creates one draft version; it does not activate it. |
| 2:15 | **Compare.** Compare version 1 with the draft. Show the three diffs and the direction labels. |
| 2:30 | **Re-simulate.** Run the draft with version 1 as the baseline. Show fewer reviews, the guardrail badges, and a sample flip with its reason. |
| 2:45 | **Activate.** Open the draft and activate it. The previous version is archived; the dashboard and simulator default to the draft. |
| 2:55 | **Reset.** Open the data screen and reset. Counts and fingerprint return to the seeded baseline; drafts and the activation are discarded. |

## What not to claim

- There is no worker, queue, progress bar, polling, or cancel. The simulation and optimization are single HTTP requests.
- There is no pre-seeded draft version. The optimizer's accept action creates it.
- There is no auth, approval inbox, card network, virtual card, PO/ERP matching, or production payment path.
- Activation is a one-click sandbox action with a confirmation; there is no approval workflow or role check.
- Decision paging is client-side. The full simulation response is roughly 19 MB at 30k rows.
- A manual transaction is ingested, not evaluated: no policy decision exists for it until a simulation or evaluation names a policy version. The web app stores nothing, and the row is unlabeled by design.

## Fallbacks

- **Optimizer returns infeasible:** show the warnings and the best-effort candidate; relax one cap and re-run. A non-review target with the default review knobs is often infeasible (the deny rate cannot move), so select the limit knobs or switch back to manual approvals. Never fake a feasible result.
- **Numbers differ:** verify the seed and feature version first, then quote direction and validation status rather than absolutes.
- **Manual transaction lags:** accepted is not consumed. Show the lag number, wait for the consumer, and refresh the pipeline; if the row never appears, the event was lost (the intake accepts loss) and a reset is the only cleanup.
- **Request fails:** show the error and re-run. There is no automatic retry.

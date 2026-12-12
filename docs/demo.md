# Demo

Three minutes, one seeded organization, no auth. Every number comes from the deterministic seed and a synchronous request.

## Preflight

```bash
npm run db:migrate             # ledger + control chains
npm run clickhouse:bootstrap   # idempotent: feature rows, outcome replica, both watermarks
npm run db:seed:ledger         # 30,010 transactions + 20,472 observations, one event each
npm run dev:ledger             # terminal 1 (:4010)
npm run dev:simopt             # terminal 2 (:4020)
curl -fsS -X POST http://127.0.0.1:4020/admin/drain   # both lanes to lag 0
npm run db:seed:simopt         # baseline policy from the drained rows
npm run dev                    # terminal 3: web on :3000
```

(Or `docker compose up --build`, which runs that order in the one-shot `init` service.) Open
`http://localhost:3000`. The data screen should show 30,010 transactions, $4,640,582.00 total spend,
107 employees, 207 merchants, feature version `features-v1`, seed `1337`, the fingerprint beginning
`63ada325`, 20,472 outcome rows in the source and the replica, 100% label coverage, and both lags at
zero.

## Script

| Time | Action |
| --- | --- |
| 0:00 | **Dashboard.** 30,010 transactions; 57.9% baseline review rate; 11.8% bad approvals; 6.1% deny; $212,072 review cost; 2025 window; both event lanes caught up (transaction lag 0, outcome lag 0). |
| 0:15 | **Active policy.** Version 1 is active. Show the four limits, near-cap band, rule toggles, blocked categories, and approved-vendor bypass. The editor is a fixed form, not a rule builder. |
| 0:30 | **Simulator.** Run version 1. The request is synchronous; the result is the response body. Show the decision mix and the 57.9% review rate. Open a decision: the drawer shows the derived outcome next to the checks. Use **Build one transaction** for a what-if: change the amount or the occurrence time, evaluate, and show the in-memory action, reason, and checks. Nothing is stored; a reload discards it. |
| 0:50 | **Explanation.** Open the near-cap story (`$480` software renewal). Show the per-transaction limit check, its actual and threshold values, and the review verdict. Open one after-hours or blocked-category row for contrast. |
| 0:55 | **Outcome feedback.** On the data screen, the *Outcome feedback* panel already shows the source and replica counts (20,472 each), the outcome lag, and 100% coverage. Paste a seeded transaction id, choose `chargeback` / `bad` / `high_amount`, set an observed time inside the 2025 window, and submit. The emerald banner is the ledger's `201` — the **source** accepted it; the banner below stays *source accepted, replica pending* until the `OutcomeObserved` event is applied, then turns into *replica applied* with the new lag and coverage. The label is derived from the replica, so it moves only after that — the feature row is never rewritten. |
| 1:10 | **Manual transaction.** On the data screen, pick a seeded employee and merchant, set an amount and an occurrence time later than the seeded window (for example December 2025), and submit. Show the ledger's accepted response next to the pipeline: the ledger count grows immediately, and the feature row appears once lag reaches zero. It has no observation yet, so its derived label is `unknown`/`pending` — never counted as clean or bad. Record an outcome for it from the panel (step 0:55) and watch the derived label and coverage move. |
| 1:20 | **Drawer feedback.** Open **Simulator** → run a version → click a decision → **Record outcome**: the selected id is prefilled, the same form posts the same payload, and the current simulation result is preserved. Re-run after the replica catches up to see the row's derived outcome and the metrics include it. |
| 1:35 | **Optimizer.** Keep the default three knobs: after-hours, weekend, new merchant. Keep the default target (manual approvals) and bad-approval measure (rate). Keep the default caps: manual approvals at most +5% relative, bad approvals at most +5% relative, false rejections +1pp, deny rate +1pp, minimum review cut 20%. The 30% target review cut is a displayed goal only. Run it. |
| 1:55 | **Result.** The search uses 7 evaluations and returns in about 1–2 seconds. Candidate: 20.4% review, 5.8% bad approvals, 6.1% deny. Show train and validation metrics, the target cut, three policy diffs, and 11,246 flips to allow. Optionally switch the target to review cost ($12 per review, $2 per denial) and re-run: same candidate, a cost-normalized score. |
| 2:20 | **Accept.** Accept the candidate. It creates one draft version; it does not activate it. |
| 2:30 | **Compare.** Compare version 1 with the draft. Show the three diffs and the direction labels. |
| 2:40 | **Re-simulate.** Run the draft with version 1 as the baseline. Show fewer reviews, the guardrail badges, and a sample flip with its reason. |
| 2:50 | **Activate.** Open the draft and activate it. The previous version is archived; the dashboard and simulator default to the draft. |
| 2:55 | **Reset.** Open the data screen and reset. Counts, the feature rows, the outcome replica, both watermarks and lags, the fingerprint, the manual transaction with its observations, and the drafts/activation return to the seeded baseline. |

## What not to claim

- There is no worker, queue for runs, progress bar, polling, or cancel. The simulation and optimization are single HTTP requests; the event queues are ingestion only.
- There is no pre-seeded draft version. The optimizer's accept action creates it.
- There is no auth, approval inbox, card network, virtual card, PO/ERP matching, or production payment path.
- Activation is a one-click sandbox action with a confirmation; there is no approval workflow or role check.
- Decision paging is client-side. The full simulation response is roughly 19 MB at 30k rows.
- A manual transaction is ingested, not evaluated: no policy decision exists for it until a simulation or evaluation names a policy version. The web app stores nothing; the row starts unlabeled (`unknown`/`pending`), and only an outcome observation changes its label.
- Outcome feedback is an append to the Postgres source plus one event: it is not a policy change, it never rewrites a feature row, and the label is derived from the replica — not written by the form.
- There is no outcome import, edit, delete, or retry: an invalid payload is rejected (`400`) and an unknown transaction is `404`, and nothing is stored in either case.

## Fallbacks

- **Optimizer returns infeasible:** show the warnings and the best-effort candidate; relax one cap and re-run. A non-review target with the default review knobs is often infeasible (the deny rate cannot move), so select the limit knobs or switch back to manual approvals. Never fake a feasible result.
- **Numbers differ:** verify the seed and feature version first, then quote direction and validation status rather than absolutes.
- **Manual transaction lags:** accepted is not consumed. Show the lag number, wait for the consumer, and refresh the pipeline; if the row never appears, the event was lost (the intake accepts loss) and a reset is the only cleanup.
- **Outcome feedback stays pending:** the `201` is the source; the replica applies the event asynchronously. Show the outcome lag and the derived coverage; if the lag never reaches zero the outcome event was lost (loss is accepted), and a reset re-derives everything from the seeded source.
- **Request fails:** show the error and re-run. There is no automatic retry.

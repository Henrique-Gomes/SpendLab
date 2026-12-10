> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The shipped optimizer contract is in `openspec/specs/policy-optimization`; this file retains contract-test ideas.

# 03 — Optimizer Contract


Goal: the optimizer is a **black box with a rigid contract**; the algorithm is replaceable (v1 = hill climbing).
Non-goals: multi-objective Pareto, live activation, runtime LLM, causal claims.

## 0. Design rules
- The optimizer **never activates** a policy: it writes a `draft` version; a human promotes it.
- Evaluation is a **pure function** of (policy config, snapshot, split): no clock, no `Math.random`, no I/O. All randomness comes from an injected PRNG.
- Inputs are frozen by id/version; baseline version + snapshot are immutable. Same seed + inputs + `algorithmVersion` ⇒ byte-identical result JSON (modulo `runtimeMs`).
- The search space is **data derived from the policy schema** — never generated code.

## 1. Vocabulary
| Term | Meaning |
|---|---|
| snapshot / split | Immutable transactions + precomputed features (`fingerprint` = sha256) / time-based train+validation windows, never shuffled |
| candidate / evaluation | Policy config + its metrics / one full replay of one split against one config |
| feasible / flipped | All hard guardrails hold on train **and** validation / transaction whose decision differs from baseline |

## 2. Inputs
```ts
type Id = string;   // prefixed uuid: pol_, pv_, ds_, opt_
type JsonPointer = string;  // "/rules/3/threshold/amount"
type Split = 'train' | 'validation';
type MetricName = 'manualReviewCount'|'manualReviewRate'|'autoApproveRate'|'badApprovalCount'
  |'badApprovalRate'|'badApprovalAmount'|'approvedAmount'|'deniedAmount'|'spendCoverage';

interface OptimizationRequest {
  baseline: { policyId: Id; policyVersionId: Id };   // active|draft, immutable
  dataset: { snapshotId: Id };
  objective: ObjectiveSpec; guardrails: GuardrailSpec[];
  searchSpace?: SearchSpaceOverride;                 // default = derived from schema (§5)
  budget: Budget; seed: number;                      // uint32, caller-supplied
  split: SplitSpec;                                  // default: first 75% train, last 25% val, embargo 7d
  algorithm?: { name: 'hill-climb'; version: string };// server default
  idempotencyKey?: string;                           // header preferred
}
interface ObjectiveSpec { primary: MetricGoal; secondary?: MetricGoal[];
  weights?: Partial<Record<MetricName, number>>; minScoreImprovement?: number } // default 0.02
interface MetricGoal { metric: MetricName; direction: 'increase'|'decrease';
  targetRelative?: number;   // 0.30 = 30% vs baseline
  targetAbsolute?: number; hard?: boolean }          // hard ⇒ becomes a constraint
type GuardrailSpec =
  | { kind:'metric_limit'; metric:MetricName; maxRelativeIncrease:number; maxAbsolute?:number }
  | { kind:'mandatory_rule'; ruleId:string }                     // stays enabled + unchanged
  | { kind:'parameter_range'; path:JsonPointer; min?:number; max?:number; step?:number
      allowed?:(string|number|boolean)[] }
  | { kind:'structure'; maxChangedParameters:number;             // default 8
      allowAddRules?:false; allowRemoveRules?:false }            // v1 forbids both
  | { kind:'segment_floor'; segment:'department'|'category'|'merchant'
      metric:MetricName; maxRelativeIncrease:number };           // no segment regresses badly
interface Budget { maxEvaluations:number /*300, cap 1000*/; maxIterations:number /*60*/;
  maxWallClockMs:number /*90_000*/; restarts:number /*4*/; noImprovementPatience:number /*3*/ }
interface SplitSpec { mode:'time'; trainFrom:string; trainTo:string;
  validationFrom:string; validationTo:string; embargoDays?:number }
```
Default guardrails when omitted: `badApprovalRate` +5% relative, `maxChangedParameters 8`, no add/remove rules.

## 3. Outputs
```ts
type JobStatus = 'queued'|'running'|'succeeded'|'failed'|'cancelled';
type Phase = 'queued'|'preparing'|'searching'|'validating'|'finalizing'|'done';
interface JobView { jobId:Id; status:JobStatus; phase:Phase; replayed:boolean;
  progress:{ evaluations:number; budget:number; bestScore:number|null }; reproducibilityKey:string;
  createdAt:string; startedAt?:string; finishedAt?:string; resultUrl?:string; error?:JobError; warnings:Warning[] }
interface MetricsSnapshot { window:Split; transactions:number; approve:number; review:number; deny:number;
  manualReviewCount:number; manualReviewRate:number; autoApproveRate:number; badApprovalRate:number;
  badApprovalCount:number; badApprovalAmount:number; approvedAmount:number; deniedAmount:number;
  spendCoverage:number; byDepartment?:Record<string,MetricsSnapshot> }

interface OptimizationResult {
  jobId:Id; algorithmVersion:string; runtimeMs:number; seed:number; reproducibilityKey:string;
  dataset:{ snapshotId:Id; fingerprint:string; trainCount:number; validationCount:number;
            trainWindow:[string,string]; validationWindow:[string,string] };
  baseline:{ policyVersionId:Id; configHash:string; train:MetricsSnapshot; validation:MetricsSnapshot };
  candidate:{ policyVersionId:Id; configHash:string; train:MetricsSnapshot; validation:MetricsSnapshot };
  proposedPolicy:{ policyId:Id; policyVersionId:Id; version:number; status:'draft'; config:PolicyConfig };
  score:ScoreBreakdown; feasibility:FeasibilityReport; ruleDiffs:RuleDiff[]; flipped:FlippedReport;
  history:IterationRecord[];        // capped at 500, then aggregated counters only
  warnings:Warning[]; limitations:string[]; }

interface ScoreBreakdown { total:number; baselineTotal:100; train:number; validation:number;
  terms:{ metric:MetricName; weight:number; baseline:number; candidate:number;
          normalizedDelta:number; contribution:number }[];
  penalties:{ code:string; amount:number; detail:string }[] }
interface FeasibilityReport { feasible:boolean;
  violations:{ guardrailIndex:number; code:string; observed:number; limit:number; split:Split; message:string }[];
  unsatisfiedGoals:{ metric:MetricName; target:number; achieved:number }[] }
type RuleDiff = { path:JsonPointer; ruleId:string; kind:'threshold'|'toggle'|'enum'|'action';
  before:string|number|boolean; after:string|number|boolean;
  direction:'looser'|'stricter'|'neutral'; reason:string };
interface FlippedReport { totalFlipped:number; flipRate:number;
  byTransition:Record<'approve->review'|'review->approve'|'approve->deny'|'review->deny'|'deny->approve'|'deny->review',number>;
  sample:{ transactionId:Id; occurredAt:string; amount:number; currency:string; merchantId:Id; department:string;
           before:Decision; after:Decision; firedRuleBefore:string|null; firedRuleAfter:string|null; why:string }[] } // ≤50
interface IterationRecord { i:number; restart:number; changed:JsonPointer[]; accepted:boolean;
  trainScore:number; reason:'improved'|'not_better'|'infeasible'|'duplicate'|'budget' }
type WarningCode = 'OVERFIT_RISK'|'TRAIN_VALIDATION_GAP'|'SMALL_SAMPLE'|'BUDGET_EXHAUSTED'
  |'NO_IMPROVEMENT'|'BASELINE_ALREADY_OPTIMAL'|'CONSTRAINT_TENSION'|'HIGH_FLIP_RATE'
  |'RULE_NEVER_FIRES'|'NONDETERMINISTIC_STOP'|'SEGMENT_REGRESSION';
```
- `succeeded` = "the job finished", **not** "a feasible policy was found" — check `feasibility.feasible`. No feasible improvement ⇒ `succeeded`, `feasible=false`, warning `NO_IMPROVEMENT`, best-effort candidate still returned.

## 4. Lifecycle + API
```
queued -> running -> succeeded | failed          cancelled: cooperative, checked every evaluation
   |         └-----> cancelled
```
| Call | Success | Notes |
|---|---|---|
| `POST /api/optimizations` | `202 {jobId,status,replayed,statusUrl,reproducibilityKey}` | `Idempotency-Key` header; replay ⇒ `200, replayed:true` |
| `GET /api/optimizations/:id` | `200 JobView` | cheap; UI polls ~1s |
| `GET /api/optimizations/:id/result` | `200 OptimizationResult` | `409 JOB_NOT_FINISHED` before terminal |
| `POST /api/optimizations/:id/cancel` | `202 JobView` | `409 JOB_NOT_CANCELLABLE` if terminal; `GET /api/optimizations?limit=` for the demo list |

```jsonc
{ "baseline": {"policyId":"pol_1","policyVersionId":"pv_7"}, "dataset": {"snapshotId":"ds_2024"},
  "objective": {"primary":{"metric":"manualReviewRate","direction":"decrease","targetRelative":0.30}},
  "guardrails": [{"kind":"metric_limit","metric":"badApprovalRate","maxRelativeIncrease":0.05},
                 {"kind":"structure","maxChangedParameters":6}],
  "budget": {"maxEvaluations":300,"maxIterations":60,"maxWallClockMs":90000,"restarts":4,"noImprovementPatience":3},
  "seed": 42,
  "split": {"mode":"time","trainFrom":"2024-01-01","trainTo":"2024-09-30",
            "validationFrom":"2024-10-01","validationTo":"2024-12-31","embargoDays":7} }
```
- **Idempotency**: key unique on `optimization_jobs`; same key + same `requestHash` ⇒ original job (`200`), different body ⇒ `409 IDEMPOTENCY_CONFLICT`. TTL 7 days.
- **Cancellation**: sets `cancelRequested`; worker aborts at the next evaluation boundary → `cancelled`, no result row, no draft policy.
- **Reproducibility**: `reproducibilityKey = sha256(algorithmVersion | snapshot.fingerprint | baseline.configHash | canonical(request))`.
- **Determinism caveat**: the wall-clock stop is non-deterministic; if it fires before the eval/iteration budget the job emits `NONDETERMINISTIC_STOP`. Otherwise replays are byte-identical.

| Error code | HTTP | Cause |
|---|---|---|
| `INVALID_PAYLOAD` | 400 | schema failure, bad pointers |
| `BASELINE_NOT_FOUND` / `DATASET_NOT_FOUND` | 404 | unknown id/version |
| `DATASET_NOT_READY` / `IDEMPOTENCY_CONFLICT` | 409 | snapshot still ingesting / key reused with a different body |
| `CONSTRAINT_CONFLICT` | 422 | empty search domain, or a locked param inside a mandatory rule |
| `INSUFFICIENT_DATA` | 422 | train or validation window < 200 transactions |
| `JOB_NOT_FINISHED` / `JOB_NOT_CANCELLABLE` | 409 | wrong state for result / cancel |
| `BUDGET_EXCEEDED` / `UNSUPPORTED` | 422 | budget above caps / `pareto:true`, unknown algorithm version |
| `OPTIMIZER_INTERNAL` | 500 | unexpected; job `failed`, stack redacted |

## 5. Search space (derived, never code)
- Source of truth: per-field `tunable` metadata in the policy schema; fallback static registry `TUNABLES[ruleType][field]`.
- Kinds: `number` (min/max/step), `int`, `enumOrdinal` (ordered ladder `approve < review < deny`), `bool` (rule enabled).
- Bounds = intersection (error if empty): request `parameter_range` ∩ schema default ∩ registry guard. Default steps: amounts 25, counts 1, days 1, rates 0.01.
- Forbidden: expressions/scripts/regex, new condition types, adding or removing rules, `mandatory_rule` params, currency mutation, merchant/category set edits (categorical sets are not perturbed in v1).
- Guard: ≤ 40 params, `|domain|` ≤ 10^6; `searchSpaceSize` is logged in the result. Parameters sorted ⇒ stable neighbor order.
- Values snap to grid: `clamp(round(x/step)*step, min, max)` once per move, so metrics are always recomputable from the stored config.

## 6. Objective & score
- Normalize to baseline ratios `r = candidate / max(baseline, ε)` — dollars and counts become dimensionless, so units never mix.
- `normalizedDelta_k = (r_k - 1) * sign_k`, `sign_k = +1` if the metric should decrease, `-1` if it should increase. Negative = better.
- `total = 100 * (1 - Σ w_k · normalizedDelta_k)` ⇒ **baseline scores exactly 100**; read as a cost index, lower is better.
- Search ranking adds `+10` per violated guardrail and `+100 × relativeViolation`; `feasibility` is always recomputed strictly for reporting.
- Default weights: `manualReviewRate 1.0`, `badApprovalRate 3.0`, `badApprovalAmount 1.0`, `spendCoverage 0.5`, `autoApproveRate 0`. False approvals are the costly failure mode; coverage blocks degenerate "approve nothing" policies.

| User phrase | Encoding |
|---|---|
| "cut manual reviews 30%" | `primary: manualReviewRate, decrease, targetRelative 0.30` |
| "without raising bad approvals >5%" | `metric_limit badApprovalRate maxRelativeIncrease 0.05` |
| "don't touch the travel rule" / "at most 6 knobs" | `mandatory_rule ruleId=…` / `structure maxChangedParameters 6` |

- **Pareto deferred**: multi-objective needs UI for choosing among candidates, per-axis explanations, and a stability story we lack in 3 days. One scalar + hard guardrails matches the user sentence and stays explainable. Metrics are stored as a vector, so Pareto/NSGA-II needs no migration later; `pareto:true` ⇒ `UNSUPPORTED` in v1.

## 7. Algorithm (hill climbing + random restarts + coordinate moves)
```
optimize(req):
  space = deriveSpace(req); assertValid(space)          // CONSTRAINT_CONFLICT if empty
  train, val = split(snapshot, req.split); assertCounts(train, val)
  baseT = evaluate(baseline, train); baseV = evaluate(baseline, val)
  rng = mulberry32(req.seed)                            // ONLY source of randomness
  beam = [{cfg: baseline, trainScore: score(baseT, baseT)}]
  for r in 0..budget.restarts:
    x = (r == 0) ? baseline : randomFeasiblePoint(space, rng)
    xs = score(evaluate(x, train), baseT); step = 0.10 * range; stale = 0
    while budget.allows() and not isCancelled() and stale < patience:
      for y in neighbors(x, space, step, rng):          // 1 coord p=.7 / 2 coords p=.3, ±step, snapped, deduped
        if not budget.allows(): break
        ys = score(evaluate(y, train), baseT)
        if ys > xs: x, xs, stale = y, ys, 0; accept(y)  // strictly better only
        else: reject(y)
      if x unchanged: step /= 2; stale += 1
      if step < minStep: break
    beam.push({cfg: x, trainScore: xs})
  top = topK(beam, 5)                                   // by train score, deduped by configHash
  for c in top: c.val = evaluate(c.cfg, val); c.valScore = score(c.val, baseV)
  pick = first(top sorted by valScore where feasible(c.val) and valScore - 100 >= minScoreImprovement)
  if pick is null: pick = top[0]; feasible = false; warn(NO_IMPROVEMENT)
  assert baseline.configHash unchanged; persist draft policy(parent = baseline) + result
```
- **Acceptance**: strictly better train score only — no simulated annealing in v1; determinism and explainability win. **Stopping**: eval cap, iteration cap, wall clock, `noImprovementPatience`, or step < min step.
- **Train/validation discipline**: the search sees train only; the top-5 beam is validated once at the end. Validation is never an optimization signal (no leakage).

## 8. Runtime budget (~30k tx, 20–40 knobs)
| Approach | Per evaluation | 300 evals |
|---|---|---|
| Naive per-transaction rule loop over 40 rules | ~40–60 ms | 12–18 s |
| Per-rule boolean arrays + prefix sums for thresholds | ~3–6 ms | 1–2 s |
| Full replay for top-5 validation + flip diff | 2 × 5 evals | < 100 ms |
- Defaults: 300 evaluations (~2 s), `maxWallClockMs` 90 s as a safety net, hard cap 1000 evals (≤ 6 s). Target job < 10 s so polling feels instant.
- Precompute strategy lives in `04-data-queue.md`; the optimizer only consumes a snapshot-reader interface.

## 9. Explainability
- **Rule diffs**: JSON pointer, rule id, before → after, `looser|stricter`, one-line reason from parameter metadata (not an LLM).
- **Impact**: flipped count + flip rate, transition matrix, ≤ 50 sampled transactions with amount/merchant/department and the rule fired before vs after (first-match-wins trace). **Confidence**: train↔validation score gap, per-segment deltas, cell sample sizes, budget consumed.
- **Limitations** (fixed `result.limitations`): historical replay only, no causal claim; not A/B tested; one validation window; rare segments under-sampled; counts are replay artifacts, not forecast spend. **Doesn't prove**: reviewers behave the same, new thresholds are "correct", legal compliance, or that gains persist after the distribution shifts.

## 10. DB records (Prisma-shaped)
| Table | Key columns |
|---|---|
| `optimization_jobs` | `id pk`, `idempotency_key unique`, `request_hash`, `request_json`, `status`, `phase`, `cancel_requested`, `baseline_policy_version_id`, `snapshot_id`, `algorithm_version`, `seed`, `budget_json`, `reproducibility_key`, `progress_json`, `error_code`, `error_json`, `warnings_json`, `result_id`, `attempts`, `worker_id`, `created_at`, `started_at`, `finished_at` |
| `optimization_results` | `id pk`, `job_id unique fk`, `runtime_ms`, `train_metrics_json`, `validation_metrics_json`, `score_json`, `feasibility_json`, `rule_diffs_json`, `flipped_json`, `history_json`, `warnings_json`, `reproducibility_key`, `created_at` |
| `policy_versions` | `id pk`, `policy_id`, `version`, `status draft\|active\|archived`, `config_json`, `config_hash`, `schema_version`, `parent_version_id`, `created_by_job_id`, `created_at` |
| `optimization_events` | `id pk`, `job_id`, `seq`, `type`, `payload_json`, `created_at` — append-only phase log for the UI |
- `policy_versions` is immutable except `status`; the optimizer only inserts `status='draft'` with `parent_version_id = baseline`.
- Jobs share the pg-boss queue with ingest (`04-data-queue.md`); one worker, `attempts=1` (no retry — determinism over resilience; users re-POST).

## 11. Invariants / contract tests
| # | Invariant | Test name |
|---|---|---|
| 1 | Candidate validates against the policy schema at the pinned `schema_version` | `candidate_schema_valid` |
| 2 | Candidate differs from baseline only in allowed tunables, ≤ `maxChangedParameters` | `diff_within_space` |
| 3 | `feasible=true` ⇒ every hard guardrail holds on **train and validation** | `feasible_means_feasible` |
| 4 | `evaluate(candidate, split)` recomputes the stored metrics exactly | `metrics_recomputable` |
| 5 | Same seed + inputs ⇒ identical result JSON (minus `runtimeMs`) | `deterministic_replay` |
| 6 | Baseline `policy_versions` row and `config_hash` unchanged after the job | `baseline_immutable` |
| 7 | Same key + same body ⇒ one job (`replayed:true`); same key + different body ⇒ `409` | `idempotent_create`, `idempotency_conflict` |
| 8 | Candidate is never `active`; proposed version ≠ baseline version | `draft_only` |
| 9 | Baseline scores exactly 100 on both splits (normalization sanity) | `baseline_score_100` |
| 10 | `totalFlipped > 0` iff candidate metrics differ from baseline | `flip_consistency` |
| 11 | `history.length ≤ evaluations ≤ maxEvaluations`, and the cap is never exceeded | `budget_respected` |
| 12 | Cancel mid-run ⇒ terminal `cancelled`, no result row, no orphan draft | `cancel_clean` |
| 13 | Invalid request or constraint conflict ⇒ 4xx, and no job row is created | `reject_before_persist`, `conflict_rejected` |
| 14 | Result references the exact `snapshot.fingerprint` it evaluated | `snapshot_pinned` |

## 12. Extension points
```ts
interface PolicyEvaluator {                     // v1: in-process replay
  evaluate(config: PolicyConfig, split: DatasetSplit): MetricsSnapshot;
  explain(txId: Id, config: PolicyConfig): RuleTrace; }
interface ObjectiveFunction {                   // v1: weighted normalized cost
  readonly name: string; readonly version: string;
  score(c: MetricsSnapshot, base: MetricsSnapshot, spec: ObjectiveSpec): ScoreBreakdown;
  feasible(c: MetricsSnapshot, guards: GuardrailSpec[], split: Split): FeasibilityReport; }
interface SearchStrategy {                      // v1: HillClimb
  readonly name: string; readonly version: string;
  run(ctx: SearchContext): Promise<CandidateResult[]>; } // rng, evaluator, space, budget, isCancelled()
```
- Registry keyed by `name@version`, pinned into every result, so old jobs stay replayable after upgrades.
- Future `ruleProposalProvider` (LLM-assisted *config* proposals): must return schema-valid configs, pass the same guardrails, record `source:'llm'` + model id. LLMs aren't reproducible, so proposals are persisted as artifacts and replays consume the stored proposals instead of re-calling the model.
- Other deferred: Bayesian optimization / TPE, Pareto front, multi-snapshot cross-validation, trade-off explorer.

> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The request/API contract is superseded by `openspec/specs/policy-optimization`; the invariants, limitations, and extension seams are retained.

# Optimizer Contract

The optimizer is a black box with a rigid contract. The algorithm is replaceable; v1 is hill climbing.

## Guarantees

- **Pure proposal:** never activates or mutates a policy. Accepting a result creates a `draft` version.
- **Deterministic:** same inputs + seed + `algorithmVersion` → identical result JSON, except `runtimeMs` and timestamps.
- **Bounded:** hard evaluation/iteration/time budgets; cancellable at evaluation boundaries.
- **Pinned:** baseline version, dataset fingerprint, and algorithm version are recorded in the result.
- **No leakage:** the optimizer sees policy inputs and evaluation metrics only; ground-truth labels never enter the policy.

## Inputs

```ts
type Id = string;
type Split = "train" | "validation";

type MetricName =
  | "manualReviewCount" | "manualReviewRate"
  | "autoApprovalRate"
  | "badApprovalCount" | "badApprovalRate" | "badApprovalAmountCents"
  | "falseRejectionCount" | "falseRejectionAmountCents"
  | "unnecessaryReviewCount" | "unnecessaryReviewRate"
  | "deniedCount" | "deniedAmountCents"
  | "reviewCostCents"
  | "spendCoverage";

type MetricGoal = {
  metric: MetricName;
  direction: "increase" | "decrease";
  weight?: number;              // default: primary 1.0, secondary 1.0
  targetRelative?: number;      // 0.30 = 30% better than baseline
  hard?: boolean;               // true: target becomes a feasibility constraint
};

type ObjectiveSpec = {
  primary: MetricGoal;
  secondary?: MetricGoal[];
  minScoreImprovement?: number; // default 0.02 (2 points)
};

type Guardrail =
  | { kind: "metric"; metric: MetricName;
      min?: number; max?: number; relativeToBaseline?: boolean }
  | { kind: "mandatory"; target: "limit" | "rule" | "exception"; id: string }
  | { kind: "structure"; maxChangedParameters?: number }; // default 6, max 8

type Budget = {
  maxEvaluations: number;       // default 300, hard cap 1000
  maxIterations: number;        // default 60
  maxWallClockMs: number;       // default 60_000, safety net
  restarts: number;             // default 4
  patience: number;             // default 3
};

type SplitSpec = {
  mode: "time";
  trainFrom: string; trainTo: string;
  validationFrom: string; validationTo: string;
  embargoDays?: number;         // default 7
};

type OptimizationRequest = {
  mode: "optimization";
  clientRequestId: string;      // idempotency
  baseline: { policyId: Id; policyVersionId: Id };
  dataset: { version: string };
  objective: ObjectiveSpec;
  guardrails: Guardrail[];
  searchSpace?: SearchSpaceOverride; // restrict derived knobs; cannot widen bounds
  budget: Budget;
  seed: number;                 // uint32
  split: SplitSpec;
  algorithm?: { name: "hill-climb"; version: string }; // server default
};
```

Defaults when omitted: `badApprovalAmountCents` max 1.05 relative, `maxChangedParameters 6`, no rule/limit/exception additions or removals, validation is the last 25% of the dataset.

## Metrics

```ts
type MetricsSnapshot = {
  split: Split | "all";
  transactions: number;
  totalAmountCents: number;
  approve: number; review: number; deny: number;
  manualReviewCount: number; manualReviewRate: number;
  autoApprovalRate: number;
  badApprovalCount: number; badApprovalRate: number; badApprovalAmountCents: number;
  falseRejectionCount: number; falseRejectionAmountCents: number;
  unnecessaryReviewCount: number; unnecessaryReviewRate: number;
  deniedCount: number; deniedAmountCents: number;
  reviewCostCents: number;
  reviewPrecision: number;
  riskCatchRate: number;
  spendCoverage: number;
};
```

Formulas are defined in `03-policy-model.md`. The keys are frozen; changing one is a contract change.

## Outputs

```ts
type OptimizationResult = {
  runId: Id;
  algorithmVersion: string;
  runtimeMs: number;
  seed: number;
  reproducibilityKey: string;
  dataset: {
    version: string; fingerprint: string;
    trainCount: number; validationCount: number;
    trainWindow: [string, string]; validationWindow: [string, string];
  };
  baseline: {
    policyVersionId: Id; configHash: string;
    train: MetricsSnapshot; validation: MetricsSnapshot; all: MetricsSnapshot;
  };
  candidate: {
    configHash: string;
    train: MetricsSnapshot; validation: MetricsSnapshot; all: MetricsSnapshot;
  } | null;
  proposedConfig: PolicyConfig | null;
  score: ScoreBreakdown;
  feasibility: FeasibilityReport;
  policyDiffs: PolicyDiff[];
  flipped: FlippedSummary;
  history: IterationRecord[];   // capped at 500
  warnings: WarningCode[];
  limitations: string[];
};

type ScoreBreakdown = {
  total: number;                // baseline = 100; lower is better
  train: number;
  validation: number;
  terms: { metric: MetricName; weight: number; baseline: number; candidate: number;
           normalizedDelta: number; contribution: number }[];
  penalties: { code: string; amount: number; detail: string }[];
};

type FeasibilityReport = {
  feasible: boolean;            // holds on train AND validation
  violations: { guardrailIndex: number; code: string; observed: number; limit: number;
                split: Split; message: string }[];
  unsatisfiedGoals: { metric: MetricName; target: number; achieved: number; split: Split }[];
};

type PolicyDiff = {
  path: string;                 // JSON pointer, e.g. "/limits/2/amountCents"
  kind: "limit" | "rule" | "exception";
  id: string;
  before: string | number | boolean;
  after: string | number | boolean;
  direction: "looser" | "stricter" | "neutral";
  reason: string;               // templated from parameter metadata, no LLM
};

type FlippedSummary = {
  totalFlipped: number;
  flipRate: number;
  byTransition: Record<
    "allow->review" | "review->allow" | "allow->deny" | "review->deny" |
    "deny->allow" | "deny->review", number>;
  sampleIds: Id[];              // ≤50; full list via /api/runs/:id/flips
};

type IterationRecord = {
  i: number; restart: number;
  changed: string[];            // JSON pointers
  accepted: boolean;
  trainScore: number;
  reason: "improved" | "not_better" | "infeasible" | "duplicate" | "budget";
};

type WarningCode =
  | "OVERFIT_RISK" | "TRAIN_VALIDATION_GAP" | "SMALL_SAMPLE" | "BUDGET_EXHAUSTED"
  | "NO_IMPROVEMENT" | "BASELINE_ALREADY_OPTIMAL" | "CONSTRAINT_TENSION"
  | "HIGH_FLIP_RATE" | "RULE_NEVER_FIRES" | "NONDETERMINISTIC_STOP";
```

`succeeded` means the job finished, not that a feasible policy was found. Check `feasibility.feasible`.

## Run view and API

```ts
type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
type RunPhase = "queued" | "preparing" | "replaying" | "searching" | "validating" | "finalizing" | "done";

type RunView = {
  id: Id; mode: "simulation" | "optimization";
  status: RunStatus; phase: RunPhase;
  progress: { percent: number; processed: number; total: number;
              evaluations?: number; budget?: number; bestScore?: number };
  reproducibilityKey: string;
  createdAt: string; startedAt?: string; finishedAt?: string;
  warnings: string[];
  error?: { code: string; message: string; details?: unknown };
  resultAvailable: boolean;
};
```

| Call | Success | Notes |
| --- | --- | --- |
| `POST /api/runs` | `202 {runId, status, statusUrl, reproducibilityKey}` | mode `optimization`; `clientRequestId` idempotency |
| `GET /api/runs/:id` | `200 RunView` | cheap; poll ~1s |
| `GET /api/runs/:id/result` | `200 OptimizationResult` | `409 RUN_NOT_FINISHED` before terminal |
| `POST /api/runs/:id/cancel` | `202 RunView` | `409 RUN_NOT_CANCELLABLE` if terminal |
| `POST /api/runs/:id/accept` | `201 {policyId, versionId, version}` | optimization only; feasible candidate; idempotent per run |

- **Idempotency:** `clientRequestId` unique; same key + same canonical body → existing run (`200, replayed:true`); different body → `409 IDEMPOTENCY_CONFLICT`.
- **Cancellation:** sets `cancelRequested`; the worker stops at the next evaluation boundary; terminal `cancelled`, no result, no draft.
- **Reproducibility key:** `sha256(algorithmVersion | datasetFingerprint | baselineConfigHash | canonical(request without clientRequestId))`.
- **Accept:** verifies terminal optimization, `feasibility.feasible`, and a candidate; creates one immutable `PolicyVersion` with `status="draft"`, `parentVersionId=baseline`, `createdByRunId=runId`. A second call returns the same draft.

| Error | HTTP | Cause |
| --- | --- | --- |
| `INVALID_PAYLOAD` | 400 | Schema failure or bad pointer |
| `BASELINE_NOT_FOUND` / `DATASET_NOT_FOUND` | 404 | Unknown id/version |
| `DATASET_NOT_READY` / `IDEMPOTENCY_CONFLICT` | 409 | Snapshot ingesting / key reused with different body |
| `RUN_NOT_FINISHED` / `RUN_NOT_CANCELLABLE` | 409 | Wrong state |
| `CANDIDATE_NOT_FEASIBLE` / `NO_CANDIDATE` | 409 | Accept guard |
| `CONSTRAINT_CONFLICT` | 422 | Empty search domain or locked parameter |
| `INSUFFICIENT_DATA` | 422 | A split has fewer than 200 transactions |
| `BUDGET_EXCEEDED` / `UNSUPPORTED` | 422 | Budget above caps / unknown algorithm |
| `INTERNAL` | 500 | Unexpected; job `failed` |

## Search space

Derived from the policy config with a static registry; no generated code.

| Path | Kind | Default bounds / step |
| --- | --- | --- |
| `/limits/*/amountCents` | int | 100–500,000; step 2,500 ($25) |
| `/limits/*/enabled` | bool | toggle |
| `/rules/*/enabled` | bool | toggle |
| `/rules/*/when/amount/{gt,gte,lt,lte}` | int | 100–500,000; step 2,500 |
| `/rules/*/when/nearCapPct` | number | 0.01–0.20; step 0.01 |
| `/rules/*/when/velocity/count/{gt,gte,lt,lte}` | int | 1–20; step 1 |
| `/rules/*/when/amountZscore/{gt,gte,lt,lte}` | number | 1–5; step 0.5 |
| `/exceptions/*/enabled` | bool | toggle |

- The request may restrict paths and tighten bounds; it cannot widen them or add paths.
- Forbidden in v1: adding/removing limits, rules or exceptions; changing actions, scopes, categories, merchant sets, priorities, or time windows.
- Values snap to grid: `clamp(round(x/step)*step, min, max)`.
- Guard: ≤40 tunable parameters, ≤8 changed per candidate, empty domain → `CONSTRAINT_CONFLICT`.
- Mandatory rule/limit/exception ids are never toggled or changed.
- Parameters are sorted before neighbor generation for deterministic order.

## Objective and score

Normalize to baseline ratios so dollars and counts never mix:

```
r = candidate / max(baseline, ε)
delta = (r - 1) * sign          // sign = +1 when decrease is better, -1 when increase is better
total = 100 * (1 - Σ weight * delta)
```

- Baseline scores exactly 100 on both splits; lower is better.
- Search ranking adds `+10` per guardrail violation and `+100 × relativeViolation`; feasibility is recomputed strictly for reporting.
- Default weights: `manualReviewRate 1.0`, `badApprovalRate 3.0`, `badApprovalAmountCents 1.0`, `falseRejectionCount 1.0`, `spendCoverage 0.5`.
- Hard goals and guardrails must hold on train **and** validation. A candidate that only wins on train is `feasible=false` with `TRAIN_VALIDATION_GAP`.
- Pareto and multi-objective selection are deferred; the result stores a metric vector so they can be added without migration.

## Algorithm: hill climbing with restarts

```
optimize(req):
  space = deriveSpace(req); assertNotEmpty(space)
  train, val = split(snapshot, req.split); assertCounts(train, val)
  baseT = evaluate(baseline, train); baseV = evaluate(baseline, val)
  rng = mulberry32(req.seed)                      // only randomness
  beam = [{ cfg: baseline, trainScore: 100 }]

  for r in 0..budget.restarts:
    x = r == 0 ? baseline : randomFeasiblePoint(space, rng)
    xs = score(evaluate(x, train), baseT)
    step = 0.10 * range; stale = 0

    while budget.allows() and not cancelled() and stale < budget.patience:
      improved = false
      for y in neighbors(x, space, step, rng):     // 1 coord p=.7, 2 coords p=.3
        if not budget.allows(): break
        ys = score(evaluate(y, train), baseT)
        if ys > xs: x, xs, improved, stale = y, ys, true, 0; break
      if not improved: step /= 2; stale += 1
      if step < minStep: break

    beam.push({ cfg: x, trainScore: xs })

  top = topK(beam, 5)
  for c in top: c.val = evaluate(c.cfg, val); c.valScore = score(c.val, baseV)

  pick = first(top sorted by valScore where
    feasible(c.val) and valScore - 100 >= minScoreImprovement)
  if pick is null:
    pick = top[0]; feasible = false; warn(NO_IMPROVEMENT)

  persist result; evaluate pick and baseline on all data;
  write RunDecision rows for flips; do not write a policy version
```

- Neighbors: one coordinate with probability 0.7, two with 0.3; ±step; snap; dedupe.
- Acceptance: strictly better train score only. No simulated annealing in v1.
- Stopping: evaluation cap, iteration cap, wall clock, patience, or step below minimum.
- Train/validation discipline: search sees train only; top 5 are validated once; validation is never an optimization signal.
- Final full-data replay: computes the `all` metrics, `RunDecision` rows, and flips shown in the UI.

## Runtime

| Approach | Per evaluation | 300 evaluations |
| --- | --- | --- |
| Naive row loop over ~20 limits/rules | ~40–60 ms | 12–18 s |
| Per-rule boolean arrays + prefix sums (optional) | ~3–6 ms | 1–2 s |
| Final train/validation/full replays | 3 evals | <1 s |

Default budget 300 evaluations and 60 s wall clock; demo preset targets <60 s end-to-end. The optimizer consumes a snapshot-reader interface, so the engine can be optimized without changing the contract.

**Inner-loop scaling:** naive `N × E` full replay is 9M row-evals at 30k but 900M at 3M. For large datasets, search on a deterministic stratified sample (default 10% or 100k rows), validate the top 5 on the full validation split, and replay the winner on full train + validation. Precompute sorted columns/prefix sums and rule masks so a threshold move is a delta, not a re-scan; cache unchanged rule masks; early-exit infeasible candidates; parallelize candidates across `worker-opt` replicas. Report `search.mode`, sample size, and `SEARCH_SAMPLED`; sampled search never reports exact train metrics for the winner — the winner is fully replayed.

## Explainability

- **Policy diffs:** JSON pointer, kind/id, before → after, `looser | stricter | neutral`, one-line reason from parameter metadata.
- **Impact:** total flips, flip rate, transition matrix, ≤50 sample ids; full list via `/api/runs/:id/flips`; each flip opens the full before/after decisions.
- **Confidence:** train↔validation score gap, split sizes, budget consumed, warnings.
- **Limitations (fixed strings):** historical replay only, no causal claim; not A/B tested; one validation window; synthetic labels; rare segments under-sampled; replay counts are not forecasts.
- **What this does not prove:** reviewers behave the same, thresholds are legally compliant, or gains persist after distribution shift.

## Persistence

| Table | Key columns |
| --- | --- |
| `Run` | `id`, `mode`, `client_request_id` unique, `request_hash`, `request_json`, `status`, `phase`, `cancel_requested`, `policy_version_id`, `baseline_version_id`, `dataset_version`, `dataset_fingerprint`, `algorithm_version`, `seed`, `budget_json`, `reproducibility_key`, `progress_json`, `result_json`, `error_json`, `warnings_json`, `created_at`, `started_at`, `finished_at` |
| `RunDecision` | `run_id`, `transaction_id`, `occurred_at`, `amount_cents`, `decision`, `baseline_decision`, `changed`, `primary_hit_id`, `reason`, `notable`; unique `(run_id, transaction_id)` |
| `PolicyVersion` | `id`, `policy_id`, `version`, `status`, `config_json`, `config_hash`, `schema_version`, `parent_version_id`, `created_by_run_id` unique nullable, `created_at` |

`RunDecision` is lean; the full explanation is recomputed on demand from the pinned policy and features. `created_by_run_id` makes accept idempotent.

## Invariants

| # | Invariant |
| --- | --- |
| 1 | Candidate validates against the policy schema at the pinned schema version |
| 2 | Candidate differs from baseline only in allowed tunables, ≤ maxChangedParameters |
| 3 | `feasible=true` ⇒ every hard guardrail and hard goal holds on train and validation |
| 4 | Stored metrics recompute exactly from the stored config and dataset |
| 5 | Same seed + inputs + algorithm version ⇒ identical result JSON (minus runtime/timestamps) |
| 6 | Baseline policy version and config hash are unchanged after the job |
| 7 | Same clientRequestId + same body ⇒ one run; different body ⇒ 409 |
| 8 | The optimizer never writes a policy version; accept creates exactly one draft per run |
| 9 | Baseline scores exactly 100 on both splits |
| 10 | `totalFlipped > 0` iff candidate decisions differ from baseline |
| 11 | `history.length ≤ evaluations ≤ maxEvaluations`; budget is never exceeded |
| 12 | Cancel mid-run ⇒ `cancelled`, no result, no draft |
| 13 | Invalid request or constraint conflict ⇒ 4xx and no run row |
| 14 | Result references the exact dataset fingerprint it evaluated |
| 15 | Accept is idempotent; a run can create at most one draft |

## Extension points

```ts
interface PolicyEvaluator {
  evaluate(config: PolicyConfig, split: DatasetSplit): MetricsSnapshot;
  explain(transactionId: Id, config: PolicyConfig): Decision;
}

interface ObjectiveFunction {
  readonly name: string; readonly version: string;
  score(candidate: MetricsSnapshot, baseline: MetricsSnapshot, spec: ObjectiveSpec): ScoreBreakdown;
  feasible(candidate: MetricsSnapshot, guards: Guardrail[], split: Split): FeasibilityReport;
}

interface SearchStrategy {
  readonly name: string; readonly version: string;
  run(ctx: SearchContext): Promise<CandidateResult[]>; // rng, evaluator, space, budget, isCancelled()
}
```

Registry keyed by `name@version` and pinned in every result, so old runs stay replayable. Future additions: Bayesian/TPE search, Pareto front, multi-snapshot validation, LLM-assisted config proposals (persisted as artifacts, schema-validated, same guardrails).

## Demo preset

| Field | Value |
| --- | --- |
| Baseline | seeded `pv_baseline` |
| Primary | `manualReviewRate`, decrease, target −30%, hard |
| Secondary | `badApprovalAmountCents`, decrease; `falseRejectionCount`, decrease |
| Guardrails | bad approval amount ≤ +5% relative; false rejections ≤ +10% relative; spend coverage ≥ 95% relative; max 6 changed parameters |
| Budget | 300 evaluations, 60 iterations, 60 s, 4 restarts, patience 3 |
| Seed | 42 |
| Split | first 9 months train, last 3 months validation, 7-day embargo |
| Knobs | per-transaction cap, employee monthly cap, meals cap, near-cap percentage; rule/limit enable toggles allowed |
| Acceptance | feasible; validation review rate ≥20% lower; bad approval amount within +5%; 2–4 policy diffs; flips in both directions; accept creates one draft |

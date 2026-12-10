> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The policy schema is superseded by `openspec/specs/policy-management` and `openspec/specs/policy-evaluation`; the rationale, worked examples, and MVP cuts are retained.

# Policy Model

## Design choices

| Choice | Decision | Why |
| --- | --- | --- |
| Aggregation | Max severity: `deny > review > allow` | Order-independent, diffable, explainable |
| Rule order | Priority is display and tie-break only | No last-rule-wins surprises |
| Limits | Flat list with scope; most specific wins, ties to lowest amount | Form-friendly, optimizer-friendly |
| Exceptions | After rules; override review only by default; `both` opt-in | Safe allow-listing |
| Money | Integer USD cents; non-USD rejected at ingest | No floats, no FX |
| Time | UTC; half-open windows | Deterministic replay |
| Versions | Immutable; `draft` → `active` → `archived`; content hash | Reproducible diffs and runs |
| Labels | Hidden oracle `expectedAction`; never policy input | No leakage |

## Schema

```ts
type Action = "allow" | "review" | "deny";
type Category = "saas" | "meals" | "travel" | "lodging" | "transport" | "office"
  | "ads" | "entertainment" | "gambling" | "crypto" | "alcohol" | "cash_advance" | "other";
type Seniority = "ic" | "manager" | "director" | "vp" | "exec";
type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
type ApprovalTier = { level: 1 | 2 | 3; role: "manager" | "department_head" | "finance" | "cfo" };
type Cmp = { gt?: number; gte?: number; lt?: number; lte?: number; eq?: number }; // cents for money

type LimitMetric = "per_transaction" | "employee_daily" | "employee_monthly"
  | "department_monthly" | "employee_category_monthly";

type Limit = {
  id: string; name: string; enabled: boolean;
  metric: LimitMetric;
  scope?: { departments?: string[]; seniorities?: Seniority[]; categories?: Category[] };
  amountCents: number;
  onExceed: "review" | "deny";
  tiers?: ApprovalTier[];
};

type Rule = {
  id: string; name: string; enabled: boolean;
  priority: number;                         // display + tie-break only
  when: Condition;
  then: { action: Action; tiers?: ApprovalTier[]; reason?: string };
};

type Condition = {
  amount?: Cmp;
  categories?: Category[];
  merchantIds?: string[];
  departments?: string[];
  seniorities?: Seniority[];
  weekdays?: Weekday[];
  localTime?: { from: string; to: string; mode: "inside" | "outside" }; // "HH:mm", half-open
  velocity?: { metric: VelocityMetric; count: Cmp };
  nearCapPct?: number;                      // 0..1 of the effective per-transaction cap
  countryMismatch?: boolean;
  duplicateWithinHours?: 24 | 48 | 72;
  isNewMerchant?: boolean;
  amountZscore?: Cmp;                       // vs employee + category history
};

type VelocityMetric = "employee_txn_count_24h" | "employee_txn_count_7d"
  | "employee_merchant_txn_count_30d" | "same_merchant_amount_count_48h";

type Exception = {
  id: string; name: string; enabled: boolean;
  match: { merchantIds?: string[]; employeeIds?: string[]; categories?: Category[] };
  overrides: "review" | "both";
  expiresAt?: string;
};

type PolicyConfig = {
  schemaVersion: 1;
  currency: "USD";
  timezone: "UTC";
  defaultAction: Action;                    // empty policy → this
  limits: Limit[];
  rules: Rule[];
  exceptions: Exception[];
};
```

- A `Condition` is a flat object. All present fields are ANDed; arrays are OR membership; absent means unconstrained. No nested AND/OR tree.
- `employee_category_monthly` requires `scope.categories`; `department_monthly` requires `scope.departments`.
- Feature values are precomputed per transaction; `employee_*_spend` includes the current transaction, velocity counts exclude it.

## Evaluation

Pure function: `evaluate(txn, context, policy) → Decision`. No clock, no randomness, no I/O.

1. **Resolve limits.** For each metric, filter enabled matching limits. Specificity score = `categories ? 1 : 0` + `departments ? 2 : 0` + `seniorities ? 4 : 0`. Highest score wins; ties go to the lowest amount. Produce a hit when the measured value exceeds the cap.
2. **Evaluate rules.** For each enabled rule, all present condition fields must pass. Produce a hit with the rule’s action.
3. **Apply exceptions.** A transaction matching an enabled, unexpired exception suppresses all review hits to allow; `overrides: "both"` also suppresses deny hits. Record suppressed hits.
4. **Aggregate.** Final action = max severity over remaining hits. `primary` = highest severity, then priority desc, then id. No hits → `defaultAction`.
5. **Approvals.** For a final `review`, union tiers from all review hits; dedupe by `(level, role)`; all levels required. For a `deny`, report the tiers as `wouldRequire`.
6. **Explain.** Return hits with actual values, reasons, features used, path, suppressed and disabled ids.

Boundaries and time:

- Time windows are half-open `[from, to)`, UTC, midnight-crossing supported. Weekend = Sat/Sun.
- Unknown category/merchant maps to `other`; never throws.
- Invalid config (duplicate ids, cap ≤ 0, bad enum, empty condition, allow/block overlap) fails at save, not evaluation.
- Disabled rules and exceptions are skipped and listed for the UI.
- `nearCapPct` uses the resolved per-transaction cap. No cap → no match.
- `duplicateWithinHours` uses the precomputed duplicate count for 24/48/72h.
- Non-USD transactions are rejected at ingest; FX is deferred.

## Explanation payload

```ts
type Hit = {
  kind: "limit" | "rule";
  id: string; title: string; action: Action;
  priority: number; predicate: string;
  actual: Record<string, number | string | boolean>;
  reason: string;
};

type Decision = {
  transactionId: string; policyVersionId: string;
  action: Action;
  primary: Hit | null;
  matched: Hit[];
  suppressed: Hit[];
  disabled: string[];
  approvals: ApprovalTier[];
  exception?: { id: string; name: string };
  features: Record<string, number | boolean>;
  reasons: string[];
  path: string[];                            // ["limits:2","rules:7/12","exception:1","max=review"]
};
```

`actual` makes the simulator legible: `{"monthlySpend": 890000, "amount": 248000, "cap": 1000000}` → “Monthly spend $11,380 exceeds $10,000.” Reasons are templated from structured fields, never generated by an LLM.

## Versioning and diff

- Every save inserts a `PolicyVersion` with canonical JSON and `contentHash`; versions are immutable.
- Exactly one `active` version per policy; publish is an atomic swap. Drafts are simulatable; archived versions remain replayable.
- Runs pin `policyVersionId`, `datasetVersion`, and `featureVersion`; re-running is byte-identical.
- Structural diff keyed by id:
  - added / removed: `rules[R9]` added, `limits[L2]` removed
  - changed: `rules[R1].when.amount.gt: 40000 → 25000`; `limits[L3].amountCents: 7500 → 9000`
  - toggled: `rules[R7].enabled: true → false`
  - moved: `rules[R2].priority: 30 → 10` (neutral)
- Each diff is labelled `tightened`, `loosened`, or `neutral`. Summary: `{added, removed, changed, tightened, loosened}`.

## Metrics

`T` = transactions in scope; `A/R/D` = decided allow/review/deny; `label` = expected action.

| Metric | Formula | Unit |
| --- | --- | --- |
| Auto-approval rate | `count(A) / count(T)` | % |
| Manual review count / rate | `count(R)`; `count(R) / count(T)` | count, % |
| Denied count / amount | `count(D)`; `sum(D)` | count, USD |
| Bad approval count / amount | `count(A ∧ label ≠ allow)`; `sum(...)` | count, USD |
| Bad approval rate | `count(A ∧ label ≠ allow) / count(A)` | % |
| False rejection count | `count((R ∨ D) ∧ label = allow)` | count |
| Unnecessary review count / rate | `count(R ∧ label = allow)`; `... / count(R)` | count, % |
| False denial count | `count(D ∧ label = allow)` | count |
| Review cost | `count(R) × $12 + count(D) × $2` | USD |
| Review precision | `count(R ∧ label ≠ allow) / count(R)` | % |
| Risk catch rate | `count((R ∨ D) ∧ label ≠ allow) / count(label ≠ allow)` | % |
| Spend coverage | `sum(A) / sum(T)` | % |

- Ground truth is generated independently of the policy under test. The optimizer never sees labels; only the scoring harness does.
- Default review cost $12, deny cost $2; both configurable in the metrics helper.

## Example policy

Limits: per-transaction $500 review (manager); employee monthly $2,000 review (finance); meals $80 review (manager); Sales meals $150 review (department head). Default allow.

| ID | When | Then | Intent |
| --- | --- | --- | --- |
| R1 | `categories ∈ {gambling, crypto, alcohol, cash_advance}` | deny | Blocked categories |
| R2 | `departments = Sales ∧ categories ∈ {meals, entertainment} ∧ amount.gt 30000` | review (department head) | Sales override |
| R3 | `localTime outside 07:00–21:00` | review (manager) | After-hours |
| R4 | `weekdays ∈ {sat, sun} ∧ categories ∈ {meals, entertainment}` | review (manager) | Weekend social |
| R5 | `velocity employee_txn_count_24h.gte 5` | review (finance) | Card testing |
| R6 | `nearCapPct 0.05` | review (finance) | Structuring |
| R7 | `countryMismatch = true` | review (finance) | Foreign merchant |
| R8 | `duplicateWithinHours = 48` | review (manager) | Duplicate charge |
| R9 | `amountZscore.gte 3` | review (finance) | Outlier spend |

Exception: approved SaaS vendors (AWS, Slack, Notion, Figma) override review.

| Txn | Employee | Merchant | Amount | Context | Expected |
| --- | --- | --- | --- | --- | --- |
| T1 | Eng / IC / US | AWS (saas / US) | $980 | Approved vendor; SaaS monthly $2,400 | **allow** — exception suppresses SaaS review |
| T2 | Sales / manager / US | Nobu (meals / US) | $180 | Fri 21:40; monthly meals $610 | **review** — Sales meals cap + after-hours |
| T3 | Ops / IC / US | Binance (crypto / US) | $1,900 | Blocked category | **deny** — R1 |
| T4 | Finance / director / US | Delta (travel / US) | $2,480 | Monthly travel $8,900 | **review** — near-cap + monthly cap |
| T5 | Eng / IC / SG | Grab (transport / SG) | $180 | Sat 23:20, abroad | **review** — after-hours + country mismatch |

## MVP cuts

| In | Deferred |
| --- | --- |
| Global + department/seniority/category limits | Per-user caps, multi-entity, effective dates, inheritance |
| 13 condition fields, 3 actions, 2–3 approval levels | Custom fields, per-diem, MCC ranges |
| Severity-max evaluator, review-only exceptions | Separation of duties, delegation, pre-spend requests |
| Immutable versions + structural diff | Publish approvals, rollback UI, audit export |
| Full replay, flipped transactions, per-rule explanation | Incremental/live replay |
| 6–10 numeric knobs, 2–3 guardrails, hill climb | Pareto, ML surrogate, LLM rule authoring |
| USD, 12 months, 20–50k transactions, single org | FX, receipts/OCR, ERP/HRIS, multi-tenant, SSO |

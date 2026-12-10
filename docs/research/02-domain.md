> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The shipped policy model is in `openspec/specs/policy-management` and `openspec/specs/policy-evaluation`; this file retains competitor research.

# 02 — Domain, Policy Model, Evaluation Semantics


Scope: how real spend tools model policy; minimal schema; exact evaluation, explanation, versioning and metric contracts. Assumptions: one demo org, USD cents, UTC timestamps, offline replay. Sources `[n]` at end.

## 1. How real products model spend policy

| Product | Primitives | Rule dimensions | Approvals | Versioning / evaluation semantics |
|---|---|---|---|---|
| **Ramp** | Funds (budget + restrictions), spend programs (templates), approvals | amount + interval (daily/monthly/total), allowed MCCs, merchants, countries; card per-txn + recurring cap; role, dept, entity, location conditions | any / all / N-of approvers; manager, manager's manager, dept owner, custom groups; separation of duties | Approval path snapshotted at request time; edits apply only to new requests; Workflow Builder has a testing simulator; no policy version history or restore [1][2][5] |
| **Brex** | Policy Rule Builder: default + custom sections, spend limits, budgets | amount, category, vendor, employee role, HRIS/custom fields, card type; MCC/merchant block-allow; per-txn max; reset weekly/monthly/quarterly/annual/none; over-limit → review | "require approval from X", memo, receipt, attendees, block | **last rule wins** in a section; spend-limit controls override policy controls; publish then re-evaluate if policy changes; archived policies legacy-only [6][7][8] |
| **Stripe Issuing** | `spending_controls` on Card and Cardholder | allowed/blocked categories, merchant countries, card presence; `spending_limits{amount, interval: per_authorization/daily/weekly/monthly/yearly/all_time, categories}` | none (authorization is binary) | overlapping limits → **most restrictive**; default $500/day + $10k/auth; aggregation best-effort (~30 s lag); mutable, no versions [9] |
| **Visa VPC** | per-account rule set, full-refresh `rules/set` | MCC allow/block (MCCB/MCCX), MCC ranges/groups, countries (XBR/XBRX), states, card-acceptor allow/block, business hours (BUS), velocity/spend policy (SPV/SPP), min/max tolerance, ATM/ECOM, per-diem | none: allow/block only | allow and block variants are mutually exclusive (API rejects both); rules active immediately; enable/disable; GMT default, tz override [10] |
| **Mastercard** | card control sets, In Control virtual cards | amount limits, MCC, time/geography, single/multi-use | none | multiple limits in one set: the control with the **higher limit wins** at authorization [11] |
| **Spendesk** | expense-category policies, global company policies, workflow builder | category × period (request/day/week/month/year); seniority/role groups; amount, spend type, cost centre, analytical fields; card blocks (weekend, category, ATM) | visual builder; auto-approve within limit / block over limit / skip approval; role-based routing | FX via recent rate; one limit per user per category; if either global or category policy skips approval, it skips [12][13] |
| **Airbase** | approval workflows + approval groups | department, GL category, spend type, requester, vendor | any/all of group, sequential or parallel, multi-level chains | routing evaluated at request time; no published policy-version model [14] |
| **Emburse** | expense policy rules, audit rules, pre-approval rules | over amount, category, department, location, label, custom field; receipt/memo/category requirements | required review/audit, auto-approve pre-approvals | soft (warn) vs hard enforcement; mostly post-transaction; card lock until receipts submitted [15] |

What this means for SpendLab:
- Dimensions converge on a small set: amount compare, period caps, MCC/merchant allow-block, geography, time, velocity, org scope, vendor exceptions. Model those, not the long tail.
- Incumbents ship enforcement + routing; replaying a **candidate** policy over history and quantifying trade-offs is thin (Ramp has a workflow test panel only). That is the wedge.
- Versioning is publish + partial audit: Ramp explicitly has no change history/restore, Stripe controls are mutable, Brex archives. Immutable versions + structural diff are differentiating and cheap.
- Conflict semantics differ per vendor (most-restrictive vs last-rule-wins vs higher-limit-wins) → we must pick one and state it.

## 2. Minimal policy schema (TypeScript)

```ts
type Action = 'allow' | 'review' | 'deny';                    // severity: allow < review < deny
type Category = 'saas'|'meals'|'travel'|'lodging'|'transport'|'office'|'ads'|'entertainment'|'gambling'|'crypto'|'alcohol'|'cash_advance'|'other';
type Seniority = 'ic'|'manager'|'director'|'vp'|'exec';
type ApprovalTier = { level: 1|2|3; role: 'manager'|'department_head'|'finance'|'cfo'; anyOf?: string[] };
type Cmp = { gt?: number; gte?: number; lt?: number; lte?: number; eq?: number };   // money = cents

type PolicyVersion = {
  id: string; policyId: string; version: number;
  status: 'draft' | 'active' | 'archived';
  schemaVersion: 1; currency: 'USD'; timezone: 'UTC';
  defaultAction: Action;                       // empty policy → this action (allow by default)
  limits: Limits; rules: Rule[]; exceptions: Exception[];
  createdAt: string; createdBy: string; parentVersionId?: string; contentHash: string; notes?: string;
};

type Limits = {
  perTransaction?: Cap; monthly?: Cap; daily?: Cap;
  category?: Partial<Record<Category, Cap>>;             // e.g. meals
  department?: Record<string, Partial<Limits>>;           // override: replaces same key, not additive
  seniority?: Partial<Record<Seniority, Partial<Limits>>>;
};
type Cap = { amount: number; onExceed: 'review' | 'deny'; tiers?: ApprovalTier[] };

type Rule = {
  id: string; title: string; enabled: boolean;
  priority: number;                            // display order only, never affects the decision
  when: Condition;
  then: { action: Action; tiers?: ApprovalTier[]; reason: string };
};

type Condition = {                             // all present fields ANDed; arrays are OR membership
  amount?: Cmp;
  category?: Category[]; categoryBlock?: Category[];        // block wins if both present
  merchantId?: string[]; merchantBlock?: string[];
  department?: string[]; seniority?: Seniority[];
  weekdays?: ('mon'|'tue'|'wed'|'thu'|'fri'|'sat'|'sun')[];   // weekend = ['sat','sun']
  localTime?: { from: string; to: string };                 // "HH:mm", half-open [from,to), policy TZ
  velocity?: { count: Cmp; windowHours: number };            // prior txns, rolling window
  nearCapPct?: number;                                       // amount >= (1-p) * effective per-txn cap
  countryMismatch?: boolean;                                 // merchant.country !== employee.country
  duplicateWithinHours?: number;                             // same merchant + same amount + same employee
};

type Exception = {
  id: string; enabled: boolean; reason: string;
  match: { vendorId?: string[]; merchantId?: string[]; employeeId?: string[]; category?: Category[] };
  overrides: 'review' | 'both';                // default review-only: cannot whitelist a hard deny
  expiresAt?: string;
};
```

Cap resolution: compare scopes `seniority > department > global`; the most specific scope that defines a metric replaces it (never additive). At equal scope, the lowest amount wins. `amount` caps apply to transaction amount; monthly/daily to the pre-computed rolling totals for the window containing `ts`.

## 3. Evaluation semantics (the contract)

- **Pure function**: `evaluate(txn, employee, merchant, features, policyVersion) → Decision`. No DB reads, no clock, no randomness; all aggregates arrive as precomputed features.
- **Order of phases**: (1) resolve caps → synthetic hits `cap:perTransaction|monthly|daily|category` using each cap's `onExceed` action; (2) evaluate every **enabled** rule; (3) apply exceptions; (4) aggregate; (5) collect approval tiers; (6) build explanation.
- **Predicate**: AND of all present condition fields; array field = membership (OR); absent = unconstrained; `*Block` fields win over allow fields in the same condition. Unknown category/MCC maps to `other` / no match — never throws.
- **Aggregation**: final action = **maximum severity** over all hits (`deny > review > allow`), independent of rule order. Deliberately not Brex's last-rule-wins: order-independent policies are diffable, explainable and optimizable.
- **Allow rules** cannot downgrade a review/deny. They matter when `defaultAction = 'deny'` (allow-list mode, e.g. a locked card) and they appear in explanations.
- **Priority** is display-only: sorts `matched[]` and breaks `primary` ties (highest severity first, then priority desc, then `ruleId`).
- **Exceptions** are evaluated after rules and before aggregation: a matching exception with `overrides:'review'` converts matching `review` hits to `allow` (recorded in `suppressed[]`); `overrides:'both'` also converts `deny`. Exceptions never bypass ingest/schema errors.
- **Approvals**: for a final `review`, union the `tiers` of all matched `review` hits; dedupe by `(level, role)`; all levels required (multi-level = AND), `anyOf` = OR inside a level. A `deny` is terminal; its tiers are reported as `wouldRequire`.
- **Disabled rules**: skipped entirely (not matched, no approval); listed in `disabled[]` so the UI can show them.
- **Single currency**: `amount` is USD cents; a txn with `currency !== 'USD'` is rejected at ingest, not decided (FX deferred).
- **Empty policy**: no caps/rules → `defaultAction` with `matched: []`; metrics still computed; `defaultAction:'deny'` = allow-list mode. Invalid policies (duplicate ids, cap ≤ 0, bad enum) fail at save/publish, never at evaluation.
- **Time & rolling features**: `ts` UTC, local = policy `timezone`; windows half-open, midnight-crossing split; "weekend" = `weekdays ⊆ {sat,sun}` in local time. Velocity/duplicates/near-cap use the employee's strictly-prior txns ordered by `(ts, id)`, current excluded — deterministic under replay.

## 4. Explanation payload

```ts
type Decision = {
  transactionId: string; policyVersionId: string; action: Action;
  primary: RuleHit | null;                     // highest severity, then priority
  matched: RuleHit[];                          // caps + rules that fired
  suppressed: RuleHit[];                       // review hits turned allow by an exception
  disabled: string[];                          // rule ids skipped
  approvals: ApprovalTier[];                   // required (review) or wouldRequire (deny)
  exception?: { id: string; reason: string };
  features: Record<string, number|boolean>;    // every pre-txn number used
  reasons: string[];                           // human lines, ordered by severity
  path: string[];                              // ['caps:1/2','rules:7/12','exception:1','max=review']
};
type RuleHit = { ruleId: string; title: string; action: Action; priority: number; predicate: string; actual: Record<string, number|string|boolean>; reason: string };
```

`actual` is what makes the simulator legible: `{"monthlySpend": 890000, "amount": 248000, "cap": 1000000}` → "monthly spend $8,900 + $2,480 exceeds $10,000". `path` is a compact audit trail for the flipped-transaction table.

## 5. Versioning & diff

- **Immutable versions**: every save inserts a new `PolicyVersion` row (JSON snapshot + `contentHash` of canonical JSON); no in-place edits. Rule `id`s are stable across versions, so identity-based diff works.
- **Status machine**: `draft → active → archived`; exactly one active per policy; publish = atomic swap (old → archived, new → active). Drafts are simulatable; archived versions stay readable/replayable. Publish validates: unique ids, caps > 0, valid enums, non-empty `when`, no allow/block overlap.
- **Pinning**: every `Decision` and simulation run stores `policyVersionId` (+ `datasetId`, `featureVersion`); a run is reproducible and re-running yields identical output.
- **Structural diff** (not textual), keyed by rule id:

| Op | Example |
|---|---|
| added / removed | `rules[R9]` added; `rules[R4]` removed |
| changed | `rules[R1].when.amount.gt: 40000 → 25000`; `rules[R1].then.action: review → deny` |
| toggled | `rules[R7].enabled: true → false` |
| moved | `rules[R2].priority: 30 → 10` (display-only; flagged neutral) |
| limits | `limits.perTransaction.amount: 250000 → 200000`; `limits.category.meals: unset → {amount: 7500}` |

- **Semantic labelling** per change: `tightened` (severity up, cap/threshold down, rule enabled) / `loosened` (inverse) / `neutral` (rename, reason text, priority). Summary: `{added, removed, changed, tightened, loosened}` — this feeds the optimizer's "what changed vs baseline" panel.

## 6. Metrics, formulas, ground truth

Let `T` = all transactions in scope, `A/R/D` = decided allow/review/deny, `label ∈ {allow, review, deny}` = expected action on a hidden oracle policy.

| Metric | Formula | Unit |
|---|---|---|
| Auto-approval rate | `count(A) / count(T)` (also `sum(A) / sum(T)`) | % |
| Manual review count / rate | `count(R)` ; `count(R) / count(T)` | count, % |
| Denied count / $ | `count(D)` ; `sum(D)` | count, USD |
| False approval count / $ | `count(allow ∧ label ≠ allow)` ; `sum(...)` | count, USD |
| Bad-approval rate | `falseApprovals / count(A)` | % |
| False rejection count | `count(decision ∈ {review,deny} ∧ label = allow)` | count |
| False denial count | `count(deny ∧ label = allow)` (subset of false rejection) | count |
| Review cost | `count(R) × costPerReview + count(D) × costPerDeny` (defaults $12 / $2) | USD |
| Review precision | `count(review ∧ label ≠ allow) / count(R)` | % |
| Risk catch rate (coverage) | `count(decision ≠ allow ∧ label ≠ allow) / count(label ≠ allow)` | % |
| Rule coverage | `count(≥1 non-cap rule matched) / count(T)` | % |

Ground truth: the deterministic synthetic generator emits, per transaction, `label.expected` + `label.reasons[]` from a hidden oracle policy plus 5–8% injected true violations (duplicate charge, off-policy vendor, split purchase just under a cap, after-hours, foreign merchant). Labels are produced independently of the policy under test — otherwise false approvals/rejections are tautological. The optimizer never sees labels; only the scoring harness does. Objective example: minimize `reviewCount` subject to `falseApproval$ ≤ 1.05 × baseline` and `deniedCount ≤ 1.10 × baseline`.

## 7. MVP vs deferred

| Area | MVP (3 days) | Deferred |
|---|---|---|
| Policy model | global caps + dept/seniority overrides; 13 condition fields; 3 actions; review-only exceptions; 2–3 approval levels | per-user caps, multi-entity/cost-centre, effective dates, policy inheritance, custom fields, per-diem/mileage, MCC ranges |
| Evaluation | pure severity-max evaluator, cap hits, disabled rules, deterministic features | separation of duties, delegation/out-of-office, pre-spend requests, notifications, card-network auth vs capture |
| Versioning | immutable versions, draft/active/archived, structural diff, pinned runs | publish approvals, rollback/merge UI, as-of replay, audit export |
| Simulator | full replay, flipped transactions, per-rule explanation, version compare | incremental/sampled replay, live stream what-if |
| Optimizer | 6–10 numeric knobs (caps, meal cap, velocity count, near-cap pct), hill climb, 2 constraints, async job | multi-objective Pareto, rule-structure search, ML surrogate, LLM rule authoring |
| Data / ops | USD, 12 mo, 20–50k txns, 100 employees, 200 merchants, fixed seed, single org, no auth | FX, receipts/OCR, ERP/HRIS sync, multi-tenant, SSO/RBAC |

## 8. Example policy: 12 rules, 5 transactions

Limits: `perTransaction $2,500 deny`; `monthly $10,000 review (finance)`; `category.meals $75 review (manager)`; `department.engineering.perTransaction $3,000`; `department.sales.category.meals $150 review (department_head)`; `seniority.exec {perTransaction $5,000, monthly $25,000}`. Exceptions: approved vendors (AWS, Slack, Notion, Figma) → `overrides:'review'`.

| ID | When | Then | Intent |
|---|---|---|---|
| R1 | `amount.gt 20000 ∧ category = meals` | deny | hard meal cap |
| R2 | `category ∈ {gambling, crypto, alcohol, cash_advance}` | deny | blocked categories |
| R3 | `merchantId ∈ blocked[]` | deny | blocked merchants |
| R4 | `category = saas` | review (manager) | new SaaS vendor; approved-vendor exception suppresses |
| R5 | `localTime outside 07:00–21:00` | review (manager) | after-hours spend |
| R6 | `weekdays ⊆ {sat,sun} ∧ category ∈ {meals, entertainment}` | review (manager) | weekend social |
| R7 | `velocity.count ≥ 5 in 24h` | review (finance) | card testing / split purchases |
| R8 | `nearCapPct 0.05` | review (finance) | structuring just under the cap |
| R9 | `countryMismatch` | review (finance) | foreign merchant |
| R10 | `amount.gt 1000000 ∧ category = ads` | review (manager → finance) | two-level approval demo |
| R11 | `department = sales ∧ category ∈ {meals, entertainment} ∧ amount.gt 30000` | review (department_head) | sales override |
| R12 | `duplicateWithinHours 48` | review (manager) | duplicate charge |

| Txn | Employee | Merchant (category/country) | Amount | Local time | Context | Expected decision |
|---|---|---|---|---|---|---|
| T1 | E-1042 eng / ic / US | AWS (saas / US) | $980 | Tue 14:05 | approved vendor; monthly SaaS $2,400 | **allow** — R4 suppressed by exception, no cap hit |
| T2 | E-2087 sales / manager / US | Nobu (meals / US) | $180 | Fri 21:40 | monthly meals $610 | **review** — sales meals cap $150 (dept override of the $75 cap) + R5 after-hours; approvals department_head + manager |
| T3 | E-3011 ops / ic / US | Binance (crypto / US) | $1,900 | Wed 11:00 | blocked category + blocked merchant | **deny** — R2 + R3, 2 hits, no approvals |
| T4 | E-1001 finance / director / US | Delta (travel / US) | $2,480 | Mon 09:00 | monthly travel $8,900 | **review** — R8 near-cap ($2,375–$2,499) + monthly cap $11,380 > $10,000 |
| T5 | E-4055 eng / ic / US | Grab (transport / SG) | $180 | Sat 23:20 | travel abroad | **review** — R5 after-hours + R9 country mismatch |

## Sources

Ramp: [1] https://docs.ramp.com/developer-api/v1/spend-controls · [2] https://support.ramp.com/setting-up-spend-request-approvals · [3] https://support.ramp.com/setting-up-category-and-merchant-restrictions · [4] https://ramp.com/answers/policy-enforcement/policy-rules-interact-with-spend-limits · [5] https://ramp.com/answers/expense-policies/admins-view-history-expense-policy
Brex: [6] https://www.brex.com/support/policy-rule-builder · [7] https://www.brex.com/support/manage-budgets-and-spend-limits · [8] https://www.brex.com/support/brex-merchant-categories
Stripe: [9] https://docs.stripe.com/issuing/controls/spending-controls · Visa: [10] https://developer.visa.com/docs/visa-commercial-fraud-solutions/visa-commercial-payment-controls-vpc (rule codes: .../visa-commercial-payment-controls-vpc-rule-codes)
Mastercard: [11] https://developer.mastercard.com/commercial-connect-api/documentation/api-reference/card-controls/ · Spendesk: [12] https://helpcenter.spendesk.com/en/articles/10484826-expense-category-policies · [13] https://www.spendesk.com/platform/spend-controls/
Airbase: [14] https://info.airbase.com/hubfs/LP_Download_Assets/Advanced-Approvals.pdf · Emburse: [15] https://help.cards.emburse.com/hc/en-us/articles/44369905318797-Expense-Policies-Introduction

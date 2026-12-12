# policy-evaluation Specification

## Purpose

Decides one transaction deterministically and returns a complete explanation of every limit, rule, and suppression that affected the result.

## Requirements

### Requirement: Evaluation ignores outcome labels

The evaluator SHALL decide each transaction from policy context only: transaction identity and amount, employee and department attributes, merchant attributes, time, and precomputed features. It SHALL NOT read `riskOutcome`, `riskType`, `outcomeSource`, or `labelMaturedAt`; those labels SHALL be used only by metrics and optimizer scoring.

#### Scenario: Labels are absent from policy context

- **WHEN** a transaction is evaluated
- **THEN** the decision depends only on policy inputs and not on its outcome label

#### Scenario: Label changes do not change the decision

- **WHEN** two transactions have identical policy inputs but different outcome labels
- **THEN** they receive the same action and explanation

### Requirement: Limits deny or review

For each of the four limits, the system SHALL deny when the measured amount is greater than the cap and SHALL review when the amount is at or above `cap × (1 - nearCapPct)` but not over the cap. The per-transaction limit SHALL measure the current amount; the employee-monthly, department-monthly, and employee-category-monthly limits SHALL measure spend inclusive of the current transaction.

#### Scenario: Amount over the cap is denied

- **WHEN** the per-transaction amount is greater than the per-transaction cap
- **THEN** the decision is deny and the limit check is failed with severity deny

#### Scenario: Amount in the near-cap band is reviewed

- **WHEN** the amount is below the cap but at or above the near-cap threshold
- **THEN** the decision is review and the limit check is failed with severity review

#### Scenario: Amount below the band passes

- **WHEN** the amount is below the near-cap threshold
- **THEN** the limit check passes and contributes no hit

### Requirement: Blocked categories are denied

The system SHALL deny a transaction when its merchant category matches any blocked category, compared case-insensitively. The blocked-category check SHALL take precedence over review rules and SHALL NOT be suppressed by the approved-vendor bypass.

#### Scenario: Blocked category is denied

- **WHEN** a transaction's merchant category is blocked
- **THEN** the decision is deny and the blocked-category check is failed

#### Scenario: Category match is case-insensitive

- **WHEN** a blocked category is written with different letter casing than the merchant category
- **THEN** the system still treats it as a match

### Requirement: Review rules add review hits

The system SHALL add a review hit when any enabled rule fires: after-hours when the UTC hour is before 07:00 or at or after 20:00; weekend; foreign merchant when merchant and employee countries differ; new merchant when the employee has no prior purchase there; velocity when the 24-hour count reaches its limit or the 7-day count reaches its limit; duplicate when the 48-hour duplicate count reaches its threshold; or outlier when the absolute z-score reaches its threshold.

#### Scenario: After-hours rule fires

- **WHEN** a transaction occurs at 23:00 UTC and the after-hours rule is enabled
- **THEN** the decision includes a review hit for after hours

#### Scenario: Velocity rule fires on either window

- **WHEN** the 24-hour count reaches its limit or the 7-day count reaches its limit
- **THEN** the decision includes a review hit for velocity

#### Scenario: Duplicate rule uses the 48-hour count

- **WHEN** the 48-hour duplicate count reaches the configured threshold
- **THEN** the decision includes a review hit for duplicate

#### Scenario: Outlier rule uses absolute z-score

- **WHEN** the absolute amount z-score reaches the configured threshold
- **THEN** the decision includes a review hit for outlier

### Requirement: Approved-vendor bypass suppresses selected reviews

When the approved-vendor bypass is enabled and the merchant is an approved vendor, the system SHALL suppress after-hours, weekend, foreign-merchant, and new-merchant review hits. It SHALL NOT suppress limit hits, blocked-category denials, velocity, duplicate, or outlier hits.

#### Scenario: Selected review rules are suppressed

- **WHEN** an approved-vendor transaction triggers after-hours, weekend, foreign-merchant, or new-merchant rules
- **THEN** those hits are marked suppressed and do not affect the final action

#### Scenario: Other checks are not suppressed

- **WHEN** an approved-vendor transaction triggers a limit, blocked category, velocity, duplicate, or outlier check
- **THEN** that hit still affects the final action

### Requirement: Final action uses maximum severity

The system SHALL choose the final action as the maximum severity among unsuppressed hits: deny over review over allow. It SHALL report the first deny as the primary hit, otherwise the first review, and otherwise no primary hit. A review decision SHALL carry a review tier of `manager` for limit, after-hours, weekend, or new-merchant hits and `finance` for foreign-merchant, velocity, duplicate, or outlier hits; allow and deny SHALL carry no review tier.

#### Scenario: Deny outranks review

- **WHEN** a transaction has both a deny hit and a review hit
- **THEN** the final action is deny and the primary hit is the deny

#### Scenario: Review tier follows the primary hit

- **WHEN** the primary hit is a velocity rule
- **THEN** the review tier is finance

### Requirement: Every check is explained

A decision SHALL include an evaluation entry for every limit and rule with an id, label, kind, status (`passed`, `failed`, or `suppressed`), actual value, threshold, and message. It SHALL also include matched and suppressed hits, approvals, a review tier, and a reason; a transaction with no hits SHALL use the reason `Within policy`.

#### Scenario: Drawer can show all checks

- **WHEN** a client opens a decision's detail
- **THEN** it can list every check, including passed checks, with actual and threshold values

#### Scenario: Suppressed hits are visible

- **WHEN** an approved-vendor bypass suppresses a hit
- **THEN** the decision lists the hit as suppressed rather than omitting it

### Requirement: Single-transaction evaluation endpoint

`GET /api/evaluate` SHALL accept `policyVersionId` and `transactionId` and return the feature row, the full decision, and the policy version metadata. A missing query parameter SHALL return 400; an unknown policy version or transaction SHALL return 404.

#### Scenario: Detail endpoint returns the full decision

- **WHEN** a client requests an existing transaction with an existing policy version
- **THEN** the response contains the row, the decision, and the policy version

#### Scenario: Missing parameters are rejected

- **WHEN** a client omits `policyVersionId` or `transactionId`
- **THEN** the system returns 400

### Requirement: Evaluation is deterministic

The evaluator SHALL be a pure function of policy context and configuration. The same inputs SHALL produce the same action and explanation, and evaluation SHALL NOT depend on wall-clock time, randomness, or external I/O. The action-only fast path used by the optimizer SHALL return the same action as the full evaluator.

#### Scenario: Repeated evaluation is identical

- **WHEN** the same transaction and policy version are evaluated twice
- **THEN** the action and explanation are identical

#### Scenario: Fast path agrees with full evaluation

- **WHEN** the action-only path and the full evaluator evaluate the same transaction
- **THEN** they return the same action

### Requirement: Risk-engine score does not affect evaluation

In this build the evaluator SHALL NOT read `riskScore`, `riskEngineVersion`, or `riskScoreAsOf`; no policy rule references them. Changing the score SHALL NOT change a decision or its explanation.

#### Scenario: Score changes do not change decisions

- **WHEN** two transactions have identical policy inputs but different risk scores
- **THEN** they receive the same action and explanation

#### Scenario: No policy rule references the score

- **WHEN** the fixed policy schema is inspected
- **THEN** it contains no risk-score condition or threshold

### Requirement: Hypothetical transaction evaluation

`POST /api/evaluate` SHALL accept a policy version id and a complete policy context covering every evaluator input. It SHALL return the decision, every check, and the policy version metadata, without creating a feature row or transaction. Labels and risk-score fields SHALL NOT be accepted or read. Invalid payloads SHALL return 400 and unknown versions 404.

#### Scenario: Hypothetical transaction is evaluated

- **WHEN** a client posts a valid context and policy version
- **THEN** the response contains the action, reason, evaluations, matched hits, and policy version

#### Scenario: Context covers the evaluator inputs

- **WHEN** a client posts a context
- **THEN** identity, occurrence time, amount and currency, employee and department attributes, merchant attributes, approved-vendor, spend aggregates, counts, z-score, and flags are validated

#### Scenario: Nothing is persisted

- **WHEN** a hypothetical evaluation completes
- **THEN** no transaction or feature row is created

#### Scenario: Labels are not accepted

- **WHEN** the payload includes outcome labels or risk-score fields
- **THEN** the evaluator ignores or rejects them and the decision remains label-blind

#### Scenario: Invalid request is rejected

- **WHEN** the context is malformed or the policy version does not exist
- **THEN** the endpoint returns 400 or 404

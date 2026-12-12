# Spec Delta

## ADDED Requirements

### Requirement: Compare reports metric deltas

The compare screen SHALL report, for the `from` (baseline) and `to` versions, the review rate, bad-approval rate, false-rejection rate, deny rate, and review cost with the delta between them. Rate deltas SHALL be shown in percentage points as `+/- y pp vs baseline (x%)`, where `x` is the baseline value. Review cost SHALL show the absolute and relative delta against the baseline cost.

#### Scenario: A rate increases

- **WHEN** the `to` review rate is higher than the `from` rate
- **THEN** the screen shows a positive delta in percentage points and the baseline percentage

#### Scenario: A rate decreases

- **WHEN** the `to` bad-approval rate is lower than the `from` rate
- **THEN** the screen shows a negative delta in percentage points and the baseline percentage

#### Scenario: No change is explicit

- **WHEN** a metric is equal in both versions
- **THEN** the delta reads `0.0 pp` rather than being omitted

#### Scenario: Missing metrics are handled

- **WHEN** either version has no stored metrics
- **THEN** the panel reports the missing metrics instead of rendering a fake delta

#### Scenario: Cost delta is explicit

- **WHEN** both versions have review cost metrics
- **THEN** the panel shows the absolute and relative cost delta

# Spec Delta

## ADDED Requirements

### Requirement: Optimizer accept opens the created draft

After accepting a candidate, the optimizer screen SHALL navigate to the created draft version page at `/policies/:id/v/:version`. If the draft cannot be created, the screen SHALL stay on the optimizer and show the error. The created draft SHALL remain listed in the policy version history.

#### Scenario: Accept opens the draft

- **WHEN** an operator accepts a candidate and the version is created
- **THEN** the screen navigates to that draft's version page

#### Scenario: Failure does not navigate

- **WHEN** the draft creation fails
- **THEN** the optimizer stays open and displays the error

#### Scenario: Draft remains in history

- **WHEN** the operator returns to the policy page
- **THEN** the created draft is listed with its version and status

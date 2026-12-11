# product-presentation Specification

## Purpose

Defines how the application presents itself to users: capability-oriented copy, no demo framing, and strengths in the footer instead of a list of missing features.

## Requirements

### Requirement: User-facing copy avoids demo framing

All user-visible text SHALL describe the product's actual data and behavior. It SHALL NOT call the product, its dataset, its reset action, its editor, or its screens a demo, and it SHALL NOT present missing features as product copy.

#### Scenario: Reset and editor copy describe the product

- **WHEN** the reset action, policy editor, or policies screens render
- **THEN** their copy describes the dataset and schema without demo framing

#### Scenario: Seeded policy description is product-facing

- **WHEN** the sandbox is seeded or reset
- **THEN** the active policy description is product-facing and does not call it a demo

#### Scenario: Static copy audit is clean

- **WHEN** the user-visible strings under `src/` are scanned for demo framing or non-goal phrasing
- **THEN** no matching copy remains

### Requirement: Footer states system strengths

The global footer SHALL state system strengths, such as deterministic replay, explainable decisions, and versioned policies. It SHALL NOT enumerate missing features such as authentication or production payments.

#### Scenario: Footer shows strengths

- **WHEN** the application shell renders
- **THEN** the footer lists the system's capabilities

#### Scenario: Footer omits non-goals

- **WHEN** the footer copy is inspected
- **THEN** it does not mention missing authentication or production payments

### Requirement: Dashboard transaction section is framed as policy cases

The dashboard transaction section SHALL present its curated transactions as policy cases. Its eyebrow SHALL label the selection and its heading SHALL name the content in product-facing language; neither SHALL use "Story rows" or demo framing.

#### Scenario: Eyebrow labels the selection

- **WHEN** the dashboard renders the transaction section
- **THEN** the eyebrow labels the curated transactions as policy cases

#### Scenario: Heading names the content

- **WHEN** the transaction section renders
- **THEN** the heading names the transactions rather than a demo or internal dataset term

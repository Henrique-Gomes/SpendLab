# Spec Delta

## ADDED Requirements

### Requirement: Master data is readable for the transaction builder

`GET /master-data` SHALL return the ledger's departments, employees, and merchants with the fields needed to build a transaction: IDs, names, department, seniority, country, merchant category/country, and approved-vendor status. The endpoint SHALL be read-only, unauthenticated in the sandbox, and SHALL return 503 when the ledger database is unavailable. It SHALL NOT expose credentials or mutate master data.

#### Scenario: Seeded master data is listed

- **WHEN** a client reads `/master-data` after seeding
- **THEN** the seeded departments, employees, and merchants are returned with the transaction-builder fields

#### Scenario: The listing is read-only

- **WHEN** the transaction builder reads master data
- **THEN** no employee, merchant, or department is created or modified by the read

#### Scenario: Database failure is visible

- **WHEN** the ledger database is unavailable
- **THEN** the endpoint returns 503 with the stable error envelope

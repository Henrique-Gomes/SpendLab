# architecture-documentation Specification

## Purpose

Define the committed Mermaid architecture documentation for the current web + ledger + simopt system with Postgres and ClickHouse: the current topology, deployment, components, ingestion and behavior flows, data model, API inventory, current/historical/future distinctions, and source links.

## Requirements

### Requirement: Current containers and components are diagrammed

`docs/architecture.md` SHALL contain Mermaid diagrams for the current system context and containers and for the current code components. The container diagram SHALL show the browser, the web app, the ledger service, the simulator/optimizer service, the three Postgres stores, the ClickHouse analytics store, and the one-shot `init`.

#### Scenario: Reader finds the current topology

- **WHEN** a reader opens the architecture page
- **THEN** the browser, web, ledger, simopt, `db-ledger`, `db-queue`, `db-control`, ClickHouse, and `init` are visible without reading the research notes, with `db-queue` marked as queue transport and no `db-analytics` store shown

#### Scenario: Components are locatable

- **WHEN** a reader wants to know where ingestion, evaluation, simulation, optimization, or seeding lives
- **THEN** the component diagram identifies the web pages plus its rewrite/proxy and service helpers, the ledger intake, seed, publisher, health, and reset, the simopt consumer, policy API, simulation, evaluation, optimization, data summary, health, drain, and reset, `packages/domain`, `packages/optimizer`, and the ClickHouse client, and links their source paths

### Requirement: Current deployment is diagrammed

The architecture page SHALL contain a Mermaid deployment diagram of the current local stack: the eight Compose services, the published host ports, the internal service ports, the named volumes, and the four `Dockerfile` build targets.

#### Scenario: Deployment is explicit

- **WHEN** a reader wants to run or explain the local stack
- **THEN** the diagram shows the host ports `3000`, `5433`, `5434`, `5435`, and `8123`, the internal `4010` and `4020`, the store volumes, and the `web`, `ledger`, `simopt`, and `init` targets

### Requirement: Ingestion data flow is diagrammed

The architecture page SHALL contain a Mermaid diagram of the ingestion data flow: the ledger's commit-then-publish seam, the pg-boss `TransactionCreated` v1 queue, the simopt consumer's ordered micro-batches, the ClickHouse `policy_feature_rows` and `ingest_state` writes, the `FINAL` read path, and the lag read against the ledger.

#### Scenario: Ingestion is explainable

- **WHEN** a reader follows the ingestion diagram
- **THEN** the commit before publish, the accepted loss, the `FINAL` dedupe, and the watermark and lag are clear

### Requirement: Behavior flows are diagrammed

The architecture page SHALL contain Mermaid diagrams for the evaluation order, the simulation request, the optimizer run and accept flow, and the policy-version lifecycle. The evaluation diagram SHALL reflect the limit, category, and rule checks and max-severity aggregation. The optimizer diagram SHALL show the current target set, the bad-approval measure, the caps, and the minimum reductions.

#### Scenario: Evaluation is explainable

- **WHEN** a reader follows the evaluation diagram
- **THEN** the four limits, the blocked-category check, the seven review rules, the approved-vendor suppression, and the final max-severity action match the evaluation spec

#### Scenario: Simulation and optimization are separable

- **WHEN** a reader compares the simulation and optimizer diagrams
- **THEN** the synchronous request/response, the target and measure, the caps, and the accept-as-draft boundary are clear

#### Scenario: Lifecycle is visible

- **WHEN** a reader follows the lifecycle diagram
- **THEN** draft, active, and archived states and the one-active rule are clear

### Requirement: Data model relationships are diagrammed

The architecture page SHALL contain a Mermaid data-model diagram of the relationships across `db-ledger`, `db-control`, and ClickHouse, and SHALL state that cross-store relationships are logical rather than foreign keys. It SHALL link the authoritative schema for each store and SHALL NOT present a `db-analytics` store as current.

#### Scenario: Relationships are visible

- **WHEN** a reader asks how a transaction relates to a feature row or how a policy relates to its versions
- **THEN** the data-model diagram answers it and links the schema that defines the fields

#### Scenario: Store ownership is unambiguous

- **WHEN** a reader inspects the data-model diagram
- **THEN** each entity is attributed to its owning service and store, and no retired analytics store appears

### Requirement: Diagrams are text-based Mermaid sources

Architecture diagrams SHALL be committed as Mermaid blocks in Markdown. The repository SHALL NOT
require an SVG generator, a diagram build step, or a binary diagram asset for the architecture page.

#### Scenario: Diagram changes are reviewable

- **WHEN** an architecture diagram changes
- **THEN** the change appears as a text diff in the Markdown file

#### Scenario: No build dependency is added

- **WHEN** the documentation is read or built
- **THEN** no Mermaid CLI, image export, or additional package is required

### Requirement: Current, historical, and future are distinct

The architecture page SHALL label the implemented topology as current, SHALL label the pre-split and Postgres-analytics layouts as historical, and SHALL point future options at `docs/backlog.md`. The historical section SHALL link the archived `split-ledger-and-simopt` and `adopt-clickhouse-analytics` changes.

#### Scenario: Historical is not confused with current

- **WHEN** a reader opens the historical section
- **THEN** the page states that the layout is no longer running and links the archived changes

#### Scenario: No archived change is presented as planned

- **WHEN** a reader looks for the split or the ClickHouse topology
- **THEN** the page describes both as implemented and archived under the historical section, not as planned work

#### Scenario: Future work is not drawn as topology

- **WHEN** a reader looks for upcoming work
- **THEN** the page points at `docs/backlog.md` instead of presenting a future diagram as current

### Requirement: API surface is inventoried

The architecture page SHALL list every current endpoint with its owner, HTTP method, path, purpose,
and owning capability, covering the web rewrites and proxy, the simopt endpoints, the ledger
endpoints, and the ClickHouse bootstrap command. It SHALL state that the API is internal and that a
machine-readable OpenAPI document is deferred, including the revisit trigger. The inventory SHALL name
the route module each entry comes from.

#### Scenario: Route inventory is complete

- **WHEN** a route handler is added or removed
- **THEN** the inventory is updated in the same change

#### Scenario: OpenAPI decision is explicit

- **WHEN** a reader looks for an OpenAPI file
- **THEN** the page explains that OpenAPI is deferred, why, and what would trigger revisiting it, and points to the inventory and the decision record

### Requirement: Diagrams track the contract

The architecture page SHALL link `openspec/specs/`, the ledger and control Prisma schemas, the
ClickHouse DDL, and the route modules as its sources. It SHALL state that it is explanatory and not a
behavior contract. When a behavior, schema, route, or Compose service changes, the affected diagram
SHALL be updated in the same change.

#### Scenario: Sources are linked

- **WHEN** a reader needs authoritative detail
- **THEN** the page links the specs, schemas, and route modules instead of duplicating them

#### Scenario: Staleness is prevented

- **WHEN** a change alters evaluation, ingestion, simulation, optimization, the schema, or the API surface
- **THEN** the change updates the affected diagram and inventory or states why they are unchanged

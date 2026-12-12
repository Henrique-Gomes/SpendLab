# Spec Delta

## ADDED Requirements

### Requirement: Current architecture is diagrammed

`docs/architecture.md` SHALL contain Mermaid diagrams for the current system context and containers, the code components, and the local deployment. The container diagram SHALL show the browser, the Next.js application, Postgres, the Compose `init` and `web` services, and the database volume. The component diagram SHALL show the App Router pages, route handlers, domain modules, simulation, optimizer, seed, and Prisma boundary.

#### Scenario: Reader finds the current topology

- **WHEN** a reader opens the architecture page
- **THEN** the implemented one-app/one-Postgres topology is visible without reading the research notes

#### Scenario: Components are locatable

- **WHEN** a reader wants to know where evaluation, simulation, optimization, or seeding lives
- **THEN** the component diagram and its links identify the corresponding paths

#### Scenario: Deployment is explicit

- **WHEN** a reader wants to run or explain the local stack
- **THEN** the deployment diagram shows the `db`, `init`, and `web` services, the host ports, and the database volume

### Requirement: Behavior flows are diagrammed

The architecture page SHALL contain Mermaid diagrams for the evaluation order, the simulation request, the optimizer run and accept flow, the policy-version lifecycle, and the data model relationships. The evaluation diagram SHALL reflect limits, blocked categories, rule reviews, approved-vendor suppression, and max-severity aggregation. The data diagram SHALL show key relationships and link to `prisma/schema.prisma` for fields.

#### Scenario: Evaluation is explainable

- **WHEN** a reader follows the evaluation diagram
- **THEN** the order and the final max-severity action match the evaluation spec

#### Scenario: Simulation and optimization are separable

- **WHEN** a reader compares the simulation and optimizer diagrams
- **THEN** the synchronous request/response and the accept-as-draft boundary are clear

#### Scenario: Lifecycle is visible

- **WHEN** a reader follows the lifecycle diagram
- **THEN** draft, active, and archived states and the one-active rule are clear

### Requirement: Diagrams are text-based Mermaid sources

Architecture diagrams SHALL be committed as Mermaid blocks in Markdown. The repository SHALL NOT require an SVG generator, a diagram build step, or a binary diagram asset for the architecture page.

#### Scenario: Diagram changes are reviewable

- **WHEN** an architecture diagram changes
- **THEN** the change appears as a text diff in the Markdown file

#### Scenario: No build dependency is added

- **WHEN** the documentation is read or built
- **THEN** no Mermaid CLI, image export, or additional package is required

### Requirement: Current and planned topologies are distinct

The architecture page SHALL label the implemented topology as current and SHALL label the split/ClickHouse topology as planned and not implemented. The planned section SHALL link the active `split-ledger-and-simopt` and `adopt-clickhouse-analytics` changes. A planned diagram SHALL NOT be presented as current behavior.

#### Scenario: Current is not confused with planned

- **WHEN** a reader opens the planned topology section
- **THEN** the page states that the split and ClickHouse stores are not implemented and links the active changes

#### Scenario: Planned variants are clear

- **WHEN** the split change and the ClickHouse change are compared
- **THEN** the page shows the split-only analytics store and the ClickHouse replacement, or clearly states which variant is shown

### Requirement: API surface is inventoried

The architecture page SHALL list every current route handler with its HTTP method, path, purpose, and owning capability. It SHALL state that the API is internal and that a machine-readable OpenAPI document is deferred; the inventory is the current reference.

#### Scenario: Route inventory is complete

- **WHEN** a route handler is added or removed
- **THEN** the inventory is updated in the same change

#### Scenario: OpenAPI decision is explicit

- **WHEN** a reader looks for an OpenAPI file
- **THEN** the page explains that OpenAPI is deferred and points to the inventory and the decision record

### Requirement: Diagrams track the contract

The architecture page SHALL link `openspec/specs/`, `prisma/schema.prisma`, the route handlers, and the active changes as its sources. It SHALL state that it is explanatory and not a behavior contract. When a behavior, schema, or route changes, the affected diagram SHALL be updated in the same change.

#### Scenario: Sources are linked

- **WHEN** a reader needs authoritative detail
- **THEN** the page links the specs, schema, and route handlers instead of duplicating them

#### Scenario: Staleness is prevented

- **WHEN** a change alters evaluation, simulation, optimization, the schema, or the API surface
- **THEN** the change updates the affected diagram or states why the diagram is unchanged

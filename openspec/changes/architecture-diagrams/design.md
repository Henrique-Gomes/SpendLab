# Design

## Context

See `proposal.md` — Why. The current system is one Next.js 16 App Router application with Prisma 6 and Postgres 16. Compose runs `db`, a one-shot `init` that migrates and seeds, and a standalone `web` service. The current API has 11 route handlers; the UI and e2e are the only clients. The split and ClickHouse changes are active planning changes, not implemented. `docs/` is explanatory context; `openspec/specs/` is authoritative.

## Goals / Non-Goals

**Goals:**

- One current architecture page that is useful without reading the research notes.
- Diagrams that are text-diffable and need no build step.
- A clear boundary between implemented and planned topology.
- A low-maintenance API inventory instead of a drifting machine-readable spec.

**Non-Goals:**

- No OpenAPI document, generated client, or contract test in this change.
- No SVG, Draw.io, or diagram CLI/build pipeline.
- No runtime, API, schema, seed, or evaluation changes.
- No implication that the planned split/ClickHouse changes are implemented.

## Decisions

### One Markdown page with Mermaid blocks

Use `docs/architecture.md` with `flowchart`, `sequenceDiagram`, `stateDiagram-v2`, and `erDiagram` blocks. Mermaid is readable in GitHub and most editors, reviews as a text diff, and needs no image export. A generated SVG would add a build artifact and a drift point.

Alternatives: hand-maintained SVG (hard to review); Draw.io files (binary-ish, external tool); a docs site generator (more infrastructure than the repo needs).

### Diagram set and source mapping

| Diagram | Shows | Source |
| --- | --- | --- |
| System context/containers | Browser → web → db, init, volume | `docker-compose.yml`, README |
| Components | Pages, routes, domain, sim, optimizer, seed, Prisma | `AGENTS.md` map, `src/` |
| Evaluation flow | Limits, blocked categories, rule reviews, approved-vendor suppression, max severity | `openspec/specs/policy-evaluation` |
| Simulation sequence | Version + asOf → feature rows → evaluator → metrics/decisions | `policy-simulation` spec, `src/lib/sim` |
| Optimizer sequence | Baseline + rows → search → result → accept draft | `policy-optimization` spec, `src/lib/optimizer` |
| Lifecycle | Draft → active → archived; one active | `policy-management` spec |
| ER | Key relationships among ledger, policy, feature, outcome tables | `prisma/schema.prisma` |
| Deployment | Compose `db`/`init`/`web`, host ports, volume | `docker-compose.yml` |
| Data/label flow | Seed → transactions/features/outcome events → derived labels → metrics | README, `policy-evaluation`, outcome labels |

Alternatives: one giant diagram (unreadable); a diagram per capability (fragmentation); no ER diagram (schema relationship questions remain).

### Current and planned are separate sections

The current section shows exactly the implemented topology: one Next.js app, one Postgres, no queue, no service split. The planned section shows the split + ClickHouse target, derived from the active changes, with a banner that it is not implemented. The split-only variant uses a Postgres analytics store; the ClickHouse change replaces it. The page links both active changes instead of duplicating their designs.

Alternatives: only planned diagrams (misleading); only current diagrams (the user’s planned architecture story is missing); mixing them with status badges (too easy to misread).

### API inventory instead of OpenAPI

The page lists the 11 current routes with method, path, purpose, and owning capability. OpenAPI is deferred because the API is internal, the payloads are Prisma/domain-shaped, a hand-written spec would drift, there is no generator or validator in the stack, and the planned split will move the service boundary. If an external consumer or generated client appears, the preferred path is generating OpenAPI from the request schemas at that boundary, not maintaining a second static contract for the monolith.

Alternatives: a static `docs/openapi.yaml` now (drift); zod-to-openapi on the monolith (a new dependency and build step); spec-first handlers (a route rewrite with no current consumer).

### Maintenance rule

The page is explanatory, not a contract. Every current diagram links its authoritative source. When a spec, schema, or route changes, the same change updates the affected diagram. The planned section is updated or removed when the split/ClickHouse changes are applied or abandoned. `openspec validate --all` checks the documentation delta; Mermaid rendering is a manual task.

## Risks / Trade-offs

- **Diagram drift** → source links and the “update in the same change” rule; the diagrams stay intentionally high-level.
- **Mermaid rendering differences** → use standard diagram types and avoid experimental features; review the rendered page in a Markdown preview.
- **Planned/current confusion** → separate sections, explicit banners, and links to active changes.
- **API inventory drift** → include it in the route-change task and check it against `find src/app/api`.
- **Docs as pseudo-spec** → the page states that specs and schema are authoritative.

## Migration Plan

1. Create `docs/architecture.md` with the current diagrams, then the planned section.
2. Add the API inventory and the OpenAPI decision.
3. Link the page from `docs/README.md`, `README.md`, and the `AGENTS.md` map; add the decision row.
4. Render-check the Mermaid blocks; run `openspec validate --all`.
5. No application or schema changes; rollback is a docs revert.

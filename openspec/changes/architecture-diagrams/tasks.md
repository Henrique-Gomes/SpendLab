# Tasks

## 1. Current architecture page

- [ ] 1.1 Create `docs/architecture.md` with the current system context/container and component diagrams; verify the paths and service names match the repository.
- [ ] 1.2 Add the evaluation flow, simulation sequence, optimizer sequence, and lifecycle diagrams; verify the evaluation order and one-active lifecycle against the specs.
- [ ] 1.3 Add the ER and local deployment diagrams; verify the relationships against `prisma/schema.prisma` and the Compose services/ports/volume.
- [ ] 1.4 Add the seed → feature/outcome → derived-label data-flow diagram; verify it does not imply labels are stored per row.

## 2. Planned topology and API inventory

- [ ] 2.1 Add the planned split-only and split + ClickHouse topology diagrams, clearly labeled not implemented and linked to the two active changes; verify no queue or service split is shown as current.
- [ ] 2.2 Add the current API inventory (method, path, purpose, owning capability) for all 11 route handlers; verify it against `find src/app/api -name route.ts`.
- [ ] 2.3 Add the OpenAPI-deferred explanation and record the decision in `docs/decisions.md`; verify the rationale and revisit trigger are stated.

## 3. Links and verification

- [ ] 3.1 Link the page from `docs/README.md`, `README.md`, and the `AGENTS.md` map; verify the links resolve.
- [ ] 3.2 Render-check every Mermaid block in a Markdown preview; verify the diagrams are readable and use no experimental syntax.
- [ ] 3.3 Run `openspec validate --all`; verify the documentation capability and existing specs pass. No runtime tests are required for a docs-only change.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green validation run.
- When `split-ledger-and-simopt` or `adopt-clickhouse-analytics` is applied or abandoned, update or remove the corresponding planned diagram.

# Tasks

## 1. OpenSpec baseline

- [x] 1.1 Add the project context and spec rules to `openspec/config.yaml`; verified `openspec instructions create --json` returns the context lines and the change validates strictly.
- [x] 1.2 Confirm the seven delta specs exist and the change status lists all seven paths; verified `openspec validate "establish-openspec-baseline" --strict` passes.
- [x] 1.3 Review each delta spec against the implementation; recorded discrepancies as follow-ups rather than inventing behavior; verified every mention of a worker, queue, `Run`, snapshot, activation, or approvals API is a negative constraint.

## 2. Docs context

- [x] 2.1 Create `docs/README.md` describing the hierarchy and linking the retained docs; verified every target exists.
- [x] 2.2 Create `docs/demo.md` with the current demo flow and numbers; verified the numbers match the specs and there is no worker, progress, cancel, or polling beat.
- [x] 2.3 Create `docs/decisions.md` from the older decision logs; kept current decisions and rejected alternatives, dropped async rows, fixed the baseline numbers.
- [x] 2.4 Create `docs/backlog.md` with the migration follow-ups and the status/revisit table; verified no historical row is presented as current.

## 3. Research and stale docs

- [x] 3.1 Create the ten new research files from the design disposition table and add a historical banner naming `openspec/specs/` as authoritative.
- [x] 3.2 Add the same banner to the five existing research files and keep their unique research.
- [x] 3.3 Delete the stale numbered docs and research files; verified `docs/` contains only `README.md`, `demo.md`, `decisions.md`, `backlog.md`, and `research/`.
- [x] 3.4 Keep `spec/` in place until the archive succeeds; verified all 17 files were intact before deletion.

## 4. Reference updates

- [x] 4.1 Update root `README.md`: point the Docs section at OpenSpec and `docs/`, remove the stale optimizer link, mark the ledger tables as schema-only, and add the OpenSpec commands.
- [x] 4.2 Update `AGENTS.md`: add the OpenSpec workflow, update the map table, keep the hard rules, and add the `--include=dev` note.
- [x] 4.3 Update `docs/README.md` and `docs/demo.md` to link only to retained files and OpenSpec; verified every target exists.

## 5. Validation

- [x] 5.1 Run `openspec validate --all` and the strict change validation; verified both pass and the change reports seven delta specs.
- [x] 5.2 Run the stale-term sweep; verified every hit is a negative constraint, rejected alternative, historical research note, or archive record.
- [x] 5.3 Run `npm run verify`; verified lint, unit tests, and the production build pass.
- [x] 5.4 Run `openspec doctor`; verified no project problems.

## Workflow follow-up

- Archived `establish-openspec-baseline` with spec sync; verified seven capability specs under `openspec/specs/`.
- Deleted the retired `spec/` directory; verified no live pointers remain.
- Re-ran `openspec validate --specs` and `npm run verify`; both pass.
- Reviewed the follow-ups in `docs/backlog.md` for the next OpenSpec change.

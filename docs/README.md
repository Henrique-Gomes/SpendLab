# Docs

`openspec/` is the source of truth for behavior. This directory holds context that is useful for demos, decisions, and future evolution, but it is not a behavior contract.

## Hierarchy

1. `openspec/specs/` — how the system behaves today. Authoritative.
2. `openspec/changes/` — planned changes and their delta specs.
3. `docs/demo.md` — the current click-by-click demo.
4. `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
5. `docs/decisions.md` — current decisions and rejected alternatives.
6. `docs/backlog.md` — deferred work and revisit triggers.
7. `docs/research/` — historical research, comparisons, and scale notes. Not authoritative.

`AGENTS.md` contains the operating rules for changing the code.

## OpenSpec commands

```bash
openspec list --specs       # current capabilities
openspec list               # in-flight changes
openspec validate --all     # validate specs and changes
openspec view               # dashboard
```

## Index

| File | Purpose |
| --- | --- |
| `demo.md` | Three-minute demo script using the current seed and optimizer result |
| `labels.md` | Outcome-event labels, the 90-day window, the risk-engine score, and assumptions |
| `decisions.md` | Current decisions, rejected alternatives, and upgrade paths |
| `backlog.md` | Deferred options, follow-ups, and revisit triggers |
| `research/` | Historical research; async-era assumptions are labeled |

## Historical research

The files in `research/` predate the stateless implementation. They are retained for rationale and scale thinking. Each file starts with a banner naming `openspec/specs/` as authoritative. Do not use them as a specification for current behavior.

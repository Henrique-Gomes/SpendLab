# Tasks

## 1. Accept redirect

- [x] 1.1 Update the optimizer accept handler to capture the created version and push `/policies/:id/v/:version`; verify with `npx tsc --noEmit`.
- [x] 1.2 Verify the error path keeps the operator on the optimizer with the error message.

## 2. Verification

- [x] 2.1 Exercise accept in the running app and verify the created draft page opens.
- [x] 2.2 Return to the policy page and verify the draft is listed with its version and status.
- [x] 2.3 Run `npm run verify` and `openspec validate --all`.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.

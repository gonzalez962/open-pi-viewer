# Clone polling and subagent activity

Branch: `fix/clone-polling-and-subagent-activity` from `origin/main` at `1b40bb4`. Trigger: risk item 4 (request scheduling) and independent evidence needed for the subagent publisher.
Scope: web clone monitoring and the reported subagent timeline append. No new dependency, transport, or change to authoritative subagent snapshots without producer evidence. Rollback: revert the isolated polling work unit.
Success: lower clone list traffic without losing prompt updates; reproduce the timeline loss and apply the smallest verified fix where it originates.

## Expected files

- T1: `src/features/projects/components/GitHubCloneJobs.tsx`, `tests/browser/github-clone-jobs.mjs`.
- T2: read-only until consecutive publisher updates identify the failing seam. No source edit surface authorized for this task yet.

## Specs

### S1 — Clone list request cadence [behavior]

> veo que list_github_clone_jobs se ejecuta mucho, y tambien los eventos no se estan mostrando correctamente al hacer append como que sobre escribe el listado en los eventos de los subagentes. analiza primero

> crea una rama nueva, actualiza la rama main desde remoto, y aplica los ajustes

> si no hay clones activos revisa mejor cada 60s

- **S1.1** Given the clone monitor has loaded an empty or terminal-only list, when 60 seconds elapse after the previous response, then it MUST request the list again without periodic requests before that point, including when hidden; while an active clone is present, the visible monitor retains fast updates.
- **S1.2** Given the monitor is hidden or the last request failed, when the fast polling interval elapses, then it MUST NOT poll at the visible active rate; returning to the visible page triggers a fresh view.
- **S1.3** Given a clone list request is still pending, when the monitor accepts one or more clones, then it MUST avoid overlapping list requests and perform one prompt follow-up when the pending request settles.

## Tasks

| ID | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T1 | S1 | delegated, then independent verification | blocked | 60s RED `2b2a272`, GREEN `6e81b14`, independent browser verification and build passed. Full gate still blocked by the earlier Windows JUnit issue (E6). |
| T2 | — | evidence prerequisite | blocked | Publisher uses full snapshots and can shrink them; need evidence of which case occurred on the affected task before defining a behavior spec. |

## Log

- **L1**: «crea una rama nueva, actualiza la rama main desde remoto, y aplica los ajustes»
- **L2** prior report: «veo que list_github_clone_jobs se ejecuta mucho, y tambien los eventos no se estan mostrando correctamente al hacer append como que sobre escribe el listado en los eventos de los subagentes. analiza primero»
- **D1 — Request scheduling.** Choice: keep the initial update and fast active polling; use a longer idle/error cadence and slow or defer background polling, refresh on visibility, and coalesce acceptance requests in one scheduler. Alternatives: stop polling entirely or add server push. Rationale: the list is the sole cross-tab discovery mechanism today; preserving it avoids a transport change and regressions in quick completion, toast and project registration.
- **D2 — Activity updates.** Expected observable behavior: appending a new event preserves earlier events in the same bounded thread. Before declaring a behavior scenario or changing the interface, inspect consecutive updates for the same task to distinguish incomplete publisher snapshots, stale delivery, and authoritative replacement. Choice: preserve authoritative snapshots while verifying the publisher. Alternatives: append all received entries or infer deltas from length/version. Rationale: the existing controller-to-reducer test explicitly verifies whole-window replacement; guessing would duplicate or resurrect expired entries and mis-handle active tool updates.
- **E1 — Base.** `git fetch origin main` moved `origin/main` to `1b40bb4`; verified the local `main` was strictly behind, fast-forwarded it to the same commit, then created the new branch from that base.
- **E2 — T1 RED.** `node --test tests/browser/github-clone-jobs.mjs` exited 1: three expected assertion failures and five existing passes. Idle, hidden and failed lists stayed on the fast cadence; held list request overlapped acceptance refreshes. Tests-only checkpoint `ce00080`.
- **E3 — T2 publisher.** User authorized reading the sibling publisher file only. It publishes full bounded windows from its store (last 40 before encoding), not deltas. The 256 KiB aggregate limit can halve all task windows repeatedly or clear them; those projections do not adjust the store's `dropped` counter. A sanitized affected-task trace or an exact reproduction is still needed to distinguish payload compaction from a view-side issue.
- **E4 — T1 worker GREEN.** `node --test tests/browser/github-clone-jobs.mjs` exited 0 (8/8, including all three S1 cases); two existing xterm import warnings. The project/server clone baseline passed 53/53. Candidate changes only the monitor component.
- **E5 — Independent verification.** The isolated browser runs passed 5/5 at base and 8/8 at candidate; the additional two lifecycle probes passed at candidate (0/2 at base). The verifier's mechanical-gate check found the evidence-only T2 heading lacked a scenario kind. Moved the T2 prerequisite into the log; no behavior spec was claimed or dropped.
- **L3** idle interval correction: «si no hay clones activos revisa mejor cada 60s»
- **E6 — Gate status.** After the spec-only correction `e45ef61`, the full gate exited 2 (no JUnit report found). Its one corrected run, using an explicit Node runner, generated a candidate report with 8 passes and 0 skips at the specified Windows path, but the CLI again exited 2 claiming it could not find that report. No full mechanical matrix pass; do not rerun automatically. The independent RED/GREEN JUnit matrix found all three S1 cases compliant and both extra lifecycle probes passed. `pnpm run build` and `git diff --check origin/main...HEAD` passed.
- **E7 — 60-second interval RED.** Tests-only checkpoint `2b2a272`: Chromium reported 14 early visible requests and four early hidden requests, rather than none before 60 seconds and one at the boundary. Empty and terminal-only responses both reproduced it.
- **E8 — 60-second interval GREEN.** The boundary test passed for all four combinations after changing the monitor. All nine clone-job browser cases passed, including 2-second visible active polling, visibility refresh, acceptance coalescing, fast-failure toast and dismissal. `pnpm run build` passed (job-24). The independent immutable snapshot run reported RED exit 1 (8 passed, 1 expected failure) and GREEN exit 0 (9 passed, no skips), with 0/1 requests at 59,999/60,000 ms for all four combinations. The existing S1.2 and S1.3 tests passed on both revisions. No additional full gate run was attempted after the earlier bounded failure.

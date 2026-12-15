# Web Git status streaming
Objective: Preserve complete Git data in Files. Branch: fix/web-git-status-stream; scoped Node/tsx tests, tests-only then implementation.
Trigger: risk item 3 (async exported handler), item 4 (child lifecycle). Scope in: web Git status and Files; Scope out: VPS deployment, desktop backend, dependencies, unrelated UI. Rollback: revert feature commits. Success: full-volume changes and distinct unavailable state render.

## Expected files

- T1: `server/bridge/paths.ts`, `src/core/types/workspace.ts`, `src/features/workspace/FileTree.tsx`, `src/shared/locales/en.json`, `src/shared/locales/es.json`, `tests/server/workspace-files.test.ts`, `tests/server/web-git-sidebar.test.ts`

## Specs

### S1 — Complete web status through Files [behavior]

> "como podemos hacer el fix completo y no un workaround?"
> "Implementar y verificar de punta a punta (recomendado)"
> "6839959"
> "55616"

- Web Git status MUST stream without the fixed capture limit, preserve path classification, and reach the real sidebar without truncation. Keep a bounded deadline with process termination. No VPS deployment.
- **S1.1** Given a real temporary repository with 55,616 changed paths and at least 6,839,959 porcelain bytes, when requested through web IPC and rendered in Files, then all paths MUST survive JSON transport exactly, branch and full count MUST be visible. Preserve existing rename, Unicode, staged, modified, untracked and nested workspace behavior.

### S2 — Distinguish unavailable from clean [behavior]

> "Leer Git por streaming, distinguir error de repo limpio y comprobar que el backend y el sidebar procesen el volumen medido sin perder cambios. Sin desplegar en la VPS."

- **S2.1** Given a detected repository, when status fails, then the branch MUST remain visible with a localized unavailable indication and no partial changes, unlike a successful clean scan. Real non-repositories MUST remain non-repositories.

## Tasks

| ID | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T1 | S1, S2 | delegated | done | RED 75f1595; GREEN a4dc8d9 |

## Log

- L1: "tengo un bug visual o no se, un proyecto tiene git pero en el sidebar no se ve la rama ni nada relacionado a git"
- L2: "status ENOBUFS"; "como podemos hacer el fix completo y no un workaround?"; selected "Implementar y verificar de punta a punta (recomendado)". Base 28af044088df7d5b6e3ca8abdab11be63d12c73b plus session-only uncommitted fallback and overflow regression to supersede.
- D1. Choice: stream NUL-delimited git status with UTF-8 chunk handling and rename-source state; retain short metadata probes and existing workspace rebasing. Alternatives: grow maxBuffer or hide errors. Rationale: paths.ts:846 loses changes at 1 MiB. Keep arrays for successful IPC; discard failed scan data and signal statusUnavailable?: true to FileTree, rendering a localized message there, not a tab redesign.
- D2. Choice: real web IPC JSON and actual cached FileTree / sidebar rendering on a synthetic repository. Alternatives: assert only counts or use live VPS. Rationale: cover transport and rendered values without deployment. Existing tests directly calling the handler must await it. Avoid edits to pending branch pagination, download and split chat work.
- RED 75f15950e386264f6d1b1ad711584c47aef53731: 34 pass, 3 fail (0/55616 paths, missing message, missing flag); both original HEAD production and local fallback. Slice starts 28af044; earlier web-split-chat commits are outside this feature.
- GREEN a4dc8d9: 134/134 scoped tests, both TypeScript checks and diff --check passed. Scoped gate S1.1/S2.1 COMPLIANT, exit 0. Full response checked via real Git, loopback HTTP, JSON, React static sidebar rendering (not browser mounting). Stalled-child injection passed at 10082 ms after correcting the probe launcher and NUL escaping. No deployment.
- Independent review: no blocker; verifier could not repeat test bodies (Windows SystemRoot, then missing explicit tsconfig); relied on gate for execution. Snapshot c5159f67-71bd-4a5d-aaae-9ac1fc25c4dd at .gentle-sdd-snapshots/gentle-sdd-snapshots-auYJiD/{base,candidate,runtime} cleaned after review. Slice 28af044..a4dc8d9 includes moved classification code; exclude earlier split-chat commits from feature review.

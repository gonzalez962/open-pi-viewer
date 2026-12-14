# Web split chat with shared navigation
Objective: Two reassignable web chat panes, independent prompt boxes and one contextual sidebar. Branch: feat/web-split-chat. Base: 8a86cd18055c97e6e962acb1e4898832761b6ccf.
Trigger: size, risk items 2 (project binding), 3 (shared contracts), 4 (concurrency). Scope in: standalone web. Scope out: Tauri split support, unrelated docks, dependencies. Rollback: revert feature units in reverse order. Success: simultaneous A/B sends reach their own processes and choosing C replaces only the focused pane, with one corresponding sidebar.

## Specs

### S1 — Independent web prompt and turn targeting [behavior]
> "listo crea la planeacion para usar dos paneles con su prompt box"

- A web prompt and its controls MUST address their originating project/session independently of foreground; no conflicting target may silently redirect a command.
- **S1.1** Given two connected projects A and B with B in foreground, when A sends, steers or queues and cancels a turn, then only A receives the intended operations and B continues untouched.
- **S1.2** Given an explicit crossed or stale target, when a live operation is attempted, then it fails without dispatch to another or newly spawned process.

### S2 — Session, history and runtime independence [behavior]
> "podemos dividir la vista de class=\"workspace-main\" para tener dos proyectos diferentes al lado pero solo manteniendo un solo prompt box?"

- Each web project MUST keep its conversation context and controls independently. The later two-composer decision supersedes the initial one-composer suggestion.
- **S2.1** Given B active and A open, when A selects, creates or reads a session and older history, then the intended A session is used without changing B or letting delayed results redirect later operations.
- **S2.2** Given both projects connected, when one changes model or effort or answers an extension request, then the operation and its outcome belong to the requesting session alone.

### S3 — Independent conversation state [behavior]
> "listo crea la planeacion para usar dos paneles con su prompt box"

- Both chats MUST retain their own input, attachments, activity, and responses across focus changes.
- **S3.1** Given concurrent chats, when focus changes during submission, streaming or reconnection, then input, acknowledgments, events and pending approvals update only their original session and stale completions cannot overwrite the replacement.

### S4 — Dynamic web panes and one contextual sidebar [behavior]
> "una cosa la class=\"session-sidebar\" se debe compartir para no duplicar este elemento en los paneles cuando se seleccione un panel se debe actualizar el sidebar a este proyecto, los paneles no estan ligados a un proyecto en si, por lo que cuando se seleccione otro proyecto el panel activo se cambia de proyecto, analiza eso"

- Project selection MUST replace only the focused slot. Focusing a pane MUST update the single shared session/files sidebar and project dock, not restart its project. Assumption from approved plan: selecting an already visible project focuses it rather than duplicating it.
- **S4.1** Given A left and B right, when focus moves right and C is selected while work is active, then left remains A, right becomes C, B is not stopped, and selecting A focuses left without duplication.
- **S4.2** Given two web panes, when either receives focus, then one shared sidebar shows its sessions and files and session actions affect only that pane, including after a delayed list response.

### S5 — Two web composers [behavior]
> "listo crea la planeacion para usar dos paneles con su prompt box"
> "solo lo haremos en web, dejemos documentado que en tauri lo dejamos para despues, analiza todo lo que necesites para tener el contexto completo de como resolver todas las limitantes"

- Standalone web MUST provide two independently usable chat panels in workspace-main. Native split is deferred and MUST be documented as such.
- **S5.1** Given a web workspace, when split is opened and two projects are assigned, then each pane displays its own transcript and composer, can send while the other streams, and leaving split does not cancel the hidden work.

## Expected files

- T1: `src/infra/web-ipc-client.ts`, `src/infra/bridge.ts`, `server/bridge/rpc.ts`, `server/bridge/sessions.ts`, `server/bridge/paths.ts`, `tests/infra/web-ipc-continuity.test.ts`, `tests/infra/web-session-reattach.test.ts`, `tests/server/session-continuity.test.ts`, `tests/server/new-session-project-binding.test.ts`
- T2: `server/bridge/sessions.ts`, `server/bridge/rpc.ts`, `server/bridge/models.ts`, `server/bridge/sdd.ts`, `src/infra/bridge.ts`, `src/infra/web-ipc-client.ts`, `src/features/sessions/hooks/useSessions.ts`, `src/features/providers/hooks/useModels.ts`, `src/features/providers/lib/modelSelection.ts`, `tests/server/session-continuity.test.ts`, `tests/server/new-session-project-binding.test.ts`, `tests/server/web-model-catalog.test.ts`, `tests/infra/web-session-reattach.test.ts`, `tests/infra/web-ipc-continuity.test.ts`, `tests/features/sessions/new-session-project-binding.test.ts`
- T3: `server/bridge/sse.ts`, `server/bridge/sessions.ts`, `tests/server/session-continuity.test.ts`, `server/bridge/rpc.ts`, `server/bridge/state.ts`, `src/core/types/chat-state.ts`, `src/core/types/events.ts`, `src/core/types/connection.ts`, `src/core/types/sessions.ts`, `src/core/protocol.ts`, `src/core/reducer/connection.ts`, `src/core/reducer/messaging.ts`, `src/core/reducer/sessions.ts`, `src/features/chat/hooks/useExtensionUiDialog.ts`, `src/features/sessions/hooks/useSessions.ts`, `src/infra/bridge.ts`, `src/features/chat/hooks/usePromptState.ts`, `src/features/chat/hooks/useSessionEvents.ts`, `src/features/chat/session-events.ts`, `src/core/reducer/multi-project.ts`, `src/infra/web-ipc-client.ts`, `src/features/chat/hooks/useChatScroll.ts`, `src/app/App.tsx`, `tests/features/chat/prompt-drafts.test.ts`, `tests/features/chat/session-events.test.ts`, `tests/features/chat/extension-ui-dialog.test.ts`, `tests/infra/web-session-reattach.test.ts`
- T4: `src/app/web-chat-layout.ts`, `src/features/projects/hooks/useProjects.ts`, `src/features/projects/ProjectDock.tsx`, `src/features/sessions/SessionSidebar.tsx`, `tests/app/web-chat-layout.test.ts`, `tests/features/sessions/sidebar.test.ts`, `tests/features/projects/projects.test.ts`
- T5: `src/infra/bridge.ts`, `server/bridge/sessions.ts`, `tests/server/session-continuity.test.ts`, `src/features/chat/hooks/useExtensionUiDialog.ts`, `src/features/chat/components/ExtensionUiPromptBar.tsx`, `src/app/App.tsx`, `src/app/app.css`, `src/app/WebChatPane.tsx`, `src/app/web-chat-layout.ts`, `src/features/chat/PromptControls.tsx`, `src/features/chat/hooks/usePromptState.ts`, `src/features/sessions/SessionSidebar.tsx`, `src/features/sessions/hooks/useSessions.ts`, `src/features/projects/hooks/useProjects.ts`, `src/features/projects/ProjectDock.tsx`, `src/shared/locales/en.json`, `src/shared/locales/es.json`, `tests/app/web-split-chat.test.ts`, `tests/app/sidebar-independent.test.ts`, `docs/web-split-chat-plan.md`

- T7: `src/infra/web-ipc-client.ts`, `src/features/sessions/hooks/useSessions.ts`, `tests/infra/web-session-reattach.test.ts`, `tests/server/session-continuity.test.ts`, `tests/features/sessions/new-session-project-binding.test.ts`

## Tasks

| ID | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T1 | S1 | worker web command targeting | done | RED 8ed0618; GREEN cd99316; 137 passed |
| T2 | S2 | worker web session/runtime operations | done | RED 55400bb; GREEN 0b1305c |
| T3 | S3 | worker isolated conversation events and input | done | RED 06e9c65; GREEN de990dd, 0c7e82b, fa059f1 |
| T4 | S4.1 | worker dynamic slot transitions | done | RED ad28f35; GREEN 5b0e711 |
| T5 | S4.2, S5 | worker web shell integration, browser checks and documentation | done | RED efca28e + 8724733; implementation 5924654, 64ed660, 3f1ff71, 8c6eef7, ab0f7fa; build passed |
| T6 | S1, S2, S3, S4, S5 | independent verifier + mechanical scenario gate | blocked | 3/3 defects fixed; mechanical matrix and real viewer streaming unavailable |
| T7 | S1.1, S2.1, S3.1, S4.2 | worker single correction batch | done | RED c94c462; GREEN ae38cfd |

## Log

- L1: "podemos dividir la vista de class=\"workspace-main\" para tener dos proyectos diferentes al lado pero solo manteniendo un solo prompt box?"
- L2: "asi seria o en todo caso se podria manejar un prompt box para cada panel?"
- L3: "listo crea la planeacion para usar dos paneles con su prompt box"
- L4: "solo lo haremos en web, dejemos documentado que en tauri lo dejamos para despues, analiza todo lo que necesites para tener el contexto completo de como resolver todas las limitantes"
- L5: "una cosa la class=\"session-sidebar\" se debe compartir para no duplicar este elemento en los paneles cuando se seleccione un panel se debe actualizar el sidebar a este proyecto, los paneles no estan ligados a un proyecto en si, por lo que cuando se seleccione otro proyecto el panel activo se cambia de proyecto, analiza eso"
- L6: "listo comienza"
- D1. Choice: exact web destination before enabling split, preserving single-pane and native contracts. Alternatives: focus switching before sending. Rationale: src/infra/web-ipc-client.ts:176 spreads foreground after payload; server/bridge/rpc.ts:679–770 allows active fallbacks. Existing same-project flows need GREEN regression checks. Avoid implicitly spawning a replacement for a vanished live turn; distinguish initial startup.
- D2. Choice: dynamic slots above existing project buckets and one shell. Alternatives: two App instances or permanent project panels. Rationale: App.tsx:1780–1853 already owns one sidebar outside main; useProjects.ts:158–174 couples selection to connection changes. Focus is not reassignment. Earlier plan docs/web-split-chat-plan.md remains untracked until T5; update it with the dynamic assignment decision.
- D3. Choice: isolate input and streamed output by captured session with a single listener. Alternatives: active-only projection. Rationale: App.tsx:852,977; usePromptState.ts:188–226; multi-project.ts:90–100. Preserve existing web reattach, clone activity, notifications and dialog routing; scoped checks only. No concurrent source writer identified; previous open task records referencing shared modules reviewed.
- L7. T1 tests-only checkpoint 8ed0618fb7088392e8e01cc87dc8acb7d4d30aa4: focused node tests exited 1 (two intended failures S1.1/S1.2, one legacy pass). Browser foreground redirected A prompts to B, crossed stop killed B, stale steer started a replacement. Parent reviewed diff; worker implementing GREEN. Slice boundary starts at 8a86cd1, seven earlier commits on base excluded from feature delivery. T1 starts with 148 changed lines. No publishing.
- L8. T1 implementation cd99316da682217178839f2af09e43770eee2e38: 6 focused and 137 scoped tests passed, git diff --check clean. Slice 8a86cd1..cd99316 (416 lines including supplemental coverage). Real Pi and differential/independent evidence pending T6. T2 begins at cd99316.
- L9. T2 tests-only boundary 55400bbd764d1a6a1268576e755ecf993d2fd984 (330 lines). 35 scoped tests exit 1: 29 passed, 6 expected failures covering wrong session switch, archive startup, late assignment, misdirected pagination, runtime settings and stale dialog ownership. Parent reviewed; production slice follows.
- L10. T2 production slice 55400bb..0b1305c (371 lines). GREEN 35 focused, 262 affected and 3 legacy windowing tests, all exit 0. T3 must carry runtimeId through live and restored dialog ownership; include event source and types for this. T5 must provide confirmed sessionFile/runtimeId to useModels and persist choices after acknowledgment. No real-Pi verification yet.
- L11. RED tests-only slice 0b1305c..06e9c65fb539d041964e49feea9486d214544a71 (443 changed lines including real hook harness). 152 passed, 7 intended failures, exit 1. Corrected T3 surfaces to actual contract/reducer modules, runtime status publisher, restored dialogs and bridge after harness inspection. No change in scope.
- L12. T3 partial: 160 focused and 41 adjacent pass, but 4 exact-shape server checks failed on additional event metadata. Choice: preserve existing wire assertions and legacy behavior; introduce ownership via compatible opt-in or transport metadata, not weaker tests. Need bridge/sessions.ts for snapshot projection on connect/switch and tests/server/session-continuity.test.ts for ES2020 compatibility of T1 array access (app tsc exit 2). Node tsc passed. No changes to compiler flags or existing assertion semantics.
- L13. Include the existing SSE serializer server/bridge/sse.ts in T3 for optional envelope metadata to keep legacy payloads intact.
- L14. T3 integration GREEN: 162 focused, 84 adjacent incl. original payload assertions and standard app/node typechecks passed. Slices de990dd (447 lines transport), 0c7e82b (378 event ownership), fa059f1 (181 composer and app). Only combined state verified. T6 still needs real echo/ack and browser evidence. T4 starts at fa059f1.
- L15. T4 tests-only checkpoint ad28f35 (127 lines) 87 passed, 1 intended failure: selecting visible A/B reapplied working directories and C did not replace focused B. Existing one-pane selection passed.
- L16. T4 ad28f35..5b0e711: 105 project/sidebar tests passed; initial type error resolved, standard app tsc green. T5 use controlled webChatSplit in useProjects, handleSelectProject(project, { promote: false }) for focus. Focus can differ from config.workingDirectory; sidebar and FileTree must use its project. No implicit reconnect.
- L17. T5 tests-only slice efca28e (444 lines including standalone Chromium fixture). Shell mounted, 6 passed and 2 intended failures on absent Split chat action, exit 1. Later assertions need GREEN.
- L18. T5 additional surfaces for S4.2 and S5.1: sessions.ts:656,678 uses global Pi for delete/rename and ExtensionUiPromptBar.tsx:882 handles document keydown. Choice: explicitly scope mutations and approval input. Alternative: shell-only forwarding would allow wrong-project actions. Risk item 1 added for stored session operations. Only isolated fixtures for tests. Preserve legacy behavior and existing safeguards.
- L19. T5 supplemental tests-only boundary 8724733 (181 lines): exit 1, 5 intended RED failures (wrong rename, wrong live delete, crossed/stale mutations, Enter and Escape interception), 1 single-view pass in isolated fixtures. Production integration started.
- L20. T5 worker exited without report. Recovered and checked working tree. Chromium+adjacent run 245/246, page.goto timed out before assertions; isolated Chromium 8/8 passed. Both typechecks passed. check:arch exit 1 (7/9), all five flagged imports confirmed at 8a86cd1; unrelated baseline code not changed. Separate build started. Review boundaries 5924654 session mutation, 64ed660 keyboard, 3f1ff71 pane extraction (560 lines), 8c6eef7 integration (752 incl. moved code), ab0f7fa docs. Only combined state checked. Tauri split deferred, no reload restoration of layout.
- L21. Production pnpm build exited 0 with chunk size warning. T6 pending independent matrix, differential and real Pi evidence; check:arch baseline failures remain reported separately.
- L22. T6 snapshot 3afd36ac-ae80-4262-9039-c3269f7f3c77 ready (gentle-sdd-snapshots-uKezaU; source before tracking-only 3fe11a5). Gate preparation exhausted two attempts; no Git metadata in snapshots, corrected scratch rejected by verifier policy. No matrix run. Independent non-Git comparison still in progress. No project-provided isolated live Pi provider fixture; production-start smoke alone does not exercise real chat. Do not start using the real user home or inherited credentials.
- L23. Independent verifier reproduced three changes relative to base: lost switch response redirects unscoped abort to previous client target, deleting another archive cancels pending new-session generation leaving isResetting true, stale connect overwrites same-file attachment and drops fresh events. One correction batch T7 then one targeted recheck. Independent settings probe parse error; no gate matrix, no further Git prep allowed.
- L24. T7 RED c94c462: 41 existing passed, 3 expected failures exit 1 on incorrect abort, stuck reset and lost event. One correction batch underway. Separate isolated CLI version 1.7.0 confirmed; no live-chat result yet.
- L25. T7 ae38cfd: 46 targeted + 22 adjacent tests and standard app typecheck exit 0. One independent recheck pending. Supplemental smoke: two real isolated Pi 1.7.0 processes returned matching RPC IDs and distinct sessions; creating in A did not change B. No provider prompts or viewer E2E: policy blocked browser/network, no retry. Temporary smoke fixtures removed.
- L26. Final build exit 0, Chromium 8/8 in series on ae38cfd. One independent targeted recheck on snapshot e71d6cbe-b6a9-41e9-8c52-3f647631e634 (gentle-sdd-snapshots-FOvDJh): all three probes exit 0. Only B2 aborted after lost reply, archive deletion preserved fresh and cleared reset, fresh event delivered once after late connect. Initial hook harness CJS import failed; plain Node bundle succeeded. No further correction cycle. T6 remains blocked on unavailable mechanical matrix and browser-to-real-Pi streaming. Architecture baseline 7/9; no full suite. No remote publication.

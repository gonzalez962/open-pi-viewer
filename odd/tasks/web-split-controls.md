# Web split chat controls
Objective: Keep the full prompt controls, move split into Tools and close individual panes with confirmation. Branch: feat/web-split-chat, base 693a205d6c4be279702fe7a06b99384e365d0937.
Trigger: risk items 3 and 4 (shared controls and concurrent ownership). Scope in: existing web split chat and controls. Scope out: native split, provider changes, unrelated features. Rollback: revert these follow-up units in reverse. Success: two complete composers, no layout-only row, either pane can be closed with confirmation.

## Specs

### S1 — Open from Tools [behavior]
> "el boton para hacer split metelo en el desplegable de tools."

- Web chat MUST offer split in the existing Tools dropdown instead of a separate layout row. Existing eligibility, native single view and unrelated menu actions MUST be preserved.
- **S1.1** Given an eligible single web chat, when the user opens Tools and selects split, then two panes open, the dropdown closes and no standalone split button or redundant layout row remains.

### S2 — Close a specific pane [behavior]
> "luego cada panel debe tener su boton de close con solo una X pero que pida confirmacion de cierre para no ocupar espacio muerto en la ventana"

- Each pane MUST have an icon-only X with an accessible name and request confirmation before closing that pane. No dedicated close toolbar. Closing a view MUST NOT stop the project. Shared navigation MUST follow the survivor.
- **S2.1** Given two web panes, when either X is clicked and cancelled or dismissed with Escape, then both panes, their drafts and active project remain unchanged and no cancellation reaches Pi.
- **S2.2** Given two panes, when either pane's close is confirmed, then the other project stays in single view with its draft and sidebar and neither process is stopped. Narrow screens MUST still allow switching panes.

### S3 — Composer option parity [behavior]
> "se ve bien. pero el prompt box pierde opciones cuando se hace el split"

- Each web composer MUST retain applicable single-view prompt options and target the correct project/session, including when focus changes. Keep the normal single chat and Tauri behavior.
- **S3.1** Given enabled project controls, when a user opens either split prompt toolbar, then profile actions, MCP, Pi resource controls and Engram status/actions are available as in single view and project operations stay with the originating project.
- **S3.2** Given speech input is available, when the user records in a pane and changes focus, then the microphone and transcription follow the correct draft and never write to the other composer.
- **S3.3** Given a split chat on desktop or a narrow pane, when the user accesses the composer, then the same applicable controls and status feedback as single chat remain reachable without clipping or a duplicate global shortcut handler.

## Expected files

- T1: `src/app/App.tsx`, `src/app/components/ToolsMenu.tsx`, `src/app/WebChatPane.tsx`, `src/app/web-chat-layout.ts`, `src/app/app.css`, `src/features/chat/PromptControls.tsx`, `src/shared/locales/en.json`, `src/shared/locales/es.json`, `tests/app/tools-menu.test.ts`, `tests/app/web-split-chat.test.ts`, `docs/web-split-chat-plan.md`
- T2: `src/app/App.tsx`, `src/app/WebChatPane.tsx`, `src/app/ChatComposer.tsx`, `src/app/app.css`, `src/features/chat/PromptControls.tsx`, `src/features/chat/hooks/usePromptState.ts`, `src/features/chat/hooks/useEngramProject.ts`, `src/features/chat/components/PromptMicButton.tsx`, `src/features/profiles/hooks/useProfileRuntime.ts`, `src/features/profiles/hooks/useProfiles.ts`, `src/features/providers/hooks/useModels.ts`, `src/shared/locales/en.json`, `src/shared/locales/es.json`, `tests/app/web-split-chat.test.ts`, `tests/features/chat/prompt-controls.test.ts`, `tests/features/chat/prompt-drafts.test.ts`, `tests/features/chat/mobile-layout.test.ts`, `docs/web-split-chat-plan.md`

- T4: `src/app/App.tsx`, `src/features/chat/PromptControls.tsx`, `src/features/profiles/hooks/useProfileRuntime.ts`, `tests/app/web-split-chat.test.ts`

## Tasks

| ID | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T1 | S1, S2 | worker menu and targeted close | done | RED e7a41a4; GREEN 6dd5593 |
| T2 | S3 | worker composer parity and ownership | done | RED 6d2f0b5; GREEN 334a35d, f7ee888, ce0d1f6 |
| T3 | S1, S2, S3 | independent verification and scenario gate | blocked | per-unit gates passed; final combined correction gate exit 1, see L14 |
| T4 | S2.1, S3.1 | worker single correction batch | done | RED 99f4996; GREEN 7abf990 |

## Log

- L1: "se ve bien. pero el prompt box pierde opciones cuando se hace el split, el boton para hacer split metelo en el desplegable de tools. luego cada panel debe tener su boton de close con solo una X pero que pida confirmacion de cierre para no ocupar espacio muerto en la ventana"
- D1. Choice: shared ToolsMenu and X inside existing pane headers with the existing confirmation pattern. Alternative: retain the separate row. Rationale: App.tsx:1929–1942 reserves height in single and split chat; WebChatPane.tsx:472 has a header. Preserve narrow keyboard navigation without the row and avoid activating an inactive pane on cancel.
- D2. Choice: share composer rendering where practical, not foreground project state. Alternative: simply turn project controls on. Rationale: WebChatPane.tsx:431–438,518 passes no effective profile and hides project controls; App.tsx:2181–2364 has full wiring. Scope operations by project/session, including asynchronous recording and model updates. No unrelated playback redesign.
- L2. Overlap noted: compact-prompt-controls-340 worktree and prior GitHub Issues ToolsMenu surface. Keep this branch isolated. Existing navigation tests must follow the requested menu and confirm interaction, preserving all prior behavioral coverage.
- L3. T1 RED e7a41a4 tests-only slice: 11 passed, 8 failed, exit 1. No split menu action and redundant standalone row reproduced. S2 blocked behind entry action in baseline; worker to check intermediate RED before implementing close.
- L4. T1 693a205..6dd5593: menu-only intermediate run exposed five missing X failures, then 21/21 passed incl. both close targets, Escape, focus, drafts, keyboard, narrow switching, native absence. App tsc and whitespace passed. Existing app shell with fixture IPC.
- L5. T2 RED 6d2f0b5: 19 passed, 4 expected failures; both split panes lack profile, MCP, resources, Engram, mic and matching keyboard access. 481-line tests-only boundary includes synthetic recording and project IPC harness.
- L6. Integration GREEN: 25 browser scenarios, 43 chat checks, app tsc and whitespace passed. Slices 334a35d profile targeting, f7ee888 mic and draft binding, ce0d1f6 integrated toolbar and responsive controls (469 lines). Combined state verified with synthetic microphone and isolated IPC, no real enrollments.
- L7. Reopened T2: build passed, additional profiles/Tools/confirmation run 46/51 passed. Existing profile-list-sync and profile-model-refresh assertions failed incl. observeCatalogChanges not defined. Preserve checks and fix production compatibility.
- L8. Mechanical gate 693a205..8ade180 using native node --import tsx and JUnit in throwaway checkouts: S1/S2 RED e7a41a4 passed all three scenarios and checks. S3 RED 6d2f0b5: all three scenarios COMPLIANT and regression/skip checks passed but gate exited 1: branch-wide red-tests-only sees the preceding T1 production diff. git diff 6dd5593..6d2f0b5 contains only tests/app/web-split-chat.test.ts. Preserve branch-wide failure separately from work-unit evidence. Prior tsx CLI missing report and setup quoting errors resolved.
- L9. Compatibility fix 052fd3c: restored original profile-list synchronization and model refresh with project-owned form updates. 10/10 profile checks, 25/25 browser tests and typecheck passed unchanged.
- L10. S3 isolated work unit gate 6dd5593..052fd3c RED 6d2f0b5 exit 0: S3.1–S3.3 COMPLIANT, tests-only, skip and regression checks passed. Does not override L8 branch-wide failure. Production build and all 51 profile/navigation tests passed. Snapshot c30e84b2-8bfe-4930-938c-258efae07614 ready but verifier file reads denied, independent review limited to accessible project evidence.
- L11. Independent static review raised two cases requiring browser reproduction: keyboard popup beneath pane confirmation may consume first Escape (PromptControls.tsx:283–308); delayed single-view activation may dispatch model/effort after busy transition (App.tsx:1204–1260). Await consolidated verdict for one correction batch.
- L12. Consolidated review confirmed only L11 cases as static blockers. Reproduce with keyboard-open profile popup + X + Escape and deferred single activation while a prompt becomes busy. Correct confirmed defects together, then one independent targeted recheck.
- L13. Both reviewer cases confirmed in Chromium at 99f4996. Correction 7abf990: 2 focused tests and 40 affected tests passed unchanged, tsc app passed. One targeted review pending.
- L14. Final build passed (chunk size warning); independent committed-code recheck found both blockers resolved at 7abf990, no independent runtime/differential due to access limits. Snapshot 88921fe0-1cf5-49a2-8b60-3327f4649966 retained. Correction gate 052fd3c..7abf990 RED 99f4996 exit 1: S2.1 and S3.1 COMPLIANT, tests-only/skip/regression checks passed; S2.2 S3.2 S3.3 NO RED because these already passed before this correction (original RED evidence L8, L10). No test failure on corrected behavior reported. Formal acceptance blocked: single correction/recheck exhausted. No push.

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

## Tasks

| ID | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T1 | S1, S2 | worker menu and targeted close | done | RED e7a41a4; GREEN 6dd5593 |
| T2 | S3 | worker composer parity and ownership | done | RED 6d2f0b5; GREEN 334a35d, f7ee888, ce0d1f6 |
| T3 | S1, S2, S3 | independent verification and scenario gate | in_progress | matrix pending |

## Log

- L1: "se ve bien. pero el prompt box pierde opciones cuando se hace el split, el boton para hacer split metelo en el desplegable de tools. luego cada panel debe tener su boton de close con solo una X pero que pida confirmacion de cierre para no ocupar espacio muerto en la ventana"
- D1. Choice: shared ToolsMenu and X inside existing pane headers with the existing confirmation pattern. Alternative: retain the separate row. Rationale: App.tsx:1929–1942 reserves height in single and split chat; WebChatPane.tsx:472 has a header. Preserve narrow keyboard navigation without the row and avoid activating an inactive pane on cancel.
- D2. Choice: share composer rendering where practical, not foreground project state. Alternative: simply turn project controls on. Rationale: WebChatPane.tsx:431–438,518 passes no effective profile and hides project controls; App.tsx:2181–2364 has full wiring. Scope operations by project/session, including asynchronous recording and model updates. No unrelated playback redesign.
- L2. Overlap noted: compact-prompt-controls-340 worktree and prior GitHub Issues ToolsMenu surface. Keep this branch isolated. Existing navigation tests must follow the requested menu and confirm interaction, preserving all prior behavioral coverage.
- L3. T1 RED e7a41a4 tests-only slice: 11 passed, 8 failed, exit 1. No split menu action and redundant standalone row reproduced. S2 blocked behind entry action in baseline; worker to check intermediate RED before implementing close.
- L4. T1 693a205..6dd5593: menu-only intermediate run exposed five missing X failures, then 21/21 passed incl. both close targets, Escape, focus, drafts, keyboard, narrow switching, native absence. App tsc and whitespace passed. Existing app shell with fixture IPC.
- L5. T2 RED 6d2f0b5: 19 passed, 4 expected failures; both split panes lack profile, MCP, resources, Engram, mic and matching keyboard access. 481-line tests-only boundary includes synthetic recording and project IPC harness.
- L6. Integration GREEN: 25 browser scenarios, 43 chat checks, app tsc and whitespace passed. Slices 334a35d profile targeting, f7ee888 mic and draft binding, ce0d1f6 integrated toolbar and responsive controls (469 lines). Combined state verified with synthetic microphone and isolated IPC, no real enrollments.

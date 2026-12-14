# Web split chat: two projects, two composers

Standalone Open Pi Viewer web has a two-pane chat layout with one shared Sessions/Files sidebar and one project dock. **Tauri split support is deferred**: the native app stays single-pane and does not offer the split action in Tools.

**Evidence:** This document describes the implementation from source inspection, not a test or live-browser result. See the [feature spec and verification status](../odd/tasks/web-split-chat.md) for S4.2, S5, and the remaining verification gate.

## How split chat works

1. In a single web chat, open **Tools → Split chat**. The action appears when the active saved project has another eligible saved project with a different normalized path. The active project opens on the left, and the first eligible alternative opens on the right.
2. Focus a pane by clicking in it or moving keyboard focus into its chat controls. On narrow screens, use the project-name buttons to switch the visible pane; the other pane stays mounted. With A on the left and B on the right, focus B and select C in the project dock: C replaces B, A stays put, and B is not stopped. Selecting A again focuses the left pane instead of opening a duplicate. Neither slot is permanently assigned to a project.
3. Use the same **Sessions** or **Files** sidebar after switching focus. Its contents and session actions follow the focused project. A delayed session list is applied to the project that requested it, not to the pane that happens to be focused when the list arrives; superseded requests for the same project are ignored.
4. Use each pane's transcript and composer independently. Each shows its own connection and activity state and supports attachments, send, queue while busy, turn cancellation, model and reasoning effort selection, and older history. When a session is waiting for an extension decision, its approval controls replace that pane's composer until the decision is handled. Focusing the other pane does not retarget the approval or a send.
5. Select the **×** in the header of the pane you want to close. Choose **Cancel** or press **Escape** to keep both panes and the same active project. Choose **Close** to return to a single composer for the other project, with its draft and shared sidebar. Closing a pane changes only the view: neither project is stopped or aborted.

## Limits and follow-up

- **Reload does not restore split chat.** Both slot assignments and split focus are in memory. The saved-project registry is separate; it does not restore both pane sessions. Draft text and attachments are held in memory by project and session so they can survive focus, layout, and session changes within the running page, not a page reload. Reconnecting SSE in an open page is different: the [web IPC client](../src/infra/web-ipc-client.ts) attempts to reattach known live sessions and reconcile snapshots with newer events without starting a missing runtime.
- **The split composer is not the full single-pane toolbar.** Voice recording, per-message speech playback, and automatic speech are not available in split view. The split toolbar omits the inline profile, MCP, and Pi resource controls; configuration remains in the shared settings surfaces. The model and reasoning effort controls are session-level, not edits to a project profile declaration.
- **The shell stays shared.** Settings and auxiliary views are not duplicated. The project dock, session/files sidebar, and shared actions such as terminal launch use the current project context where applicable. More than two panes, two chat sessions for one project root, changes to Pi itself, and new tenant-isolation guarantees are out of scope.
- **A pane is not a reservation in the process pool.** Closing or hiding a pane does not cancel its work, but the [bridge pool](../server/bridge/rpc.ts) can prune an idle process even if its pane is visible. Its pruning threshold is not a hard capacity or availability guarantee.

## Why the implementation is arranged this way

The original single-view flow relied on a foreground project and session. Duplicating `App` would also duplicate shell controls, subscriptions, and shortcuts without making commands or asynchronous results safe. The plan separates three concerns:

1. **Target work explicitly.** The [browser bridge](../src/infra/bridge.ts) and [server session handlers](../server/bridge/sessions.ts) distinguish project-level list/create, persisted session history, and live runtime operations. Inspecting history should not start a process. Live turn and approval commands identify the originating project, session file, and runtime rather than substituting foreground; stale or conflicting targets must not dispatch to a replacement. Aborting a turn, stopping Pi, and closing a pane are distinct operations.
2. **Keep one event stream and scope its effects.** Runtime identity and request correlation distinguish delayed events and acknowledgments from current work. The [RPC bridge](../server/bridge/rpc.ts) publishes scoped events and snapshots; the browser uses sequence information and buffers reconnect frames. The [prompt hook](../src/features/chat/hooks/usePromptState.ts) keys drafts by conversation and distinguishes a rejected send from unknown delivery. It does not automatically resend an uncertain prompt.
3. **Render pane projections inside the existing shell.** [App](../src/app/App.tsx) owns the layout and shared shell, [project selection](../src/features/projects/hooks/useProjects.ts) assigns or focuses the slot, and each [chat pane](../src/app/WebChatPane.tsx) binds its own transcript, composer, and extension dialog. The [session hook](../src/features/sessions/hooks/useSessions.ts) keeps session actions and list results tied to their originating project. Focus selects the destination of shared navigation and shortcuts, not that of an in-flight send or event.

## Verification still needed

The [browser scenarios](../tests/app/web-split-chat.test.ts), [session binding](../tests/server/new-session-project-binding.test.ts), [session continuity](../tests/server/session-continuity.test.ts), and [web reattach](../tests/infra/web-session-reattach.test.ts) are verification entry points, not claims of passing runs. Keep the independent scenario gate and a production-build browser check with real Pi processes and different project roots. A mocked transport cannot prove Pi readiness, queue and echo correlation, live approvals, or reconnect ordering.

| Scenario | What to verify |
| --- | --- |
| Both projects start cold; send from both while changing focus | Each session starts under the intended root and its transcript, echo, and busy state stay separate. Crossed or stale targets do not dispatch. Check filesystem aliases as well as normalized paths. |
| Both projects stream; queue, lose an acknowledgment, abort, or stop one runtime | Only the intended runtime changes. Unknown delivery does not trigger a duplicate send, and an absent or replaced runtime does not receive the command. |
| Switch, create, or paginate a session while the other pane streams; return session lists out of order | The one sidebar follows focus for both Sessions and Files; session actions and delayed results stay with their origin. History reads do not restart Pi or replace a newer selection. |
| Both panes wait for extension decisions; change model or effort | Approval keys, expiry, and runtime settings stay scoped to the originating session, including when approval IDs match. |
| Interrupt SSE, expire authentication, replace a runtime, or reload the page | In-page reconnect restores surviving attachments and pending approvals in order, without duplicate starts or notices. Unauthorized requests remain rejected. A full reload returns to single view; restoring both prior pane bindings is future work. |
| Change focus, replace or hide a pane, then leave split; exercise narrow screens and shared shortcuts | The background project keeps running, drafts stay with their sessions within the page, and shared actions follow focus. Check the ordinary web composer and the unchanged single-pane Tauri path. |

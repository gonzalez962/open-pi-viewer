import { isSameProjectPath } from '@core/project-registry';

/**
 * Web IPC Client Shim for Browser Preview & Remote VPN / Mesh Network Access.
 *
 * When running inside native desktop Tauri, Tauri automatically provides
 * `window.__TAURI_INTERNALS__` and `window.isTauri`, so this shim remains inert.
 *
 * When loaded in a standard browser (e.g. mobile or laptop over Tailscale),
 * this shim intercepts Tauri IPC `invoke` and event `listen` calls and proxies
 * them to the Vite dev server's Web IPC Bridge (`/api/ipc` and `/api/events`).
 */

export function initWebIpcClient(): void {
  if (typeof window === 'undefined') return;

  const win = window as any;
  if (win.__TAURI_INTERNALS__) {
    // Native Tauri environment detected; do not override
    return;
  }

  let nextCallbackId = 1;
  const callbacks = new Map<number, (payload: any) => void>();
  const eventListeners = new Map<string, Set<number>>();
  type Attachment = { payload: { workingDirectory: string; sessionFile: string }; sessionId?: string; runtimeId?: string; sequence?: number; connectRequest?: number };
  type Frame = { event: string; payload: any };
  const attachedSessions = new Map<string, Attachment>();
  const reattaching = new Map<string, { attachment: Attachment; frames: Frame[] }>();
  // Ordinary connect/switch can race the existing SSE stream too. Buffer only
  // its cwd while the RPC settles, then replay after the caller applies hydration.
  const selecting = new Map<string, { frames: Frame[]; overflowed: boolean }>();
  const attachmentKey = (cwd: string, file: string) => JSON.stringify([cwd, file]);
  const rememberAttachment = (next: Attachment) => {
    const key = attachmentKey(next.payload.workingDirectory, next.payload.sessionFile);
    const previous = attachedSessions.get(key);
    // A late connect may attach a different file, but cannot replace a newer connect to this one.
    if (next.connectRequest !== undefined && previous?.connectRequest !== undefined &&
        next.connectRequest < previous.connectRequest) return;
    // A second selection of the same running session is not a new attachment.
    if (previous?.sessionId === next.sessionId && previous?.runtimeId === next.runtimeId && previous) {
      previous.payload = next.payload;
      if (next.connectRequest !== undefined) previous.connectRequest = next.connectRequest;
      if (next.sequence !== undefined) previous.sequence = Math.max(previous.sequence ?? 0, next.sequence);
    } else {
      attachedSessions.set(key, next);
    }
  };
  type SessionBinding = { cwd: string; sessionFile: string };
  let foreground: SessionBinding | null = null;
  let uncertainAbortForeground: SessionBinding | null = null;
  let foregroundSelection = 0;
  let connectRequest = 0;
  const publish = (event: string, payload: any) => {
    eventListeners.get(event)?.forEach((id) => callbacks.get(id)?.({ event, id, payload }));
  };

  const acceptFrame = ({ event, payload }: Frame) => {
    if (event === 'viewer://storage_updated' && payload) {
      window.dispatchEvent(new CustomEvent(event, { detail: payload }));
    }
    if ((event === 'pi://event' || event === 'pi://status-change') && payload?.cwd && payload.sessionFile && payload.runtimeId) {
      const selection = selecting.get(payload.cwd);
      if (selection && !selection.overflowed) {
        if (selection.frames.length < 2000) {
          selection.frames.push({ event, payload });
          return;
        }
        selection.overflowed = true;
        for (const frame of selection.frames.splice(0)) acceptFrame(frame);
      }
      const key = attachmentKey(payload.cwd, payload.sessionFile);
      const attachment = attachedSessions.get(key);
      if (attachment && (!attachment.sessionId || attachment.sessionId === payload.sessionId)) {
        if (attachment.runtimeId && attachment.runtimeId !== payload.runtimeId) return;
        const reattach = reattaching.get(key);
        if (reattach?.attachment === attachment) {
          if (reattach.frames.length < 2000) {
            reattach.frames.push({ event, payload });
            return;
          }
          // Do not let a stalled snapshot retain unbounded streaming data.
          // Abandon it and deliver the live frames rather than overwriting them later.
          reattaching.delete(key);
          reattach.frames.forEach(acceptFrame);
        }
        if (event === 'pi://status-change' && (payload.state === 'disconnected' || payload.state === 'error')) {
          attachedSessions.delete(key);
        } else {
          attachment.runtimeId ??= payload.runtimeId;
          if (Number.isSafeInteger(payload.sequence)) {
            if (attachment.sequence !== undefined && payload.sequence <= attachment.sequence) return;
            attachment.sequence = payload.sequence;
          }
        }
      }
    }
    publish(event, payload);
  };

  // Reconnect after authorization so the stream adopts the new HttpOnly session.
  let sse: EventSource | null = null;
  const closeEvents = (): void => {
    selecting.clear();
    reattaching.clear();
    if (sse) {
      sse.close();
      sse = null;
    }
  };

  const connectEvents = (ready?: () => void): void => {
    closeEvents();
    const stream = new EventSource('/api/events');
    sse = stream;
    stream.onopen = () => {
      if (sse !== stream) return;
      ready?.();
      // Refresh live state and pending dialogs; transient notices are never replayed.
      for (const [key, attachment] of attachedSessions.entries()) {
        const { payload, sessionId, runtimeId } = attachment;
        const previous = reattaching.get(key);
        const request = { attachment, frames: previous?.attachment === attachment ? previous.frames : [] };
        reattaching.set(key, request);
        const finish = () => {
          if (sse !== stream || reattaching.get(key) !== request) return false;
          reattaching.delete(key);
          return attachedSessions.get(key) === attachment;
        };
        void win.__TAURI_INTERNALS__.invoke('connect', { payload: { ...payload, liveOnly: true }, __reattach: true }).then((snapshot: any) => {
          if (!finish()) return;
          const sameLocation = snapshot.canonicalCwd === payload.workingDirectory && snapshot.sessionFile === payload.sessionFile;
          const replaced = sameLocation && (
            (sessionId && snapshot.sessionId && snapshot.sessionId !== sessionId) ||
            (runtimeId && snapshot.runtimeId && snapshot.runtimeId !== runtimeId));
          if (sameLocation && (snapshot.unavailable || replaced)) {
            attachedSessions.delete(key);
            publish('pi://status-change', { state: 'disconnected', cwd: payload.workingDirectory, sessionFile: payload.sessionFile, sessionId,
              ...(runtimeId ? { runtimeId } : {}), label: 'Disconnected', detail: snapshot.unavailable ? 'Session is no longer running' : 'Session has been replaced' });
            return;
          }
          if (sameLocation && (!sessionId || snapshot.sessionId === sessionId) &&
              (!runtimeId || snapshot.runtimeId === runtimeId) &&
              (attachment.sequence === undefined || snapshot.sequence >= attachment.sequence)) {
            attachment.runtimeId ??= snapshot.runtimeId;
            if (Number.isSafeInteger(snapshot.sequence)) attachment.sequence = snapshot.sequence;
            publish('pi://event', { ...snapshot, type: 'runtime_snapshot', cwd: snapshot.canonicalCwd });
          }
          // Snapshot covers durable conversation frames only. Notices and status
          // changes are live-only; they must not be replayed by the snapshot itself.
          request.frames.forEach(acceptFrame);
        }).catch((error: unknown) => {
          if (!finish()) return;
          request.frames.forEach(acceptFrame);
          console.warn('[Web IPC reattach]', error);
        });
      }
    };
    sse.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (!msg || !msg.event) return;
        if (sse !== stream) return;
        const { event, payload, runtime } = msg;
        if ((event === 'pi://event' || event === 'pi://status-change') && typeof runtime?.runtimeId === 'string') {
          // Keep wire payloads backward compatible; only the web shim projects
          // authoritative envelope identity and ordering onto viewer events.
          acceptFrame({ event, payload: {
            ...payload, cwd: runtime.cwd ?? payload?.cwd, sessionFile: runtime.sessionFile ?? payload?.sessionFile,
            runtimeId: runtime.runtimeId, sequence: runtime.sequence, requestId: runtime.requestId,
            ...(runtime.assistantMessageId && payload?.message?.role === 'assistant' && !payload.message.id
              ? { message: { ...payload.message, id: runtime.assistantMessageId } } : {}),
          } });
        } else acceptFrame({ event, payload });
      } catch {}
    };
    sse.onerror = () => {
      // EventSource automatically retries connection, but if the session
      // expired on the server, probe /api/auth/status so idle clients
      // return to the login gate immediately rather than waiting for user IPC.
      void fetch('/api/auth/status', {
        method: 'GET',
        headers: { Accept: 'application/json' },
      })
        .then((res) => {
          if (!res.ok) return null;
          return res.json();
        })
        .then((status) => {
          if (status && status.required === true && status.authenticated === false) {
            closeEvents();
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
              const event =
                typeof CustomEvent !== 'undefined'
                  ? new CustomEvent('pi:web-auth-required')
                  : new Event('pi:web-auth-required');
              window.dispatchEvent(event);
            }
          }
        })
        .catch(() => {
          // Transient network error; EventSource handles reconnection
        });
    };
  };

  window.addEventListener('pi:web-auth-ready', () => {
    connectEvents();
  });

  window.addEventListener('pi:web-auth-required', () => {
    closeEvents();
  });

  // A backgrounded tab, a sleeping device or a network change can kill the stream
  // without an error event, so missed events (such as the end of a turn) never
  // arrive. Reopen it when the page comes back: its onopen refreshes every attached
  // session from a live snapshot. A stream closed for re-authentication stays closed.
  const resyncEvents = (): void => {
    if (sse) connectEvents();
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') resyncEvents();
    });
  }
  window.addEventListener('pageshow', (event) => {
    if ((event as PageTransitionEvent).persisted) resyncEvents();
  });
  window.addEventListener('online', resyncEvents);

  window.addEventListener('pi:oauth-authorized', (event) => {
    const ready = (event as CustomEvent<{ ready?: () => void }>).detail?.ready;
    connectEvents(ready);
  });

  win.isTauri = true;
  win.__IS_WEB_IPC__ = true;
  win.__TAURI_INTERNALS__ = {
    __isWebIpc: true,
    callbacks,
    transformCallback(callback: (payload: any) => void, once?: boolean): number {
      const id = nextCallbackId++;
      callbacks.set(id, (arg: any) => {
        callback(arg);
        if (once) {
          callbacks.delete(id);
        }
      });
      return id;
    },
    unregisterCallback(id: number): void {
      callbacks.delete(id);
    },
    async invoke(cmd: string, args?: Record<string, unknown>): Promise<any> {
      if (cmd === 'open_external_url') {
        const url = (args as any)?.url;
        if (url) {
          window.open(url, '_blank');
        }
        return true;
      }

      if (cmd === 'plugin:event|listen') {
        const ev = (args as any)?.event;
        const handler = (args as any)?.handler;
        if (ev && typeof handler === 'number') {
          if (!eventListeners.has(ev)) {
            eventListeners.set(ev, new Set());
          }
          eventListeners.get(ev)!.add(handler);
        }
        return handler;
      }

      if (cmd === 'plugin:event|unlisten') {
        const ev = (args as any)?.event;
        const eventId = (args as any)?.eventId;
        if (ev && typeof eventId === 'number' && eventListeners.has(ev)) {
          eventListeners.get(ev)!.delete(eventId);
        }
        return null;
      }

      const payload = args?.payload as Record<string, unknown> | undefined;
      const requestedCwd = typeof payload?.workingDirectory === 'string' ? payload.workingDirectory : undefined;
      const selectsSession = cmd === 'new_session' || (cmd === 'switch_session' && payload?.readOnly !== true);
      const selectionOrigin = selectsSession ? foreground : null;
      const selectionCwd = selectsSession ? requestedCwd ?? selectionOrigin?.cwd : undefined;
      const selectionRequest = selectionOrigin && selectionCwd && isSameProjectPath(selectionOrigin.cwd, selectionCwd)
        ? ++foregroundSelection : undefined;
      const connection = cmd === 'connect' && !args?.__reattach && !payload?.liveOnly ? ++connectRequest : undefined;
      // A legacy creation still belongs to the project selected when it was requested.
      if (cmd === 'new_session' && payload?.workingDirectory === undefined && selectionCwd) {
        args = { ...args, payload: { ...payload, workingDirectory: selectionCwd } };
      }
      if (cmd === 'send_prompt' && typeof payload?.sessionFile === 'string' && payload.sessionFile &&
        typeof payload.cwd === 'string' && payload.cwd && payload.runtimeId === undefined) {
        // Canonicalize a session-only prompt without repairing a crossed or partial target.
        const { cwd, sessionFile } = payload;
        const attached = [...attachedSessions.values()].find(({ payload: binding }) =>
          binding.sessionFile === sessionFile && isSameProjectPath(binding.workingDirectory, cwd));
        if (attached) args = { ...args, payload: { ...payload, cwd: attached.payload.workingDirectory } };
      } else if ((cmd === 'send_prompt' || (cmd === 'abort' && foreground !== uncertainAbortForeground)) && foreground &&
        payload?.cwd === undefined && payload?.sessionFile === undefined && payload?.runtimeId === undefined) {
        // Only legacy calls with no target inherit the foreground binding.
        args = { ...args, payload: { ...payload, ...foreground } };
      }

      const openingCwd = connection !== undefined ? requestedCwd : selectionCwd;
      const opening = openingCwd ? { frames: selecting.get(openingCwd)?.frames ?? [], overflowed: false } : undefined;
      if (openingCwd && opening) selecting.set(openingCwd, opening);
      const finishOpening = () => {
        if (!openingCwd || !opening) return;
        if (opening.frames.length === 0) {
          if (selecting.get(openingCwd) === opening) selecting.delete(openingCwd);
          return;
        }
        // Let the awaiting caller enqueue SESSION_READY before replaying deltas.
        setTimeout(() => {
          if (selecting.get(openingCwd) !== opening) return;
          selecting.delete(openingCwd);
          opening.frames.forEach(acceptFrame);
        }, 0);
      };
      try {
        const unknownDelivery = (error: unknown) => {
          // The server may have changed sessions before losing the reply. A legacy abort
          // must use the server's selection rather than force the last acknowledged file.
          if (selectionRequest !== undefined && selectionOrigin && foreground === selectionOrigin) {
            uncertainAbortForeground = selectionOrigin;
          }
          if (cmd !== 'send_prompt') throw error;
          const unknown = new Error(error instanceof Error ? error.message : String(error));
          unknown.name = 'WebIpcDeliveryUnknown';
          throw unknown;
        };
        const res = await fetch('/api/ipc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cmd, args: args || {} }),
        }).catch(unknownDelivery);

        if (!res.ok) {
          if (res.status === 401) {
            closeEvents();
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
              const authRequiredEvent =
                typeof CustomEvent !== 'undefined'
                  ? new CustomEvent('pi:web-auth-required')
                  : new Event('pi:web-auth-required');
              window.dispatchEvent(authRequiredEvent);
            }
          }
          const error = new Error(`Web IPC HTTP error ${res.status}`);
          if (res.status >= 500) unknownDelivery(error);
          throw error;
        }

        const data = await res.json().catch(unknownDelivery);
        if (data.error) {
          throw new Error(data.error);
        }
        if (connection !== undefined && data.result?.sessionFile && !data.result?.unavailable) {
          if (connection === connectRequest) foreground = { cwd: data.result.canonicalCwd, sessionFile: data.result.sessionFile };
          rememberAttachment({
            payload: { ...(args as any)?.payload, sessionFile: data.result.sessionFile, workingDirectory: data.result.canonicalCwd },
            sessionId: data.result.sessionId, runtimeId: data.result.runtimeId, sequence: data.result.sequence,
            connectRequest: connection,
          });
        }
        if (cmd === 'stop_session' && (args as any)?.payload?.sessionFile) {
          const file = (args as any).payload.sessionFile;
          for (const [key, attached] of attachedSessions) {
            if ((attached.payload as any)?.sessionFile === file) attachedSessions.delete(key);
          }
        }
        if (selectsSession && data.result?.sessionFile && !data.result?.error && !data.result?.cancelled) {
          const cwd = data.result.canonicalCwd || selectionCwd;
          if (cwd) {
            const selected = { cwd, sessionFile: data.result.sessionFile };
            rememberAttachment({ payload: { workingDirectory: cwd, sessionFile: selected.sessionFile }, sessionId: data.result.sessionId, runtimeId: data.result.runtimeId, sequence: data.result.sequence });
            if (foreground === selectionOrigin && selectionRequest === foregroundSelection &&
              selectionOrigin && isSameProjectPath(selectionOrigin.cwd, cwd)) foreground = selected;
          }
        }
        return data.result;
      } finally {
        finishOpening();
      }
    },
  };

  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(ev: string, id: number): void {
      if (ev && typeof id === 'number' && eventListeners.has(ev)) {
        eventListeners.get(ev)!.delete(id);
      }
    },
  };
}

// Auto-initialize when imported in browser context
initWebIpcClient();

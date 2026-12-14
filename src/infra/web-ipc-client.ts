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
  const attachedSessions = new Map<string, { payload: { workingDirectory: string; sessionFile: string }; sessionId?: string }>();
  const attachmentKey = (cwd: string, file: string) => JSON.stringify([cwd, file]);
  let foreground: { cwd: string; sessionFile: string } | null = null;
  const publish = (event: string, payload: any) => {
    eventListeners.get(event)?.forEach((id) => callbacks.get(id)?.({ event, id, payload }));
  };

  // Reconnect after authorization so the stream adopts the new HttpOnly session.
  let sse: EventSource | null = null;
  const closeEvents = (): void => {
    if (sse) {
      sse.close();
      sse = null;
    }
  };

  const connectEvents = (ready?: () => void): void => {
    sse?.close();
    const stream = new EventSource('/api/events');
    sse = stream;
    stream.onopen = () => {
      ready?.();
      // Refresh live state and pending dialogs; transient notices are never replayed.
      for (const [key, attachment] of attachedSessions.entries()) {
        const { payload, sessionId } = attachment;
        void win.__TAURI_INTERNALS__.invoke('connect', { payload: { ...payload, liveOnly: true }, __reattach: true }).then((snapshot: any) => {
          if (sse !== stream || attachedSessions.get(key) !== attachment) return;
          const sameLocation = snapshot.canonicalCwd === payload.workingDirectory && snapshot.sessionFile === payload.sessionFile;
          const replaced = sameLocation && sessionId && typeof snapshot.sessionId === 'string' &&
            snapshot.sessionId.trim() && snapshot.sessionId !== sessionId;
          if (snapshot.unavailable || replaced) {
            attachedSessions.delete(key);
            publish('pi://status-change', { state: 'disconnected', cwd: payload.workingDirectory, sessionFile: payload.sessionFile, sessionId, label: 'Disconnected', detail: snapshot.unavailable ? 'Session is no longer running' : 'Session has been replaced' });
            return;
          }
          if (!sameLocation || (sessionId && snapshot.sessionId !== sessionId)) return;
          publish('pi://event', { ...snapshot, type: 'runtime_snapshot', cwd: snapshot.canonicalCwd });
        }).catch((error: unknown) => console.warn('[Web IPC reattach]', error));
      }
    };
    sse.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (!msg || !msg.event) return;
        if (msg.event === 'viewer://storage_updated' && msg.payload) {
          window.dispatchEvent(new CustomEvent('viewer://storage_updated', { detail: msg.payload }));
        }
        const set = eventListeners.get(msg.event);
        if (set && set.size > 0) {
          set.forEach((handlerId) => {
            const cb = callbacks.get(handlerId);
            if (cb) {
              cb({ event: msg.event, id: handlerId, payload: msg.payload });
            }
          });
        }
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

      const creationForeground = cmd === 'new_session' ? foreground : null;
      const requestedCwd = (args as any)?.payload?.workingDirectory;
      const creationCwd = typeof requestedCwd === 'string' && requestedCwd ? requestedCwd : creationForeground?.cwd;
      if (cmd === 'send_prompt') {
        const requested = (args as any)?.payload;
        if (typeof requested?.sessionFile === 'string' && requested.sessionFile) {
          // The UI names the session on screen; use its canonical project path when attached.
          const attached = [...attachedSessions.values()].find(entry => (entry.payload as any)?.sessionFile === requested.sessionFile);
          const cwd = (attached?.payload as any)?.workingDirectory || requested.cwd;
          if (cwd) args = { ...args, payload: { ...requested, cwd } };
        } else if (foreground) {
          args = { ...args, payload: { ...requested, ...foreground } };
        }
      }

      const res = await fetch('/api/ipc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd, args: args || {} }),
      });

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
        throw new Error(`Web IPC HTTP error ${res.status}`);
      }

      const data = await res.json();
      if (data.error) {
        throw new Error(data.error);
      }
      if (cmd === 'connect' && !(args as any)?.__reattach && data.result?.sessionFile) {
        foreground = { cwd: data.result.canonicalCwd, sessionFile: data.result.sessionFile };
        attachedSessions.set(attachmentKey(data.result.canonicalCwd, data.result.sessionFile), {
          payload: { ...(args as any)?.payload, sessionFile: data.result.sessionFile, workingDirectory: data.result.canonicalCwd },
          sessionId: data.result.sessionId,
        });
      }
      if (cmd === 'stop_session' && (args as any)?.payload?.sessionFile) {
        const file = (args as any).payload.sessionFile;
        for (const [key, attached] of attachedSessions) {
          if ((attached.payload as any)?.sessionFile === file) attachedSessions.delete(key);
        }
      }
      if (cmd === 'new_session' && creationCwd && data.result?.sessionFile && !data.result?.error && !data.result?.cancelled) {
        const created = { cwd: data.result.canonicalCwd || creationCwd, sessionFile: data.result.sessionFile };
        attachedSessions.set(attachmentKey(created.cwd, created.sessionFile), { payload: { workingDirectory: created.cwd, sessionFile: created.sessionFile }, sessionId: data.result.sessionId });
        if (foreground === creationForeground && creationForeground?.cwd === created.cwd) foreground = created;
      }
      if (cmd === 'switch_session' && foreground && data.result?.sessionFile && !data.result?.error && !data.result?.cancelled) {
        foreground = { ...foreground, sessionFile: data.result.sessionFile };
        attachedSessions.set(attachmentKey(foreground.cwd, foreground.sessionFile), { payload: { workingDirectory: foreground.cwd, sessionFile: foreground.sessionFile }, sessionId: data.result.sessionId });
      }
      return data.result;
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

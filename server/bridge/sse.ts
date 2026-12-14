import type { ServerResponse } from 'node:http';

// ---------------------------------------------------------------------------
// Server-Sent Events (SSE) Client Manager
// ---------------------------------------------------------------------------

const sseClients = new Map<ServerResponse, { owner?: string; authorized?: () => boolean }>();

/**
 * Interval of the comment heartbeat sent on every open stream. Proxies and load
 * balancers close connections that stay silent (a long tool run emits no events),
 * which drops the end-of-turn events the browser is waiting for.
 */
export const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
let heartbeat: ReturnType<typeof setInterval> | null = null;

function sendHeartbeat(): void {
  for (const client of sseClients.keys()) {
    try {
      // A comment line: EventSource ignores it, so no client handler runs.
      client.write(': ping\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
  syncHeartbeat();
}

function syncHeartbeat(): void {
  if (sseClients.size > 0 && !heartbeat) {
    heartbeat = setInterval(sendHeartbeat, SSE_HEARTBEAT_INTERVAL_MS);
    // Never keep the process alive just to ping streams.
    (heartbeat as { unref?: () => void }).unref?.();
  } else if (sseClients.size === 0 && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

export function addSseClient(res: ServerResponse, owner?: string, authorized?: () => boolean): void {
  sseClients.set(res, { owner, authorized });
  syncHeartbeat();
}

export function removeSseClient(res: ServerResponse): void {
  sseClients.delete(res);
  syncHeartbeat();
}

export function broadcastSse(event: string, payload: any, owner?: string): void {
  // Authentication prompts must never fall back to the shared event stream.
  if (event === 'pi://oauth-event' && !owner) return;
  const data = `data: ${JSON.stringify({ event, payload })}\n\n`;
  for (const [client, session] of sseClients) {
    if (owner && (owner !== session.owner || (session.authorized && !session.authorized()))) continue;
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

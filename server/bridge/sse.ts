import type { ServerResponse } from 'node:http';

// ---------------------------------------------------------------------------
// Server-Sent Events (SSE) Client Manager
// ---------------------------------------------------------------------------

const sseClients = new Map<ServerResponse, { owner?: string; authorized?: () => boolean }>();

export function addSseClient(res: ServerResponse, owner?: string, authorized?: () => boolean): void {
  sseClients.set(res, { owner, authorized });
}

export function removeSseClient(res: ServerResponse): void {
  sseClients.delete(res);
}

/** Web runtime metadata is additive to the SSE envelope, never to the legacy payload. */
export interface RuntimeEventMetadata {
  runtimeId: string;
  sequence?: number;
  cwd?: string;
  sessionFile?: string | null;
  assistantMessageId?: string;
  requestId?: string;
}

export function broadcastSse(event: string, payload: any, owner?: string, runtime?: RuntimeEventMetadata): void {
  // Authentication prompts must never fall back to the shared event stream.
  if (event === 'pi://oauth-event' && !owner) return;
  const data = `data: ${JSON.stringify({ event, payload, ...(runtime ? { runtime } : {}) })}\n\n`;
  for (const [client, session] of sseClients) {
    if (owner && (owner !== session.owner || (session.authorized && !session.authorized()))) continue;
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

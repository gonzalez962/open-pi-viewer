import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { addSseClient, removeSseClient, SSE_HEARTBEAT_INTERVAL_MS } from '@server/bridge/sse';

test('idle event streams receive a comment heartbeat until the last client leaves', () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const writes: string[][] = [[], []];
  const clients = writes.map((output) => ({ write: (value: string) => output.push(value) }) as unknown as ServerResponse);
  const broken = { write: () => { throw new Error('socket closed'); } } as unknown as ServerResponse;
  try {
    addSseClient(clients[0]);
    addSseClient(clients[1], 'owner-b');
    addSseClient(broken);
    mock.timers.tick(SSE_HEARTBEAT_INTERVAL_MS - 1);
    assert.deepEqual(writes, [[], []]);
    mock.timers.tick(1);
    // A comment line keeps proxies from closing the stream and never reaches onmessage.
    assert.deepEqual(writes, [[': ping\n\n'], [': ping\n\n']]);

    removeSseClient(clients[1]);
    mock.timers.tick(SSE_HEARTBEAT_INTERVAL_MS);
    assert.deepEqual(writes.map((output) => output.length), [2, 1]);

    removeSseClient(clients[0]);
    mock.timers.tick(SSE_HEARTBEAT_INTERVAL_MS * 3);
    assert.deepEqual(writes.map((output) => output.length), [2, 1]);

    // A new client restarts the heartbeat.
    addSseClient(clients[0]);
    mock.timers.tick(SSE_HEARTBEAT_INTERVAL_MS);
    assert.equal(writes[0].length, 3);
  } finally {
    clients.forEach(removeSseClient);
    removeSseClient(broken);
    mock.timers.reset();
  }
});

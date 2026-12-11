import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { TerminalOverlay } from '@features/terminal/components/TerminalOverlay';
import { TerminateConfirmationModal } from '@features/terminal/components/TerminateConfirmationModal';
import {
  terminalReducer,
  createInitialTerminalState,
} from '@features/terminal/terminal-state';
import type { TerminalSessionDto } from '@core/terminal';

test('TerminalTabs S4.1 first close then survivor activation keeps one tab', () => {
  const cwd = '/project';
  const make = (id: string): TerminalSessionDto => ({ id, cwd, canonicalCwd: cwd, cols: 80, rows: 24, pid: 1, running: true, createdAt: 1 });
  let state = createInitialTerminalState();
  for (const id of ['a', 'b']) state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd, session: make(id) } });
  state = terminalReducer(state, { type: 'SESSION_TERMINATED', payload: { cwd, id: 'a' } });
  state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd, session: make('b') } });
  assert.deepEqual(Object.values(state.sessions).map(s => s.id), ['b']);
  assert.equal(state.selected[cwd], 'b');
});

test('TerminalTabs S4.2 interleaved closes and survivor activation retain unique tabs and selection', () => {
  const cwd = '/project';
  const make = (id: string): TerminalSessionDto => ({ id, cwd, canonicalCwd: cwd, cols: 80, rows: 24, pid: 1, running: true, createdAt: 1 });
  let state = createInitialTerminalState();
  for (const id of ['a', 'b', 'c', 'd']) state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd, session: make(id) } });
  for (const id of ['a', 'c']) state = terminalReducer(state, { type: 'SESSION_TERMINATED', payload: { cwd, id } });
  for (const id of ['b', 'd']) state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd, session: make(id) } });
  assert.deepEqual(Object.values(state.sessions).map(s => s.id).sort(), ['b', 'd']);
  assert.equal(state.selected[cwd], 'd');
});

test('TerminalTabs S3.1 inactive and late project closes preserve active selection and overlay', () => {
  const make = (cwd: string, id: string): TerminalSessionDto => ({ id, cwd, canonicalCwd: cwd, cols: 80, rows: 24, pid: 1, running: true, createdAt: 1 });
  let state = createInitialTerminalState();
  state = terminalReducer(state, { type: 'OPEN', payload: { cwd: '/a' } });
  for (const id of ['a', 'b', 'c']) state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd: '/a', session: make('/a', id) } });
  state = terminalReducer(state, { type: 'SESSION_TERMINATED', payload: { cwd: '/a', id: 'a' } });
  assert.equal(state.selected['/a'], 'c');
  assert.equal(state.status, 'connected');
  state = terminalReducer(state, { type: 'SWITCH_PROJECT', payload: { cwd: '/b' } });
  state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd: '/b', session: make('/b', 'd') } });
  state = terminalReducer(state, { type: 'SESSION_TERMINATED', payload: { cwd: '/a', id: 'b' } });
  state = terminalReducer(state, { type: 'SESSION_TERMINATED', payload: { cwd: '/a', id: 'c' } });
  assert.equal(state.selected['/b'], 'd');
  assert.equal(state.isOpen, true);
  assert.equal(state.status, 'connected');
});

test('TerminalTabs S3.2 selection survives minimize and project switching', () => {
  const make = (cwd: string, id: string): TerminalSessionDto => ({ id, cwd, canonicalCwd: cwd, cols: 80, rows: 24, pid: 1, running: true, createdAt: 1 });
  let state = createInitialTerminalState();
  state = terminalReducer(state, { type: 'OPEN', payload: { cwd: '/a' } });
  for (const id of ['a', 'b']) state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd: '/a', session: make('/a', id) } });
  state = terminalReducer(state, { type: 'MINIMIZE' });
  state = terminalReducer(state, { type: 'OPEN', payload: { cwd: '/a' } });
  assert.equal(state.selected['/a'], 'b');
  state = terminalReducer(state, { type: 'SWITCH_PROJECT', payload: { cwd: '/b' } });
  state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd: '/b', session: make('/b', 'c') } });
  state = terminalReducer(state, { type: 'SWITCH_PROJECT', payload: { cwd: '/a' } });
  assert.equal(state.selected['/a'], 'b');
  assert.equal(state.selected['/b'], 'c');
});

test('TerminalTabs S1.2 same-project sessions survive minimize and reopen independently', () => {
  const cwd = '/project';
  const session = (id: string, replay: string): TerminalSessionDto => ({
    id, cwd, canonicalCwd: cwd, cols: 80, rows: 24, pid: id === 'a' ? 1 : 2,
    running: true, createdAt: 1, replay, cursor: replay.length,
  });
  let state = createInitialTerminalState();
  state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd, session: session('a', 'alpha') } });
  state = terminalReducer(state, { type: 'SESSION_OPENED', payload: { cwd, session: session('b', 'beta') } });
  state = terminalReducer(state, { type: 'MINIMIZE' });
  state = terminalReducer(state, { type: 'OPEN', payload: { cwd } });
  const sessions = Object.values(state.sessions);
  assert.deepEqual(sessions.map((item) => item.id).sort(), ['a', 'b']);
  assert.equal(sessions.find((item) => item.id === 'a')?.replay, 'alpha');
  assert.equal(sessions.find((item) => item.id === 'b')?.replay, 'beta');
  assert.ok(sessions.every((item) => item.running));
});

test('TerminalTabs S1.4 late project open does not replace current selection', () => {
  let state = createInitialTerminalState();
  state = terminalReducer(state, { type: 'OPEN', payload: { cwd: '/a' } });
  state = terminalReducer(state, { type: 'SWITCH_PROJECT', payload: { cwd: '/b' } });
  state = terminalReducer(state, { type: 'SESSION_OPENED', payload: {
    cwd: '/a', session: { id: 'a', cwd: '/a', canonicalCwd: '/a', cols: 80, rows: 24,
      pid: 1, running: true, createdAt: 1, replay: 'stale' },
  } });
  assert.equal(state.activeCwd, '/b');
});

test('S2.1: TerminalOverlay renders full-window dialog with minimize and terminate controls', () => {
  const session: TerminalSessionDto = {
    id: 'term-proj-a',
    cwd: 'C:\\work\\project-alpha',
    canonicalCwd: 'C:\\work\\project-alpha',
    cols: 80,
    rows: 24,
    pid: 5678,
    running: true,
    createdAt: Date.now(),
  };

  const html = renderToStaticMarkup(
    React.createElement(TerminalOverlay, {
      isOpen: true,
      projectName: 'project-alpha',
      projectCwd: 'C:\\work\\project-alpha',
      session,
      locale: 'en',
      status: 'connected',
      onMinimize: () => {},
      onTerminate: () => {},
      onRetry: () => {},
    })
  );

  // Dialog accessibility and modal isolation
  assert.ok(html.includes('role="dialog"'), 'must have role="dialog"');
  assert.ok(html.includes('aria-modal="true"'), 'must specify aria-modal="true"');
  assert.ok(html.includes('terminal-overlay'), 'must have terminal-overlay class for full viewport coverage');

  // Header and controls
  assert.ok(html.includes('project-alpha') || html.includes('project-alpha'), 'must show project title or directory');
  assert.ok(html.includes('btn-terminal-minimize'), 'must expose minimize button');
  assert.ok(html.includes('btn-terminal-terminate'), 'must expose terminate button');
  assert.ok(html.includes('terminal-screen-container'), 'must include terminal screen container for xterm');
  assert.doesNotMatch(html, /terminal-extra-keys/, 'desktop keeps the physical keyboard only');
});

test('S2.2: TerminalOverlay renders responsive mobile layout classes and preserves controls', () => {
  const session: TerminalSessionDto = {
    id: 'term-proj-mobile',
    cwd: '/mobile/project',
    canonicalCwd: '/mobile/project',
    cols: 40,
    rows: 20,
    pid: 9999,
    running: true,
    createdAt: Date.now(),
  };

  const html = renderToStaticMarkup(
    React.createElement(TerminalOverlay, {
      isOpen: true,
      projectName: 'mobile-app',
      projectCwd: '/mobile/project',
      session,
      locale: 'es',
      status: 'connected',
      isMobile: true,
      onInput: () => {},
      onMinimize: () => {},
      onTerminate: () => {},
      onRetry: () => {},
    })
  );

  assert.ok(html.includes('is-mobile'), 'must contain mobile responsive class');
  assert.ok(html.includes('btn-terminal-minimize'), 'controls must remain present on mobile');
  assert.ok(html.includes('btn-terminal-terminate'), 'terminate must remain present on mobile');
  assert.match(html, /role="group" aria-label="Teclas de terminal"/);
  for (const label of ['Esc', 'Tab', 'Shift+Tab', '←', '↑', '↓', '→', 'Ctrl+C', 'Ctrl+D', 'Ctrl+L']) {
    assert.ok(html.includes(`>${label}</button>`), `must show ${label}`);
  }
  for (const label of ['Ctrl', 'Alt', 'Shift']) {
    assert.ok(html.includes(`aria-pressed="false">${label}</button>`), `must show ${label} as an inactive modifier`);
  }
});

test('S3.1: Minimize updates state to hidden without clearing session identity or process', () => {
  const initial = createInitialTerminalState();
  const openedState = terminalReducer(initial, {
    type: 'SESSION_OPENED',
    payload: {
      cwd: '/workspace/app',
      session: {
        id: 'term-app',
        cwd: '/workspace/app',
        canonicalCwd: '/workspace/app',
        cols: 80,
        rows: 24,
        pid: 101,
        running: true,
        createdAt: 1000,
        replay: 'initial history\n',
        cursor: 16,
      },
    },
  });

  assert.equal(openedState.isOpen, true);
  assert.equal(Object.values(openedState.sessions).find(s => s.cwd === '/workspace/app')?.pid, 101);

  // User clicks minimize
  const minimizedState = terminalReducer(openedState, {
    type: 'MINIMIZE',
  });

  assert.equal(minimizedState.isOpen, false, 'overlay must close/minimize');
  assert.equal(
    Object.values(minimizedState.sessions).find(s => s.cwd === '/workspace/app')?.pid,
    101,
    'session and process must NOT be destroyed on minimize'
  );

  // User reopens
  const reopenedState = terminalReducer(minimizedState, {
    type: 'OPEN',
    payload: { cwd: '/workspace/app' },
  });

  assert.equal(reopenedState.isOpen, true, 'overlay must reopen');
  assert.equal(
    Object.values(reopenedState.sessions).find(s => s.cwd === '/workspace/app')?.id,
    'term-app',
    'must preserve existing session on reopen'
  );
});

test('S3.2: Switching active projects maintains background session continuity', () => {
  let state = createInitialTerminalState();

  // Open Project A
  state = terminalReducer(state, {
    type: 'SESSION_OPENED',
    payload: {
      cwd: '/projects/A',
      session: {
        id: 'term-A',
        cwd: '/projects/A',
        canonicalCwd: '/projects/A',
        cols: 80,
        rows: 24,
        pid: 201,
        running: true,
        createdAt: 100,
      },
    },
  });

  // Switch to Project B and open terminal for B
  state = terminalReducer(state, {
    type: 'SESSION_OPENED',
    payload: {
      cwd: '/projects/B',
      session: {
        id: 'term-B',
        cwd: '/projects/B',
        canonicalCwd: '/projects/B',
        cols: 80,
        rows: 24,
        pid: 202,
        running: true,
        createdAt: 200,
      },
    },
  });

  assert.equal(Object.values(state.sessions).find(s => s.cwd === '/projects/A')?.pid, 201, 'Project A process must remain stored');
  assert.equal(Object.values(state.sessions).find(s => s.cwd === '/projects/B')?.pid, 202, 'Project B process must remain stored');
  assert.equal(state.activeCwd, '/projects/B');

  // Switch back to Project A
  state = terminalReducer(state, {
    type: 'SWITCH_PROJECT',
    payload: { cwd: '/projects/A' },
  });

  assert.equal(state.activeCwd, '/projects/A');
  assert.equal(Object.values(state.sessions).find(s => s.cwd === '/projects/A')?.id, 'term-A');
  assert.equal(Object.values(state.sessions).find(s => s.cwd === '/projects/B')?.id, 'term-B');
});

test('S3.3: Terminate confirmation modal protects against accidental termination', () => {
  const html = renderToStaticMarkup(
    React.createElement(TerminateConfirmationModal, {
      isOpen: true,
      projectName: 'my-project',
      locale: 'en',
      onConfirm: () => {},
      onCancel: () => {},
    })
  );

  assert.ok(html.includes('role="alertdialog"'), 'must use role="alertdialog"');
  assert.ok(html.includes('Terminate') || html.includes('Finalizar'), 'must show terminate action');
  assert.ok(html.includes('Cancel') || html.includes('Cancelar'), 'must show cancel action');
});

test('S3.3: Confirmed termination resets active project session allowing clean recreate', () => {
  let state = createInitialTerminalState();
  state = terminalReducer(state, {
    type: 'SESSION_OPENED',
    payload: {
      cwd: '/projects/A',
      session: {
        id: 'term-A',
        cwd: '/projects/A',
        canonicalCwd: '/projects/A',
        cols: 80,
        rows: 24,
        pid: 500,
        running: true,
        createdAt: 1,
      },
    },
  });

  // User confirms termination
  state = terminalReducer(state, {
    type: 'SESSION_TERMINATED',
    payload: { cwd: '/projects/A' },
  });

  assert.equal(state.isOpen, false, 'overlay must close upon termination');
  assert.equal(Object.values(state.sessions).find(s => s.cwd === '/projects/A'), undefined, 'terminated session must be evicted from state');

  // Reopening gets fresh session
  state = terminalReducer(state, {
    type: 'SESSION_OPENED',
    payload: {
      cwd: '/projects/A',
      session: {
        id: 'term-A-new',
        cwd: '/projects/A',
        canonicalCwd: '/projects/A',
        cols: 80,
        rows: 24,
        pid: 501,
        running: true,
        createdAt: 2,
      },
    },
  });

  assert.equal(Object.values(state.sessions).find(s => s.cwd === '/projects/A')?.id, 'term-A-new');
  assert.equal(Object.values(state.sessions).find(s => s.cwd === '/projects/A')?.pid, 501);
});

test('Error state and retry: displays error banner and allows retry action', () => {
  const html = renderToStaticMarkup(
    React.createElement(TerminalOverlay, {
      isOpen: true,
      projectName: 'error-proj',
      projectCwd: '/error/path',
      session: null,
      locale: 'en',
      status: 'error',
      errorMessage: 'Failed to connect to terminal backend',
      onMinimize: () => {},
      onTerminate: () => {},
      onRetry: () => {},
    })
  );

  assert.ok(html.includes('terminal-error-banner'), 'must render error banner');
  assert.ok(html.includes('Failed to connect to terminal backend'), 'must show error text');
  assert.ok(html.includes('btn-terminal-retry'), 'must offer retry button');
});

test('Natural exit: displays exit code notice without crashing', () => {
  const session: TerminalSessionDto = {
    id: 'term-natural-exit',
    cwd: '/proj',
    canonicalCwd: '/proj',
    cols: 80,
    rows: 24,
    pid: 777,
    running: false,
    createdAt: 100,
  };

  const html = renderToStaticMarkup(
    React.createElement(TerminalOverlay, {
      isOpen: true,
      projectName: 'exited-proj',
      projectCwd: '/proj',
      session,
      locale: 'en',
      status: 'exited',
      exitCode: 0,
      onMinimize: () => {},
      onTerminate: () => {},
      onRetry: () => {},
    })
  );

  assert.ok(html.includes('terminal-exit-banner'), 'must display natural exit banner');
  assert.ok(html.includes('0'), 'must display exit code');
});

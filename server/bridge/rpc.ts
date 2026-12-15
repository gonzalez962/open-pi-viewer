import fs from 'node:fs';
import { applyJobChange, parseJobChange } from '../../src/core/job-activity';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { getBridgeConfig, getAgnosticExecEnv } from '../config';
import { withGithubCredentials } from '../github-credentials';
import { broadcastSse, type RuntimeEventMetadata } from './sse';
import { isSessionPathAllowed, resolveCrossPlatformCwd } from './paths';
import {
  materializeProjectMcpEnforcement,
  computeRpcStartupArgs,
  normalizeProjectCwd,
} from './resource-activation';
import {
  setSessionStatus,
  invalidateSessionParseCache,
  sessionStatusMap,
  getSubprocessSpawner,
  setSessionAliveChecker,
  getActiveCwd,
  getActiveSessionFile,
  setActiveSessionFile,
  getActiveSessionId,
  setActiveSessionId,
} from './state';

export type PushNotificationHook = (event: {
  type: string;
  cwd?: string;
  sessionFile?: string | null;
  sessionId?: string | null;
  [key: string]: any;
}) => void;

const pushNotificationHooks = new Set<PushNotificationHook>();

export function addPushNotificationHook(hook: PushNotificationHook): () => void {
  pushNotificationHooks.add(hook);
  let unsubscribed = false;
  return () => {
    if (!unsubscribed) {
      unsubscribed = true;
      pushNotificationHooks.delete(hook);
    }
  };
}

function dispatchPushNotificationHooks(event: {
  type: string;
  cwd?: string;
  sessionFile?: string | null;
  sessionId?: string | null;
  [key: string]: any;
}): void {
  for (const hook of pushNotificationHooks) {
    try {
      hook(event);
    } catch (err) {
      console.warn('[Push notification hook error]:', err);
    }
  }
}

export class PiRpcSession {
  private child: ChildProcess | null = null;
  private pending = new Map<string, {
    resolve: (val: any) => void; reject: (err: any) => void;
    type: string; timer: ReturnType<typeof setTimeout> | undefined; armTimeout: () => void;
    capture?: (response: any) => unknown;
  }>();
  private stdoutBuffer = '';
  public readonly runtimeId = randomUUID();
  public cwd: string = getBridgeConfig().baseWorkspace || process.cwd();
  public sessionFile: string | null = null;
  public sessionId: string | null = null;
  public modelInfo: any = null;
  public pendingExtensionPrompts = new Map<string, any>();
  private dialogDeadlines = new Map<string, { expiresAt: number; timer: ReturnType<typeof setTimeout> }>();
  private agentRunning = false;
  private pendingPrompts = new Set<string>();
  public activeJobs: string[] = [];
  private gentleMode: string | null = null;
  private sequence = 0;
  private streamingMessage?: Record<string, any>;
  private streamingKey?: string;

  public get activity(): 'idle' | 'busy' | 'waiting' {
    if (this.pendingExtensionPrompts.size) return 'waiting';
    return this.agentRunning || this.pendingPrompts.size ? 'busy' : 'idle';
  }

  private owner() {
    return { cwd: this.cwd, sessionFile: this.sessionFile, sessionId: this.sessionId };
  }

  private publishEvent(event: Record<string, unknown>, durable = true,
    correlation?: Pick<RuntimeEventMetadata, 'assistantMessageId' | 'requestId'>) {
    const owner = this.owner();
    broadcastSse('pi://event', { ...event, ...owner, cwd: event.cwd || owner.cwd }, undefined, {
      cwd: owner.cwd, sessionFile: owner.sessionFile, runtimeId: this.runtimeId,
      ...(durable ? { sequence: ++this.sequence } : {}), ...correlation,
    });
  }

  private publishStatus(status: { state: 'error' | 'disconnected'; label: string; detail: string }) {
    broadcastSse('pi://status-change', { ...status, ...this.owner() }, undefined, { runtimeId: this.runtimeId });
  }

  private publishActivity(handledPromptId?: string) {
    this.publishEvent({ type: 'web_runtime_activity', activity: this.activity, handledPromptId });
  }

  private publishGentleMode() {
    const { sessionId, sessionFile, gentleMode } = this;
    if (sessionId && sessionFile) {
      this.publishEvent({ type: 'web_gentle_mode', gentleMode });
    }
  }

  private updateSessionStatus() {
    if (this.sessionFile) {
      setSessionStatus(this.sessionFile, this.activity === 'waiting' ? 'waiting'
        : this.activity === 'busy' || this.activeJobs.length ? 'working' : 'completed', this.sessionId, this);
    }
  }

  public async submitPrompt(command: { id: string; message: string; images?: unknown; streamingBehavior: string }) {
    const { id } = command;
    if (this.pendingPrompts.has(id)) throw new Error('Prompt ID is already pending');
    this.pendingPrompts.add(id);
    this.updateSessionStatus();
    let response;
    try {
      response = await this.sendCommand({ ...command, type: 'prompt' });
    } catch (error) {
      if (this.pendingPrompts.delete(id) && this.isAlive()) this.updateSessionStatus();
      throw error;
    }
    if (response?.success === false) throw new Error(response.error || 'Pi rejected the prompt');
    return response?.success === true && response.data?.disposition === 'handled' ? { id, handled: true } : { id };
  }

  public answerExtensionPrompt(response: { id: string; type: 'extension_ui_response' }) {
    const deadline = this.dialogDeadlines.get(response.id);
    if (deadline && Date.now() >= deadline.expiresAt) this.expireExtensionPrompt(response.id);
    if (!this.pendingExtensionPrompts.has(response.id)) {
      throw new Error('No pending extension UI request for this session and ID');
    }
    if (!this.sendRaw(response)) throw new Error('Failed to write extension UI response to Pi CLI stdin');
    this.removeExtensionPrompt(response.id);
    this.syncPromptTimeouts();
    this.updateSessionStatus();
    // Report current activity, not completion of a command or agent run.
    this.publishActivity();
  }

  private removeExtensionPrompt(id: string): boolean {
    clearTimeout(this.dialogDeadlines.get(id)?.timer);
    this.dialogDeadlines.delete(id);
    return this.pendingExtensionPrompts.delete(id);
  }

  private clearExtensionPrompts() {
    for (const id of this.pendingExtensionPrompts.keys()) this.removeExtensionPrompt(id);
  }

  private registerExtensionPrompt(request: any) {
    this.removeExtensionPrompt(request.id);
    this.pendingExtensionPrompts.set(request.id, { ...request });
    const timeout = request.timeout;
    if (!Number.isFinite(timeout) || timeout <= 0) return;
    const expiresAt = Date.now() + timeout;
    const timer = setTimeout(() => this.expireExtensionPrompt(request.id), timeout);
    this.dialogDeadlines.set(request.id, { timer, expiresAt });
  }

  private expireExtensionPrompt(id: string) {
    // Pi owns the timeout result. The bridge only retires its copy of the request.
    if (!this.removeExtensionPrompt(id)) return;
    this.syncPromptTimeouts();
    this.updateSessionStatus();
    this.publishEvent({ type: 'web_extension_ui_expired', id });
    this.publishActivity();
  }

  public async snapshot() {
    // Capture the boundary on the RPC response line, before later lines from
    // the same stdout chunk can mutate the runtime projection.
    return this.sendCommand({ type: 'get_messages' }, 15000, response => this.captureSnapshot(response));
  }

  private captureSnapshot(response: any) {
    if (response.success === false) throw new Error(response.error || 'Unable to read live messages');
    const now = Date.now();
    for (const [id, deadline] of this.dialogDeadlines) {
      if (deadline.expiresAt <= now) this.expireExtensionPrompt(id);
    }
    return {
      messages: response.data?.messages || [],
      sequence: this.sequence,
      streamingMessage: this.streamingMessage,
      activeJobs: [...this.activeJobs],
      gentleMode: this.gentleMode,
      activity: this.activity,
      pendingExtensionPrompts: [...this.pendingExtensionPrompts.values()].map(request => {
        const deadline = this.dialogDeadlines.get(request.id);
        return deadline ? { ...request, timeout: deadline.expiresAt - now } : request;
      }),
    };
  }

  public isAlive(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  public kill() {
    dispatchPushNotificationHooks({ type: 'runtime_disconnected', cwd: this.cwd, sessionId: this.sessionId, sessionFile: this.sessionFile });
    this.activeJobs = [];
    if (this.gentleMode !== null) {
      this.gentleMode = null;
      this.publishGentleMode();
    }
    this.clearExtensionPrompts();
    this.pendingPrompts.clear();
    this.agentRunning = false;
    this.streamingMessage = undefined;
    this.streamingKey = undefined;
    if (this.child) {
      // Explicit termination also publishes ownership; the retired child's exit
      // listener is intentionally ignored after the process is detached.
      this.publishStatus({ state: 'disconnected', label: 'Disconnected', detail: 'Pi RPC process stopped' });
      try {
        this.child.kill();
      } catch {}
      this.child = null;
    }
    this.rejectPendingCommands();
  }

  private rejectPendingCommands() {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(`Subprocess terminated for request ${id}`));
    }
    this.pending.clear();
  }

  private syncPromptTimeouts() {
    // Pi may delay a prompt ACK until an interactive handler returns; user think
    // time must not expire the waiter. The RPC deadline resumes after the answer.
    for (const req of this.pending.values()) {
      if (req.type !== 'prompt') continue;
      if (this.pendingExtensionPrompts.size) {
        clearTimeout(req.timer);
        req.timer = undefined;
      } else if (!req.timer) {
        req.armTimeout();
      }
    }
  }

  public async ensureRunning(cwd: string, sessionFile?: string | null): Promise<void> {
    const resolvedCwd = resolveCrossPlatformCwd(cwd);
    if (this.isAlive() && this.cwd === resolvedCwd && (sessionFile ? this.sessionFile === sessionFile : true)) {
      return;
    }

    this.kill();
    this.cwd = resolvedCwd;
    this.sessionId = null;
    this.sessionFile = sessionFile || null;
    this.stdoutBuffer = '';

    const cfg = getBridgeConfig();
    const nodePath = cfg.nodeExecutable;
    const entrypoint = cfg.piCliPath;

    // Enforce MCP materialization atomically and compute authorized startup flags
    await materializeProjectMcpEnforcement(this.cwd);
    const startupArgs = await computeRpcStartupArgs(this.cwd);

    let childProc: ChildProcess | null = null;
    const env = withGithubCredentials({
      ...getAgnosticExecEnv(),
      GENTLE_SHELL_INTERACTIVE_HOST: '1',
      GENTLE_PI_PROFILE_FOLLOW: '1',
    });
    const customSpawner = getSubprocessSpawner();

    if (customSpawner) {
      const args = ['--mode', 'rpc', '--approve', ...startupArgs];
      if (this.sessionFile && fs.existsSync(this.sessionFile)) {
        args.push('--session', this.sessionFile);
      }
      try {
        childProc = customSpawner(nodePath, args, {
          cwd: this.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
        });
      } catch (err) {
        console.warn('[Pi RPC spawn error]:', err);
        childProc = null;
      }
    } else if (entrypoint && fs.existsSync(entrypoint)) {
      const args = [entrypoint, '--mode', 'rpc', '--approve', ...startupArgs];
      if (this.sessionFile && fs.existsSync(this.sessionFile)) {
        args.push('--session', this.sessionFile);
      }
      try {
        childProc = spawn(nodePath, args, {
          cwd: this.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
        });
      } catch (err) {
        console.warn('[Pi RPC spawn error]:', err);
        childProc = null;
      }
    } else {
      const args = ['--mode', 'rpc', '--approve', ...startupArgs];
      if (this.sessionFile && fs.existsSync(this.sessionFile)) {
        args.push('--session', this.sessionFile);
      }
      try {
        childProc = spawn('pi', args, {
          cwd: this.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: process.platform === 'win32',
          env,
        });
      } catch (err) {
        console.warn('[Pi RPC spawn error]:', err);
        childProc = null;
      }
    }

    if (!childProc) {
      this.child = null;
      return;
    }
    this.child = childProc;

    this.child.on('error', (err) => {
      if (this.child !== childProc) return;
      this.gentleMode = null;
      console.warn('[Pi RPC subprocess error]:', err);
      this.publishStatus({ state: 'error', label: 'Process Error', detail: `Failed to spawn Pi RPC: ${err.message}` });
    });

    this.child.stdout?.on('data', (chunk) => {
      if (this.child !== childProc) return;
      this.stdoutBuffer += chunk.toString();
      const lines = this.stdoutBuffer.split('\n');
      this.stdoutBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          this.handleStdoutLine(parsed);
        } catch {
          // Ignore non-JSON line
        }
      }
    });

    this.child.stderr?.on('data', (chunk) => {
      // Strip terminal OSC title and control codes that Pi CLI emits for terminal window title
      const cleaned = chunk.toString().replace(/\x1b\][^\x07\x1b]*[\x07\x1b]/g, '').trim();
      if (cleaned) {
        console.warn('[Pi CLI stderr]:', cleaned);
      }
    });

    this.child.on('exit', (code, signal) => {
      if (this.child !== childProc) return;
      dispatchPushNotificationHooks({ type: 'runtime_disconnected', cwd: this.cwd, sessionId: this.sessionId, sessionFile: this.sessionFile });
      this.clearExtensionPrompts();
      this.activeJobs = [];
      this.gentleMode = null;
      this.pendingPrompts.clear();
      this.agentRunning = false;
      this.streamingMessage = undefined;
      this.streamingKey = undefined;
      console.log(`[Pi CLI exit] code: ${code}, signal: ${signal}`);
      if (this.sessionFile) {
        const norm = path.resolve(this.sessionFile);
        const currentStat = sessionStatusMap.get(norm);
        if (currentStat === 'working' || currentStat === 'waiting') {
          setSessionStatus(this.sessionFile, 'completed', this.sessionId, this);
        }
      }
      this.child = null;
      this.rejectPendingCommands();
      this.publishStatus({
        state: code === 0 ? 'disconnected' : 'error',
        label: code === 0 ? 'Disconnected' : 'Process Error',
        detail: code === 0 ? 'Pi RPC process exited' : `Pi RPC process exited (${signal || code})`,
      });
    });

    // Initial get_state handshake with 60s timeout (allows extension loading on cold start)
    const reqId = `init-${Date.now()}`;
    try {
      const stateRes = await this.sendCommand({ id: reqId, type: 'get_state' }, 60000);
      if (stateRes?.data) {
        this.sessionId = stateRes.data.sessionId || null;
        this.sessionFile = stateRes.data.sessionFile || null;
        this.modelInfo = stateRes.data.model || null;
        if (stateRes.data.isStreaming) this.agentRunning = true;
        // Publish runtime identity only after the authoritative handshake.
        if (this.sessionId && this.sessionFile) this.publishEvent({ type: 'web_runtime_ready' }, false);
        if (this.gentleMode !== null) this.publishGentleMode();
      }
    } catch (e) {
      console.warn('[Pi CLI get_state handshake warning]:', e);
    }
  }

  public async sendCommand(cmd: any, timeoutMs = 15000, capture?: (response: any) => unknown): Promise<any> {
    if (!this.isAlive() || !this.child?.stdin) {
      throw new Error('Pi CLI subprocess is not running');
    }

    const id = cmd.id || `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (this.pending.has(id)) throw new Error('RPC request ID is already pending');
    cmd.id = id;

    return new Promise((resolve, reject) => {
      const req = {
        resolve, reject, capture, type: cmd.type, timer: undefined as ReturnType<typeof setTimeout> | undefined,
        armTimeout: () => {
          req.timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`Timeout waiting for response to ${cmd.type || id} (${timeoutMs}ms)`));
          }, timeoutMs);
        },
      };
      this.pending.set(id, req);
      if (cmd.type !== 'prompt' || !this.pendingExtensionPrompts.size) req.armTimeout();
      try {
        this.child!.stdin!.write(JSON.stringify(cmd) + '\n');
      } catch (error) {
        clearTimeout(req.timer);
        this.pending.delete(id);
        throw error;
      }
    });
  }

  public sendRaw(obj: any): boolean {
    if (!this.isAlive() || !this.child?.stdin) {
      return false;
    }
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  private handleStdoutLine(data: any) {
    // Only response frames settle command waiters; event IDs are independent.
    if (data.type === 'response' && data.id && this.pending.has(data.id)) {
      const p = this.pending.get(data.id)!;
      if (data.command !== undefined && data.command !== p.type) return;
      clearTimeout(p.timer);
      this.pending.delete(data.id);
      // Fold ACK ownership before reading later frames, including a full turn in this chunk.
      if (p.type === 'prompt' && this.pendingPrompts.delete(data.id)) {
        if (data.success === false) {
          this.updateSessionStatus();
        } else if (data.success === true && data.data?.disposition === 'handled') {
          this.updateSessionStatus();
          this.publishActivity(data.id);
        }
      }
      try { p.resolve(p.capture ? p.capture(data) : data); }
      catch (error) { p.reject(error); }
      return;
    }

    // These fire-and-forget frames neither acknowledge prompts nor create dialogs.
    if (data.type === 'extension_ui_request') {
      if (data.method === 'notify') {
        if (this.sessionId && this.sessionFile && typeof data.message === 'string' && data.message.trim()) {
          this.publishEvent({ ...data, cwd: this.cwd }, false);
        }
        return;
      }
      if (data.method === 'setStatus' && data.statusKey === 'gentle:mode') {
        this.gentleMode = typeof data.statusText === 'string' && data.statusText.trim() ? data.statusText : null;
        this.publishGentleMode();
        return;
      }
    }

    // 2. If it's an event (type: message_start, message_update, tool_*, agent_*, etc.), broadcast to SSE!
    if (data.type) {
      const owner = this.owner();
      data = { ...data, ...owner, cwd: data.cwd || owner.cwd };
      let assistantMessageId: string | undefined;
      let requestId: string | undefined;
      if ((data.type === 'message_start' || data.type === 'message_update') && data.message?.role === 'assistant') {
        this.streamingKey = data.message.id || this.streamingKey || randomUUID();
        assistantMessageId = this.streamingKey;
        this.streamingMessage = { ...data.message, id: assistantMessageId };
      } else if (data.type === 'message_start' && data.message?.role === 'user' && typeof data.message.requestId === 'string') {
        requestId = data.message.requestId;
      } else if (data.type === 'message_update' && this.streamingMessage) {
        const update = data.assistantMessageEvent;
        const delta = update?.type === 'text_delta' && typeof update.delta === 'string' ? update.delta : '';
        const thinking = update?.type === 'thinking_delta' && typeof update.delta === 'string' ? update.delta : '';
        const content = this.streamingMessage.content;
        const blocks = Array.isArray(content) ? [...content] : content ? [{ type: 'text', text: content }] : [];
        const type = delta ? 'text' : 'thinking';
        if (delta || thinking) {
          const index = update?.contentIndex ?? Math.max(0, blocks.length - 1);
          const previous = blocks[index]?.type === type ? blocks[index][type] : '';
          blocks[index] = { type, [type]: (previous ?? '') + (delta || thinking) };
          this.streamingMessage = { ...this.streamingMessage, content: blocks };
        }
      } else if (data.type === 'message_end' && data.message?.role === 'assistant') {
        assistantMessageId = this.streamingKey;
        this.streamingMessage = undefined;
        this.streamingKey = undefined;
      }

      const jobChange = parseJobChange(data);
      if (jobChange) {
        this.activeJobs = applyJobChange(this.activeJobs, jobChange);
        this.updateSessionStatus();
      }

      if (data.type === 'agent_start' || (data.type === 'message_start' && data.message?.role === 'assistant')) {
        this.agentRunning = true;
        this.updateSessionStatus();
      } else if (data.type === 'extension_ui_request') {
        const method = data.method;
        if (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor') {
          this.registerExtensionPrompt(data);
          this.syncPromptTimeouts();
          this.updateSessionStatus();
          dispatchPushNotificationHooks({
            type: 'extension_ui_request',
            method,
            id: data.id,
            cwd: data.cwd,
            sessionFile: this.sessionFile,
            sessionId: this.sessionId,
          });
        }
      }

      if (data.type === 'agent_start' || data.type === 'message_end' || data.type === 'tool_execution_end' || (data.type === 'extension_ui_request' && data.method === 'setWidget')) {
        dispatchPushNotificationHooks(data);
      }
      this.publishEvent(data, true, { assistantMessageId, requestId });

      // When Pi CLI finishes a turn (agent_end without willRetry), also emit agent_settled
      // so the frontend reducer transitions agentActivity from 'busy' back to 'idle'.
      if (data.type === 'agent_settled' || (data.type === 'agent_end' && !data.willRetry)) {
        this.agentRunning = false;
        this.streamingMessage = undefined;
        this.streamingKey = undefined;
        this.clearExtensionPrompts();
        this.syncPromptTimeouts();
        this.updateSessionStatus();
        if (this.sessionFile) invalidateSessionParseCache(this.sessionFile);
        if (data.type === 'agent_settled') return;
        this.publishEvent({ type: 'agent_settled', messages: data.messages });
        dispatchPushNotificationHooks({
          type: 'agent_settled',
          messages: data.messages,
          cwd: this.cwd,
          sessionFile: this.sessionFile,
          sessionId: this.sessionId,
        });
      }
    }
  }
}

export const sessionPool = new Map<string, PiRpcSession>();
const sessionCreations = new Map<string, Promise<PiRpcSession>>();

setSessionAliveChecker((norm) => {
  const rpc = sessionPool.get(norm);
  return rpc ? rpc.isAlive() : false;
});

export async function getOrCreatePiRpc(cwd: string, sessionFile?: string | null): Promise<PiRpcSession> {
  const normFile = sessionFile ? path.resolve(sessionFile) : null;
  if (normFile) {
    const creating = sessionCreations.get(normFile);
    if (creating) return creating;
    const existing = sessionPool.get(normFile);
    if (existing && existing.isAlive()) {
      return existing;
    }
  }

  // Pool management: prune dead or completed idle processes if pool size >= 4
  if (sessionPool.size >= 4) {
    for (const [sFile, rpc] of sessionPool.entries()) {
      if (sFile !== normFile && !sessionCreations.has(sFile) && rpc.activity === 'idle' && rpc.activeJobs.length === 0 && sessionStatusMap.get(sFile) !== 'working' && sessionStatusMap.get(sFile) !== 'waiting') {
        rpc.kill();
        sessionPool.delete(sFile);
        if (sessionStatusMap.get(sFile) !== 'waiting') {
          sessionStatusMap.delete(sFile);
        }
        break;
      }
    }
  }

  const rpc = new PiRpcSession();
  if (normFile) sessionPool.set(normFile, rpc);
  const creation = rpc.ensureRunning(resolveCrossPlatformCwd(cwd), normFile).then(() => rpc);
  if (normFile) sessionCreations.set(normFile, creation);
  try {
    return await creation;
  } finally {
    if (normFile && sessionCreations.get(normFile) === creation) sessionCreations.delete(normFile);
  }
}

export function getActiveRpc(): PiRpcSession | null {
  const activeSessionFile = getActiveSessionFile();
  if (!activeSessionFile) {
    return null;
  }
  const norm = path.resolve(activeSessionFile);
  const rpc = sessionPool.get(norm);
  return rpc && rpc.isAlive() ? rpc : null;
}

export function resetPiRpcForTest(): void {
  for (const rpc of sessionPool.values()) {
    rpc.kill();
  }
  sessionPool.clear();
  sessionCreations.clear();
  setActiveSessionFile(null);
  setActiveSessionId(null);
  pushNotificationHooks.clear();
}

export const piRpc = {
  get sessionFile() {
    return getActiveSessionFile();
  },
  set sessionFile(v: string | null) {
    setActiveSessionFile(v);
  },
  get sessionId() {
    return getActiveSessionId();
  },
  set sessionId(v: string | null) {
    setActiveSessionId(v);
  },
  isAlive() {
    return getActiveRpc()?.isAlive() ?? false;
  },
  get modelInfo() {
    return getActiveRpc()?.modelInfo ?? null;
  },
  kill() {
    for (const rpc of sessionPool.values()) {
      rpc.kill();
    }
    sessionPool.clear();
  },
  async sendCommand(cmd: any, timeoutMs?: number) {
    const rpc = await getOrCreatePiRpc(getActiveCwd(), getActiveSessionFile());
    return rpc.sendCommand(cmd, timeoutMs);
  },
  async ensureRunning(cwd: string, sessionFile?: string | null) {
    await getOrCreatePiRpc(cwd, sessionFile);
  },
};

export function handleDiscoverEnvironment() {
  const cfg = getBridgeConfig();
  const nodePath = cfg.nodeExecutable;
  const piCli = cfg.piCliPath;
  const isDiscovered = Boolean(piCli && fs.existsSync(piCli));

  return {
    status: isDiscovered ? 'ready' : 'missing',
    entrypoint: {
      status: isDiscovered ? 'discovered' : 'missing',
      path: piCli,
      candidates: piCli ? [piCli] : [],
      message: isDiscovered ? null : 'Pi CLI entrypoint not detected. Configure piCliPath in server/config.json or install globally.',
    },
    initialDirectory: {
      status: 'discovered',
      path: getActiveCwd(),
      message: null,
    },
    nodePath,
    issues: isDiscovered ? [] : ['missing_entrypoint'],
  };
}

export function handleDetectGentleShell() {
  return {
    status: 'missing',
    path: null,
    entrypoint: null,
    candidates: [],
    message: null,
  };
}

export function resolveTurnTarget(payload: { cwd?: unknown; sessionFile?: unknown; runtimeId?: unknown }) {
  const { cwd, sessionFile, runtimeId } = payload;
  if (cwd === undefined && sessionFile === undefined && runtimeId === undefined) return null;
  if (typeof sessionFile !== 'string' || !sessionFile.trim() ||
      (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) ||
      (runtimeId !== undefined && (typeof runtimeId !== 'string' || !runtimeId.trim() || cwd === undefined))) {
    throw new Error('Invalid session target');
  }

  const file = path.resolve(sessionFile);
  if (!isSessionPathAllowed(file, true)) throw new Error('Session is not available');
  const rpc = sessionPool.get(file);
  const project = cwd === undefined ? undefined : normalizeProjectCwd(cwd);
  if (project !== undefined) {
    // Without a live owner, check the persisted binding before any startup.
    const owner = rpc?.isAlive() ? rpc.cwd : readSessionProject(file);
    if (!owner || normalizeProjectCwd(owner) !== project) throw new Error('Session does not belong to project');
  }
  if (runtimeId !== undefined && (!rpc?.isAlive() || rpc.runtimeId !== runtimeId)) {
    throw new Error('Pi RPC session has been replaced or is not active');
  }
  return { file, cwd: cwd === undefined ? undefined : resolveCrossPlatformCwd(cwd), rpc };
}

function readSessionProject(file: string): string | undefined {
  try {
    const header = JSON.parse(fs.readFileSync(file, 'utf8').split('\n', 1)[0]);
    if (header.type === 'session' && typeof header.cwd === 'string') return header.cwd;
  } catch { /* An unreadable session cannot authorize startup. */ }
}

export function requireLiveTurnTarget(file: string, rpc: PiRpcSession | undefined): PiRpcSession {
  if (sessionCreations.has(file)) throw new Error('Session is still starting');
  if (!rpc?.isAlive() || !rpc.sessionFile || path.resolve(rpc.sessionFile) !== file) {
    throw new Error('Pi RPC session is not active');
  }
  return rpc;
}

export async function handleSendPrompt(args: any = {}) {
  const payload = args.payload || {};
  const { id, message, images } = payload;
  const streamingBehavior = payload.streamingBehavior || 'steer';
  if (!id || !message) throw new Error('Prompt ID and message are required');

  const target = resolveTurnTarget(payload);
  let rpc: PiRpcSession;
  if (target && (payload.streamingBehavior != null || payload.runtimeId !== undefined || !target.cwd)) {
    // Steer/queue and incarnation-pinned sends are commands for an existing Pi only.
    rpc = requireLiveTurnTarget(target.file, target.rpc);
  } else if (target?.cwd) {
    rpc = await getOrCreatePiRpc(target.cwd, target.file);
    if (normalizeProjectCwd(rpc.cwd) !== normalizeProjectCwd(target.cwd) ||
        !rpc.sessionFile || path.resolve(rpc.sessionFile) !== target.file) {
      throw new Error('Pi RPC session does not match the target');
    }
  } else {
    rpc = await getOrCreatePiRpc(getActiveCwd(), getActiveSessionFile());
  }
  return rpc.submitPrompt({ id, message, images, streamingBehavior });
}

export async function handleSendExtensionUiResponse(args: any = {}) {
  const payload = args.payload || {};
  const id = payload.id;
  if (!id) {
    throw new Error('Extension UI response missing required request ID');
  }

  const responseObj: any = {
    type: 'extension_ui_response',
    id,
  };

  if (payload.cancelled) {
    responseObj.cancelled = true;
  } else if (typeof payload.confirmed === 'boolean') {
    responseObj.confirmed = payload.confirmed;
  } else if (payload.value !== undefined) {
    responseObj.value = payload.value;
  } else {
    responseObj.cancelled = true;
  }

  const target = resolveTurnTarget(payload);
  const rpc = target ? requireLiveTurnTarget(target.file, target.rpc) : getActiveRpc();
  if (!rpc) {
    throw new Error('Pi RPC session is not active');
  }

  rpc.answerExtensionPrompt(responseObj);

  return {
    id,
    success: true,
  };
}

export async function handleAbort(args: any = {}) {
  const target = resolveTurnTarget(args.payload || {});
  const rpc = target ? requireLiveTurnTarget(target.file, target.rpc) : getActiveRpc();
  if (rpc) await rpc.sendCommand({ type: 'abort' }, 5000);
  return null;
}

/** Detach the browser; the bridge, not the subscriber, owns Pi processes. */
export function handleDisconnect() {
  return null;
}

export function handleStopSession(args: any = {}) {
  const target = resolveTurnTarget(args.payload || {});
  if (!target) throw new Error('Session file is required to stop a session');
  const rpc = requireLiveTurnTarget(target.file, target.rpc);
  rpc.kill();
  sessionPool.delete(target.file);
  setSessionStatus(target.file, 'completed', rpc.sessionId, rpc);
  return null;
}

export function handleGetBridgeState() {
  return {
    connected: true,
    cwd: getActiveCwd(),
    sessionId: piRpc.sessionId,
  };
}

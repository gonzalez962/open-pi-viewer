import type { ModelInfo } from './models';
import type { ExtensionUiRequest } from './events';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface BridgeStatus {
  state: ConnectionState;
  label: string;
  detail: string;
  model?: ModelInfo | null;
}

export interface ConnectConfig {
  nodePath: string;
  piEntrypoint: string;
  workingDirectory: string;
  fileTreeRefreshInterval?: number;
}

export interface ConnectSessionOptions {
  sessionFile?: string;
  requireSessionFileExists?: boolean;
  loadAll?: boolean;
}

export interface ConnectResult {
  runtimeId?: string;
  sequence?: number;
  streamingMessage?: unknown;
  activity?: 'idle' | 'busy' | 'waiting';
  pendingExtensionPrompts?: ExtensionUiRequest[];
  activeJobs?: string[];
  gentleMode?: string | null;
  connected: boolean;
  model: ModelInfo | null;
  sessionId?: string;
  sessionFile?: string;
  messageCount?: number;
  canonicalCwd?: string;
  messages?: unknown[];
  hasMore?: boolean;
}

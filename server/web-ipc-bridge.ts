export type { SubprocessSpawner } from './bridge/state';
export {
  setSessionsRootDirForTest,
  getSessionsRootDir,
  setSubprocessSpawnerForTest,
  getSessionStatus,
  setSessionStatus,
  setSessionAliveChecker,
  sessionParseCache,
  invalidateSessionParseCache,
  getActiveThinkingLevel,
} from './bridge/state';

export { addSseClient, removeSseClient, broadcastSse } from './bridge/sse';
export { resolveCrossPlatformCwd, getAvailableDrives, getFilesystemShortcuts } from './bridge/paths';
export { getOrCreatePiRpc, resetPiRpcForTest } from './bridge/rpc';

export {
  resolveSessionsDir,
  discoverAllProjectsWithSessions,
  parseSessionFile,
  listSessions,
  calculateSessionStats,
  isConversationMessage,
  isActivityMessage,
} from './bridge/sessions';

export type { PiChainStep, PiChain } from './bridge/sdd';
export {
  discoverAgentDefinitions,
  getSddProfilesImpl,
  setActiveSddProfileImpl,
  discoverPiChains,
} from './bridge/sdd';

export {
  getEngramProjectImpl,
  getEngramCloudStatusImpl,
  enrollEngramProjectImpl,
  getEngramObservationsImpl,
  parseEngramProjectFromStats,
  parseEngramCloudStatus,
  clearEngramCacheForTest,
} from './bridge/engram';

export {
  getGithubAuthStatus,
  cloneGithubRepository,
  createGithubRepository,
  listGithubRepositories,
  setProcessRunnerForTest,
  parseGithubRepository,
  buildChildGitEnv,
  groupRepositoriesByOwner,
  parsePaginatedJsonArrays,
} from './bridge/github';

export {
  loadResourceActivationPolicy,
  saveResourceActivationPolicy,
  loadProjectResourceActivation,
  saveProjectResourceActivation,
  getProjectResourceActivationPath,
  setResourceActivation,
  normalizeProjectCwd,
  getEffectiveExtensionActivation,
  getEffectiveMcpActivation,
  materializeProjectMcpEnforcement,
  computeRpcStartupArgs,
  setPiAgentDirForTest,
  getPiAgentDir,
} from './bridge/resource-activation';

export {
  getMcpServersImpl,
  getPiResourcesImpl,
  getAvailableModelsImpl,
  handleGetEnabledModels,
  handleToggleMcpServer,
  handleTogglePiResource,
} from './bridge/models';

export {
  handleUpsertCustomProvider,
  handleDeleteCustomProvider,
} from './bridge/custom-providers';

import { handleDeleteMcpServer, handleDeletePiResource } from './bridge/resource-deletion';
import { listProjectWorktrees, createProjectWorktree } from './bridge/worktrees';
import {
  getProjectGithubIssueDetail, getProjectGithubIssueWriteCapabilities, listProjectGithubIssueComments,
  listProjectGithubIssues, mutateProjectGithubIssue,
} from './bridge/github-issues';

import {
  handlePickDirectory,
  handleBrowseFilesystem,
  handleListWorkspaceDir,
  handleCreateWorkspaceDir,
  handleDeleteWorkspaceDir,
  handleReadWorkspaceFile,
  handleSaveWorkspaceFile,
  handleGetWorkspaceGitStatus,
  handleGetWorkspaceFileDiff,
  handleListWorkspaceBranches,
  handleSwitchWorkspaceBranch,
  handleCloneWorkspaceBranch,
  handleCreateWorkspaceBranch,
  handleDeleteWorkspaceBranch,
  handlePublishWorkspaceBranch,
  handleListWorkspaceBranchCommits,
} from './bridge/paths';

import {
  handleDiscoverEnvironment,
  handleDetectGentleShell,
  handleSendPrompt,
  handleSendExtensionUiResponse,
  handleAbort,
  handleDisconnect,
  handleStopSession,
  handleGetBridgeState,
} from './bridge/rpc';

import {
  handleConnect,
  handleListSessions,
  handleSwitchSession,
  handleGetMessages,
  handleNewSession,
  handleDeleteSession,
  handleRenameSession,
  handleGetSessionStats,
  handleGetSessionPersistenceStatus,
  handleDiscoverAllProjects,
} from './bridge/sessions';

import {
  handleGetSddProfiles,
  handleSetActiveSddProfile,
  handleSaveSddProfile,
  handleDeleteSddProfile,
  handleGetPiChains,
} from './bridge/sdd';

import {
  handleGetEngramProject,
  handleGetEngramCloudStatus,
  handleEnrollEngramProject,
  handleGetEngramObservations,
} from './bridge/engram';

import {
  getGithubAuthStatus,
  cloneGithubRepository,
  createGithubRepository,
  listGithubRepositories,
} from './bridge/github';

import {
  handleGetAvailableModels,
  handleGetEnabledModels,
  handleSaveEnabledModels,
  handleSetModel,
  handleGetAvailableThinkingLevels,
  handleSetThinkingLevel,
  handleGetCustomProviders,
  handleSaveCustomProviders,
  handleGetModelThinkingLevels,
  handleSaveModelThinkingLevels,
  handleImportProviderCredentials,
  handleDiscoverProviderModels,
  handleGetMcpServers,
  handleSaveMcpServer,
  handleImportMcpServers,
  handleToggleMcpServer,
  handleGetPiResources,
  handleTogglePiResource,
} from './bridge/models';

import {
  handleUpsertCustomProvider,
  handleDeleteCustomProvider,
} from './bridge/custom-providers';

import {
  setResourceActivation,
} from './bridge/resource-activation';

import {
  loadViewerStorage,
  saveViewerStorage,
  updateViewerStorageKey,
  patchSpeechPreferences,
  sanitizeStorageForClient,
} from './storage';
import {
  inspectCustomModel,
} from './bridge/speech';
import {
  synthesizeTts,
  transcribeStt,
} from './bridge/speech-runner';
import {
  checkWyomingHealth,
} from './bridge/wyoming-client';
import {
  manageDockerSpeechService,
  getDockerContainerInfo,
  type DockerSpeechService,
  type DockerSpeechAction,
} from './bridge/docker-speech';

import { handleGetProjectKanban, handleSaveProjectKanban } from './bridge/kanban';
import { getVoiceCredential, saveVoiceCredential, clearVoiceCredential, voiceCredentialStatus } from './bridge/speech-secrets';
import { githubCredentialStatus, saveGithubCredential, clearGithubCredential } from './github-credentials';
import { isOAuthCommand, OAUTH_UNAUTHORIZED_MESSAGE } from './bridge/oauth-access';
import { oauthManager } from './bridge/oauth';
import type { GithubCloneJobOwner, GithubCloneJobs } from './bridge/github-clone-jobs';

// ---------------------------------------------------------------------------
// IPC Command Dispatcher
// ---------------------------------------------------------------------------

export interface WebIpcContext {
  oauthOwner?: string;
  hasLivePrivateIssueSession?: () => boolean;
  hasLiveGithubIssueWriteSession?: () => boolean;
  viewerOwner?: GithubCloneJobOwner;
  githubCloneJobs?: GithubCloneJobs;
}

export async function handleIpcCommand(cmd: string, args: any = {}, context: WebIpcContext = {}) {
  if (isOAuthCommand(cmd) && !context.oauthOwner) {
    throw new Error(OAUTH_UNAUTHORIZED_MESSAGE);
  }
  switch (cmd) {
    case 'discover_environment':
      return handleDiscoverEnvironment();
    case 'detect_gentle_shell':
      return handleDetectGentleShell();
    case 'connect':
      return await handleConnect(args);
    case 'send_prompt':
      return await handleSendPrompt(args);
    case 'send_extension_ui_response':
      return await handleSendExtensionUiResponse(args);
    case 'abort':
      return await handleAbort(args);
    case 'disconnect':
      return handleDisconnect();
    case 'stop_session':
      return handleStopSession(args);
    case 'list_sessions':
      return handleListSessions(args);
    case 'switch_session':
      return handleSwitchSession(args);
    case 'get_messages':
      return handleGetMessages();
    case 'new_session':
      return handleNewSession(args);
    case 'delete_session':
      return handleDeleteSession(args);
    case 'rename_session':
      return await handleRenameSession(args);
    case 'get_sdd_profiles':
      return handleGetSddProfiles(args);
    case 'set_active_sdd_profile':
      return handleSetActiveSddProfile(args);
    case 'save_sdd_profile':
      return handleSaveSddProfile(args);
    case 'delete_sdd_profile':
      return handleDeleteSddProfile(args);
    case 'get_pi_chains':
      return handleGetPiChains();
    case 'get_available_models':
      return handleGetAvailableModels();
    case 'get_enabled_models':
      return handleGetEnabledModels();
    case 'save_enabled_models':
      return handleSaveEnabledModels(args.payload || args);
    case 'set_model':
      return await handleSetModel(args);
    case 'get_available_thinking_levels':
      return handleGetAvailableThinkingLevels();
    case 'set_thinking_level':
      return await handleSetThinkingLevel(args);
    case 'import_provider_credentials':
      return handleImportProviderCredentials(args);
    case 'discover_provider_models':
      return await handleDiscoverProviderModels(args);
    case 'get_custom_providers':
      return handleGetCustomProviders();
    case 'save_custom_providers':
      return handleSaveCustomProviders(args);
    case 'upsert_custom_provider':
      return handleUpsertCustomProvider(args.payload || args);
    case 'delete_custom_provider':
      return handleDeleteCustomProvider(args.payload || args);
    case 'get_model_thinking_levels':
      return handleGetModelThinkingLevels();
    case 'save_model_thinking_levels':
      return handleSaveModelThinkingLevels(args);
    case 'get_mcp_servers':
      return handleGetMcpServers(args);
    case 'save_mcp_server':
      return handleSaveMcpServer(args.payload || args);
    case 'import_mcp_servers':
      return handleImportMcpServers(args.payload || args);
    case 'toggle_mcp_server':
      return await handleToggleMcpServer(args.payload || args);
    case 'delete_mcp_server':
      return handleDeleteMcpServer(args.payload || args);
    case 'get_pi_resources':
      return handleGetPiResources(args);
    case 'toggle_pi_resource':
      return await handleTogglePiResource(args.payload || args);
    case 'delete_pi_resource':
      return handleDeletePiResource(args.payload || args);
    case 'set_resource_activation':
      return await setResourceActivation(args.payload || args);
    case 'get_builtin_oauth_providers':
      return oauthManager.list(context.oauthOwner);
    case 'get_builtin_provider_catalog': {
      const rawPayload = args.payload ?? args;
      const providerId = typeof rawPayload === 'string' ? rawPayload : rawPayload?.providerId;
      if (!providerId || typeof providerId !== 'string' || !providerId.trim()) {
        throw new Error('Provider ID is required to query configuration catalog');
      }
      return await oauthManager.catalog(providerId.trim(), context.oauthOwner);
    }
    case 'start_oauth_login':
      return oauthManager.start(context.oauthOwner!, args.payload);
    case 'cancel_oauth_login':
      return oauthManager.cancel(context.oauthOwner!, args.payload);
    case 'send_oauth_prompt_response':
      return oauthManager.respond(context.oauthOwner!, args.payload);
    case 'logout_oauth_provider':
      return oauthManager.logout(context.oauthOwner!, args.payload);
    case 'get_engram_project':
      return handleGetEngramProject(args);
    case 'get_engram_cloud_status':
      return await handleGetEngramCloudStatus(args);
    case 'enroll_engram_project':
      return handleEnrollEngramProject(args);
    case 'get_engram_observations':
      return handleGetEngramObservations(args);
    case 'get_project_kanban':
      return handleGetProjectKanban(args);
    case 'save_project_kanban':
      return handleSaveProjectKanban(args);
    case 'list_project_worktrees':
      return listProjectWorktrees(args.payload);
    case 'create_project_worktree':
      return createProjectWorktree(args.payload);
    case 'list_workspace_dir':
      return handleListWorkspaceDir(args);
    case 'create_workspace_dir':
      return handleCreateWorkspaceDir(args);
    case 'delete_workspace_dir':
      return handleDeleteWorkspaceDir(args);
    case 'read_workspace_file':
      return handleReadWorkspaceFile(args);
    case 'save_workspace_file':
      return handleSaveWorkspaceFile(args);
    case 'get_workspace_git_status':
      return handleGetWorkspaceGitStatus(args);
    case 'get_workspace_file_diff':
      return handleGetWorkspaceFileDiff(args);
    case 'list_workspace_branches':
      return handleListWorkspaceBranches(args);
    case 'switch_workspace_branch':
      return handleSwitchWorkspaceBranch(args);
    case 'clone_workspace_branch':
      return handleCloneWorkspaceBranch(args);
    case 'create_workspace_branch':
      return handleCreateWorkspaceBranch(args);
    case 'delete_workspace_branch':
      return handleDeleteWorkspaceBranch(args);
    case 'publish_workspace_branch':
      return handlePublishWorkspaceBranch(args);
    case 'list_workspace_branch_commits':
      return handleListWorkspaceBranchCommits(args);
    case 'get_session_stats':
      return await handleGetSessionStats(args);
    case 'get_session_persistence_status':
      return handleGetSessionPersistenceStatus();
    case 'discover_all_projects':
      return handleDiscoverAllProjects();
    case 'pick_directory':
      return handlePickDirectory(args);
    case 'get_bridge_state':
      return handleGetBridgeState();
    case 'browse_filesystem':
      return handleBrowseFilesystem(args);
    case 'get_github_auth_status':
      return await getGithubAuthStatus();
    case 'list_github_repositories':
      return await listGithubRepositories(args.payload || args);
    case 'list_project_github_issues':
      return await listProjectGithubIssues(args?.payload);
    case 'get_project_github_issue_detail':
      return await getProjectGithubIssueDetail(args?.payload, context.hasLivePrivateIssueSession, context.hasLiveGithubIssueWriteSession);
    case 'list_project_github_issue_comments':
      return await listProjectGithubIssueComments(args?.payload, context.hasLivePrivateIssueSession);
    case 'get_project_github_issue_write_capabilities':
      return await getProjectGithubIssueWriteCapabilities(args?.payload, context.hasLiveGithubIssueWriteSession);
    case 'mutate_project_github_issue':
      return await mutateProjectGithubIssue(args?.payload, context.hasLiveGithubIssueWriteSession);
    case 'start_github_clone_job':
    case 'list_github_clone_jobs':
    case 'cancel_github_clone_job': {
      const { viewerOwner, githubCloneJobs } = context;
      if (!viewerOwner || !githubCloneJobs) throw new Error('Unauthorized: Web login session required');
      if (cmd === 'start_github_clone_job') return githubCloneJobs.start(viewerOwner, args?.payload);
      if (cmd === 'cancel_github_clone_job') return githubCloneJobs.cancel(viewerOwner, args?.payload?.id);
      return githubCloneJobs.list(viewerOwner);
    }
    case 'clone_github_repository':
      return await cloneGithubRepository(args.payload || args);
    case 'create_github_repository':
      return await createGithubRepository(args.payload || args);
    case 'patch_speech_preferences': {
      const payload = args.payload || args;
      return sanitizeStorageForClient(patchSpeechPreferences(payload.patch));
    }
    case 'get_github_credential_status':
      return githubCredentialStatus();
    case 'save_github_credential':
      return saveGithubCredential((args.payload || args).token);
    case 'import_github_credential':
      return saveGithubCredential((args.payload || args).token, true);
    case 'clear_github_credential':
      return clearGithubCredential();
    case 'get_viewer_storage':
      return sanitizeStorageForClient(loadViewerStorage());
    case 'save_viewer_storage': {
      const payload = args.payload || args;
      if (Object.prototype.hasOwnProperty.call(payload, 'githubPat') || Object.prototype.hasOwnProperty.call(payload, 'githubPatConfigured')) throw new Error('Protected storage key');
      return sanitizeStorageForClient(saveViewerStorage(payload));
    }
    case 'update_viewer_storage_key': {
      const payload = args.payload || args;
      if (payload.key === 'githubPat' || payload.key === 'githubPatConfigured') throw new Error('Protected storage key');
      return sanitizeStorageForClient(updateViewerStorageKey(payload.key, payload.value));
    }
    case 'inspect_custom_speech_model': {
      const payload = args.payload || args;
      return await inspectCustomModel(payload);
    }
    case 'check_wyoming_service': {
      const payload = args.payload || args;
      const url = payload?.url || 'tcp://127.0.0.1:10200';
      return await checkWyomingHealth(url);
    }
    case 'save_voice_credential': {
      const p = args.payload || args;
      return saveVoiceCredential(p.provider, p.endpoint, p.apiKey);
    }
    case 'get_voice_credential_status': {
      const p = args.payload || args;
      return voiceCredentialStatus(p.provider, p.endpoint);
    }
    case 'clear_voice_credential': {
      const p = args.payload || args;
      return clearVoiceCredential(p.provider, p.endpoint);
    }
    case 'synthesize_speech_tts': {
      const payload = args.payload || args;
      const preferences = { ...payload.preferences, openAiApiKey: undefined, compatibleSttApiKey: undefined };
      if (preferences.ttsProvider === 'openai') preferences.openAiApiKey = getVoiceCredential('openai', preferences.openAiBaseUrl || 'https://api.openai.com/v1');
      try { return await synthesizeTts({ ...payload, preferences }); }
      catch { throw new Error('Speech synthesis failed'); }
    }
    case 'transcribe_speech_stt': {
      const payload = args.payload || args;
      const audioBuffer = payload.audioBase64
        ? Buffer.from(payload.audioBase64, 'base64')
        : Buffer.from(payload.audioBuffer || '');
      const preferences = { ...payload.preferences, openAiApiKey: undefined, compatibleSttApiKey: undefined };
      if (preferences.sttProvider === 'openai') preferences.openAiApiKey = getVoiceCredential('openai', preferences.openAiBaseUrl || 'https://api.openai.com/v1');
      if (preferences.sttProvider === 'openai-compatible') preferences.compatibleSttApiKey = getVoiceCredential('openai-compatible', preferences.compatibleSttBaseUrl);
      try { return await transcribeStt({ audioBuffer, mimeType: payload.mimeType, preferences }); }
      catch { throw new Error('Speech transcription failed'); }
    }
    case 'manage_docker_speech_service': {
      const payload = args.payload || args;
      const service = payload.service as DockerSpeechService;
      const action = payload.action as DockerSpeechAction;
      const preferences = payload.preferences;
      return await manageDockerSpeechService(service, action, preferences);
    }
    case 'get_docker_speech_status': {
      const payload = args.payload || args;
      const service = payload.service as DockerSpeechService;
      return await getDockerContainerInfo(service);
    }
    default:
      return null;
  }
}

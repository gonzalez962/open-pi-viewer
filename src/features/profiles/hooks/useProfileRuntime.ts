import { useCallback, useEffect, useRef } from 'react';
import { applyProfileRuntime, resolveProfileModel, type ProfileSummary } from '@core/types/profiles';
import type { ModelInfo, ThinkingLevel } from '@core/types/models';
import {
  ProfileRuntimeCoordinator,
} from '../lib/profileRuntime';
import { updateSessionProfileSnapshotExplicitProfile } from '../lib/sessionProfileSnapshot';

/** Apply an explicitly selected profile, stopping if the captured runtime is replaced. */
export async function applyComposerProfile(profile: ProfileSummary, options: {
  cwd?: string;
  sessionId: string | null;
  isCurrent: () => boolean;
  resetManualSelection: () => void;
  availableModels: ModelInfo[];
  onSelectModel: UseProfileRuntimeOptions['onSelectModel'];
  onSelectThinkingLevel: UseProfileRuntimeOptions['onSelectThinkingLevel'];
  persistBeforeApply?: boolean;
}): Promise<void> {
  const { cwd, sessionId, isCurrent, availableModels, resetManualSelection, persistBeforeApply } = options;
  if (!isCurrent()) return;
  resetManualSelection();
  const persist = () => {
    if (!cwd || !sessionId) return;
    const model = resolveProfileModel(profile.default_model, availableModels);
    updateSessionProfileSnapshotExplicitProfile(cwd, sessionId, {
      profileName: profile.name,
      profileScope: profile.scope,
      modelId: model?.modelId ?? profile.default_model ?? null,
      provider: model?.provider || null,
      reasoningEffort: profile.default_effort ?? null,
    });
  };
  if (persistBeforeApply) persist();
  await applyProfileRuntime(profile, {
    isConnected: true,
    availableModels,
    onSelectModel: async (provider, modelId) => {
      if (isCurrent()) await options.onSelectModel(provider, modelId);
    },
    onSelectThinkingLevel: async level => {
      if (isCurrent()) await options.onSelectThinkingLevel(level);
    },
  });
  if (!persistBeforeApply && isCurrent()) persist();
}

export interface UseProfileRuntimeOptions {
  cwd?: string;
  sessionId: string | null;
  isConnected: boolean;
  isBusy: boolean;
  isSessionInitialized: boolean;
  isProfilesLoaded?: boolean;
  loadedCwd?: string;
  effectiveProfile: ProfileSummary | null;
  /** Optional guard for async steps on a web session. */
  isConversationCurrent?: () => boolean;
  availableModels: ModelInfo[];
  onSelectModel: (provider: string, modelId: string) => Promise<void>;
  onSelectThinkingLevel: (level: ThinkingLevel) => Promise<void>;
}

export interface UseProfileRuntimeResult {
  isRestoring: boolean;
  recordManualSelection: () => void;
  resetManualSelection: () => void;
  applyProfile: (profile: ProfileSummary) => Promise<void>;
}

export function useProfileRuntime(options: UseProfileRuntimeOptions): UseProfileRuntimeResult {
  const coordinatorRef = useRef<ProfileRuntimeCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new ProfileRuntimeCoordinator();
  }
  const coordinator = coordinatorRef.current;

  const {
    cwd,
    sessionId,
    isConnected,
    isBusy,
    isSessionInitialized,
    isProfilesLoaded,
    loadedCwd,
    effectiveProfile,
    isConversationCurrent,
    availableModels,
    onSelectModel,
    onSelectThinkingLevel,
  } = options;

  const applyProfile = useCallback((profile: ProfileSummary) => applyComposerProfile(profile, {
    cwd, sessionId, availableModels, onSelectModel, onSelectThinkingLevel,
    isCurrent: isConversationCurrent ?? (() => isConnected && !isBusy),
    resetManualSelection: () => coordinator.resetManualSelection(cwd, sessionId),
  }), [coordinator, cwd, sessionId, availableModels, onSelectModel, onSelectThinkingLevel, isConversationCurrent, isConnected, isBusy]);

  const prevContextKeyRef = useRef<string | null>(null);
  const prevConnectedRef = useRef<boolean>(isConnected);
  const prevInitializedRef = useRef<boolean>(isSessionInitialized);

  useEffect(() => {
    const currentKey = coordinator.getContextKey(cwd, sessionId);
    const isContextChanged =
      prevContextKeyRef.current !== null && prevContextKeyRef.current !== currentKey;
    const isReconnected =
      (!prevConnectedRef.current && isConnected) ||
      (!prevInitializedRef.current && isSessionInitialized);

    if (isContextChanged || isReconnected) {
      coordinator.resetFailure(cwd, sessionId);
    }

    prevContextKeyRef.current = currentKey;
    prevConnectedRef.current = isConnected;
    prevInitializedRef.current = isSessionInitialized;

    const checkCurrent = () => {
      if (isConversationCurrent && !isConversationCurrent()) throw new Error('Profile runtime is no longer current');
    };
    void coordinator.restore({
      cwd,
      sessionId,
      isConnected,
      isBusy,
      isSessionInitialized,
      isProfilesLoaded,
      loadedCwd,
      effectiveProfile,
      availableModels,
      onSelectModel: async (provider, modelId) => {
        checkCurrent();
        await onSelectModel(provider, modelId);
        checkCurrent();
      },
      onSelectThinkingLevel: async level => {
        checkCurrent();
        await onSelectThinkingLevel(level);
        checkCurrent();
      },
    });
  }, [
    coordinator,
    cwd,
    sessionId,
    isConnected,
    isBusy,
    isSessionInitialized,
    isProfilesLoaded,
    loadedCwd,
    effectiveProfile,
    isConversationCurrent,
    availableModels,
    onSelectModel,
    onSelectThinkingLevel,
  ]);

  const recordManualSelection = useCallback(() => {
    coordinator.recordManualSelection(cwd, sessionId);
  }, [coordinator, cwd, sessionId]);

  const resetManualSelection = useCallback(() => {
    coordinator.resetManualSelection(cwd, sessionId);
  }, [coordinator, cwd, sessionId]);

  return {
    isRestoring: coordinator.isRestoring(),
    recordManualSelection,
    resetManualSelection,
    applyProfile,
  };
}

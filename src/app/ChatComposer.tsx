import React from 'react';
import { createPortal } from 'react-dom';
import { PromptControls, type PromptControlsProps } from '@features/chat/PromptControls';
import { useEngramProject } from '@features/chat/hooks/useEngramProject';
import { useMcpServers } from '@features/mcp/hooks/useMcpServers';
import { usePiResources } from '@features/extensions/hooks/usePiResources';
import type { UseProfilesResult } from '@features/profiles/hooks/useProfiles';

const ProfileModal = React.lazy(() =>
  import('@features/profiles/components/ProfileModal').then(m => ({ default: m.ProfileModal }))
);

interface ComposerControlsProps extends PromptControlsProps {
  cwd: string;
  profileState: UseProfilesResult;
}

/** Mounted with a project key so an old request cannot update another project's controls. */
export function ComposerControls({ cwd, profileState, onCreateProfile = profileState.openCreateModal, ...controls }: ComposerControlsProps) {
  const mcp = useMcpServers({ cwd });
  const resources = usePiResources({ cwd });
  const engram = useEngramProject({ cwd });

  return <>
    {controls.activePane !== undefined && profileState.error && <span className="pane-profile-feedback" role="alert">{profileState.error}</span>}
    {controls.activePane !== undefined && !profileState.error && profileState.successNotice &&
      <span className="pane-profile-feedback" role="status">{profileState.successNotice}</span>}
    <PromptControls
      {...controls}
      profiles={profileState.profiles}
      activeProfileName={profileState.effectiveActiveProfile}
      effectiveScope={profileState.effectiveScope}
      isChangingProfile={profileState.activatingName !== null}
      onCreateProfile={onCreateProfile}
      mcpServers={mcp.servers}
      mcpActiveCount={mcp.activeCount}
      mcpTotalCount={mcp.totalCount}
      onToggleMcpServer={mcp.handleToggleProjectServer}
      piResources={resources.resources}
      piActiveCount={resources.activeCount}
      piTotalCount={resources.totalCount}
      onTogglePiResource={resources.handleToggleProjectResource}
      engramProject={engram.engramProject}
      cloudStatus={engram.cloudStatus}
      isCheckingCloud={engram.isCheckingCloud}
      onCheckCloudStatus={engram.checkCloudStatus}
      isEnrolling={engram.isEnrolling}
      onEnrollProject={engram.enrollProject}
    />
  </>;
}

/** Both layouts use the existing profile form and its owner-bound save callback. */
export function ComposerProfileModal({ cwd, profiles, portal = false }: { cwd: string; profiles: UseProfilesResult; portal?: boolean }) {
  if (!profiles.isModalOpen) return null;
  const modal = <React.Suspense fallback={null}>
    <ProfileModal
      isOpen
      isEditing={profiles.isEditing}
      isSaving={profiles.isSaving}
      formData={profiles.formData}
      error={profiles.modalError}
      availableModels={profiles.availableModels}
      modelThinkingLevels={profiles.modelThinkingLevels}
      categories={profiles.categories}
      agentMeta={profiles.agentMeta}
      cwd={cwd}
      onClose={profiles.closeModal}
      onChangeField={profiles.updateFormField}
      onChangeAgentModel={profiles.updateAgentModel}
      onRemoveAgentOverride={profiles.removeAgentOverride}
      onSave={async event => { await profiles.handleSaveProfile(event); }}
    />
  </React.Suspense>;
  return portal ? createPortal(modal, document.body) : modal;
}

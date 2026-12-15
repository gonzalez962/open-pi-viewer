import type { WebChatSplitLayout } from '@features/projects/hooks/useProjects';
import { isSameProjectPath, type ProjectItem } from '@features/projects/projects';

export type WebChatSlot = WebChatSplitLayout['focusedPane'];
export const WEB_CHAT_SLOTS = ['left', 'right'] as const;

export function projectIdInSlot(layout: WebChatSplitLayout, slot: WebChatSlot): string {
  return slot === 'left' ? layout.leftProjectId : layout.rightProjectId;
}

export function openWebChatLayout(active: ProjectItem, projects: readonly ProjectItem[]): WebChatSplitLayout | null {
  const other = projects.find(project => project.id !== active.id && !isSameProjectPath(project.path, active.path));
  return other ? { leftProjectId: active.id, rightProjectId: other.id, focusedPane: 'left' } : null;
}

export function resolveWebChatLayout(layout: WebChatSplitLayout | null, activeId: string | null, projects: readonly ProjectItem[]): WebChatSplitLayout | null {
  if (!layout) return null;
  const left = projects.find(project => project.id === layout.leftProjectId);
  const right = projects.find(project => project.id === layout.rightProjectId);
  if (!left || !right || isSameProjectPath(left.path, right.path)) return null;
  if (activeId === left.id && layout.focusedPane !== 'left') return { ...layout, focusedPane: 'left' };
  if (activeId === right.id && layout.focusedPane !== 'right') return { ...layout, focusedPane: 'right' };
  return layout;
}

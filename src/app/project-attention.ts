import type { ProjectAttentionEvent } from '@features/chat/session-events';
import type { NotificationPreferences } from '@core/notifications';

export interface AttentionContext {
  projects: readonly { id: string }[];
  activeProjectId: string | null;
  isMobile: boolean;
}

export function isAttentionEligible(event: ProjectAttentionEvent, context: AttentionContext, isVisible = true): boolean {
  return (context.isMobile || (isVisible && event.type === 'task_complete')) && event.projectId !== context.activeProjectId &&
    context.projects.some(project => project.id === event.projectId);
}

export function deliverAttentionInView(
  event: ProjectAttentionEvent,
  isVisible: boolean,
  preferences: NotificationPreferences,
  playCompletion: () => void,
): boolean {
  if (!isVisible || event.type !== 'task_complete') return false;
  if (preferences.enabled && preferences.onTaskComplete && preferences.sound) playCompletion();
  return true;
}

export function pruneAttention(events: ProjectAttentionEvent[], context: AttentionContext): ProjectAttentionEvent[] {
  return events.filter(event => isAttentionEligible(event, context));
}

export function enqueueAttention(events: ProjectAttentionEvent[], event: ProjectAttentionEvent, context: AttentionContext): ProjectAttentionEvent[] {
  if (!isAttentionEligible(event, context)) return events;
  return [...pruneAttention(events, context), event].slice(-3);
}

export type GitHubIssueState = 'open' | 'closed';
export type GitHubIssueStateFilter = GitHubIssueState | 'all';
export type GitHubIssueSort = 'asc' | 'desc';

export type GitHubIssuesPageSelection =
  | { direction?: never; cursor?: never }
  | { direction: 'next' | 'previous'; cursor: string };

export type ListProjectGitHubIssuesPayload = {
  projectId: string;
  state: GitHubIssueStateFilter;
  labels: string[];
  assignee?: string;
  sort?: GitHubIssueSort;
} & GitHubIssuesPageSelection;

export interface GetProjectGitHubIssueDetailPayload {
  projectId: string;
  number: number;
  includeLabelCatalog?: boolean;
}

export interface GitHubIssueLabelChoice {
  id: string;
  name: string;
  color?: string;
}

export interface GitHubIssueLabelEditor {
  assigned: GitHubIssueLabelChoice[];
  catalog: GitHubIssueLabelChoice[];
}

export interface GitHubIssueDetail {
  number: number;
  body: string;
  labelEditor?: GitHubIssueLabelEditor;
}

export interface ListProjectGitHubIssueCommentsPayload extends Pick<GetProjectGitHubIssueDetailPayload, 'projectId' | 'number'> {
  before?: string;
}

export interface GitHubIssueCommentsPage {
  number: number;
  comments: Array<{ id: string; author: string | null; body: string; createdAt: string }>;
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
}

export type GetProjectGitHubIssueWriteCapabilitiesPayload = { projectId: string; number?: number };

export interface GitHubIssueWriteCapabilities {
  canCreate: boolean;
  canComment: boolean;
  canEdit: boolean;
  canClose: boolean;
  canReopen: boolean;
  canLabel?: boolean;
}

export type MutateProjectGitHubIssuePayload = { projectId: string } & (
  | { operation: 'create'; title: string; body: string; number?: never }
  | { operation: 'comment'; number: number; body: string }
  | { operation: 'edit'; number: number; title: string; body: string }
  | { operation: 'close' | 'reopen'; number: number }
  | { operation: 'labels'; number: number; addLabelIds: string[]; removeLabelIds: string[] }
);

export type GitHubIssueWriteOperation = MutateProjectGitHubIssuePayload['operation'];

export interface GitHubIssueLabels {
  labels: string[];
  labelColors?: Record<string, string>;
}

export type GitHubIssueWriteResult = { number: number; url: string } & (
  | { operation: Exclude<GitHubIssueWriteOperation, 'labels'> }
  | ({ operation: 'labels' } & GitHubIssueLabels)
);

export interface GitHubIssuesPage {
  repo: string;
  issues: Array<GitHubIssueLabels & { number: number; title: string; state: GitHubIssueState; url: string; author: string | null; commentCount?: number }>;
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
}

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
}

export interface GitHubIssueDetail {
  number: number;
  body: string;
}

export interface GitHubIssuesPage {
  repo: string;
  issues: Array<{ number: number; title: string; state: GitHubIssueState; labels: string[]; url: string; author: string | null }>;
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
}

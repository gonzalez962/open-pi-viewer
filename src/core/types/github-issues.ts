export type GitHubIssueState = 'open' | 'closed';
export type GitHubIssueStateFilter = GitHubIssueState | 'all';

export type GitHubIssuesPageSelection =
  | { direction?: never; cursor?: never }
  | { direction: 'next' | 'previous'; cursor: string };

export type ListProjectGitHubIssuesPayload = {
  projectId: string;
  state: GitHubIssueStateFilter;
  labels: string[];
  assignee?: string;
} & GitHubIssuesPageSelection;

export interface GitHubIssuesPage {
  repo: string;
  issues: Array<{ number: number; title: string; state: GitHubIssueState; labels: string[]; url: string }>;
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
}

export interface AnalysisViewIssue {
  id: number;
  key: string;
  title: string;
  status: string;
  parentId: number | null;
  pr?: { state: string } | null;
  leadAccepted?: unknown;
}
export declare function analysisTree<T extends AnalysisViewIssue>(goal: { issueIds: number[] }, issues: T[]): { issue: T; depth: number }[];
export declare function analysisStats(analysis: { goals: { issueIds: number[] }[]; unassigned?: { issueId: number }[] }, issues: AnalysisViewIssue[]): { goals: number; issues: number; done: number };

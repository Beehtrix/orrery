/** What a comparison runs: code changes in a repository, a read-only investigation, or any prompt in a repository checkout. */
export type TaskKind = 'implement' | 'investigate' | 'custom';

export const TASK_KINDS: TaskKind[] = ['implement', 'investigate', 'custom'];

/** How the candidates share the machine: `auto` lets the capacity planner pick, `parallel` all at once, `sequential` one by one. */
export type Strategy = 'auto' | 'parallel' | 'sequential';

export type CandidateStatus = 'queued' | 'preparing' | 'running' | 'verifying' | 'done' | 'incomplete' | 'failed' | 'stopped' | 'skipped';

export const ACTIVE_CANDIDATE: CandidateStatus[] = ['queued', 'preparing', 'running', 'verifying'];

export type ComparisonStatus = 'running' | 'judging' | 'done' | 'failed' | 'stopped';

/** Rubric the AI judge scores each result on (0 to 10), per kind of task. */
export const CRITERIA: Record<TaskKind, { id: string; label: string; hint: string }[]> = {
  implement: [
    { id: 'correctness', label: 'Correctness', hint: 'Does the change do what the task asks, without bugs?' },
    { id: 'completeness', label: 'Completeness', hint: 'Every requirement and acceptance criterion covered, with tests.' },
    { id: 'quality', label: 'Code quality', hint: 'Readable, idiomatic, consistent with the codebase, no needless complexity.' },
    { id: 'safety', label: 'Safety', hint: 'No regressions, no unrelated changes, no risky shortcuts.' },
  ],
  investigate: [
    { id: 'accuracy', label: 'Accuracy', hint: 'Claims are true and backed by the evidence it found.' },
    { id: 'depth', label: 'Depth', hint: 'Finds the root cause, not only symptoms.' },
    { id: 'evidence', label: 'Evidence', hint: 'Cites where each fact came from.' },
    { id: 'actionability', label: 'Actionability', hint: 'Says clearly what to do next.' },
  ],
  custom: [
    { id: 'correctness', label: 'Correctness', hint: 'The result is right.' },
    { id: 'completeness', label: 'Completeness', hint: 'Nothing the prompt asks for is missing.' },
    { id: 'quality', label: 'Quality', hint: 'Clear, well made and easy to use.' },
    { id: 'safety', label: 'Safety', hint: 'No unrelated or risky side effects.' },
  ],
};

export type WorkflowId = 'none' | 'speckit' | 'openspec' | 'custom';

/** One engine and model to try. */
export interface CandidateSpec {
  engine: string;
  model?: string;
  effort?: string;
  /** Agentic framework the candidate works with; absent means none. */
  workflow?: WorkflowId;
  /** Shown in the report; defaults to the engine and model. */
  label?: string;
  /** Lets the app turn tokens into dollars for engines that report no cost (USD per million tokens). */
  price?: { inputPerM: number; outputPerM: number };
}

export interface TaskSpec {
  kind: TaskKind;
  title: string;
  /** What the agents are asked to do (the work item text, a question, a free prompt). */
  prompt: string;
  workItem?: { id: number; title: string; url?: string; type?: string; area?: string };
  /** Repository (Settings > Repositories) the agents work in; implement and custom tasks. */
  repo?: string;
  /** MCP servers an investigation may use (only read-only ones are offered). */
  servers: string[];
  /** Shell command run in each candidate's checkout after it finished (tests, build, lint); exit code 0 = pass. */
  verifyCommand?: string;
  /** Run once in every fresh checkout before anything else (npm ci...), outside the candidate's time. */
  setupCommand?: string;
  /** A test the candidates never see: written into a clean copy of their result and run there. */
  acceptance?: { path: string; content: string; command: string };
  /** Your own framework, for candidates with the "custom" workflow. */
  customWorkflow?: { name: string; setup?: string; phases: string[]; artifacts: string[] };
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export type CostSource = 'reported' | 'copilot-credits' | 'estimated' | 'unknown';

export interface CostInfo {
  usd?: number;
  source: CostSource;
  /** The engine's own figure when it is not in dollars. */
  amount?: number;
  currency?: string;
  /** Copilot AI credits consumed. */
  credits?: number;
}

export interface DiffMetrics {
  files: number;
  additions: number;
  deletions: number;
  newFiles: number;
  testFiles: number;
  /** Added lines inside test files. */
  testAdditions: number;
  patchBytes: number;
  patchTruncated: boolean;
  fileList: { path: string; additions: number; deletions: number; isTest: boolean }[];
}

export interface ComplexityMetrics {
  /** Branching constructs per 100 added lines of code. */
  branchDensity: number;
  /** Deepest indentation level among the added lines. */
  maxNesting: number;
  /** Longest added line, in characters. */
  longestLine: number;
  /** Share of added lines that are comments. */
  commentRatio: number;
  /** Heuristic 0 (simple) to 100 (complex) from the number of branches, the nesting and the amount of code; comparable between candidates of one task only. */
  score: number;
}

export interface VerifyResult {
  command: string;
  exitCode: number | null;
  passed: boolean;
  durationMs: number;
  timedOut: boolean;
  outputTail: string;
}

export interface AnswerMetrics {
  chars: number;
  words: number;
  codeBlocks: number;
  links: number;
  /** Tool calls made before answering: how much evidence it gathered. */
  evidenceCalls: number;
}

export interface CandidateMetrics {
  durationMs: number;
  /** Time until the first sign of work. */
  firstOutputMs?: number;
  turns: number;
  toolCalls: { total: number; failed: number; byKind: Record<string, number> };
  permissionsDenied: number;
  /** Times the agent stopped to ask a human, which nobody answered. */
  questions: number;
  tokens: TokenCounts & { total: number };
  cost: CostInfo;
  contextUsed?: number;
  contextSize?: number;
  diff?: DiffMetrics;
  complexity?: ComplexityMetrics;
  phases?: { name: string; ms: number; toolMs: number; tokens: number; usd: number; toolCalls: number }[];
  /** Time the model spent thinking and writing, apart from the tools it waited for. */
  modelMs?: number;
  toolMs?: number;
  /** Cloning and the setup command. */
  prepareMs?: number;
  /** The tokens reported match the engine's own session log. */
  usageVerified?: boolean;
  /** Result of the hidden acceptance test. */
  acceptance?: VerifyResult;
  /** Do the candidate's tests fail on the original code? Tests that pass there prove nothing about the change. */
  testsDetect?: boolean;
  /** Things that can make a passing check meaningless, e.g. skipped tests or a changed test script. */
  integrity?: string[];
  /** Lines of framework documents (specs, plans), not counted as code. */
  frameworkLines?: number;
  verify?: VerifyResult;
  answer?: AnswerMetrics;
}

export interface Judgement {
  /** 0 to 10 per criterion id. */
  scores: Record<string, number>;
  overall: number;
  summary: string;
  strengths: string[];
  weaknesses: string[];
  /** Findings the scores follow from, with the code they point at. */
  issues?: JudgeIssue[];
  /** How far the judge's passes were apart, per criterion (max - min). */
  spread?: Record<string, number>;
  passes?: number;
  /** Findings thrown out: the quoted code does not exist, or they are outside the task. */
  rejected?: number;
  /** Scores limited by facts, e.g. "correctness at most 3: the check command failed". */
  caps?: string[];
}

export interface JudgeIssue {
  criterion: string;
  severity: 'blocker' | 'major' | 'minor';
  claim: string;
  evidence: string;
}

export interface Confidence {
  level: 'high' | 'medium' | 'low';
  reasons: string[];
  /** The best results are too close to tell apart. */
  tie?: boolean;
}

export interface CandidateRecord {
  id: string;
  comparisonId: string;
  position: number;
  spec: CandidateSpec;
  label: string;
  status: CandidateStatus;
  /** Why a queued candidate is still waiting. */
  waiting?: string;
  runId?: string;
  checkoutDir?: string;
  /** Commit the diff is measured from: the base plus the framework's files. */
  diffBase?: string;
  /** Model the engine reported it used. */
  actualModel?: string;
  engineLabel: string;
  branch?: string;
  hostPath?: string;
  vscodeUrl?: string;
  startedAt?: number;
  endedAt?: number;
  error?: string;
  timedOut?: boolean;
  /** The agent's own closing summary. */
  summary?: string;
  /** Final text of an investigation (also in answer.md). */
  answerPreview?: string;
  metrics: CandidateMetrics;
  judgement?: Judgement;
  /** Your own verdict. */
  rating?: { stars: number; note?: string };
  updatedAt: number;
}

export interface JudgeSpec {
  engine: string;
  model?: string;
  effort?: string;
  /** Independent passes whose median counts. */
  passes?: number;
}

export interface ComparisonRecord {
  id: string;
  title: string;
  status: ComparisonStatus;
  task: TaskSpec;
  strategy: Strategy;
  /** How many candidates may run at the same time. */
  concurrency: number;
  timeoutMinutes: number;
  judge?: JudgeSpec;
  judgeRunId?: string;
  judgeError?: string;
  /** The check command on the unchanged code: when it fails there, a failure says nothing about a candidate. */
  baseline?: VerifyResult;
  confidence?: Confidence;
  judgeCost?: CostInfo;
  /** Pinned commit every candidate starts from, so the results are comparable. */
  baseCommit?: string;
  baseBranch?: string;
  /** The candidate you picked as best. */
  winnerId?: string;
  /** What the capacity planner said when the comparison started. */
  capacity?: { verdict: string; safeParallel: number; hardLimit: number; reasons: string[]; forced: boolean };
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
}

export interface ComparisonView extends ComparisonRecord {
  candidates: CandidateRecord[];
}

export const emptyTokens = (): CandidateMetrics['tokens'] => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 });

export const emptyMetrics = (): CandidateMetrics => ({
  durationMs: 0,
  turns: 0,
  toolCalls: { total: 0, failed: 0, byKind: {} },
  permissionsDenied: 0,
  questions: 0,
  tokens: emptyTokens(),
  cost: { source: 'unknown' },
});

export type RepoRelativePath = string & { readonly __repoRelativePath: unique symbol };
export type AbsolutePath = string & { readonly __absolutePath: unique symbol };
export type ShellCommand = string & { readonly __shellCommand: unique symbol };
export type Identifier = string & { readonly __identifier: unique symbol };
export type Fingerprint = string & { readonly __fingerprint: unique symbol };

export function repoRelativePath(value: string, name?: string): RepoRelativePath;
export function absolutePath(value: string, name?: string): AbsolutePath;
export function shellCommand(value: string, name?: string): ShellCommand;
export function identifier(value: string, name?: string): Identifier;
export function fingerprint(value: string, name?: string): Fingerprint;

export type RepoContextConfig = {
  schemaVersion: 1;
  mapPath: string;
  context: { traceName: string; artifactPath: string; required: boolean };
  diagnostics: { artifactPath: string };
  workspace: {
    roots: string[];
    localPackagePrefixes: string[];
    nativeBoundaries: Array<{ path: string; manifest: string }>;
  };
  markers: { prefix: string };
  source: { ignoredPaths: string[] };
  search: {
    profiles: Record<
      string,
      {
        roots?: string[];
        ignoredPaths?: string[];
        include?: string[];
        exclude?: string[];
        limit?: number;
      }
    >;
  };
  usage: {
    artifactPath: string;
    baselineProfile: string;
  };
  codex: {
    guard: {
      warning: CodexGuardThresholds;
      critical: CodexGuardThresholds;
    };
  };
  commands: {
    invocation: string;
    runner: string;
    mapInspect: string;
    mapCheck: string;
    fallbackSearchRoots: string[];
    fallbackTest: string | null;
    testsByWorkspace: Record<string, string[]>;
    testsByDomain: Record<string, string[]>;
    verificationRules: Array<{
      domains?: string[];
      files?: string[];
      filePrefixes?: string[];
      commands: string[];
    }>;
  };
  benchmark: {
    artifactDirectory: string;
    baselinePath: string | null;
    scenarios: Array<{ id: string; query: string; browse: string }>;
  };
  calibration: {
    artifactPath: string | null;
    feedbackPath: string | null;
    auto: boolean;
    maximumAgeHours: number;
    maximumCases: number;
    minimumPositiveRecall: number;
    minimumNegativeAbstention: number;
  };
  semantic: {
    enabled: boolean;
    artifactPath: string | null;
    maximumTokens: number;
    maximumEntities: number;
    maximumDepth: number;
    maximumSeeds: number;
    maximumViews: number;
    maximumMemoryEntries: number;
    learning: 'off' | 'passive';
  };
};

export type RepoContext = {
  rootDirectory: string;
  config: RepoContextConfig;
  configPath: string;
};

export type RepoLandmark = { path: string; role: string; flows: string[] };
export type RepoDomain = {
  id: string;
  boundary: string | null;
  boundaries: string[];
  description: string;
  dependsOn: string[];
  landmarks: RepoLandmark[];
};
export type RepoWorkspace = {
  id: string;
  path: string;
  domain: string;
  dependsOn: string[];
};
export type RepoConcept = {
  id: string;
  aliases?: string[];
  description: string;
  domains: string[];
  entryPoints?: string[];
  contracts?: string[];
  flows?: string[];
  tests?: string[];
};
export type RepoMap = {
  version: 1;
  domains: RepoDomain[];
  workspaces: RepoWorkspace[];
  concepts?: RepoConcept[];
};
export type KnowledgeFeature = {
  id: string;
  includes: string[];
  dependsOn: string[];
  verifiedBy: string[];
};
export type KnowledgeParseResult = {
  features: KnowledgeFeature[];
  diagnostics: Array<{
    code: string;
    severity: 'error';
    message: string;
    from: number;
    to: number;
    line: number;
  }>;
};
export type KnowledgeAudit = {
  path: string;
  status: 'empty' | 'verified' | 'stale';
  confidence: 'advisory' | 'verified' | 'stale';
  features: Array<{
    id: string;
    includes: Array<{ reference: string; workspace: string | null; exists: boolean }>;
    dependsOn: string[];
    verifiedBy: Array<{ path: string; exists: boolean }>;
    confidence: 'verified' | 'stale';
    issues: RepoMapIssue[];
  }>;
  issues: RepoMapIssue[];
};
export type RepoMapIssue = { code: string; message: string; path?: string };
export type WorkspaceBoundary = {
  path: string;
  manifest?: string;
  native?: boolean;
  packageName?: string;
  localDependencyNames?: string[];
};
export type RepoMapDomainInspection = {
  domain: { id: string; boundary: string; boundaries: string[]; description: string };
  confidence: 'verified' | 'stale' | 'advisory';
  evidence: {
    workspaces: Array<{
      id: string;
      path: string;
      registered: boolean;
      source: 'workspace-manifest' | 'declared';
      dependencies: Array<{
        workspace: string;
        domain: string | null;
        path: string | null;
      }>;
    }>;
    landmarks: Array<
      RepoLandmark & {
        exists: boolean;
        valid: boolean;
        missingMarkers: string[];
      }
    >;
  };
  suggestedDependsOn: string[] | null;
  issues: RepoMapIssue[];
};
export type RepoMapInspection = {
  ok: boolean;
  manifest: string;
  domains: number;
  workspaceBoundaries: number;
  coveredBoundaries: number;
  boundaryCoveragePercent: number;
  dependencies: number;
  concepts: number;
  landmarks: number;
  validLandmarks: number;
  landmarkValidityPercent: number;
  lookup: {
    strategy: string;
    samples: unknown[];
    taggedMedianMs: number;
    taggedP95Ms: number;
    plainMedianMs: number;
    plainP95Ms: number;
    medianCandidateReductionPercent: number;
  };
  checkDurationMs: number;
  issues: RepoMapIssue[];
};
export type DiscoveryConfidence = 'verified' | 'advisory' | 'stale' | 'unknown';
export type RepositoryDiscoveryResult = {
  schemaVersion: 1;
  command: 'where' | 'search' | 'inspect file' | 'impact' | 'test affected';
  subject: string;
  source: { commit: string | null; dirty: boolean; dirtyFingerprint: string };
  confidence: DiscoveryConfidence;
  summary: string;
  relevantPaths?: string[];
  concept?: RepoConcept;
  suggestions?: Array<{ id: string; description: string }>;
  inputs?: { changed: boolean; domain: string | null; files: string[] };
  direct?: Array<{
    id: string;
    path: string;
    reason: { kind: 'direct' | 'dependent'; via: string | null };
  }>;
  affected?: Array<{
    id: string;
    path: string;
    reason: { kind: 'direct' | 'dependent'; via: string | null };
  }>;
  unknownFiles?: string[];
  generatedArtifacts?: string[];
  tests?: { commands: string[]; rationale: string };
  evidence: unknown[];
  nextActions: Array<{ command: string; reason: string }>;
  truncated: boolean;
};

export class RepoContextError extends Error {
  code: string;
  data?: unknown;
}
export const defaultConfig: Readonly<RepoContextConfig>;
export function loadRepoContext(
  rootDirectory: string,
  options?: { configPath?: string },
): Promise<RepoContext>;
export function readRepoMap(context: RepoContext): Promise<RepoMap>;
export function repoMapDomainSuggestions(
  context: RepoContext,
): Promise<Array<{ value: string; description: string }>>;
export function discoverWorkspaceBoundaries(context: RepoContext): Promise<WorkspaceBoundary[]>;
export function workspaceGraph(context: RepoContext): Promise<any>;
export function inspectRepoMapDomain(
  context: RepoContext,
  domainId: string,
): Promise<RepoMapDomainInspection>;
export function inspectRepoMap(context: RepoContext): Promise<RepoMapInspection>;
export function parseKnowledge(source: string): KnowledgeParseResult;
export function loadKnowledge(
  context: RepoContext,
  configuredPath?: string,
): Promise<KnowledgeParseResult & { path: string }>;
export function auditKnowledge(
  context: RepoContext,
  configuredPath?: string,
): Promise<KnowledgeAudit>;
export function queryKnowledge(
  context: RepoContext,
  expression: string,
  configuredPath?: string,
): Promise<{ expression: string; feature: string; projection: string; values: string[] }>;
export function repositorySourceState(context: RepoContext): Promise<any>;
export function orientRepository(context: RepoContext): Promise<any>;
export function agentInstructions(context: RepoContext): Promise<any>;
export function repoConceptSuggestions(
  context: RepoContext,
): Promise<Array<{ value: string; description: string }>>;
export function whereRepositoryConcept(
  context: RepoContext,
  value: string,
): Promise<RepositoryDiscoveryResult>;
export function searchRepository(
  context: RepoContext,
  query: string,
  options?: {
    profile?: string;
    limit?: number;
  },
): Promise<RepositoryDiscoveryResult>;
export function inspectRepositoryFile(
  context: RepoContext,
  path: string,
): Promise<RepositoryDiscoveryResult>;
export function impactRepository(
  context: RepoContext,
  options?: {
    changed?: boolean;
    domainId?: string;
    files?: string[];
    limit?: number;
    command?: 'impact' | 'test affected';
  },
): Promise<RepositoryDiscoveryResult>;
export function compactDiscoveryResult(result: RepositoryDiscoveryResult): Record<string, unknown>;
export function formatDiscoveryResult(result: RepositoryDiscoveryResult): string;
export const tokenEstimator: 'utf8-bytes-divided-by-4-v1';
export function estimateTextTokens(value: string): number;
export const referenceTokenEstimator: 'o200k-base-v1';
export function countReferenceTokens(value: string): number;
export function readRepositoryFile(
  context: RepoContext,
  path: string,
  options?: string,
): Promise<string>;
export type UsageBaseline = {
  baseline?: string;
  kind?: 'whole-search-roots' | 'modeled';
  available: boolean;
  reason?: string;
  profile?: string;
  [key: string]: unknown;
};
export type RepositorySavingsEstimate = {
  schemaVersion: 2;
  baselines: {
    'configured-search-roots-v1': UsageBaseline;
    'targeted-rg-v1': UsageBaseline;
  };
  artifactPath?: string;
};
export function measureRepositorySavings(
  context: RepoContext,
  receipt: unknown,
): Promise<RepositorySavingsEstimate>;
export function recordRepositorySavings(context: RepoContext, entry: unknown): Promise<string>;
export type RepositoryUsageSummary = {
  schemaVersion: 1;
  source: { artifactPath: string };
  privacy: { promptContentIncluded: false; sourceContentIncluded: false };
  totals: {
    requestTokens: number;
    responseTokens: number;
    referenceTokens: number;
    selectedFiles: number;
    discoveredFiles: number;
    commands: number;
    recordedEntries: number;
    cacheHits: number;
  };
  byCommand: Array<{ command: string; count: number; responseTokens: number }>;
  repeatedPaths: Array<{ path: string; reads: number }>;
};
export function summarizeRepositoryUsage(
  context: RepoContext,
  options?: { limit?: number },
): Promise<RepositoryUsageSummary>;
export type RepositoryTokenAudit = {
  schemaVersion: 1;
  source: { commit: string | null; dirty: boolean };
  totals: { files: number; bytes: number; estimatedTokens: number };
  categoryCounts: Record<'generated' | 'lockfile' | 'source' | 'docs' | 'other', number>;
  rankedFiles: Array<{ path: string; bytes: number; estimatedTokens: number }>;
};
export function auditRepositoryTokenCosts(
  context: RepoContext,
  options?: { limit?: number; includePaths?: string[] },
): Promise<RepositoryTokenAudit>;
export type WorktreeInspection = {
  schemaVersion: 1;
  source: 'git';
  branch: string | null;
  base: string | null;
  head: string | null;
  dirtyFiles: { tracked: string[]; untracked: string[] };
  counts: { tracked: number; untracked: number; total: number };
  changedPaths: string[];
};
export function inspectWorktree(
  context: RepoContext,
  options?: { base?: string },
): Promise<WorktreeInspection>;
export function createWorktreeHandoff(
  context: RepoContext,
  options?: { base?: string; task?: string; scope?: string },
): Promise<{
  schemaVersion: 1;
  source: 'git';
  branch: string | null;
  base: string | null;
  head: string | null;
  changedPaths: string[];
  summary: string;
  task?: string;
  scope?: string;
}>;
export function planAffectedVerification(
  context: RepoContext,
  options?: {
    changed?: boolean;
    domainId?: string;
    files?: string[];
    limit?: number;
  },
): Promise<any>;
export function runAffectedVerification(
  context: RepoContext,
  options?: {
    changed?: boolean;
    domainId?: string;
    files?: string[];
    limit?: number;
    planOnly?: boolean;
    failFast?: boolean;
  },
): Promise<any>;
export type CodexTokenStats = {
  inputTokens: number;
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  turns: number;
  toolCalls: number;
  modelCalls: number;
  userPrompts: number;
  continuationPrompts: number;
  largePrompts: number;
  promptCharacters: number;
  maximumPromptCharacters: number;
  cacheHitPercent: number;
};
export type CodexTokenUsage = {
  schemaVersion: 1;
  source: 'codex-jsonl-token-count-events';
  generatedAt: string;
  range: {
    startDate: string;
    endDate: string;
    days: number;
    timeZone: string;
  };
  coverage: {
    filesDiscovered: number;
    filesScanned: number;
    sessionsWithUsage: number;
    tasksWithUsage: number;
    malformedRecords: number;
  };
  privacy: {
    promptContentIncluded: false;
    fullPathsIncluded: false;
  };
  totals: CodexTokenStats & {
    taskCount: number;
    sessionCount: number;
    subagentTokens: number;
    subagentSharePercent: number;
    continuationPromptPercent: number;
  };
  byDay: Array<CodexTokenStats & { date: string; sharePercent: number }>;
  byProject: Array<CodexTokenStats & { project: string; sharePercent: number }>;
  byModel: Array<CodexTokenStats & { model: string; sharePercent: number }>;
  byEffort: Array<CodexTokenStats & { effort: string; sharePercent: number }>;
  byWorkerKind: Array<CodexTokenStats & { workerKind: string; sharePercent: number }>;
  topTasks: Array<
    CodexTokenStats & {
      taskId: string;
      project: string;
      model: string;
      effort: string;
      sessionCount: number;
      activeDates: string[];
      userTokens: number;
      subagentTokens: number;
      subagentSharePercent: number;
      continuationPromptPercent: number;
      sharePercent: number;
    }
  >;
  signals: Array<{
    code: string;
    message: string;
    taskId?: string;
    sharePercent?: number;
    cacheHitPercent?: number;
    activeDays?: number;
    count?: number;
    maximumPromptCharacters?: number;
    recommendation: string;
  }>;
};
export function analyzeCodexTokenUsage(options?: {
  codexHome?: string;
  days?: number;
  endDate?: string;
  timeZone?: string;
  limit?: number;
  now?: Date;
}): Promise<CodexTokenUsage>;
export function formatCodexTokenUsage(
  usage: CodexTokenUsage,
  options?: { explain?: boolean },
): string;
export type CodexGuardStatus = 'ok' | 'warning' | 'critical';
export type CodexGuardSignal = {
  code:
    | 'high_raw_tokens'
    | 'cached_context_replay'
    | 'long_thread'
    | 'tool_churn'
    | 'repeated_continuations'
    | 'large_prompt'
    | 'ambient_ui_context'
    | 'context_compaction'
    | 'approval_churn'
    | 'large_tool_output';
  severity: Exclude<CodexGuardStatus, 'ok'>;
  message: string;
};
export type CodexGuardThresholds = {
  rawTokens: number;
  cachedReplayRawTokens: number;
  cachedInputPercent: number;
  userTurns: number;
  toolCalls: number;
  shortContinuations: number;
  largePrompts: number;
  ambientUiPrompts: number;
  contextCompactions: number;
  reviewTurns: number;
  largeToolOutputs: number;
  maximumToolOutputCharacters: number;
};
export type CodexGuardResult = {
  schemaVersion: 1;
  threadId: string;
  status: CodexGuardStatus;
  recommendation: 'continue' | 'checkpoint_soon' | 'checkpoint_and_restart';
  thresholds: {
    warning: CodexGuardThresholds;
    critical: CodexGuardThresholds;
  };
  usage: {
    rawTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    cachedInputPercent: number;
    uncachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
  };
  activity: {
    sessions: number;
    userTurns: number;
    reviewTurns: number;
    toolCalls: number;
    userPrompts: number;
    shortContinuations: number;
    largePrompts: number;
    ambientUiPrompts: number;
    contextCompactions: number;
    largeToolOutputs: number;
    maxToolOutputChars: number;
  };
  signals: CodexGuardSignal[];
  prompting: string[];
};
export const codexGuardThresholds: Readonly<{
  warning: Readonly<CodexGuardThresholds>;
  critical: Readonly<CodexGuardThresholds>;
}>;
export function createReleaseChangeset(
  context: RepoContext,
  releaseType: 'patch' | 'minor' | 'major',
): Promise<{ package: string; currentVersion: string; releaseType: string; changeset: string }>;
export function readCurrentCodexGuard(options?: {
  threadId?: string;
  codexHome?: string;
  environment?: Record<string, string | undefined>;
  warningThresholds?: Partial<CodexGuardThresholds>;
  criticalThresholds?: Partial<CodexGuardThresholds>;
}): Promise<CodexGuardResult>;
export function formatCodexGuard(result: CodexGuardResult): string;
export function jsonWithTokenEstimate(value: Record<string, unknown>, spacing?: number): string;
export function benchmarkRepositoryQueries(
  context: RepoContext,
  options?: {
    runs?: number;
    warmup?: number;
    recordBaseline?: boolean;
  },
): Promise<any>;
export function createContextPack(
  context: RepoContext,
  query: string,
  options?: {
    profile?: string;
    budget?: number;
    window?: number;
    limit?: number;
    regex?: boolean;
    maximumLineCharacters?: number;
    strategy?: 'exact' | 'ranked' | 'mapped' | 'gated-mapped';
    policy?: RetrievalPolicy;
    semantic?: boolean;
  },
): Promise<any>;
export function createSemanticContext(
  context: RepoContext,
  query: string,
  options?: {
    enabled?: boolean;
    maximumTokens?: number;
    maximumEntities?: number;
    maximumDepth?: number;
    maximumSeeds?: number;
    maximumViews?: number;
    maximumMemoryEntries?: number;
    learning?: 'off' | 'passive';
  },
): Promise<any>;
export function recordSemanticFeedback(
  context: RepoContext,
  query: string,
  usefulPaths: string[],
): Promise<{ status: string; associations: number }>;
export function clearSemanticContextCache(context: RepoContext): Promise<any>;
export function benchmarkContextPack(
  context: RepoContext,
  query: string,
  options?: {
    profile?: string;
    budget?: number;
    window?: number;
    limit?: number;
    regex?: boolean;
    baselineFiles?: number;
    expectedPaths?: string[];
    expectedTests?: string[];
    allowDirty?: boolean;
    strategy?: 'exact' | 'ranked' | 'mapped' | 'gated-mapped';
    policy?: RetrievalPolicy;
  },
): Promise<any>;
export function planTaskQuery(query: string): { phrase: string; words: string[]; terms: string[] };
export type RetrievalPolicy = {
  minimumCoverage: number;
  minimumScore: number;
  minimumLexicalMatches: number;
  pathSignalBoost: number;
  mapSignalBoost: number;
  requirePathSignal: boolean;
  allowExactPhrase: boolean;
  allowDirectConcept: boolean;
  maximumFiles: number;
};
export const defaultRetrievalPolicy: Readonly<RetrievalPolicy>;
export function retrieveTaskCandidates(
  context: RepoContext,
  query: string,
  options?: {
    profile?: string;
    limit?: number;
    mapAssisted?: boolean;
    gated?: boolean;
    policy?: RetrievalPolicy;
  },
): Promise<any>;
export function selectGatedCandidates(
  candidates: any[],
  plan: { phrase: string; words: string[]; terms: string[] },
  exactConcepts: string[],
  policy?: Partial<RetrievalPolicy>,
): any[];
export function rankTaskCandidates(candidates: any[], policy?: Partial<RetrievalPolicy>): any[];
export function calibrateRepository(
  context: RepoContext,
  options?: {
    ifStale?: boolean;
    maximumAgeHours?: number;
    maximumCases?: number;
    persist?: boolean;
    placebo?: boolean;
  },
): Promise<any>;
export function clearCalibrationCache(context: RepoContext): Promise<{
  schemaVersion: 1;
  command: 'cache clean';
  status: 'removed' | 'missing';
  storage: 'local';
}>;
export function readCalibration(
  context: RepoContext,
  options?: {
    maximumAgeHours?: number;
  },
): Promise<any>;
export function calibrationFingerprint(context: RepoContext): Promise<string>;
export function generateCalibrationCorpus(
  context: RepoContext,
  options?: {
    maximumCases?: number;
  },
): Promise<any[]>;
export function placeboCalibrationCorpus(cases: any[]): any[];
export function recordCalibrationFeedback(
  context: RepoContext,
  query: string,
  usefulPaths: string[],
): Promise<any>;
export function optimizeRetrievalPolicy(
  trainEvidence: any[],
  validationEvidence: any[],
  config: {
    minimumPositiveRecall: number;
    minimumNegativeAbstention: number;
  },
): any;
export function runEvaluationSuite(
  suitePath: string,
  options?: {
    budget?: number;
    window?: number;
    limit?: number;
    baselineFiles?: number;
    allowDirty?: boolean;
  },
): Promise<any>;
export function runFalsificationSuite(
  suitePath: string,
  options?: {
    budget?: number;
    window?: number;
    limit?: number;
    baselineFiles?: number;
    maximumCases?: number;
    allowDirty?: boolean;
  },
): Promise<any>;
export function harvestContextTraces(context: RepoContext): Promise<{
  files: Array<{ path: string; trace: Record<string, unknown> }>;
  boundaries: WorkspaceBoundary[];
}>;
export function validateContextTraces(context: RepoContext): Promise<{
  ok: boolean;
  files: Array<{ path: string; trace: Record<string, unknown> }>;
  boundaries: WorkspaceBoundary[];
  issues: RepoMapIssue[];
}>;
export function compileRepoMap(
  context: RepoContext,
): Promise<{ path: string; fingerprint: string; traces: number; graph: Record<string, unknown> }>;
export function recordDiagnostics(
  context: RepoContext,
  command: string,
  issues: RepoMapIssue[],
): Promise<{ path: string; recorded: number }>;
export function listDiagnostics(
  context: RepoContext,
  options?: { limit?: number },
): Promise<Array<Record<string, unknown>>>;
export function summarizeDiagnostics(context: RepoContext): Promise<{
  path: string;
  records: number;
  byCode: Record<string, number>;
  byBoundary: Record<string, number>;
}>;

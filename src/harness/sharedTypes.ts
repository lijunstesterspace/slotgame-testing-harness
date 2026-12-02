export type ToolParameterType = "string" | "number" | "boolean" | "object" | "array";

export interface ToolParameterDto {
  name: string;
  type: ToolParameterType;
  description: string;
  required: boolean;
  default?: unknown;
  enum?: unknown[];
}

export interface ToolInputSchemaDto {
  properties: ToolParameterDto[];
}

export interface ToolInfoDto {
  name: string;
  description: string;
  inputSchema: ToolInputSchemaDto;
  permissions: string[];
  timeout_seconds: number;
  version: string;
}

export interface FunctionCallingSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, { type: string; description: string; enum?: unknown[] }>;
      required: string[];
    };
  };
}

export interface ToolListResponse {
  tools: ToolInfoDto[];
  function_calling_schema: FunctionCallingSchema[];
}

export interface SkillInfoDto {
  id: string;
  name: string;
  description: string;
  file: string;
  size_kb: number;
}

export interface SkillListResponse {
  skills: SkillInfoDto[];
}

export interface ToolResultDto {
  success: boolean;
  content: unknown;
  error: string | null;
  execution_ms: number;
  artifacts: string[];
}

export type ToolCallLogType =
  | "THOUGHT"
  | "TOOL_CALL"
  | "TOOL_RES"
  | "SELF_HEAL"
  | "HARNESS_EVENT";

export interface HarnessSseEvent {
  type: ToolCallLogType;
  toolName?: string;
  content: string;
  status?: "running" | "success" | "warning" | "error";
  timestamp: string;
  [k: string]: unknown;
}

export interface SseDoneEvent {
  success: boolean;
  execution_id: string;
  total_ms: number;
  timestamp: string;
}

export interface ExecutionRow {
  id: string;
  user_id: string;
  intent: string;
  workflow_stage: 0 | 1 | 2;
  status: "PENDING" | "RUNNING" | "SUCCESS" | "FAILED";
  llm_provider?: string | null;
  llm_model?: string | null;
  llm_tokens_in: number;
  llm_tokens_out: number;
  started_at: number;
  finished_at?: number | null;
  total_ms: number;
  error_message?: string | null;
  /** the execution whose run a PCPV resume-run / reverify execution continues */
  resumed_from?: string | null;
  /** /executions/mine only: 1 when the row has saved run state (executions.progress_json) */
  has_progress?: number;
}

/** pcpv_run's saved run state (server/services/pcpv_progress.py), without the per-round list. */
export interface PcpvProgress {
  v: number;
  tool: "pcpv_run";
  phase: "prepare" | "play" | "stopped" | "export" | "verify" | "done" | "failed";
  source?: "db" | "log";
  run_dir: string;
  upload_mode?: "all_at_once" | "per_case";
  rounds_planned: number;
  rounds_covered: number;
  rounds_played: number;
  rounds_recorded: number;
  session_id?: string | null;
  session_ids?: string[];
  first_txn?: number | null;
  extras?: number[];
  incomplete?: string | null;
  resumed_from?: string | null;
  attempts?: number;
  error?: string | null;
  result?: { verdict?: string; pass?: number; fail?: number; notPlayed?: number; extra?: number; report_url?: string | null } | null;
  updated_at?: number;
}

export interface PcpvProgressResponse {
  execution_id: string;
  running: boolean;
  progress: PcpvProgress | null;
  actions: { continue: boolean; resume_run: boolean; reverify: boolean; rounds_left: number; reason: string };
}

/** Optional overrides for continue / resume-run / reverify; default: the run folder's config.json. */
export interface PcpvResumeOverrides {
  game_url?: string;
  package_dir?: string;
  key_file?: string;
  upload_mode?: "all_at_once" | "per_case";
  online?: boolean;
}

export interface ToolCallRow {
  id: string;
  execution_id: string;
  tool_name: string;
  params_json: string;
  success: 0 | 1;
  result_snippet?: string | null;
  artifacts_json?: string | null;
  started_at: number;
  execution_ms: number;
  error_message?: string | null;
}

export interface TestRecordDto {
  id: string;
  execution_id?: string | null;
  user_id?: string | null;
  case_name: string;
  format_type: "SINGLE" | "DOUBLE_PREGEN";
  module_id: string;
  base_batch: number;
  base_index: number;
  bonus_batch?: number | null;
  bonus_index?: number | null;
  file_name?: string | null;
  xml_snippet: string;
  created_at: number;
}

export interface ExecutionDetailResponse {
  execution: ExecutionRow;
  tool_calls: ToolCallRow[];
  records: TestRecordDto[];
}

export interface LLMAuditReq {
  provider: string;
  model: string;
  tokens_in?: number;
  tokens_out?: number;
  duration_ms?: number;
  success?: boolean;
}

// ─ HARNESS v2: Scenario / Pipeline / Execution Engine types ──

/** Test scenario definition */
export interface TestScenario {
  id: string;
  label: string;
  description: string;
  keywords: string[];
  agentFile: string;
  skills: string[];
  pipelineId: string;
  requiredPlugins: string[];
  icon: "zap" | "shield" | "bug" | "file-text" | "globe" | "search";
}

/** Context visible to a step when building call params: pipeline start params + outputs of previous steps */
export interface PipelineParamContext {
  /** Params passed when starting the pipeline (user input, UI state, etc.) */
  extraParams: Record<string, unknown>;
  /** result.content of each previously successful step, keyed by stepId */
  stepResults: Record<string, unknown>;
}

/** Pipeline step definition */
export interface PipelineStepDef {
  id: string;
  plugin: string;
  label: string;
  description?: string;
  dependsOn: string[];
  retryOnFail: boolean;
  maxRetries: number;
  /**
   * Best-effort step: if it fails, the pipeline logs a warning and still completes.
   * Use for extras (e.g. local-AI analysis) whose absence must not cost the user the main output.
   */
  optional?: boolean;
  /**
   * Declarative param builder: maps start params + outputs of previous steps to the inputs this Plugin call needs.
   * Adding/adjusting a scenario's execution only requires writing mapping rules here, not changing ExecutionEngine code,
   * and the AI never has to decide "what params to pass for this step".
   */
  buildParams?: (ctx: PipelineParamContext) => Record<string, unknown>;
}

/** Pipeline definition */
export interface PipelineDef {
  id: string;
  name: string;
  description?: string;
  stages: PipelineStepDef[][];
}

/** Step execution status */
export type StepStatus =
  | "pending"
  | "running"
  | "success"
  | "failed"
  | "retrying"
  | "skipped";

/** Step execution record */
export interface StepExecutionRecord {
  stepId: string;
  plugin: string;
  label: string;
  status: StepStatus;
  retryCount: number;
  startedAt?: number;
  finishedAt?: number;
  resultSnippet?: string;
  error?: string;
}

/** Pipeline execution status */
export type PipelineExecutionStatus =
  | "idle"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "aborted";

/** Full pipeline execution context */
export interface PipelineExecutionContext {
  scenarioId: string;
  pipelineId: string;
  status: PipelineExecutionStatus;
  currentStageIndex: number;
  currentStepIndex: number;
  steps: StepExecutionRecord[];
  startedAt?: number;
  finishedAt?: number;
  userIntent: string;
  extraParams: Record<string, unknown>;
}

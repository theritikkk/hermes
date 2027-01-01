/**
 * Hermes Workflow SDK  Core Types
 *
 * These types model the Step Functions ASL (Amazon States Language) JSON
 * that the WorkflowBuilder compiles to. They are intentionally structural,
 * matching exactly what Step Functions expects, so the compiled output can
 * be submitted directly to the AWS SDK CreateStateMachine API.
 */

//  Retry & Catch 

export interface RetryPolicy {
  /** Maximum number of attempts (including the first). */
  readonly maxAttempts: number;
  /** Initial delay between retries in seconds. */
  readonly intervalSeconds?: number;
  /** Backoff multiplier (e.g. 2.0 = exponential doubling). */
  readonly backoffRate?: number;
  /** Maximum interval cap in seconds. */
  readonly maxDelaySeconds?: number;
  /** Error codes to retry on. Defaults to ["States.ALL"]. */
  readonly retryOn?: readonly string[];
}

export interface CatchConfig {
  /** Error codes to catch. Use "States.ALL" to catch everything. */
  readonly errors: readonly string[];
  /** State to transition to on catch. */
  readonly next: string;
  /** Optional ResultPath where the error info is injected. */
  readonly resultPath?: string;
}

//  Compensation 

export type CompensationStrategy =
  | 'COMPENSATE_ALL'       // roll back every completed step in LIFO order
  | 'COMPENSATE_FAILED'    // roll back only the failed step
  | 'FAIL_FAST';           // no compensation, surface error immediately

export interface CompensationConfig {
  /** Name of the compensation activity (Lambda function / worker handler). */
  readonly activityName: string;
  readonly strategy: CompensationStrategy;
}

//  Step types 

export type StepType = 'task' | 'wait' | 'choice' | 'parallel' | 'pass' | 'succeed' | 'fail';

export interface HermesStepConfig {
  /** Lambda / worker activity to invoke. */
  readonly activityName?: string;
  readonly timeoutSeconds?: number;
  readonly retryPolicy?: RetryPolicy;
  readonly catch?: CatchConfig;
  /** Optional step that compensates this one on saga rollback. */
  readonly compensationActivity?: string;
  /** JSONPath expression for the resource ARN when targeting Lambda/ECS. */
  readonly resourceArn?: string;
}

export interface HermesParallelBranchConfig {
  readonly branchName: string;
  readonly steps: readonly HermesStepDefinition[];
}

export interface HermesStepDefinition {
  readonly name: string;
  readonly type: StepType;
  readonly config: HermesStepConfig;
  readonly parallelBranches?: readonly HermesParallelBranchConfig[];
}

//  Workflow definition 

export interface HermesWorkflowDefinition {
  readonly name: string;
  readonly version: number;
  readonly steps: readonly HermesStepDefinition[];
  readonly compensation?: CompensationConfig;
  /** Compiled ASL JSON. Set by WorkflowBuilder.compileToASL(). */
  readonly asl?: AmazonStatesLanguage;
}

//  Amazon States Language (ASL) types 

export interface AslRetrier {
  ErrorEquals: string[];
  IntervalSeconds?: number;
  MaxAttempts?: number;
  BackoffRate?: number;
  MaxDelaySeconds?: number;
}

export interface AslCatcher {
  ErrorEquals: string[];
  Next: string;
  ResultPath?: string;
}

export interface AslTaskState {
  Type: 'Task';
  Resource: string;
  TimeoutSeconds?: number;
  Retry?: AslRetrier[];
  Catch?: AslCatcher[];
  Next?: string;
  End?: boolean;
  Comment?: string;
}

export interface AslPassState {
  Type: 'Pass';
  Next?: string;
  End?: boolean;
  Result?: unknown;
}

export interface AslSucceedState {
  Type: 'Succeed';
}

export interface AslFailState {
  Type: 'Fail';
  Error?: string;
  Cause?: string;
}

export interface AslParallelBranch {
  StartAt: string;
  States: Record<string, AslState>;
}

export interface AslParallelState {
  Type: 'Parallel';
  Branches: AslParallelBranch[];
  Next?: string;
  End?: boolean;
  Retry?: AslRetrier[];
  Catch?: AslCatcher[];
}

export type AslState =
  | AslTaskState
  | AslPassState
  | AslSucceedState
  | AslFailState
  | AslParallelState;

export interface AmazonStatesLanguage {
  Comment?: string;
  StartAt: string;
  States: Record<string, AslState>;
}

//  Execution types 

export interface HermesExecutionInput {
  readonly assetId: string;
  readonly s3Key: string;
  readonly contentType?: string | undefined;
  readonly workflowName?: string;
  readonly workflowVersion?: number;
}

export interface HermesExecutionStatus {
  readonly executionId: string;
  readonly tenantId: string;
  readonly workflowName: string;
  readonly workflowVersion: number;
  readonly assetId: string;
  readonly s3Key: string;
  readonly status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
  readonly startedAt: string;
  readonly completedAt?: string;
  /** What the last step returned: classification, fields, lineItems. */
  readonly output?: Record<string, unknown>;
  readonly failureReason?: string;
  readonly failedStep?: string;
  /** Set when this execution is a replay. */
  readonly replayOf?: string;
  readonly steps: Record<string, HermesStepStatus>;
}

export interface HermesStepStatus {
  readonly status: 'completed' | 'failed' | 'retry_scheduled';
  readonly output?: Record<string, unknown>;
  readonly error?: string;
  readonly retryable?: boolean;
  /** The execution whose result was taken over instead of running the step. */
  readonly reusedFrom?: string;
  readonly completedAt?: string;
}

export interface ReplayRequest {
  readonly executionId: string;
  /** Defaults to the step that failed, or to the first step. */
  readonly fromStep?: string | undefined;
  readonly reason?: string | undefined;
}

export interface DeadLetter {
  readonly id: string;
  readonly tenantId: string;
  readonly eventId?: string;
  readonly eventType?: string;
  readonly failureReason: string | null;
  readonly receiveCount: number;
  readonly isPoisonMessage: boolean;
  readonly canRedrive: boolean;
  readonly arrivedAt: string;
  readonly body: unknown;
}

export interface DeadLetterList {
  readonly messages: DeadLetter[];
  readonly hasMore: boolean;
}

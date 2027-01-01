import type { InvoiceField, InvoiceRecord } from './invoice';

export const DEFAULT_TENANT_ID = 'tenant-dev';

export type AggregateType = 'WorkflowExecution' | 'Asset' | 'Idempotency';

export const OUTBOX_STATUS = { PENDING: 'PENDING', PUBLISHED: 'PUBLISHED' } as const;

export interface EventEnvelope<TPayload = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  eventVersion: number;
  aggregateType: AggregateType;
  aggregateId: string;
  tenantId: string;
  correlationId: string;
  occurredAt: string;
  sequence: number;
  payload: TPayload;
  publishedAt?: string | null;
}

export interface AssetRegisteredPayload {
  assetId: string;
  s3Key: string;
  contentType: string;
  workflowName: string;
  workflowVersion: number;
  /** Execution started by this registration. Lets a retried request return the same id. */
  executionId?: string;
}

export type ExecutionPriority = 'NORMAL' | 'HIGH' | 'CRITICAL';

/** Current shape (v3). Older stored versions are upcast on read, see @hermes/event-store. */
export interface WorkflowExecutionStartedPayload {
  executionId: string;
  workflowName: string;
  workflowVersion: number;
  assetId: string;
  s3Key: string;
  priority: ExecutionPriority;
  correlationGroupId: string;
}

export interface StepScheduledPayload {
  executionId: string;
  stepName: string;
  input: Record<string, unknown>;
}

export interface StepCompletedPayload {
  executionId: string;
  stepName: string;
  output: Record<string, unknown>;
}

export interface StepFailedPayload {
  executionId: string;
  stepName: string;
  error: string;
  retryable: boolean;
}

export interface WorkflowExecutionCompletedPayload {
  executionId: string;
  workflowName?: string;
  output?: Record<string, unknown>;
}

export interface WorkflowExecutionFailedPayload {
  executionId: string;
  reason: string;
  failedStep?: string;
  workflowName?: string;
}

export interface WorkflowExecutionReplayStartedPayload {
  executionId: string;
  parentExecutionId: string;
  fromStep: string;
  replayReason: string;
  cachedOutputs: Record<string, unknown>;
  workflowName: string;
  workflowVersion: number;
}

export interface CompensationTriggeredPayload {
  executionId: string;
  stepName: string;
  action: string;
  reason: string;
}

export interface CompensationCompletedPayload {
  executionId: string;
  stepName: string;
  action: string;
  /** Steps still waiting to be compensated. 0 means the rollback is finished. */
  remaining: number;
  result?: Record<string, unknown>;
}

export interface RetryScheduledPayload {
  executionId: string;
  stepName: string;
  attemptNumber: number;
  delayMs: number;
  nextAttemptAt: string;
  error: string;
}

export interface SnapshotCreatedPayload {
  executionId: string;
  sequence: number;
  snapshotArn?: string;
  takenAt: string;
}

export interface WebhookDeliveredPayload {
  executionId: string;
  webhookUrl: string;
  httpStatus: number;
  deliveredAt: string;
  attempt: number;
}

export interface NotificationSentPayload {
  executionId: string;
  channel: 'EMAIL' | 'SLACK' | 'SMS' | 'SNS';
  recipient: string;
  sentAt: string;
}

export interface ExecutionCancelledPayload {
  executionId: string;
  cancelledBy: string;
  reason: string;
  cancelledAt: string;
}

export interface ExecutionTimedOutPayload {
  executionId: string;
  timeoutSeconds: number;
  timedOutAtStep?: string;
}

export interface ExecutionRetriedPayload {
  executionId: string;
  previousExecutionId: string;
  attemptNumber: number;
  retriedAt: string;
}

export interface DocumentReviewedPayload {
  executionId: string;
  decision: ReviewDecision;
  reviewedBy: string;
  reason?: string;
  /** The fields after the person's corrections. */
  fields: InvoiceField[];
  corrections: Correction[];
  /** Only for an approval. */
  invoice?: InvoiceRecord;
}

/** An approved invoice has to reach the tenant's other systems. */
export interface DeliveryRequestedPayload {
  executionId: string;
  invoice: InvoiceRecord;
  fileName: string;
  requestedBy: string;
}

export interface DeliveryRecordedPayload {
  executionId: string;
  target: string;
  status: 'delivered' | 'failed' | 'not_configured';
  /** Where to find it there, such as the link to a sheet. */
  reference?: string;
  error?: string;
}

export type DomainEvent =
  | EventEnvelope<AssetRegisteredPayload>
  | EventEnvelope<WorkflowExecutionStartedPayload>
  | EventEnvelope<StepScheduledPayload>
  | EventEnvelope<StepCompletedPayload>
  | EventEnvelope<StepFailedPayload>
  | EventEnvelope<WorkflowExecutionCompletedPayload>
  | EventEnvelope<WorkflowExecutionFailedPayload>
  | EventEnvelope<WorkflowExecutionReplayStartedPayload>
  | EventEnvelope<CompensationTriggeredPayload>
  | EventEnvelope<CompensationCompletedPayload>
  | EventEnvelope<RetryScheduledPayload>
  | EventEnvelope<SnapshotCreatedPayload>
  | EventEnvelope<WebhookDeliveredPayload>
  | EventEnvelope<NotificationSentPayload>
  | EventEnvelope<ExecutionCancelledPayload>
  | EventEnvelope<ExecutionTimedOutPayload>
  | EventEnvelope<ExecutionRetriedPayload>
  | EventEnvelope<DocumentReviewedPayload>
  | EventEnvelope<DeliveryRequestedPayload>
  | EventEnvelope<DeliveryRecordedPayload>;

export const EventTypes = {
  AssetRegistered: 'AssetRegistered',
  WorkflowExecutionStarted: 'WorkflowExecutionStarted',
  StepScheduled: 'StepScheduled',
  StepCompleted: 'StepCompleted',
  StepFailed: 'StepFailed',
  WorkflowExecutionCompleted: 'WorkflowExecutionCompleted',
  WorkflowExecutionFailed: 'WorkflowExecutionFailed',
  WorkflowExecutionReplayStarted: 'WorkflowExecutionReplayStarted',
  CompensationTriggered: 'CompensationTriggered',
  CompensationCompleted: 'CompensationCompleted',
  RetryScheduled: 'RetryScheduled',
  SnapshotCreated: 'SnapshotCreated',
  WebhookDelivered: 'WebhookDelivered',
  NotificationSent: 'NotificationSent',
  ExecutionCancelled: 'ExecutionCancelled',
  ExecutionTimedOut: 'ExecutionTimedOut',
  ExecutionRetried: 'ExecutionRetried',
  DocumentReviewed: 'DocumentReviewed',
  DeliveryRequested: 'DeliveryRequested',
  DeliveryRecorded: 'DeliveryRecorded',
} as const;

export interface RegisterAssetCommand {
  commandType: 'RegisterAsset';
  tenantId: string;
  assetId: string;
  s3Key: string;
  contentType: string;
  workflowName?: string;
  workflowVersion?: number;
  clientRequestId?: string;
  /** Cognito user id of the caller, for the audit trail. */
  requestedBy?: string;
}

export interface RecordStepResultCommand {
  commandType: 'RecordStepResult';
  tenantId: string;
  executionId: string;
  stepName: string;
  status: 'completed' | 'failed';
  output?: Record<string, unknown>;
  error?: string;
  retryable?: boolean;
}

/** The orchestrator gave up on the execution (retries exhausted). */
export interface FailExecutionCommand {
  commandType: 'FailExecution';
  tenantId: string;
  executionId: string;
  reason: string;
}

/** Roll back one completed step of a failed execution. */
export interface CompensateStepCommand {
  commandType: 'CompensateStep';
  tenantId: string;
  executionId: string;
  stepName: string;
}

/** Process a finished execution's document again, as a new execution linked to it. */
export interface ReplayExecutionCommand {
  commandType: 'ReplayExecution';
  tenantId: string;
  executionId: string;
  /** Defaults to the step that failed, or to the first step. */
  fromStep?: string;
  reason?: string;
  requestedBy?: string;
}

export type ReviewDecision = 'approved' | 'rejected';

export interface Correction {
  name: string;
  label?: string;
  from?: string;
  to?: string;
}

/** A person's decision about an invoice, with the fields as they corrected them. */
export interface ReviewDocumentCommand {
  commandType: 'ReviewDocument';
  tenantId: string;
  executionId: string;
  decision: ReviewDecision;
  /** Checked by the handler. Without it, the fields stay as they were read. */
  fields?: unknown;
  reason?: string;
  reviewedBy: string;
}

/** Send an approved invoice again, after a delivery that did not work. */
export interface RequestDeliveryCommand {
  commandType: 'RequestDelivery';
  tenantId: string;
  executionId: string;
  requestedBy: string;
}

export interface RecordDeliveryCommand {
  commandType: 'RecordDelivery';
  tenantId: string;
  executionId: string;
  target: string;
  status: DeliveryRecordedPayload['status'];
  reference?: string;
  error?: string;
}

export type Command =
  | RegisterAssetCommand
  | RecordStepResultCommand
  | FailExecutionCommand
  | CompensateStepCommand
  | ReplayExecutionCommand
  | ReviewDocumentCommand
  | RequestDeliveryCommand
  | RecordDeliveryCommand;

export type ExecutionStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'RETRIED';

export interface StepState {
  stepName: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'retry_scheduled';
  output?: Record<string, unknown>;
  error?: string;
  completedAt?: string;
  nextAttemptAt?: string;
  sequence?: number;
}

export interface WorkflowExecutionAggregate {
  executionId: string;
  tenantId: string;
  workflowName: string;
  workflowVersion: number;
  assetId: string;
  s3Key: string;
  status: ExecutionStatus;
  steps: Record<string, StepState>;
  /** Step names in the order they completed. Compensation walks this backwards. */
  completedStepOrder: string[];
  compensation: { triggered: string[]; completed: string[] };
  /** Absent until a person has decided. */
  review?: { decision: ReviewDecision; invoice?: InvoiceRecord };
  delivery?: { status: 'requested' | DeliveryRecordedPayload['status'] };
  version: number;
}

export interface AssetAggregate {
  assetId: string;
  tenantId: string;
  s3Key: string;
  contentType: string;
  workflowName: string;
  workflowVersion: number;
  registered: boolean;
  executionId?: string;
  version: number;
}

export function aggregatePk(aggregateType: AggregateType, aggregateId: string): string {
  return `AGG#${aggregateType}#${aggregateId}`;
}

export function eventSk(sequence: number, eventId: string): string {
  return `EVT#${String(sequence).padStart(10, '0')}#${eventId}`;
}

export function idempotencyKey(executionId: string, stepName: string): string {
  return `${executionId}#${stepName}`;
}

// ---------------------------------------------------------------------------
// Phase 7: Authentication, Tenant Isolation & RBAC
// ---------------------------------------------------------------------------
export type Role = 'Admin' | 'User' | 'Service';

export interface AuthContext {
  tenantId: string;
  userId: string;
  roles: Role[];
  isAuthenticated: boolean;
}

export class TenantIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantIsolationError';
  }
}

/** An id that belongs to another tenant. Callers get the same answer as for an unknown id. */
export class ForeignExecutionError extends TenantIsolationError {}

export class RBACError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RBACError';
  }
}

export class UnauthenticatedError extends Error {
  constructor(message = 'authentication required') {
    super(message);
    this.name = 'UnauthenticatedError';
  }
}

/**
 * API Gateway HTTP APIs flatten array claims into one string, so a user in two
 * Cognito groups arrives as "[Admin User]". ID tokens decoded elsewhere give a
 * real array. Accept both.
 */
function parseRoles(raw: unknown): Role[] {
  if (Array.isArray(raw)) return raw.map(String) as Role[];
  if (typeof raw !== 'string') return ['User'];
  const roles = raw.replace(/^\[|\]$/g, '').split(/[\s,]+/).filter(Boolean);
  return roles.length > 0 ? (roles as Role[]) : ['User'];
}

/**
 * Builds the caller's identity from the JWT claims that API Gateway verified.
 *
 * Header-based identity (x-tenant-id / x-role) is spoofable and exists only for
 * local runs. It is ignored unless ALLOW_HEADER_AUTH=true.
 */
export function extractAuthContext(event: any): AuthContext {
  const claims = event.requestContext?.authorizer?.jwt?.claims;

  if (claims) {
    const tenantId = (
      claims['custom:tenantId'] ??
      claims['custom:tenant_id'] ??
      claims['tenantId'] ??
      '' // enforceTenantIsolation rejects a token without a tenant (ADR-017)
    ) as string;

    const userId = (
      claims['sub'] ??
      claims['username'] ??
      'anonymous'
    ) as string;

    // Only from groups, which an administrator assigns. A user may be able to
    // change an attribute such as custom:role.
    const roles = parseRoles(claims['cognito:groups']);

    return { tenantId, userId, roles, isAuthenticated: true };
  }

  if (process.env.ALLOW_HEADER_AUTH !== 'true') {
    throw new UnauthenticatedError();
  }

  const headerTenant = event.headers?.['x-tenant-id'] || event.headers?.['X-Tenant-ID'];
  const headerRole = event.headers?.['x-role'] || event.headers?.['X-Role'];
  const roles: Role[] = headerRole
    ? [headerRole as Role]
    : ['User'];

  return {
    tenantId: headerTenant || DEFAULT_TENANT_ID,
    userId: 'dev-user',
    roles,
    isAuthenticated: false,
  };
}

export function enforceTenantIsolation(auth: AuthContext, requestedTenantId?: string): string {
  // Admin role can operate across tenants if explicit requestedTenantId is provided
  if (auth.roles.includes('Admin') && requestedTenantId) {
    return requestedTenantId;
  }

  // Non-admin users cannot access or impersonate another tenant
  if (requestedTenantId && requestedTenantId !== auth.tenantId && !auth.roles.includes('Admin')) {
    throw new TenantIsolationError(
      `TenantIsolationError: Caller tenant '${auth.tenantId}' cannot access tenant '${requestedTenantId}'`,
    );
  }

  if (!auth.tenantId) {
    throw new TenantIsolationError('TenantIsolationError: token has no custom:tenantId claim');
  }

  return auth.tenantId;
}

export function enforceRBAC(auth: AuthContext, requiredRole: Role): void {
  // Admin role has full system privileges
  if (auth.roles.includes('Admin')) return;

  if (!auth.roles.includes(requiredRole)) {
    throw new RBACError(
      `RBACError: Required role '${requiredRole}' missing. Caller roles: [${auth.roles.join(', ')}]`,
    );
  }
}

export * from './artifacts';
export * from './invoice';
export * from './aggregates';
export * from './workflow-definitions';

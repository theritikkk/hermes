/**
 * Hermes HTTP Client
 *
 * Thin wrapper for the Hermes HTTP API. Uses the built-in `fetch` (Node 20+ or a
 * browser) and has no dependencies.
 *
 * The tenant comes from the token, so there is nothing to pass for it.
 *
 * @example
 * ```typescript
 * const client = new HermesClient({
 *   apiUrl: 'https://<id>.cloudfront.net/api', // terraform output web_url, plus /api
 *   idToken: await getCognitoIdToken(),        // see scripts/get-token.sh
 * });
 *
 * const { executionId } = await client.processDocument('invoice.pdf', await readFile('invoice.pdf'));
 * const result = await client.waitForCompletion(executionId);
 * console.log(result.output);
 * ```
 */

import type {
  DeadLetterList,
  HermesExecutionInput,
  HermesExecutionStatus,
  HermesWorkflowDefinition,
  ReplayRequest,
} from './types.js';

//  Config 

export interface HermesClientConfig {
  /** Base URL of the HTTP API. */
  readonly apiUrl: string;
  /** Cognito ID token (not the access token, which has no tenant). Valid for an hour. */
  readonly idToken: string;
  /** Base URL of admin-service. Only registerWorkflow() needs it. */
  readonly adminApiUrl?: string | undefined;
  /** Optional: override the default 30s request timeout. */
  readonly timeoutMs?: number;
}

//  Response types (API contract) 

export interface StartedExecution {
  readonly executionId: string;
}

interface UploadPermission {
  assetId: string;
  s3Key: string;
  upload: { url: string; fields: Record<string, string> };
}

//  Error 

export class HermesApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly endpoint: string,
    message: string,
  ) {
    super(`[Hermes API] ${statusCode} ${endpoint}: ${message}`);
    this.name = 'HermesApiError';
  }
}

//  Client 

export class HermesClient {
  private readonly config: HermesClientConfig;

  constructor(config: HermesClientConfig) {
    if (!config.apiUrl) throw new Error('HermesClient: apiUrl is required');
    if (!config.idToken) throw new Error('HermesClient: idToken is required');
    this.config = { ...config, apiUrl: config.apiUrl.replace(/\/$/, '') };
  }

  //  Documents 

  /** Uploads a file (PDF, PNG, JPG, TXT or CSV, up to 10 MB) and starts processing it. */
  async processDocument(fileName: string, content: Uint8Array): Promise<StartedExecution> {
    const { assetId, s3Key, upload } = await this.request<UploadPermission>('POST', '/uploads', { fileName });

    const form = new FormData();
    for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
    form.append('file', new Blob([content as Uint8Array<ArrayBuffer>])); // S3 ignores every field after the file
    const sent = await fetch(upload.url, { method: 'POST', body: form, signal: this.timeout() });
    if (!sent.ok) throw new HermesApiError(sent.status, 'S3 upload', sent.statusText);

    return this.startExecution({
      assetId,
      s3Key,
      contentType: upload.fields['Content-Type'],
      workflowName: 'document-pipeline-v1',
      workflowVersion: 1,
    });
  }

  /**
   * Starts the workflow for a file that is already in the raw bucket. A second call
   * with the same assetId returns the first execution.
   */
  async startExecution(input: HermesExecutionInput): Promise<StartedExecution> {
    const { executionId } = await this.request<StartedExecution>('POST', '/assets', input);
    return { executionId };
  }

  //  Results 

  /** Status, steps and output. Answers 404 for a moment after the start. */
  async getExecutionStatus(executionId: string): Promise<HermesExecutionStatus> {
    const item = await this.request<HermesExecutionStatus>('GET', `/executions/${executionId}`);
    return { ...item, executionId };
  }

  /** The text of the document, once its ocr step has completed. */
  async getText(executionId: string): Promise<string> {
    return (await this.request<{ text: string }>('GET', `/executions/${executionId}/text`)).text;
  }

  /**
   * Polls until the execution is COMPLETED or FAILED.
   *
   * @param maxWaitMs      maximum wait time in ms (default: 5 minutes)
   * @param pollIntervalMs polling interval in ms (default: 2000ms)
   */
  async waitForCompletion(
    executionId: string,
    maxWaitMs = 300_000,
    pollIntervalMs = 2000,
  ): Promise<HermesExecutionStatus> {
    const deadline = Date.now() + maxWaitMs;

    while (Date.now() < deadline) {
      try {
        const status = await this.getExecutionStatus(executionId);
        if (status.status === 'COMPLETED' || status.status === 'FAILED') return status;
      } catch (error) {
        // The read model is a moment behind the start.
        if (!(error instanceof HermesApiError) || error.statusCode !== 404) throw error;
      }
      await sleep(pollIntervalMs);
    }

    throw new Error(
      `[HermesClient] Execution ${executionId} did not complete within ${maxWaitMs}ms`,
    );
  }

  //  Replay 

  /**
   * Processes the document of a finished execution again, as a new execution. The
   * outputs of the steps before `fromStep` are taken over.
   */
  async replayExecution({ executionId, ...options }: ReplayRequest): Promise<StartedExecution> {
    const replay = await this.request<StartedExecution>(
      'POST', `/executions/${executionId}/replay`, options,
    );
    return { executionId: replay.executionId };
  }

  //  Dead letters (Admin group only) 

  async listDeadLetters(maxMessages = 20): Promise<DeadLetterList> {
    return this.request<DeadLetterList>('GET', `/dlq?maxMessages=${maxMessages}`);
  }

  async redriveDeadLetter(messageId: string): Promise<void> {
    await this.request('POST', `/dlq/${messageId}/redrive`, {});
  }

  async purgeDeadLetter(messageId: string, reason: string): Promise<void> {
    await this.request('DELETE', `/dlq/${messageId}`, { reason });
  }

  //  Workflow Registration 

  /**
   * Stores a compiled workflow definition in admin-service as a DRAFT. The service
   * gives it the next version number.
   *
   * @param definition compiled workflow (from WorkflowBuilder.compileToASL())
   */
  async registerWorkflow(
    definition: HermesWorkflowDefinition,
    createdBy: string,
  ): Promise<{ id: string; name: string; version: number; status: string }> {
    const { adminApiUrl } = this.config;
    if (!adminApiUrl) throw new Error('HermesClient: adminApiUrl is required to register a workflow');
    return this.request('POST', '/api/v1/admin/workflows', {
      name: definition.name,
      definitionJson: JSON.stringify(definition.asl),
      createdBy,
    }, adminApiUrl.replace(/\/$/, ''));
  }

  //  HTTP helpers 

  private timeout(): AbortSignal {
    return AbortSignal.timeout(this.config.timeoutMs ?? 30_000);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    baseUrl = this.config.apiUrl,
  ): Promise<T> {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.config.idToken}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? null : JSON.stringify(body),
      signal: this.timeout(),
    });
    if (!response.ok) {
      let message = response.statusText;
      try {
        const answer = await response.json() as { message?: string; error?: string };
        message = answer.message ?? answer.error ?? message;
      } catch {
        // swallow JSON parse error; use statusText
      }
      throw new HermesApiError(response.status, path, message);
    }
    return response.json() as Promise<T>;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

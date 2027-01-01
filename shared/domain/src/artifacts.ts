/**
 * Where a step keeps the files it writes. saga-compensator deletes everything
 * under this prefix when it rolls the step back.
 */
export function artifactPrefix(tenantId: string, executionId: string, stepName: string): string {
  return `artifacts/${tenantId}/${executionId}/${stepName}/`;
}

/** The plain text of a document, written by the ocr step. */
export function extractedTextKey(tenantId: string, executionId: string): string {
  return `${artifactPrefix(tenantId, executionId, 'ocr')}text.txt`;
}

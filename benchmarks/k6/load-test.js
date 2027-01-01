import http from 'k6/http';
import { check, sleep } from 'k6';

/**
 * Hermes k6 Load Testing Script
 *
 * Configurable via environment variables:
 *   TARGET_URL      - Live API Gateway URL (mandatory)
 *   AUTH_TOKEN      - Cognito ID token of a user in the groups User and Service (mandatory).
 *                     The Service group has no daily upload limit.
 *   PROFILE         - smoke | baseline | stress (default: baseline)
 *
 * Every accepted request runs the whole workflow, on a small text file, so
 * Textract is not called.
 *
 * Usage:
 *   export TARGET_URL="https://<api-id>.execute-api.ap-south-1.amazonaws.com"
 *   export AUTH_TOKEN=$(./scripts/get-token.sh)
 *   k6 run --env PROFILE=smoke benchmarks/k6/load-test.js
 */

const profile = (__ENV.PROFILE || 'baseline').toLowerCase();

let stages = [
  { duration: '10s', target: 10 },
  { duration: '30s', target: 10 },
  { duration: '10s', target: 0 },
];

if (profile === 'smoke') {
  stages = [
    { duration: '5s', target: 2 },
    { duration: '20s', target: 2 },
    { duration: '5s', target: 0 },
  ];
} else if (profile === 'stress') {
  stages = [
    { duration: '15s', target: 25 },
    { duration: '1m', target: 25 },
    { duration: '15s', target: 0 },
  ];
}

export const options = {
  stages,
  thresholds: {
    http_req_duration: ['p(95)<300', 'p(99)<500'],
    http_req_failed: ['rate<0.01'],
  },
};

const API_URL = (__ENV.TARGET_URL || __ENV.API_URL || '').replace(/\/+$/, '');
const headers = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${__ENV.AUTH_TOKEN}`,
};

/** Uploads the file that every request registers. */
export function setup() {
  if (!API_URL) throw new Error('TARGET_URL or API_URL environment variable is required.');
  if (!__ENV.AUTH_TOKEN) throw new Error('AUTH_TOKEN environment variable is required.');

  const permission = http.post(
    `${API_URL}/uploads`,
    JSON.stringify({ fileName: 'load-test.txt' }),
    { headers },
  );
  if (permission.status !== 201) {
    throw new Error(`POST /uploads answered ${permission.status}: ${permission.body}`);
  }
  const { s3Key, upload } = permission.json();
  const file = http.file('Invoice number 1. Hermes load test.', 'load-test.txt', 'text/plain');
  const sent = http.post(upload.url, Object.assign({}, upload.fields, { file }));
  if (sent.status >= 300) throw new Error(`The upload answered ${sent.status}: ${sent.body}`);
  return { s3Key };
}

export default function ({ s3Key }) {
  const payload = JSON.stringify({
    s3Key,
    contentType: 'text/plain',
    workflowName: 'document-pipeline-v1',
    workflowVersion: 1,
  });

  const res = http.post(`${API_URL}/assets`, payload, { headers });

  check(res, {
    'status is 200 or 202': (r) => r.status === 200 || r.status === 202,
    'has executionId': (r) => {
      try {
        return r.json('executionId') !== undefined;
      } catch {
        return false;
      }
    },
  });

  sleep(0.1);
}

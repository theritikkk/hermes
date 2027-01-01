'use strict';

const config = window.HERMES_CONFIG;
const $ = (id) => document.getElementById(id);

const MAX_BYTES = 10 * 1024 * 1024;
const FILE_TYPES = ['pdf', 'png', 'jpg', 'jpeg', 'txt', 'csv'];
const POLL_MS = 3000;

const STATUS = {
  UPLOADING: ['Uploading', 'busy'],
  RUNNING: ['Processing', 'busy'],
  COMPLETED: ['Done', 'done'],
  FAILED: ['Failed', 'failed'],
  CANCELLED: ['Cancelled', 'failed'],
  TIMED_OUT: ['Timed out', 'failed'],
};
const STEPS = {
  validate: 'Check the file',
  ocr: 'Read the text',
  classify: 'Find the type',
  extract: 'Read the fields',
};
const FIELDS = {
  number: 'Number',
  date: 'Date',
  dueDate: 'Due date',
  purchaseOrder: 'Purchase order',
  vendor: 'From',
  customer: 'To',
  currency: 'Currency',
  subtotal: 'Subtotal',
  tax: 'Tax',
  total: 'Total',
  amountDue: 'Amount due',
};
const ITEM_COLUMNS = { description: 'Item', quantity: 'Quantity', unitPrice: 'Unit price', amount: 'Amount' };
/** Shown as empty boxes when they were not found, so that a person can fill them in. */
const EXPECTED = ['number', 'date', 'dueDate', 'vendor', 'subtotal', 'tax', 'total'];
const REVIEW_STATUS = { approved: ['Approved', 'done'], rejected: ['Rejected', 'failed'] };
const STEP_STATUS = { completed: ['Done', 'done'], failed: ['Failed', 'failed'] };

/** A problem to show to the user as it is. */
class UserError extends Error {}
class SignedOutError extends Error {}

// ---------------------------------------------------------------- signing in

/** Tokens live in sessionStorage, so closing the tab signs the user out. */
const session = {
  get: () => JSON.parse(sessionStorage.getItem('session') ?? 'null'),
  set({ IdToken, RefreshToken, ExpiresIn }) {
    const refreshToken = RefreshToken ?? session.get()?.refreshToken;
    const expiresAt = Date.now() + ExpiresIn * 1000;
    sessionStorage.setItem('session', JSON.stringify({ idToken: IdToken, refreshToken, expiresAt }));
  },
  clear: () => sessionStorage.removeItem('session'),
};

async function cognito(action, input) {
  const response = await fetch(config.cognitoUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.1',
      'x-amz-target': `AWSCognitoIdentityProviderService.${action}`,
    },
    body: JSON.stringify({ ClientId: config.cognitoClientId, ...input }),
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok) return body;

  const type = (body.__type ?? '').split('#').pop();
  if (action === 'ForgotPassword' && (type === 'NotAuthorizedException' || type === 'InvalidParameterException')) {
    // The temporary password was never replaced, or the address is not confirmed.
    throw new UserError('This password cannot be reset here. Use the one from your invitation mail, or ask the person who invited you.');
  }
  if (type === 'CodeMismatchException') throw new UserError('This code is wrong. Check it, or request a new one.');
  if (type === 'ExpiredCodeException') throw new UserError('This code is no longer valid. Go back and request a new one.');
  if (type === 'NotAuthorizedException' || type === 'UserNotFoundException') {
    // Cognito says so when a temporary password is over a week old.
    throw new UserError(
      /expired/i.test(body.message)
        ? 'Your temporary password has expired. Ask the person who invited you for a new one.'
        : 'The email or password is wrong.',
    );
  }
  if (type === 'InvalidPasswordException') throw new UserError('This password does not meet the rules above.');
  if (/TooMany|LimitExceeded/.test(type)) throw new UserError('Too many attempts. Wait a few minutes and try again.');
  throw new Error(body.message ?? `Sign-in service answered ${response.status}`);
}

/** The user's token, renewed when it has less than a minute left. */
async function idToken() {
  const current = session.get();
  if (!current) throw new SignedOutError();
  if (current.expiresAt - Date.now() > 60_000) return current.idToken;
  try {
    const { AuthenticationResult } = await cognito('InitiateAuth', {
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: { REFRESH_TOKEN: current.refreshToken },
    });
    session.set(AuthenticationResult);
    return AuthenticationResult.IdToken;
  } catch (error) {
    if (error instanceof UserError) throw new SignedOutError();
    throw error;
  }
}

function claims() {
  const payload = session.get().idToken.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
  const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

let challenge; // set while a new user has to replace the temporary password

onSubmit('sign-in-form', async ({ email, password }) => {
  await signIn(toUsername(email), password);
});

const toUsername = (email) => email.trim().toLowerCase();

async function signIn(username, password) {
  const answer = await cognito('InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    AuthParameters: { USERNAME: username, PASSWORD: password },
  });
  if (answer.ChallengeName === 'NEW_PASSWORD_REQUIRED') {
    challenge = { username, session: answer.Session };
    return showOnly('new-password');
  }
  if (!answer.AuthenticationResult) throw new Error(`Unexpected challenge ${answer.ChallengeName}`);
  session.set(answer.AuthenticationResult);
  start();
}

onSubmit('new-password-form', async ({ password, repeat }) => {
  if (password !== repeat) throw new UserError('The two passwords are different.');
  const answer = await cognito('RespondToAuthChallenge', {
    ChallengeName: 'NEW_PASSWORD_REQUIRED',
    Session: challenge.session,
    ChallengeResponses: { USERNAME: challenge.username, NEW_PASSWORD: password },
  });
  session.set(answer.AuthenticationResult);
  start();
});

let resetting; // whose password is being reset

$('forgot').addEventListener('click', () => {
  $('forgot-password-form').elements.email.value = $('sign-in-form').elements.email.value;
  showOnly('forgot-password');
});
for (const button of document.querySelectorAll('.back')) button.addEventListener('click', () => showOnly('sign-in'));

onSubmit('forgot-password-form', async ({ email }) => {
  resetting = toUsername(email);
  await cognito('ForgotPassword', { Username: resetting });
  $('reset-email').textContent = resetting;
  showOnly('reset-password');
});

onSubmit('reset-password-form', async ({ code, password, repeat }) => {
  if (password !== repeat) throw new UserError('The two passwords are different.');
  await cognito('ConfirmForgotPassword', { Username: resetting, ConfirmationCode: code.trim(), Password: password });
  await signIn(resetting, password);
});

$('sign-out').addEventListener('click', () => {
  const { refreshToken } = session.get() ?? {};
  if (refreshToken) cognito('RevokeToken', { Token: refreshToken }).catch(() => {});
  signOut();
});

function signOut() {
  session.clear();
  clearTimeout(pollTimer);
  uploading.clear();
  executions = [];
  showOnly('sign-in');
}

function onSubmit(formId, action) {
  const form = $(formId);
  const problem = form.querySelector('.error');
  const button = form.querySelector('button');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    problem.hidden = true;
    button.disabled = true;
    try {
      await action(Object.fromEntries(new FormData(form)));
      form.reset();
    } catch (error) {
      problem.textContent = explain(error);
      problem.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
}

// ----------------------------------------------------------------------- API

async function api(path, body) {
  const response = await fetch(config.apiUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${await idToken()}`, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (response.status === 401) throw new SignedOutError();
  const answer = await response.json().catch(() => ({}));
  if (response.ok) return answer;
  if (response.status === 404) return undefined;
  // The API words these for the user.
  if (response.status === 400 || response.status === 409 || (response.status === 429 && answer.error)) throw new UserError(answer.error);
  if (response.status === 429) throw new UserError('Hermes is busy. Wait a moment and try again.');
  throw new Error(`${path} answered ${response.status}`);
}

function explain(error) {
  if (error instanceof UserError) return error.message;
  console.error(error);
  return error instanceof TypeError
    ? 'No connection. Check your internet and try again.'
    : 'Something went wrong. Try again in a minute.';
}

// ------------------------------------------------------------------- uploads

/** Files on their way, by executionId once there is one. Shown above the list. */
const uploading = new Map();

$('choose').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (event) => {
  const files = [...event.target.files];
  event.target.value = ''; // so the same file can be chosen again
  upload(files);
});

const drop = $('drop');
// Without this, a file dropped next to the box replaces the page.
for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());
drop.addEventListener('dragover', () => drop.classList.add('over'));
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (event) => {
  drop.classList.remove('over');
  upload([...event.dataTransfer.files]);
});

async function upload(files) {
  $('problems').replaceChildren();
  $('choose').disabled = true;
  for (const file of files) {
    const row = { s3Key: file.name, status: 'UPLOADING', startedAt: new Date().toISOString() };
    uploading.set(row, row);
    renderList();
    try {
      const executionId = await uploadOne(file);
      // Stays in the list until the API knows it too.
      uploading.set(row, { ...row, executionId, status: 'RUNNING' });
    } catch (error) {
      uploading.delete(row);
      if (error instanceof SignedOutError) return signOut();
      $('problems').append(element('li', `${file.name}: ${explain(error)}`));
    }
    renderList();
  }
  $('choose').disabled = false;
  refresh();
}

async function uploadOne(file) {
  if (!FILE_TYPES.includes(file.name.split('.').pop().toLowerCase())) {
    throw new UserError('This file type is not supported.');
  }
  if (file.size > MAX_BYTES) throw new UserError('The file is larger than 10 MB.');
  if (file.size === 0) throw new UserError('The file is empty.');

  const { assetId, s3Key, upload, remainingToday } = await api('/uploads', { fileName: file.name });
  if (remainingToday !== undefined) {
    $('remaining').textContent = `${remainingToday} more ${remainingToday === 1 ? 'file' : 'files'} today`;
    $('remaining').hidden = false;
  }

  const form = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
  form.append('file', file); // S3 ignores every field after the file
  const response = await fetch(upload.url, { method: 'POST', body: form });
  if (!response.ok) throw new Error(`Upload answered ${response.status}`);

  const { executionId } = await api('/assets', {
    assetId,
    s3Key,
    contentType: upload.fields['Content-Type'],
    workflowName: 'document-pipeline-v1',
    workflowVersion: 1,
  });
  return executionId;
}

// --------------------------------------------------------------------- pages

let executions = [];
let pollTimer;

window.addEventListener('hashchange', () => {
  decided = undefined;
  if (session.get()) refresh();
});

const openDocument = () => location.hash.match(/^#\/documents\/([\w-]+)$/)?.[1];

function start() {
  $('user').textContent = claims().email ?? claims()['cognito:username'];
  showOnly('app');
  refresh();
}

/** Loads what the current page shows, and again while something is processing. */
async function refresh() {
  clearTimeout(pollTimer);
  const executionId = openDocument();
  let again;
  try {
    again = await (executionId ? refreshDocument(executionId) : refreshList());
  } catch (error) {
    if (error instanceof SignedOutError) return signOut();
    explain(error);
    again = true; // the page keeps what it had
  }
  if (again && session.get() && openDocument() === executionId) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(refresh, POLL_MS);
  }
}

async function refreshList() {
  $('document').hidden = true;
  $('documents').hidden = false;
  document.title = 'Hermes';

  const { executions: newest, nextBefore } = await api('/executions');
  const known = new Set(newest.map(idOf));
  // Older pages the user has opened stay below the newest one.
  const older = executions.filter((e) => !known.has(idOf(e)) && e.startedAt < newest.at(-1)?.startedAt);
  if (older.length === 0) $('more').hidden = !nextBefore;
  executions = [...newest, ...older];
  for (const [key, row] of uploading) if (known.has(row.executionId)) uploading.delete(key);

  renderList();
  return uploading.size > 0 || executions.some((e) => e.status === 'RUNNING');
}

async function loadMore() {
  const page = await api(`/executions?before=${encodeURIComponent(executions.at(-1).startedAt)}`);
  executions.push(...page.executions);
  $('more').hidden = !page.nextBefore;
  renderList();
}

$('more').addEventListener('click', async () => {
  try {
    await loadMore();
  } catch (error) {
    if (error instanceof SignedOutError) signOut();
    else $('problems').replaceChildren(element('li', explain(error)));
  }
});

function renderList() {
  const rows = [...[...uploading.values()].reverse(), ...executions];
  $('empty').hidden = rows.length > 0;
  $('list-csv').hidden = !executions.some((e) => e.status === 'COMPLETED');
  $('list').replaceChildren(
    ...rows.map((row) => {
      const link = element('a');
      if (row.status !== 'UPLOADING') link.href = `#/documents/${idOf(row)}`;
      const type = row.output?.classification;
      link.append(
        element('span', fileName(row), 'file'),
        listStatus(row),
        element('span', [when(row.startedAt), type && typeName(type)].filter(Boolean).join(', '), 'when muted small'),
      );
      const item = element('li');
      item.append(link);
      return item;
    }),
  );
}

/** The fields as a person corrected them, or as they were read. */
const fieldsOf = (execution) => execution.review?.fields ?? execution.output?.fields ?? [];

function listStatus(row) {
  if (row.review) return statusLabel(REVIEW_STATUS, row.review.decision);
  if (row.status === 'COMPLETED' && row.output?.fields) return element('span', 'To review', 'busy');
  return statusLabel(STATUS, row.status);
}

/** One row for each finished document, of all pages of the list. */
$('list-csv').addEventListener('click', async () => {
  $('list-csv').disabled = true;
  try {
    while (!$('more').hidden) await loadMore();
    const rows = executions.filter((e) => e.status === 'COMPLETED').map((execution) => {
      const { classification, checks = [] } = execution.output ?? {};
      const fields = fieldsOf(execution);
      const open = execution.review ? '' : checks.map((check) => check.message).join(' ');
      const valuesOf = (name) => fields.filter((f) => f.name === name).map((f) => f.value).join(' + ');
      return [fileName(execution), execution.startedAt, typeName(classification ?? 'general'), ...Object.keys(FIELDS).map(valuesOf), REVIEW_STATUS[execution.review?.decision]?.[0], open];
    });
    saveCsv('documents.csv', [['File', 'Uploaded', 'Type', ...Object.values(FIELDS), 'Decision', 'Please check'], ...rows]);
  } catch (error) {
    if (error instanceof SignedOutError) signOut();
    else $('problems').replaceChildren(element('li', explain(error)));
  } finally {
    $('list-csv').disabled = false;
  }
});

let shownText; // executionId whose text is on the page

async function refreshDocument(executionId) {
  const execution = await api(`/executions/${executionId}`);
  if (openDocument() !== executionId) return false;

  $('documents').hidden = true;
  $('document').hidden = false;
  if (!execution) {
    // Right after an upload the read model is a moment behind.
    const waiting = [...uploading.values()].some((row) => row.executionId === executionId);
    renderDocument({ status: 'RUNNING' }, waiting ? 'Processing' : 'This document does not exist.');
    return waiting;
  }
  if (execution.review?.decision === decided?.decision) decided = undefined;
  renderDocument(execution);

  const read = execution.steps?.ocr?.status === 'completed' && !execution.compensationStatus;
  if (!read) shownText = undefined;
  $('text').hidden = shownText !== executionId;
  if (read && shownText !== executionId) {
    const answer = await api(`/executions/${executionId}/text`);
    if (openDocument() !== executionId) return false;
    if (answer) {
      $('text-content').textContent = answer.text || 'No text was found in this document.';
      $('text').hidden = false;
      shownText = executionId;
    }
  }
  // After a while without an answer, somebody has to look at the dead-letter queue.
  const delivering = execution.delivery?.status === 'requested' && Date.now() - Date.parse(execution.updatedAt) < 120_000;
  return execution.status === 'RUNNING' || decided?.executionId === executionId || delivering;
}

function renderDocument(execution, message) {
  const name = fileName(execution);
  document.title = name ? `${name} - Hermes` : 'Hermes';
  $('name').textContent = name;
  $('summary').replaceChildren(
    ...(message ? [message] : [statusLabel(STATUS, execution.status), `, uploaded ${when(execution.startedAt)}`]),
  );
  $('failure').textContent = execution.failureReason ? `Reason: ${execution.failureReason}` : '';
  $('failure').hidden = !execution.failureReason;
  // Some files fail every time, such as a damaged one.
  $('retry').hidden =
    execution.status !== 'FAILED' || execution.steps?.[execution.failedStep]?.retryable === false;

  const result = execution.steps?.classify?.output;
  $('type').hidden = !result;
  if (result) {
    $('type-name').textContent = typeName(result.classification);
    $('type-reason').textContent = result.matchedTerms?.length
      ? `${Math.round(result.confidence * 100)}% confidence, because the text has: ${result.matchedTerms.join(', ')}`
      : 'The text has no clear signs of a known type.';
  }

  renderFields(execution);

  const ocr = execution.steps?.ocr?.output;
  if (ocr) {
    $('text-facts').textContent = [
      `${ocr.pageCount} ${ocr.pageCount === 1 ? 'page' : 'pages'}`,
      `${ocr.characterCount.toLocaleString()} characters`,
      ocr.confidence && `${ocr.confidence}% reading confidence`,
    ].filter(Boolean).join(', ');
  }

  $('steps').replaceChildren(
    ...Object.entries(STEPS).map(([step, title]) => {
      const status = execution.steps?.[step]?.status;
      const pending = execution.status === 'RUNNING' ? ['Waiting', 'muted'] : ['Not run', 'muted'];
      const item = element('li');
      // A failed step is tried again while the document is still processing.
      const retrying = status === 'failed' && execution.status === 'RUNNING';
      const [label, style] = retrying ? ['Trying again', 'busy'] : (STEP_STATUS[status] ?? pending);
      item.append(element('span', title), element('span', label, style));
      return item;
    }),
  );
}

$('retry').addEventListener('click', async () => {
  $('retry').disabled = true;
  try {
    const { executionId } = await api(`/executions/${openDocument()}/replay`, { reason: 'Retried by the user' });
    const row = { s3Key: $('name').textContent, startedAt: new Date().toISOString() };
    uploading.set(row, { ...row, executionId, status: 'RUNNING' });
    location.hash = `#/documents/${executionId}`;
  } catch (error) {
    if (error instanceof SignedOutError) return signOut();
    $('failure').textContent = explain(error);
  } finally {
    $('retry').disabled = false;
  }
});

/** A decision that was sent and that the API does not show yet. */
let decided;

function renderFields(execution) {
  const { lineItems = [], lineItemsLeftOut, fieldsSkipped, checks = [] } = execution.output ?? {};
  const fields = fieldsOf(execution);
  const { review, delivery } = execution;
  const editable = Boolean(execution.output?.fields) && review?.decision !== 'approved' && !decided;

  $('fields').hidden = !execution.output?.fields && !fieldsSkipped;
  $('fields-skipped').textContent = fieldsSkipped
    ? `${fieldsSkipped}.`
    : lineItemsLeftOut ? `The first ${lineItems.length} items. ${lineItemsLeftOut} more are only in the text.` : '';
  $('fields-csv').hidden = Boolean(fieldsSkipped);

  $('checks').replaceChildren(
    ...(review ? [] : checks).map(({ message, executionId }) => {
      const item = element('li', `Please check: ${message} `, 'busy');
      if (executionId) {
        const link = element('a', 'Open it');
        link.href = `#/documents/${executionId}`;
        item.append(link);
      }
      return item;
    }),
  );

  const missing = EXPECTED.filter((name) => !fields.some((field) => field.name === name));
  const order = Object.keys(FIELDS);
  const shown = [...fields, ...(editable ? missing.map((name) => ({ name, value: '' })) : [])]
    .sort((x, y) => order.indexOf(x.name) - order.indexOf(y.name));
  $('field-table').replaceChildren(
    ...shown.map((field) => {
      const value = element('td', editable ? undefined : field.value);
      if (editable) {
        const input = element('input', undefined, !review && checks.some((check) => check.field === field.name) ? 'busy' : '');
        input.value = field.value;
        input.maxLength = 300;
        input.setAttribute('aria-label', fieldTitle(field));
        input.dataset.name = field.name;
        if (field.label) input.dataset.label = field.label;
        value.append(input);
      }
      return tableRow(element('th', fieldTitle(field)), value);
    }),
  );
  const columns = Object.keys(ITEM_COLUMNS).filter((name) => lineItems.some((item) => item[name]));
  const style = (name) => (name === 'description' ? '' : 'number');
  $('item-table').replaceChildren(
    ...(lineItems.length ? [tableRow(...columns.map((name) => element('th', ITEM_COLUMNS[name], style(name))))] : []),
    ...lineItems.map((item) => tableRow(...columns.map((name) => element('td', item[name] ?? '', style(name))))),
  );

  $('review-problem').hidden = true;
  $('review-actions').hidden = !editable;
  $('reject').hidden = Boolean(review);
  $('review').replaceChildren(...reviewText(execution));
  $('deliver').hidden = !['failed', 'not_configured'].includes(delivery?.status);

  $('fields-csv').onclick = () => saveCsv(`${fileName(execution)}.csv`, [
    ...fields.map((field) => [fieldTitle(field), field.value]),
    ...(lineItems.length ? [[], columns.map((name) => ITEM_COLUMNS[name])] : []),
    ...lineItems.map((item) => columns.map((name) => item[name])),
  ]);
}

/** Who decided what, and where the invoice went. */
function reviewText({ review, delivery }) {
  if (decided) return ['Saving your decision'];
  if (!review) return [];
  const count = review.corrections?.length ?? 0;
  const text = [
    statusLabel(REVIEW_STATUS, review.decision),
    ` on ${when(review.reviewedAt)}${count ? `, with ${count} ${count === 1 ? 'correction' : 'corrections'}` : ''}. `,
  ];
  if (delivery?.status === 'requested') text.push('Sending it to Google Sheets.');
  if (delivery?.status === 'not_configured') text.push('It is saved in Hermes. To copy it to a Google Sheet, connect one first.');
  if (delivery?.status === 'failed') text.push(element('span', `Not sent: ${delivery.error}`, 'error'));
  if (delivery?.status === 'delivered') {
    const link = element('a', 'It is in your Google Sheet');
    link.href = delivery.reference;
    link.target = '_blank';
    link.rel = 'noopener';
    text.push(link, '.');
  }
  return text;
}

async function decide(decision) {
  const executionId = openDocument();
  const fields = [...$('field-table').querySelectorAll('input')]
    .map(({ value, dataset }) => ({ name: dataset.name, label: dataset.label, value: value.trim() }))
    .filter((field) => field.value);
  await act(async () => {
    await api(`/executions/${executionId}/review`, { decision, fields });
    decided = { executionId, decision };
  });
}

/** Runs one of the buttons below the fields. What the user typed stays if it fails. */
async function act(action) {
  const buttons = ['approve', 'reject', 'deliver'].map($);
  for (const button of buttons) button.disabled = true;
  try {
    await action();
    await refresh();
  } catch (error) {
    if (error instanceof SignedOutError) return signOut();
    $('review-problem').textContent = explain(error);
    $('review-problem').hidden = false;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

$('approve').addEventListener('click', () => decide('approved'));
$('reject').addEventListener('click', () => decide('rejected'));
$('deliver').addEventListener('click', () =>
  act(async () => {
    await api(`/executions/${openDocument()}/deliveries`, {});
    await new Promise((resolve) => setTimeout(resolve, POLL_MS)); // the API shows it a moment later
  }),
);

/** Taxes go by the name on the document, because there can be several. */
const fieldTitle = ({ name, label }) => (name === 'tax' && label ? label : FIELDS[name] ?? name);

$('copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('text-content').textContent);
  $('copy').textContent = 'Copied';
  setTimeout(() => ($('copy').textContent = 'Copy'), 1500);
});

$('download').addEventListener('click', () =>
  saveFile(`${$('name').textContent}.txt`, 'text/plain', $('text-content').textContent),
);

// ------------------------------------------------------------------- helpers

function showOnly(id) {
  for (const page of ['sign-in', 'new-password', 'forgot-password', 'reset-password', 'app']) $(page).hidden = page !== id;
  $(id).querySelector('input:not([hidden])')?.focus();
}

function saveFile(name, type, content) {
  const link = element('a');
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = name;
  link.click();
  URL.revokeObjectURL(link.href);
}

function saveCsv(name, rows) {
  const cell = (value = '') => {
    // A spreadsheet runs a cell that starts like a formula. Plain negative numbers are safe.
    const text = /^[=+\-@\t\r]/.test(value) && !/^-[\d.,\s]+$/.test(value) ? `'${value}` : String(value);
    return `"${text.replaceAll('"', '""')}"`;
  };
  // The mark at the start tells Excel that the file is UTF-8.
  saveFile(name, 'text/csv', `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`);
}

function tableRow(...cells) {
  const row = element('tr');
  row.append(...cells);
  return row;
}

/** Text goes in as text, never as HTML: file names and contents are untrusted. */
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function statusLabel(labels, status) {
  const [text, style] = labels[status] ?? [status, 'muted'];
  return element('span', text, style);
}

const idOf = (execution) => execution.executionId ?? execution.SK?.replace('EXEC#', '');
const fileName = ({ s3Key }) => s3Key?.split('/').pop() ?? '';
const typeName = (type) => (type[0].toUpperCase() + type.slice(1)).replaceAll('_', ' ');
const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

if (session.get()) start();
else showOnly('sign-in');

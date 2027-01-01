# Hermes — Security Threat Model (STRIDE)

This is a threat model of Hermes along the STRIDE categories. "Mitigated" means that the control is in the code or the Terraform and has a test or a validation; it has not been checked by an outside security review.

---

## Threat Analysis Matrix

| Threat Category | Potential Attack Vector | Impact | Mitigation / Defense Control | Status |
|---|---|---|---|---|
| **Spoofing** | Unauthorized JWT token creation or Webhook HMAC signature forgery | High | API Gateway checks the Cognito JWT on every route, and the Lambdas refuse requests without verified claims. Identity headers such as `x-tenant-id` are ignored outside local runs. Webhooks are signed with HMAC-SHA256 (`X-Hermes-Signature`) using the tenant's own secret, and are not sent without one. | **Mitigated** |
| **Tampering** | Parameter tampering or cross-tenant aggregate modification | High | Events are only ever appended, with a version check in the same transaction. The tenant comes from the token, and uploads can only be registered by the tenant they were made for. The `custom:tenantId` attribute cannot be changed by the user. | **Mitigated** |
| **Repudiation** | Client denies performing aggregate state modification | Medium | Every change is an event with time, tenant and correlation id. `AssetRegistered` and `WorkflowExecutionStarted` carry the user id of the caller (`requestedBy`), and dead-letter actions record who did them and why. | **Mitigated** |
| **Information Disclosure** | Cross-tenant data leakage or unencrypted data at rest | Critical | Queries use the tenant of the token as the partition key, so another tenant's execution is a 404. Tables and queues are encrypted with a KMS key that rotates every year. Buckets block public access; uploads use a presigned form that is limited to one key, size and type. The web pages send a strict Content-Security-Policy. | **Mitigated** |
| **Denial of Service (DoS)** | Request flood targeting `POST /assets` or API endpoints | High | API Gateway throttles at 50 requests per second with bursts of 100. Uploads are limited per user and day, pages per document. A budget alert reports unusual spending. AWS WAF (rate limit per IP and AWS managed rules) is prepared but off by default because of its fixed price. **It has to be turned on (`enable_waf = true`) before public sign-up.** | **Mitigated for invited users, open for public sign-up** |
| **Elevation of Privilege** | Standard `User` role attempting `Service` step result updates | High | Handler enforces Role-Based Access Control (`enforceRBAC()`). `Service` or `Admin` is required for `/step-results`, `Admin` for `/dlq`. Groups are assigned by an administrator, and there is no self sign-up. | **Mitigated** |

---

## Known Gaps

| Gap | Why it matters | Plan |
|---|---|---|
| Uploaded files are not scanned for viruses | Hermes itself only parses them, but a user could download a colleague's infected file from S3 through another tool | Consider GuardDuty Malware Protection for S3 before public sign-up |
| No multi-factor sign-in | A stolen password opens the workspace | Turn on TOTP in the Cognito module when users ask for it |
| Everyone in a workspace sees all its documents | There are no permissions per document | By design for now |
| No automatic deletion of documents | Personal data stays until somebody deletes it | Decide on a retention period before inviting people with real documents |

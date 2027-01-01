# Known Issues

## Limits of the Beta

| Limit | Effect | Possible next step |
|---|---|---|
| The document type is found with English keyword rules (`classify-worker`) | Other languages and unusual documents are reported as `general` | More rules, or an AI model behind `ai_gateway` |
| Fields are read only from invoices and receipts | Other documents get text and type | Textract queries, per type of document |
| The accuracy has not been measured against a set of documents, nor compared with other products | No claim about it is possible | Collect documents with known values during the beta |
| The invoice rules know English labels and common layouts | Unusual invoices have missing fields, which a person fills in | `document_reader = "bedrock"` asks a model for those |
| Items of an invoice cannot be corrected on the page | A wrong item stays in the CSV. The sheet has no items | Editable item table |
| Two deliveries of one event at the same second can add a row twice | A double row in the Google Sheet, both with the same Hermes ID | Reserve the delivery before the row is added |
| `npm run local` uses a sample answer in place of Textract | Recognition cannot be judged locally | Test on AWS |
| One tenant per invited group; accounts are created by an admin | No public sign-up | Add sign-up, a limit for each account and AWS WAF first |
| Not load tested on AWS. The most so far was three documents at once | Speed under load is unknown | [`EVIDENCE.md`](../EVIDENCE.md#to-record-again-on-aws) |
| New AWS accounts can have a Lambda concurrency limit of 10 | HTTP 503 with a few users at once | Request 1,000 before inviting people |

## Lambda: Node.js 22 until May 2027

**Limit:** AWS supports Node.js 22 until 30 May 2027 and accepts code updates until 31 August 2027.\
**Next step:** Move to `nodejs24.x`. Version 5 of the Terraform AWS provider does not know it, so this needs the upgrade to version 6.

## admin-service: Mockito on Java 26

**Affected tests:** `TenantServiceTest`, `WorkflowDefinitionServiceTest`\
**Cause:** Mockito's inline mock maker cannot mock the Spring Data repository interfaces on Java 26 (`Could not modify all classes`).\
**Impact:** 4 test errors on Java 26 only. All 19 tests passed on Java 25 on 23 December 2026, the version of the project and its CI.\
**Remediation:** Use Java 25 or 21, or upgrade Mockito once it supports Java 26.

## admin-service: Lombok `sun.misc.Unsafe` warning

**Symptom:** `WARNING: sun.misc.Unsafe::objectFieldOffset has been called by lombok.permit.Permit`\
**Cause:** Lombok 1.18.40 uses `sun.misc.Unsafe`, which is deprecated for removal in Java 25.\
**Impact:** Only a warning. It will become an error in a future JDK.\
**Remediation:** Upgrade Lombok when a version without `Unsafe` is released.

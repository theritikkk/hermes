# Known Issues

## Limits of the Beta

| Limit | Effect | Possible next step |
|---|---|---|
| The document type is found with English keyword rules (`classify-worker`) | Other languages and unusual documents are reported as `general` | More rules, or an AI model behind `ai_gateway` |
| Fields are read only from invoices and receipts | Other documents get text and type | Textract queries, per type of document |
| The accuracy is known only from 19 unseen invoices of 12 companies: the total was right on 16, the sender on 6 ([`EVIDENCE.md`](../EVIDENCE.md#invoices-that-the-rules-had-never-seen-31-december-2026)). The mistakes are corrected, but new layouts will bring new ones | Every invoice has to be compared with its document before the approval | Measure again with 30 new documents, and compare with other products |
| The invoice rules know English labels and common layouts | Unusual invoices have missing fields, which a person fills in | `document_reader = "bedrock"` asks a model for those |
| Items of an invoice cannot be corrected on the page | A wrong item stays in the CSV. The sheet has no items | Editable item table |
| Two deliveries of one event at the same second can add a row twice | A double row in the Google Sheet, both with the same Hermes ID | Reserve the delivery before the row is added |
| `npm run local` uses a sample answer in place of Textract | Recognition cannot be judged locally | Test on AWS |
| One tenant per invited group; accounts are created by an admin | No public sign-up | Add sign-up, a limit for each account and AWS WAF first |
| The most documents at once on AWS so far were 50, started without API Gateway and real logins | The limit is unknown, and so is the speed of the API under load | [`EVIDENCE.md`](../EVIDENCE.md#to-record-again-on-aws) |
| All events of a tenant update the same counter row | With much more than 50 documents at once in one workspace, some updates can come a minute late | Counters spread over several rows |
| `POST /step-results` accepts a result for an execution that does not exist | A stray event is stored. Only the roles `Service` and `Admin` can do this | Answer 404 when the execution has no events |
| `GET /dlq` shows no reason for a message that ran out of attempts | The cause is only in the log of the function that refused it | Look up the last error when the message is filed |
| A file that cannot be read counts as a failed workflow | More than 5 of them within 5 minutes send an alarm mail | An alarm that leaves out refused files |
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

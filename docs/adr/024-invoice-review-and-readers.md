# ADR-024: Free Reading First, and a Person Approves

## Status

**Accepted**, December 2026

## Context

Finance teams type invoices from mails into sheets and accounting systems. Hermes read the fields, but nobody could correct them, nothing noticed a wrong total or a second copy, and the result ended in a CSV file.

Every PDF also went through Textract, which costs about $11.50 per 1,000 invoice pages and is not available on the free plan of AWS.

## Decision

1. **Read for free when possible.** `ocr-worker` takes the text out of a PDF that contains it, and `extract-worker` finds the fields with rules. Only scans and photos go to a paid reader: Textract, or a model on Bedrock. With Bedrock, the model is also asked when the rules leave something open.
2. **No reader is trusted.** `checkInvoice()` compares the numbers with each other and the values of the rules and the model with the text. Problems are shown to a person. They do not stop the workflow.
3. **A person decides.** Nothing leaves Hermes before the approval. Corrections are stored with the old and the new value and who made them.
4. **The approval and the request to deliver are one transaction.** Connectors listen to `DeliveryRequested` and report with `DeliveryRecorded`, so a new connector needs no change to the review.
5. **An invoice is approved once per tenant.** A conditional write reserves sender and number.

## Consequences

**Positive**

- Most mailed invoices cost nothing to read and work in every AWS account.
- A problem that somebody has to fix, such as a sheet that is not shared, is shown with its reason and does not end in the dead-letter queue.

**Negative**

- The rules know English labels and common layouts. What they miss, a person types in. A sender without a label is a guess, and is marked for a look unless it ends like a company name.
- A copy is only recognised if sender and number were read the same way.
- An approval is final. A mistake after that has to be corrected in the sheet.
- The connector looks for the row before it adds it, which is not atomic. Two deliveries at the same second could add two rows with the same Hermes ID.

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Waiting inside Step Functions for the approval | An execution would stay open for days, and the document is already processed. |
| A model for every document | Costs money for text that can be read exactly for free. |
| Approving without a person when all checks pass | The numbers can agree and still be wrong. Worth trying once there are results from real invoices. |

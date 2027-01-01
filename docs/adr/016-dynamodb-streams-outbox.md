# ADR-016: DynamoDB Streams for Transactional Outbox

## Status

Accepted

## Context

Publishing an event directly to EventBridge inline after a DynamoDB write introduces a dual-write problem. If the DynamoDB write succeeds but the EventBridge publish fails (e.g., network timeout), the event is silently lost to downstream consumers.

## Decision

Implement the **Transactional Outbox** pattern with this path: DynamoDB Stream → EventBridge Pipe → SQS → `outbox-publisher` Lambda → EventBridge → mark as published.

- The **pipe** only lets inserted events with `outboxStatus = PENDING` through, so marking an event as published does not trigger the path again. It moves records without code of our own.
- The **SQS queue** separates events from each other. A Lambda that reads a stream directly retries a failing batch and blocks its shard until the batch succeeds or expires. In the queue a bad message is retried on its own, up to 5 times, and then moves to the dead-letter queue while the others continue.

## Consequences

**Positive**
- At-least-once delivery of every stored event.
- Survives failures of the network, of the publisher and of EventBridge.
- No polling of the table.

**Negative**
- Events reach the bus a moment after the command returns. The target is one second; it has not been measured on AWS yet. Read models are eventually consistent by design.

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Lambda directly on the stream | One bad record holds up its shard, and there is no queue to look into or redrive from. |
| Pipe directly to EventBridge | Works, but the pipe cannot mark the event as published, which `outbox-republisher` needs to find stranded events. |
| Inline publish with retry | Does not survive a crash or timeout between the write and the publish. |

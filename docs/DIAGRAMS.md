# Hermes Platform  System Diagrams & Visual Models

This document contains Mermaid diagrams visualizing the execution mechanics, event-sourcing outbox pipeline, Saga state machine, and snapshot time-travel engine.

---

## 1. End-to-End Command-to-Projection Architecture Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant API as Command API (Lambda)
    participant ES as DynamoDB Event Store
    participant Stream as DynamoDB Streams
    participant Pipe as EventBridge Pipe
    participant SQS as Outbox SQS Queue
    participant Pub as outbox-publisher Lambda
    participant EB as EventBridge
    participant SFN as Step Functions Engine
    participant Proj as execution-projection Lambda
    participant RM as DynamoDB Read Model

    Client->>API: POST /assets {assetId, s3Key} (file already uploaded)
    API->>ES: TransactWriteItems (AssetRegistered + WorkflowExecutionStarted + both META)
    ES-->>API: stored
    API-->>Client: 202 Accepted { executionId }

    ES-->>Stream: Stream record
    Stream->>Pipe: New events with outboxStatus = PENDING
    Pipe->>SQS: Forward event item
    SQS->>Pub: SQS Event Batch
    Pub->>EB: PutEvents (WorkflowExecutionStarted)
    Pub->>ES: outboxStatus = PUBLISHED

    par EventBridge fan-out
        EB->>SFN: Trigger State Machine (Native Target)
        EB->>Proj: Forward Event
    end

    Proj->>RM: UpdateItem (status = RUNNING)
    loop validate, ocr, classify, extract
        SFN->>SFN: Worker runs and appends StepCompleted to the event store
    end
    Note over ES,Proj: Every StepCompleted takes the same path to the projections
```

---

## 2. Saga Compensation

What the execution's `status` and `compensationStatus` go through:

```mermaid
stateDiagram-v2
    [*] --> RUNNING: WorkflowExecutionStarted
    RUNNING --> RUNNING: StepCompleted
    RUNNING --> COMPLETED: WorkflowExecutionCompleted
    RUNNING --> FAILED: a step used up its retries, WorkflowExecutionFailed

    state FAILED {
        [*] --> Check
        Check --> COMPENSATING: a completed step has a compensation, CompensationTriggered
        Check --> Nothing: nothing to undo
        COMPENSATING --> COMPENSATING: CompensationCompleted + CompensationTriggered for the step before
        COMPENSATING --> COMPENSATED: CompensationCompleted for the first step
    }

    COMPLETED --> [*]
    FAILED --> [*]
```

`saga-compensator` runs one compensation per event, last completed step first. In `document-pipeline-v1` only `ocr` has one: it deletes the stored text.

---

## 3. Snapshot Time-Travel History Reconstruction

```mermaid
flowchart TB
    subgraph Storage["DynamoDB Single-Table"]
        direction TB
        E1["EVT#0000000001#id: WorkflowExecutionStarted"]
        E2["EVT#0000000002#id: StepCompleted"]
        S1["SNAP#0000000050: state after event 50"]
        E51["EVT#0000000051#id"]
        E52["EVT#0000000052#id"]
    end

    subgraph Reader["DynamoEventStore (TypeScript) or DynamoDbEventStoreReader (Java)"]
        Query["Query SNAP# Descending (Limit 1)"]
        Hit{"Snapshot with the current schemaVersion?"}
        LoadPartial["Load Events from Sequence 51+"]
        LoadAll["Load Events from Sequence 1+"]
    end

    subgraph Fold["Reducer"]
        Project["Fold the events onto the snapshot"]
        Use["Current state for a command, or a past state for replay-service"]
    end

    Query --> Hit
    Hit -- Yes --> S1 --> LoadPartial
    Hit -- No --> LoadAll
    LoadPartial --> E51 & E52 --> Project
    LoadAll --> E1 & E2 & E51 & E52 --> Project
    Project --> Use
```

A document has 6 to 15 events, so `document-pipeline-v1` does not reach the snapshot threshold of 50. The diagram shows a longer workflow.

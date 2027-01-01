package com.hermes.replay.application;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.hermes.replay.application.ExecutionStateProjector.ExecutionSnapshot;
import com.hermes.replay.application.ExecutionStateProjector.ExecutionStatus;
import com.hermes.replay.application.ExecutionStateProjector.StepOutput;
import com.hermes.replay.domain.DomainEvent;
import com.hermes.replay.infrastructure.eventstore.AggregateSnapshot;
import com.hermes.replay.infrastructure.eventstore.DynamoDbEventStoreReader;
import com.hermes.replay.infrastructure.eventstore.SnapshotStore;
import org.springframework.stereotype.Component;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

/**
 * The state of an execution at any sequence number, read with as few events as
 * possible: the latest snapshot before that point, then the events after it.
 */
@Component
public class ExecutionHistory {

    private static final String AGGREGATE_TYPE = "WorkflowExecution";

    private final DynamoDbEventStoreReader eventStoreReader;
    private final SnapshotStore snapshotStore;
    private final ObjectMapper objectMapper;
    private final ExecutionStateProjector projector = new ExecutionStateProjector();

    public ExecutionHistory(
            DynamoDbEventStoreReader eventStoreReader, SnapshotStore snapshotStore, ObjectMapper objectMapper) {
        this.eventStoreReader = eventStoreReader;
        this.snapshotStore = snapshotStore;
        this.objectMapper = objectMapper;
    }

    /** Every event, from the first one. */
    public List<DomainEvent> allEvents(String executionId) {
        return eventStoreReader.loadEvents(AGGREGATE_TYPE, executionId, 1, Integer.MAX_VALUE);
    }

    public ExecutionSnapshot currentState(String executionId) {
        return stateAt(executionId, Integer.MAX_VALUE);
    }

    /** The state after the event with this sequence number, or after the last event if there are fewer. */
    public ExecutionSnapshot stateAt(String executionId, int sequence) {
        ExecutionSnapshot start = snapshotStore.loadLatestSnapshot(AGGREGATE_TYPE, executionId, sequence)
                .map(this::toState)
                .orElseGet(() -> ExecutionSnapshot.initial(executionId));
        List<DomainEvent> events = eventStoreReader.loadEvents(
                AGGREGATE_TYPE, executionId, start.lastSequence() + 1, sequence);
        return projector.projectFrom(start, events);
    }

    /** What snapshot-trigger stores: WorkflowExecutionAggregate in shared/domain/src/index.ts. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    private record StoredState(
            String executionId,
            String tenantId,
            String workflowName,
            int workflowVersion,
            ExecutionStatus status,
            Map<String, StoredStep> steps,
            List<String> completedStepOrder,
            StoredCompensation compensation
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record StoredStep(
            String stepName, String status, Map<String, Object> output, String completedAt, int sequence) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record StoredCompensation(List<String> triggered) {}

    private ExecutionSnapshot toState(AggregateSnapshot snapshot) {
        StoredState state;
        try {
            state = objectMapper.readValue(snapshot.stateJson(), StoredState.class);
        } catch (JsonProcessingException e) {
            throw new ReplayException("Unreadable snapshot of execution " + snapshot.aggregateId(), e);
        }

        Map<String, StepOutput> outputs = new LinkedHashMap<>();
        for (String name : state.completedStepOrder()) {
            StoredStep step = state.steps().get(name);
            outputs.put(name, new StepOutput(name, step.output(), Instant.parse(step.completedAt()), step.sequence()));
        }
        String failedStep = state.steps().values().stream()
                .filter(step -> "failed".equals(step.status()))
                .map(StoredStep::stepName)
                .findFirst().orElse(null);

        return new ExecutionSnapshot(
                state.executionId(), state.tenantId(), state.workflowName(), state.workflowVersion(),
                state.status(), outputs, state.completedStepOrder(), failedStep,
                new LinkedHashSet<>(state.compensation().triggered()), snapshot.atSequence());
    }
}

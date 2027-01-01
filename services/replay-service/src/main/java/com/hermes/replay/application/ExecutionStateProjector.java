package com.hermes.replay.application;

import com.hermes.replay.domain.DomainEvent;

import java.time.Instant;
import java.util.*;

/**
 * Pure domain service — no Spring dependency.
 * Folds over an ordered event stream to project aggregate state at any
 * point in time (by sequence number or wall-clock timestamp).
 *
 * <p>The rules are those of applyWorkflowEvent in shared/domain/src/aggregates.ts,
 * which the write side uses.
 */
public class ExecutionStateProjector {

    public enum ExecutionStatus { PENDING, RUNNING, COMPLETED, FAILED }

    // ── Value types ───────────────────────────────────────────────────────

    /**
     * Immutable output captured when a step completed.
     */
    public record StepOutput(
            String stepName,
            Map<String, Object> output,
            Instant completedAt,
            int sequence
    ) {}

    /**
     * Full projected state of an execution at a given point in its history.
     */
    public record ExecutionSnapshot(
            String executionId,
            String tenantId,
            String workflowName,
            int workflowVersion,
            ExecutionStatus status,
            Map<String, StepOutput> completedStepOutputs,   // stepName → StepOutput
            List<String> stepExecutionOrder,                 // ordered by completion time
            String failedStep,                               // null unless a step failed last
            Set<String> rolledBackSteps,                     // their stored files are deleted
            int lastSequence
    ) {
        /** The state before the first event. */
        public static ExecutionSnapshot initial(String executionId) {
            return new ExecutionSnapshot(
                    executionId, "unknown", "unknown", 0, ExecutionStatus.PENDING,
                    Map.of(), List.of(), null, Set.of(), 0);
        }

        /** Convenience: is there a usable cached output for this step? */
        public boolean hasCachedOutput(String stepName) {
            return completedStepOutputs.containsKey(stepName);
        }
    }

    /**
     * The difference between an original snapshot and the replay boundary:
     * which steps can be injected from cache vs must be re-dispatched.
     */
    public record ReplayDelta(
            List<String> stepsToReplay,
            Map<String, StepOutput> cachedOutputsToInject,
            int totalOriginalSteps,
            int stepsSkipped
    ) {}

    // ── Projection methods ────────────────────────────────────────────────

    /**
     * Project full event history to the final state.
     */
    public ExecutionSnapshot projectToEnd(List<DomainEvent> events) {
        return fold(start(events), events, Integer.MAX_VALUE, Instant.MAX);
    }

    /**
     * Continue from a state that already contains every event up to its
     * {@code lastSequence}, such as a stored snapshot.
     */
    public ExecutionSnapshot projectFrom(ExecutionSnapshot start, List<DomainEvent> eventsAfterStart) {
        return fold(start, eventsAfterStart, Integer.MAX_VALUE, Instant.MAX);
    }

    /**
     * Time-travel: project only events whose sequence ≤ targetSequence.
     * Useful for "what was the state just before step N ran?".
     */
    public ExecutionSnapshot projectToSequence(List<DomainEvent> events, int targetSequence) {
        return fold(start(events), events, targetSequence, Instant.MAX);
    }

    /**
     * Time-travel: project only events that occurred at or before targetTimestamp.
     */
    public ExecutionSnapshot projectToTimestamp(List<DomainEvent> events, Instant targetTimestamp) {
        return fold(start(events), events, Integer.MAX_VALUE, targetTimestamp);
    }

    /**
     * Compute the replay delta between a full original snapshot and a
     * partial snapshot taken at the replay boundary.
     *
     * @param original      full history projection
     * @param atReplayPoint projection at the replay boundary (e.g. from-step)
     * @return delta describing which steps need re-dispatch and which are cached
     */
    public ReplayDelta computeDelta(ExecutionSnapshot original, ExecutionSnapshot atReplayPoint) {
        List<String> stepsToReplay = new ArrayList<>();
        Map<String, StepOutput> cachedOutputsToInject = new LinkedHashMap<>();

        for (String step : original.stepExecutionOrder()) {
            // Every step after one that runs again needs its new output.
            if (stepsToReplay.isEmpty()
                    && atReplayPoint.hasCachedOutput(step)
                    && !original.rolledBackSteps().contains(step)) {
                cachedOutputsToInject.put(step, atReplayPoint.completedStepOutputs().get(step));
            } else {
                stepsToReplay.add(step);
            }
        }
        if (original.failedStep() != null) {
            stepsToReplay.add(original.failedStep());
        }

        return new ReplayDelta(
                Collections.unmodifiableList(stepsToReplay),
                Collections.unmodifiableMap(cachedOutputsToInject),
                original.stepExecutionOrder().size(),
                cachedOutputsToInject.size()
        );
    }

    // ── Private fold ──────────────────────────────────────────────────────

    private ExecutionSnapshot start(List<DomainEvent> events) {
        return ExecutionSnapshot.initial(events.isEmpty() ? "unknown" : events.get(0).aggregateId());
    }

    private ExecutionSnapshot fold(
            ExecutionSnapshot start,
            List<DomainEvent> events,
            int maxSequence,
            Instant maxTimestamp) {

        String tenantId = start.tenantId();
        String workflowName = start.workflowName();
        int workflowVersion = start.workflowVersion();
        ExecutionStatus status = start.status();
        Map<String, StepOutput> completedStepOutputs = new LinkedHashMap<>(start.completedStepOutputs());
        List<String> stepExecutionOrder = new ArrayList<>(start.stepExecutionOrder());
        String failedStep = start.failedStep();
        Set<String> rolledBackSteps = new LinkedHashSet<>(start.rolledBackSteps());
        int lastSequence = start.lastSequence();

        for (DomainEvent event : events) {
            // Time-travel boundary checks
            if (event.sequence() > maxSequence) break;
            if (event.occurredAt().isAfter(maxTimestamp)) break;

            lastSequence = event.sequence();
            String stepName = payloadStr(event, "stepName");

            switch (event.eventType()) {
                case "WorkflowExecutionStarted" -> {
                    tenantId = event.tenantId();
                    workflowName = payloadStr(event, "workflowName");
                    workflowVersion = payloadInt(event, "workflowVersion");
                    status = ExecutionStatus.RUNNING;
                }
                case "StepCompleted" -> {
                    completedStepOutputs.put(stepName,
                            new StepOutput(stepName, payloadMap(event, "output"), event.occurredAt(), event.sequence()));
                    if (!stepExecutionOrder.contains(stepName)) {
                        stepExecutionOrder.add(stepName);
                    }
                    if (stepName.equals(failedStep)) {
                        failedStep = null; // a retry worked
                    }
                }
                // The execution goes on while the step is being retried.
                case "StepFailed" -> failedStep = stepName;
                case "CompensationTriggered" -> rolledBackSteps.add(stepName);
                case "WorkflowExecutionCompleted" -> status = ExecutionStatus.COMPLETED;
                case "WorkflowExecutionFailed" -> status = ExecutionStatus.FAILED;
                default -> { } // no other event changes this state
            }
        }

        return new ExecutionSnapshot(
                start.executionId(),
                tenantId,
                workflowName,
                workflowVersion,
                status,
                Collections.unmodifiableMap(completedStepOutputs),
                Collections.unmodifiableList(stepExecutionOrder),
                failedStep,
                Collections.unmodifiableSet(rolledBackSteps),
                lastSequence
        );
    }

    private String payloadStr(DomainEvent event, String key) {
        Object v = event.payload().get(key);
        return v != null ? v.toString() : null;
    }

    private int payloadInt(DomainEvent event, String key) {
        Object v = event.payload().get(key);
        if (v instanceof Number n) return n.intValue();
        return 0;
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> payloadMap(DomainEvent event, String key) {
        return event.payload().get(key) instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
    }
}

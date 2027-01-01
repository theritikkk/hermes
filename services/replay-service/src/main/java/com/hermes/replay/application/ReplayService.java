package com.hermes.replay.application;

import com.hermes.replay.api.dto.ReplayExecutionRequest;
import com.hermes.replay.api.dto.ReplayExecutionResponse;
import com.hermes.replay.application.ExecutionStateProjector.ExecutionSnapshot;
import com.hermes.replay.application.ExecutionStateProjector.ExecutionStatus;
import com.hermes.replay.application.ExecutionStateProjector.ReplayDelta;
import com.hermes.replay.domain.DomainEvent;
import com.hermes.replay.domain.ReplayJob;
import com.hermes.replay.domain.TenantId;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.*;

/**
 * Works out what a replay of an execution would do, at any point of its history.
 *
 * <p>Algorithm:
 * <ol>
 *   <li>Project the execution to its end.</li>
 *   <li>If a boundary is requested (fromStep / replayToSequence / replayToTimestamp),
 *       also project it to that boundary.</li>
 *   <li>Compute the {@link ReplayDelta}: which outputs can be taken over, and which
 *       steps have to run again.</li>
 * </ol>
 *
 * <p>This service only reads. {@code POST /executions/{executionId}/replay} on the
 * HTTP API starts a replay (services/command-api).
 */
@Service
public class ReplayService {

    private static final Logger log = LoggerFactory.getLogger(ReplayService.class);
    private static final Set<String> STEP_EVENTS = Set.of("StepCompleted", "StepFailed");

    private final ExecutionHistory history;
    private final ExecutionStateProjector projector = new ExecutionStateProjector();

    public ReplayService(ExecutionHistory history) {
        this.history = history;
    }

    public ReplayExecutionResponse replayExecution(ReplayExecutionRequest request, TenantId tenantId) {
        String executionId = request.getExecutionId();

        log.info("[Replay] Planning replay for execution={} tenant={} fromStep={} replayToSeq={} replayToTs={}",
                executionId, tenantId.value(), request.getFromStep(),
                request.getReplayToSequence(), request.getReplayToTimestamp());

        ReplayJob job = ReplayJob.forExecution(
                tenantId, executionId, request.getFromStep(),
                request.getReason(), "system");
        job.markRunning();

        // ── 1. Project to the end ─────────────────────────────────────────
        ExecutionSnapshot full = history.currentState(executionId);
        if (full.status() == ExecutionStatus.PENDING || !full.tenantId().equals(tenantId.value())) {
            throw new ExecutionNotFoundException(executionId);
        }

        // ── 2. Project to the boundary ────────────────────────────────────
        ExecutionSnapshot boundary = boundaryState(request, executionId);

        // ── 3. Compute delta ──────────────────────────────────────────────
        ReplayDelta delta = projector.computeDelta(full,
                request.isSkipCompletedSteps() ? boundary : ExecutionSnapshot.initial(executionId));

        job.markCompleted(full.lastSequence());

        Map<String, Object> cachedOutputs = new LinkedHashMap<>();
        delta.cachedOutputsToInject().forEach((step, output) -> cachedOutputs.put(step, output.output()));

        String message = String.format(
                "Replay planned: %d events, %d steps cached, %d steps to run again. Execution status at boundary: %s.",
                full.lastSequence(), delta.stepsSkipped(), delta.stepsToReplay().size(), boundary.status());

        log.info("[Replay] {} executionId={} replayJobId={}", message, executionId, job.getJobId().value());

        return ReplayExecutionResponse.builder()
                .replayJobId(job.getJobId().value())
                .executionId(executionId)
                .tenantId(tenantId.value())
                .status(job.getStatus().name())
                .eventsReplayed(full.lastSequence())
                .stepsSkipped(delta.stepsSkipped())
                .replayedStepNames(delta.stepsToReplay())
                .cachedOutputsInjected(cachedOutputs)
                .projectedToSequence(boundary.lastSequence())
                .message(message)
                .build();
    }

    private ExecutionSnapshot boundaryState(ReplayExecutionRequest request, String executionId) {
        if (request.getReplayToSequence() != null) {
            return history.stateAt(executionId, request.getReplayToSequence());
        }
        // A snapshot cannot be used for these two, because it may already be past the boundary.
        if (request.getReplayToTimestamp() != null) {
            Instant timestamp = parseTimestamp(request.getReplayToTimestamp());
            return projector.projectToTimestamp(history.allEvents(executionId), timestamp);
        }
        if (request.getFromStep() != null) {
            List<DomainEvent> events = history.allEvents(executionId);
            return projector.projectToSequence(events, sequenceBeforeStep(events, request.getFromStep()));
        }
        return ExecutionSnapshot.initial(executionId); // everything runs again
    }

    /** The sequence number just before the given step first finished or failed. */
    private int sequenceBeforeStep(List<DomainEvent> events, String step) {
        return events.stream()
                .filter(e -> STEP_EVENTS.contains(e.eventType()) && step.equals(e.payload().get("stepName")))
                .findFirst()
                .map(e -> e.sequence() - 1)
                .orElseThrow(() -> new IllegalArgumentException("This execution never ran the step " + step));
    }

    private Instant parseTimestamp(String timestamp) {
        try {
            return Instant.parse(timestamp);
        } catch (DateTimeParseException e) {
            throw new IllegalArgumentException("replayToTimestamp must look like 2026-08-06T00:00:00Z");
        }
    }
}

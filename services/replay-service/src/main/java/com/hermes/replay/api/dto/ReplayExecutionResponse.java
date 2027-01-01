package com.hermes.replay.api.dto;

import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.util.List;
import java.util.Map;

/**
 * The plan of a replay: which step outputs can be taken over from the original
 * execution, and which steps have to run again. Nothing was started.
 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ReplayExecutionResponse {

    private String replayJobId;
    private String executionId;
    private String tenantId;
    private String status;

    /** Number of events in the execution's history. */
    private int eventsReplayed;

    /** Number of steps whose outputs are taken over. */
    private int stepsSkipped;

    /** Completed or failed steps that have to run again. */
    private List<String> replayedStepNames;

    /**
     * Outputs that are taken over.
     * Key: step name. Value: the original step output payload.
     */
    private Map<String, Object> cachedOutputsInjected;

    /** Sequence number of the last event before the boundary. */
    private int projectedToSequence;

    /** Human-readable message describing the replay outcome. */
    private String message;
}

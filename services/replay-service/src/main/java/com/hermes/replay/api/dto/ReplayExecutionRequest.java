package com.hermes.replay.api.dto;

import jakarta.validation.constraints.NotBlank;
import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

/**
 * Request to plan the replay of a workflow execution.
 *
 * <p>Supports three replay modes:
 * <ol>
 *   <li><b>Full replay</b> — omit {@code fromStep}, {@code replayToSequence}, and
 *       {@code replayToTimestamp}. All steps run again.</li>
 *   <li><b>From-step replay</b> — set {@code fromStep}. All steps completed before
 *       this step are taken over; this step onwards run again.</li>
 *   <li><b>Point-in-time replay</b> — set {@code replayToSequence} or
 *       {@code replayToTimestamp}. State is projected to the given boundary;
 *       steps after the boundary run again.</li>
 * </ol>
 */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class ReplayExecutionRequest {

    @NotBlank(message = "executionId is required")
    private String executionId;

    /** Optional. Run again only from this step; take over the outputs of all prior completed steps. */
    private String fromStep;

    /** Optional. Time-travel by sequence number: project state at exactly this sequence. */
    private Integer replayToSequence;

    /** Optional. Time-travel by wall-clock time (ISO-8601). Project state at this timestamp. */
    private String replayToTimestamp;

    /** When true, completed steps before the replay boundary are skipped using cached outputs. */
    private boolean skipCompletedSteps = true;

    /** Human-readable reason for this replay. */
    private String reason;
}

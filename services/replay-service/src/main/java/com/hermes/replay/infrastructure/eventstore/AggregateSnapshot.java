package com.hermes.replay.infrastructure.eventstore;

import java.time.Instant;

/**
 * An immutable point-in-time snapshot of an aggregate's state.
 *
 * <p>The snapshot-trigger Lambda writes snapshots to the event store table under
 * the key {@code SK = SNAP#<sequence>}, next to the events they summarise. This
 * service only reads them.
 *
 * @param aggregateId    the aggregate this snapshot belongs to
 * @param atSequence     the last event that the state contains
 * @param stateJson      the aggregate state, as {@code WorkflowExecutionAggregate}
 *                       in shared/domain/src/index.ts
 * @param createdAt      when the snapshot was written
 */
public record AggregateSnapshot(
        String aggregateId,
        int atSequence,
        String stateJson,
        Instant createdAt
) {
    /**
     * Returns the event sequence from which event loading should resume
     * after applying this snapshot — i.e., the first event NOT yet reflected.
     */
    public int resumeFromSequence() {
        return atSequence + 1;
    }
}

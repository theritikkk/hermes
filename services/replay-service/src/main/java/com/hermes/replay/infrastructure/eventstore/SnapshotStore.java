package com.hermes.replay.infrastructure.eventstore;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Repository;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.QueryRequest;
import software.amazon.awssdk.services.dynamodb.model.QueryResponse;

import java.time.Instant;
import java.util.Map;
import java.util.Optional;

/**
 * Reads aggregate snapshots from the DynamoDB event store table.
 *
 * <p>A reverse Query on the {@code SNAP#} sort keys returns the latest usable
 * snapshot in a single read, however long the stream is.
 *
 * <p><b>Graceful degradation</b>: a snapshot only saves reads. If it cannot be
 * loaded, or was written with another state layout, the result is empty and the
 * caller reads the full event stream.
 */
@Repository
public class SnapshotStore {

    private static final Logger log = LoggerFactory.getLogger(SnapshotStore.class);

    /** SNAPSHOT_SCHEMA_VERSION in shared/domain/src/aggregates.ts. */
    static final int SCHEMA_VERSION = 2;

    private final DynamoDbClient dynamoDbClient;
    private final String tableName;

    public SnapshotStore(
            DynamoDbClient dynamoDbClient,
            @Value("${hermes.event-store.table-name}") String tableName) {
        this.dynamoDbClient = dynamoDbClient;
        this.tableName = tableName;
    }

    /**
     * Loads the most recent snapshot that contains no event after {@code maxSequence}.
     *
     * @param aggregateType e.g. "WorkflowExecution"
     * @param aggregateId   the aggregate identifier
     * @param maxSequence   {@link Integer#MAX_VALUE} for the latest one
     */
    public Optional<AggregateSnapshot> loadLatestSnapshot(
            String aggregateType, String aggregateId, int maxSequence) {
        try {
            QueryResponse response = dynamoDbClient.query(QueryRequest.builder()
                    .tableName(tableName)
                    .keyConditionExpression("PK = :pk AND SK BETWEEN :from AND :to")
                    .expressionAttributeValues(Map.of(
                            ":pk", AttributeValue.fromS(EventStoreKeys.partition(aggregateType, aggregateId)),
                            ":from", AttributeValue.fromS(EventStoreKeys.snapshot(0)),
                            ":to", AttributeValue.fromS(EventStoreKeys.snapshot(maxSequence))
                    ))
                    .scanIndexForward(false)   // descending — latest snapshot first
                    .limit(1)                  // we only need the most recent
                    .build());

            if (response.items().isEmpty()) {
                log.debug("[SnapshotStore] MISS aggregateType={} aggregateId={}", aggregateType, aggregateId);
                return Optional.empty();
            }

            Map<String, AttributeValue> item = response.items().get(0);
            AttributeValue schemaVersion = item.get("schemaVersion");
            if (schemaVersion == null || Integer.parseInt(schemaVersion.n()) != SCHEMA_VERSION) {
                log.info("[SnapshotStore] Ignoring a snapshot with another schema version for {}#{}",
                        aggregateType, aggregateId);
                return Optional.empty();
            }

            int atSequence = Integer.parseInt(item.get("atSequence").n());
            log.info("[SnapshotStore] HIT aggregateType={} aggregateId={} atSequence={}",
                    aggregateType, aggregateId, atSequence);
            return Optional.of(new AggregateSnapshot(
                    aggregateId, atSequence, item.get("stateJson").s(),
                    Instant.parse(item.get("createdAt").s())));

        } catch (Exception e) {
            log.warn("[SnapshotStore] Failed to load snapshot for {}#{}: {} — falling back to full stream",
                    aggregateType, aggregateId, e.getMessage());
            return Optional.empty();
        }
    }
}

package com.hermes.replay;

import com.hermes.replay.infrastructure.eventstore.DynamoDbEventStoreReader;
import com.hermes.replay.infrastructure.eventstore.SnapshotStore;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.QueryRequest;
import software.amazon.awssdk.services.dynamodb.model.QueryResponse;
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Collectors;

/** One partition of the event store table in memory, with the items that shared/event-store writes. */
public class EventStoreFixture implements DynamoDbClient {

    private static final Instant BASE = Instant.parse("2026-08-06T00:00:00Z");

    private final String executionId;
    private final String tenantId;
    private final String partition;
    private final TreeMap<String, Map<String, AttributeValue>> items = new TreeMap<>();
    private int nextSequence = 1;
    private int eventsRead = 0;

    public EventStoreFixture(String executionId, String tenantId) {
        this.executionId = executionId;
        this.tenantId = tenantId;
        this.partition = "AGG#WorkflowExecution#" + executionId;
        items.put("META", Map.of("version", AttributeValue.fromN("1")));
    }

    public DynamoDbEventStoreReader reader() {
        return new DynamoDbEventStoreReader(this, "events", new SimpleMeterRegistry());
    }

    public SnapshotStore snapshots() {
        return new SnapshotStore(this, "events");
    }

    public void event(String type, Map<String, Object> payload) {
        int sequence = nextSequence++;
        items.put("EVT#%010d#evt-%d".formatted(sequence, sequence), Map.of(
                "itemType", AttributeValue.fromS("EVENT"),
                "eventId", AttributeValue.fromS("evt-" + sequence),
                "eventType", AttributeValue.fromS(type),
                "aggregateType", AttributeValue.fromS("WorkflowExecution"),
                "aggregateId", AttributeValue.fromS(executionId),
                "tenantId", AttributeValue.fromS(tenantId),
                "correlationId", AttributeValue.fromS(executionId),
                "occurredAt", AttributeValue.fromS(timeOf(sequence).toString()),
                "sequence", AttributeValue.fromN(String.valueOf(sequence)),
                "payload", attribute(payload)));
    }

    public void snapshot(int atSequence, int schemaVersion, String stateJson) {
        items.put("SNAP#%010d".formatted(atSequence), Map.of(
                "itemType", AttributeValue.fromS("SNAPSHOT"),
                "atSequence", AttributeValue.fromN(String.valueOf(atSequence)),
                "schemaVersion", AttributeValue.fromN(String.valueOf(schemaVersion)),
                "stateJson", AttributeValue.fromS(stateJson),
                "createdAt", AttributeValue.fromS(BASE.toString())));
    }

    public Instant timeOf(int sequence) {
        return BASE.plusSeconds(sequence * 10L);
    }

    public int eventsRead() {
        return eventsRead;
    }

    // ── DynamoDbClient ────────────────────────────────────────────────────

    /** Answers one item per page, so that a caller that reads only one page is found out. */
    @Override
    public QueryResponse query(QueryRequest request) {
        Map<String, AttributeValue> values = request.expressionAttributeValues();
        if (!values.get(":pk").s().equals(partition)) return QueryResponse.builder().build();

        String from = request.hasExclusiveStartKey()
                ? request.exclusiveStartKey().get("SK").s() + "~" : values.get(":from").s();
        String to = values.get(":to").s();
        if (from.compareTo(to) > 0) return QueryResponse.builder().build();

        var range = items.subMap(from, true, to, true);
        if (!request.scanIndexForward()) range = range.descendingMap();
        if (range.isEmpty()) return QueryResponse.builder().build();

        String sk = range.firstKey();
        if (sk.startsWith("EVT#")) eventsRead++;
        return QueryResponse.builder()
                .items(List.of(range.get(sk)))
                .lastEvaluatedKey(Map.of("SK", AttributeValue.fromS(sk)))
                .build();
    }

    @Override
    public QueryIterable queryPaginator(QueryRequest request) {
        return new QueryIterable(this, request);
    }

    @Override
    public String serviceName() {
        return SERVICE_NAME;
    }

    @Override
    public void close() { }

    @SuppressWarnings("unchecked")
    private static AttributeValue attribute(Object value) {
        if (value instanceof Map<?, ?> map) {
            return AttributeValue.fromM(((Map<String, Object>) map).entrySet().stream()
                    .collect(Collectors.toMap(Map.Entry::getKey, entry -> attribute(entry.getValue()))));
        }
        if (value instanceof List<?> list) {
            return AttributeValue.fromL(list.stream().map(EventStoreFixture::attribute).toList());
        }
        return value instanceof Number ? AttributeValue.fromN(value.toString()) : AttributeValue.fromS((String) value);
    }
}

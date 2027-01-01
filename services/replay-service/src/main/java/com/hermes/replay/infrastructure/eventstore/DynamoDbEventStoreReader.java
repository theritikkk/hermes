package com.hermes.replay.infrastructure.eventstore;

import com.hermes.replay.domain.DomainEvent;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Tags;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Repository;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.QueryRequest;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Reads event streams that shared/event-store wrote.
 *
 * <p><b>Metrics</b>: {@code hermes.eventstore.events.loaded} is the number of
 * events fetched per call.
 *
 * <p><b>Pagination</b>: the paginator follows DynamoDB's continuation tokens, so
 * a stream larger than one 1 MB response is still complete.
 */
@Repository
public class DynamoDbEventStoreReader {

    private static final Logger log = LoggerFactory.getLogger(DynamoDbEventStoreReader.class);

    private final DynamoDbClient dynamoDbClient;
    private final String tableName;
    private final MeterRegistry meterRegistry;

    public DynamoDbEventStoreReader(
            DynamoDbClient dynamoDbClient,
            @Value("${hermes.event-store.table-name}") String tableName,
            MeterRegistry meterRegistry) {
        this.dynamoDbClient = dynamoDbClient;
        this.tableName = tableName;
        this.meterRegistry = meterRegistry;
    }

    /**
     * Loads the events from {@code fromSequence} to {@code toSequence}, both
     * included, in order. The first event of a stream has sequence 1.
     *
     * @param aggregateType  e.g. "WorkflowExecution"
     * @param aggregateId    the aggregate identifier
     * @param toSequence     {@link Integer#MAX_VALUE} for the rest of the stream
     */
    public List<DomainEvent> loadEvents(
            String aggregateType, String aggregateId, int fromSequence, int toSequence) {
        if (fromSequence > toSequence) return List.of();

        QueryRequest request = QueryRequest.builder()
                .tableName(tableName)
                .keyConditionExpression("PK = :pk AND SK BETWEEN :from AND :to")
                .expressionAttributeValues(Map.of(
                        ":pk", AttributeValue.fromS(EventStoreKeys.partition(aggregateType, aggregateId)),
                        ":from", AttributeValue.fromS(EventStoreKeys.beforeEvent(fromSequence)),
                        ":to", AttributeValue.fromS(EventStoreKeys.afterEvent(toSequence))
                ))
                .scanIndexForward(true)
                .consistentRead(true)
                .build();

        List<DomainEvent> events = new ArrayList<>();
        dynamoDbClient.queryPaginator(request).items().forEach(item -> events.add(toDomainEvent(item)));

        meterRegistry.summary("hermes.eventstore.events.loaded",
                Tags.of("aggregateType", aggregateType)).record(events.size());
        log.debug("[EventStoreReader] Loaded {} events for {}#{} from sequence {}",
                events.size(), aggregateType, aggregateId, fromSequence);

        return Collections.unmodifiableList(events);
    }

    // ── Private ──────────────────────────────────────────────────────────

    @SuppressWarnings("unchecked")
    private DomainEvent toDomainEvent(Map<String, AttributeValue> item) {
        return new DomainEvent(
                item.get("eventId").s(),
                item.get("eventType").s(),
                item.get("aggregateType").s(),
                item.get("aggregateId").s(),
                item.get("tenantId").s(),
                item.get("correlationId").s(),
                Instant.parse(item.get("occurredAt").s()),
                Integer.parseInt(item.get("sequence").n()),
                (Map<String, Object>) toJava(item.get("payload")));
    }

    /** The plain Java value of a DynamoDB attribute, as Jackson would read it from JSON. */
    static Object toJava(AttributeValue value) {
        return switch (value.type()) {
            case S -> value.s();
            case N -> toNumber(value.n());
            case BOOL -> value.bool();
            case NUL -> null;
            case L -> value.l().stream().map(DynamoDbEventStoreReader::toJava)
                    .collect(ArrayList::new, ArrayList::add, ArrayList::addAll); // toList() refuses null
            case M -> {
                Map<String, Object> map = new LinkedHashMap<>();
                value.m().forEach((key, entry) -> map.put(key, toJava(entry)));
                yield map;
            }
            default -> throw new IllegalArgumentException("Unexpected attribute type " + value.type());
        };
    }

    private static Number toNumber(String n) {
        BigDecimal number = new BigDecimal(n);
        try {
            return number.intValueExact();
        } catch (ArithmeticException e) {
            return number.doubleValue();
        }
    }
}

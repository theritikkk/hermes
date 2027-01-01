package com.hermes.replay.infrastructure.eventstore;

/** The key layout of the event store table (shared/event-store/src/index.ts). */
final class EventStoreKeys {

    private EventStoreKeys() { }

    /** The type is case-sensitive, for example {@code WorkflowExecution}. */
    static String partition(String aggregateType, String aggregateId) {
        return "AGG#" + aggregateType + "#" + aggregateId;
    }

    /** Sorts before the event with this number. Its key goes on with {@code #<eventId>}. */
    static String beforeEvent(int sequence) {
        return "EVT#" + String.format("%010d", sequence);
    }

    /** Sorts after the event with this number: '~' comes after '#'. */
    static String afterEvent(int sequence) {
        return beforeEvent(sequence) + "~";
    }

    static String snapshot(int sequence) {
        return "SNAP#" + String.format("%010d", sequence);
    }
}

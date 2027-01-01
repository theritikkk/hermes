package com.hermes.replay.application;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.hermes.replay.EventStoreFixture;
import com.hermes.replay.api.dto.ReplayExecutionRequest;
import com.hermes.replay.api.dto.ReplayExecutionResponse;
import com.hermes.replay.domain.TenantId;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.*;

/** Runs the service against items in the format that shared/event-store writes. */
class ReplayServiceTest {

    private static final TenantId TENANT = new TenantId("tenant-1");

    private EventStoreFixture store;
    private ReplayService service;

    @BeforeEach
    void setUp() {
        store = new EventStoreFixture("exec-1", TENANT.value());
        service = new ReplayService(new ExecutionHistory(store.reader(), store.snapshots(), new ObjectMapper()));

        store.event("WorkflowExecutionStarted", Map.of("workflowName", "document-pipeline-v1", "workflowVersion", 1));
        store.event("StepCompleted", Map.of("stepName", "validate", "output", Map.of("pageCount", 2)));
        store.event("StepCompleted", Map.of("stepName", "ocr", "output", Map.of("confidence", 99.5)));
        store.event("StepCompleted", Map.of("stepName", "classify", "output", Map.of("classification", "invoice")));
        store.event("StepCompleted", Map.of("stepName", "extract", "output", Map.of("fields", List.of())));
        store.event("WorkflowExecutionCompleted", Map.of());
    }

    private static ReplayExecutionRequest request() {
        ReplayExecutionRequest request = new ReplayExecutionRequest();
        request.setExecutionId("exec-1");
        return request;
    }

    @Test
    @DisplayName("without a boundary every step runs again")
    void fullReplay() {
        ReplayExecutionResponse response = service.replayExecution(request(), TENANT);

        assertThat(response.getStatus()).isEqualTo("COMPLETED");
        assertThat(response.getEventsReplayed()).isEqualTo(6);
        assertThat(response.getStepsSkipped()).isZero();
        assertThat(response.getReplayedStepNames()).containsExactly("validate", "ocr", "classify", "extract");
    }

    @Test
    @DisplayName("fromStep takes over the outputs of the steps before it")
    void fromStep() {
        ReplayExecutionRequest request = request();
        request.setFromStep("classify");

        ReplayExecutionResponse response = service.replayExecution(request, TENANT);

        assertThat(response.getCachedOutputsInjected())
                .containsExactly(entry("validate", Map.of("pageCount", 2)), entry("ocr", Map.of("confidence", 99.5)));
        assertThat(response.getReplayedStepNames()).containsExactly("classify", "extract");
        assertThat(response.getProjectedToSequence()).isEqualTo(3);
    }

    @Test
    @DisplayName("skipCompletedSteps=false takes over nothing")
    void withoutCache() {
        ReplayExecutionRequest request = request();
        request.setFromStep("classify");
        request.setSkipCompletedSteps(false);

        assertThat(service.replayExecution(request, TENANT).getReplayedStepNames()).hasSize(4);
    }

    @Test
    @DisplayName("a point in time, by sequence number or by timestamp")
    void pointInTime() {
        ReplayExecutionRequest bySequence = request();
        bySequence.setReplayToSequence(2);
        ReplayExecutionRequest byTimestamp = request();
        byTimestamp.setReplayToTimestamp(store.timeOf(2).plusSeconds(1).toString());

        for (ReplayExecutionRequest request : List.of(bySequence, byTimestamp)) {
            ReplayExecutionResponse response = service.replayExecution(request, TENANT);
            assertThat(response.getProjectedToSequence()).isEqualTo(2);
            assertThat(response.getCachedOutputsInjected()).containsOnlyKeys("validate");
            assertThat(response.getReplayedStepNames()).containsExactly("ocr", "classify", "extract");
        }
    }

    @Test
    @DisplayName("a snapshot gives the same answer and saves reads")
    void withSnapshot() {
        ReplayExecutionRequest request = request();
        request.setReplayToSequence(4);
        ReplayExecutionResponse expected = service.replayExecution(request, TENANT);
        int readsWithout = store.eventsRead();

        store.snapshot(3, 2, """
                {"executionId":"exec-1","tenantId":"tenant-1","workflowName":"document-pipeline-v1",
                 "workflowVersion":1,"assetId":"a","s3Key":"k","status":"RUNNING","steps":{
                   "validate":{"stepName":"validate","status":"completed","output":{"pageCount":2},
                               "completedAt":"2026-08-06T00:00:20Z","sequence":2},
                   "ocr":{"stepName":"ocr","status":"completed","output":{"confidence":99.5},
                          "completedAt":"2026-08-06T00:00:30Z","sequence":3}},
                 "completedStepOrder":["validate","ocr"],
                 "compensation":{"triggered":[],"completed":[]},"version":3}""");
        ReplayExecutionResponse actual = service.replayExecution(request, TENANT);

        assertThat(actual).usingRecursiveComparison().ignoringFields("replayJobId").isEqualTo(expected);
        // 6 + 4 events without the snapshot, 3 + 1 with it.
        assertThat(readsWithout).isEqualTo(10);
        assertThat(store.eventsRead() - readsWithout).isEqualTo(4);
    }

    @Test
    @DisplayName("a snapshot after the boundary, or with another layout, is not used")
    void unusableSnapshots() {
        ReplayExecutionRequest request = request();
        request.setReplayToSequence(2);
        store.snapshot(3, 2, "not read, because it is past the boundary");
        store.snapshot(1, 1, "not read, because it has an old schema version");
        store.snapshot(6, 1, "not read either");

        assertThat(service.replayExecution(request, TENANT).getCachedOutputsInjected()).containsOnlyKeys("validate");
    }

    @Test
    @DisplayName("an execution of another tenant looks like one that does not exist")
    void tenantIsolation() {
        assertThatThrownBy(() -> service.replayExecution(request(), new TenantId("tenant-2")))
                .isInstanceOf(ExecutionNotFoundException.class);

        ReplayExecutionRequest unknown = request();
        unknown.setExecutionId("exec-2");
        assertThatThrownBy(() -> service.replayExecution(unknown, TENANT))
                .isInstanceOf(ExecutionNotFoundException.class);
    }

    @Test
    @DisplayName("a wrong step name or timestamp is refused")
    void badRequests() {
        ReplayExecutionRequest wrongStep = request();
        wrongStep.setFromStep("shred");
        ReplayExecutionRequest wrongTime = request();
        wrongTime.setReplayToTimestamp("yesterday");

        for (ReplayExecutionRequest request : List.of(wrongStep, wrongTime)) {
            assertThatThrownBy(() -> service.replayExecution(request, TENANT))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }
}

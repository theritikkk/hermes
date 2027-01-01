package com.hermes.replay.api;

import com.hermes.replay.EventStoreFixture;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.http.MediaType;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;

import java.util.Map;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** Starts the whole application. Only DynamoDB and the token check are replaced. */
@SpringBootTest(properties = "COGNITO_ISSUER_URI=https://cognito.invalid/pool")
@AutoConfigureMockMvc
class ReplayApiTest {

    @TestConfiguration
    static class Fakes {
        @Bean
        @Primary
        DynamoDbClient eventStore() {
            EventStoreFixture store = new EventStoreFixture("exec-1", "tenant-1");
            store.event("WorkflowExecutionStarted", Map.of("workflowName", "document-pipeline-v1", "workflowVersion", 1));
            store.event("StepCompleted", Map.of("stepName", "validate", "output", Map.of("pageCount", 2)));
            store.event("StepCompleted", Map.of("stepName", "ocr", "output", Map.of()));
            return store;
        }

        /** The token is the tenant's name. */
        @Bean
        JwtDecoder jwtDecoder() {
            return token -> Jwt.withTokenValue(token).header("alg", "none")
                    .subject("user").claim("custom:tenantId", token).build();
        }
    }

    @Autowired
    private MockMvc mvc;

    private ResultActions replay(String tenant, String body) throws Exception {
        return mvc.perform(post("/api/v1/replay/executions/exec-1")
                .header("Authorization", "Bearer " + tenant)
                .contentType(MediaType.APPLICATION_JSON).content(body));
    }

    @Test
    @DisplayName("plans a replay for the tenant of the token")
    void plansReplay() throws Exception {
        replay("tenant-1", "{\"fromStep\":\"ocr\"}")
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.cachedOutputsInjected.validate.pageCount").value(2))
                .andExpect(jsonPath("$.replayedStepNames[0]").value("ocr"));
    }

    @Test
    @DisplayName("401 without a token, 404 for another tenant, 400 for an unknown step")
    void refusals() throws Exception {
        mvc.perform(post("/api/v1/replay/executions/exec-1")).andExpect(status().isUnauthorized());
        replay("tenant-2", "{}").andExpect(status().isNotFound());
        replay("tenant-1", "{\"fromStep\":\"shred\"}").andExpect(status().isBadRequest());
    }
}

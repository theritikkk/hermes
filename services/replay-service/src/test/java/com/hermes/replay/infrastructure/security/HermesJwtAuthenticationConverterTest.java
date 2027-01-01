package com.hermes.replay.infrastructure.security;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.oauth2.jwt.Jwt;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;

class HermesJwtAuthenticationConverterTest {

    private final HermesJwtAuthenticationConverter converter = new HermesJwtAuthenticationConverter();

    @AfterEach
    void clear() {
        TenantContext.clear();
    }

    private List<String> roles(String claim, Object value) {
        Jwt jwt = Jwt.withTokenValue("token").header("alg", "none")
                .subject("user").claim("custom:tenantId", "tenant-1").claim(claim, value).build();
        return converter.convert(jwt).getAuthorities().stream().map(GrantedAuthority::getAuthority).toList();
    }

    @Test
    void rolesComeFromGroups() {
        assertEquals(List.of("ROLE_ADMIN", "ROLE_USER"), roles("cognito:groups", List.of("Admin", "User")));
        assertEquals("tenant-1", TenantContext.getTenantId().value());
    }

    @Test
    void anAttributeOfTheUserGivesNoRole() {
        assertEquals(List.of(), roles("custom:role", "Admin"));
    }
}

package com.hermes.replay.infrastructure.security;

import com.hermes.replay.domain.TenantId;
import org.springframework.core.convert.converter.Converter;
import org.springframework.security.authentication.AbstractAuthenticationToken;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.stereotype.Component;

import java.util.List;

/**
 * Reads the tenant and the roles from the token. Roles come only from groups, which
 * an administrator assigns. A user may be able to change an attribute such as
 * custom:role.
 */
@Component
public class HermesJwtAuthenticationConverter implements Converter<Jwt, AbstractAuthenticationToken> {

    @Override
    public AbstractAuthenticationToken convert(Jwt jwt) {
        String tenantIdValue = jwt.getClaimAsString("custom:tenantId");
        if (tenantIdValue != null) {
            TenantContext.set(new TenantId(tenantIdValue), jwt.getSubject());
        }

        List<String> groups = jwt.getClaimAsStringList("cognito:groups");
        List<GrantedAuthority> authorities = groups == null ? List.of() : groups.stream()
                .<GrantedAuthority>map(group -> new SimpleGrantedAuthority("ROLE_" + group.toUpperCase()))
                .toList();

        return new JwtAuthenticationToken(jwt, authorities);
    }
}

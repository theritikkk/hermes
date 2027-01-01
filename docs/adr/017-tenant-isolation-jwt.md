# ADR-017: Tenant Isolation via JWT Claims

## Status

Accepted

## Context

Relying on a `tenantId` provided directly in the request body is a significant security risk. It would allow any authenticated caller to spoof their tenant identifier and potentially write into or access another tenant's aggregate.

## Decision

The tenant comes exclusively from the `custom:tenantId` claim of the Cognito ID token.

1. **API Gateway** checks signature, issuer, audience and expiry of the token on every route.
2. **The handlers** take the tenant from the verified claims (`extractAuthContext`) and compare it with any tenant named in the request (`enforceTenantIsolation`). A request without verified claims is refused, also when it does not come through API Gateway.
3. **The data** is keyed by tenant: read models use `TENANT#{tenantId}` as the partition key, uploads live under `uploads/{tenantId}/`, and a command for an execution of another tenant is answered with 404.
4. The attribute is set when an administrator creates the account. Users cannot change it.

Only the `Admin` group may name another tenant.

## Consequences

**Positive**
- A client cannot choose its tenant, and a forgotten check in one place is caught by the keys.

**Negative**
- Local tests need claims. `npm run local` signs in against a local Cognito stand-in for that.
- The Lambda roles are shared by all tenants. A `dynamodb:LeadingKeys` condition per tenant would add a check outside the application, but needs separate credentials for every request. Not done.

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Request body `tenantId` | Highly insecure; relies on client honesty and requires manual validation at every endpoint. |

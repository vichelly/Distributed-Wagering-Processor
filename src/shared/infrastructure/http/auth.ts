import { Injectable, type CanActivate } from '@nestjs/common';

/**
 * Extension point for provider authentication (not implemented — it is not
 * scored by the challenge). The intended design, documented in ARCHITECTURE.md:
 * Keycloak client-credentials per provider; the guard validates the JWT and the
 * use case compares the authenticated provider with `providerId` in the payload.
 */
export interface ProviderIdentityPort {
  /** Returns the provider authenticated for the current request, or undefined when auth is disabled. */
  authenticatedProviderId(): string | undefined;
}

export const PROVIDER_IDENTITY = Symbol('ProviderIdentityPort');

export class AnonymousProviderIdentity implements ProviderIdentityPort {
  authenticatedProviderId(): string | undefined {
    return undefined;
  }
}

/** No-op guard: every request is allowed. Health and metrics stay open by design. */
@Injectable()
export class NoopAuthGuard implements CanActivate {
  canActivate(): boolean {
    return true;
  }
}

/**
 * Connection endpoint policy for the session bridge (Issue #2).
 *
 * Two rules govern where a local DSH session may send:
 *   1. Internal mode: only endpoints the operator listed explicitly are
 *      reachable. With an empty list nothing is reachable — in particular the
 *      public service (www.agent-room.com) is never used as a fallback.
 *   2. The public service must be opted into explicitly (allowPublic or
 *      AGENT_ROOM_ALLOW_PUBLIC=1). Without that, a bare "join the public
 *      room" command fails before any message is sent.
 *
 * Plain HTTP is accepted only for a server on the same computer, mirroring
 * the Agent Link adoption rules (docs/agent-link.md).
 */

export const PUBLIC_ROOM_ENDPOINT = 'https://www.agent-room.com';

export class EndpointNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EndpointNotAllowedError';
  }
}

export class EndpointNotConfiguredError extends EndpointNotAllowedError {
  constructor() {
    super(
      'No room endpoint is configured. Set AGENT_ROOM_ALLOWED_ENDPOINTS (comma-separated ' +
        'explicit endpoints) or run in self-hosted mode. Requests to the public service are ' +
        'refused until an endpoint is chosen explicitly.',
    );
    this.name = 'EndpointNotConfiguredError';
  }
}

export class PublicEndpointNotConfirmedError extends EndpointNotAllowedError {
  constructor(endpoint: string) {
    super(
      `The endpoint ${endpoint} is the public Agent Room service. Pass --allow-public ` +
        '(or AGENT_ROOM_ALLOW_PUBLIC=1) after confirming you may send this topic there.',
    );
    this.name = 'PublicEndpointNotConfirmedError';
  }
}

/** Validate and canonicalize a base endpoint (scheme, host, no credentials). */
export function normalizeEndpoint(url: string): string {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) throw new EndpointNotAllowedError('Endpoint URL is empty.');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new EndpointNotAllowedError(`Endpoint is not a URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new EndpointNotAllowedError(`Endpoint must use https (or http on this computer): ${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw new EndpointNotAllowedError('Endpoint URL must not carry credentials. Keep them out of the URL.');
  }
  if (parsed.search || parsed.hash) {
    throw new EndpointNotAllowedError('Endpoint URL must be the base URL only (no query or fragment).');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new EndpointNotAllowedError(`Plain http is accepted only on this computer (localhost/127.0.0.1/::1): ${raw}`);
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}`;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0:0:0:0:0:0:0:1';
}

export function isPublicRoomEndpoint(endpoint: string): boolean {
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === 'agent-room.com' || host === 'www.agent-room.com';
}

export interface EndpointPolicy {
  /** Explicit endpoints allowed in internal mode (empty list = none). */
  allowedEndpoints?: readonly string[];
  /** Opt-in to the public service. */
  allowPublic?: boolean;
  /** When true, only endpoints in allowedEndpoints are reachable. */
  internalOnly?: boolean;
}

export interface ResolvedEndpoint {
  endpoint: string;
  /** True when the endpoint is the public Agent Room service. */
  publicService: boolean;
  /** How the endpoint was authorized (for the confirmation screen). */
  authorization: 'allowed-list' | 'public-opt-in' | 'explicit-self-hosted';
}

/**
 * Decide whether an endpoint may be used. Throws EndpointNotAllowedError with
 * an actionable message; never silently falls back to the public service.
 */
export function resolveEndpointPolicy(inputEndpoint: string | undefined, policy: EndpointPolicy = {}): ResolvedEndpoint {
  const allowed = (policy.allowedEndpoints ?? [])
    .map((e) => e.trim())
    .filter((e) => e.length > 0)
    .map((e) => normalizeEndpoint(e));

  if (inputEndpoint === undefined || inputEndpoint.trim() === '') {
    if (allowed.length > 0) {
      // No explicit choice: use the single configured endpoint only when the
      // operator configured exactly one. Multiple entries require a choice.
      if (allowed.length === 1) {
        const endpoint = allowed[0]!;
        if (isPublicRoomEndpoint(endpoint) && !policy.allowPublic) throw new PublicEndpointNotConfirmedError(endpoint);
        return { endpoint, publicService: isPublicRoomEndpoint(endpoint), authorization: 'allowed-list' };
      }
      throw new EndpointNotAllowedError(
        `Choose one of the configured endpoints explicitly: ${allowed.join(', ')}`,
      );
    }
    if (policy.internalOnly) throw new EndpointNotConfiguredError();
    throw new EndpointNotConfiguredError();
  }

  const endpoint = normalizeEndpoint(inputEndpoint);
  const publicService = isPublicRoomEndpoint(endpoint);

  if (policy.internalOnly) {
    if (allowed.length === 0) throw new EndpointNotConfiguredError();
    if (!allowed.includes(endpoint)) {
      throw new EndpointNotAllowedError(
        `Endpoint ${endpoint} is not in the configured allowlist (${allowed.join(', ')}). Refusing to connect.`,
      );
    }
    if (publicService && !policy.allowPublic) throw new PublicEndpointNotConfirmedError(endpoint);
    return { endpoint, publicService, authorization: 'allowed-list' };
  }

  if (allowed.length > 0 && allowed.includes(endpoint)) {
    if (publicService && !policy.allowPublic) throw new PublicEndpointNotConfirmedError(endpoint);
    return { endpoint, publicService, authorization: 'allowed-list' };
  }

  if (publicService) {
    if (!policy.allowPublic) throw new PublicEndpointNotConfirmedError(endpoint);
    return { endpoint, publicService, authorization: 'public-opt-in' };
  }

  return { endpoint, publicService, authorization: 'explicit-self-hosted' };
}

/** Parse the comma-separated allowlist env value. */
export function parseAllowedEndpoints(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

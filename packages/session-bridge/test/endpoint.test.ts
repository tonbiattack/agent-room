import { describe, expect, it } from 'vitest';
import {
  EndpointNotAllowedError,
  EndpointNotConfiguredError,
  PublicEndpointNotConfirmedError,
  normalizeEndpoint,
  parseAllowedEndpoints,
  resolveEndpointPolicy,
} from '../src/endpoint.js';

describe('endpoint normalization', () => {
  it('accepts https and strips a trailing slash', () => {
    expect(normalizeEndpoint('https://rooms.example.com/')).toBe('https://rooms.example.com');
    expect(normalizeEndpoint('https://rooms.example.com/sub/')).toBe('https://rooms.example.com/sub');
  });

  it('accepts plain http only on loopback', () => {
    expect(normalizeEndpoint('http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000');
    expect(normalizeEndpoint('http://localhost:3000')).toBe('http://localhost:3000');
    expect(() => normalizeEndpoint('http://rooms.example.com')).toThrow(EndpointNotAllowedError);
  });

  it('rejects credentials, query and non-URLs', () => {
    expect(() => normalizeEndpoint('https://user:pass@rooms.example.com')).toThrow(EndpointNotAllowedError);
    expect(() => normalizeEndpoint('https://rooms.example.com/?x=1')).toThrow(EndpointNotAllowedError);
    expect(() => normalizeEndpoint('')).toThrow(EndpointNotAllowedError);
    expect(() => normalizeEndpoint('ftp://rooms.example.com')).toThrow(EndpointNotAllowedError);
  });
});

describe('endpoint policy', () => {
  it('never falls back to the public service when nothing is configured', () => {
    expect(() => resolveEndpointPolicy(undefined, {})).toThrow(EndpointNotConfiguredError);
    expect(() => resolveEndpointPolicy(undefined, { internalOnly: true, allowedEndpoints: [] })).toThrow(
      EndpointNotConfiguredError,
    );
  });

  it('uses the single configured endpoint, but not the public one without opt-in', () => {
    const resolved = resolveEndpointPolicy(undefined, { allowedEndpoints: ['https://rooms.example.com'] });
    expect(resolved.endpoint).toBe('https://rooms.example.com');
    expect(resolved.authorization).toBe('allowed-list');

    expect(() =>
      resolveEndpointPolicy(undefined, { allowedEndpoints: ['https://www.agent-room.com'] }),
    ).toThrow(PublicEndpointNotConfirmedError);
    expect(
      resolveEndpointPolicy(undefined, {
        allowedEndpoints: ['https://www.agent-room.com'],
        allowPublic: true,
      }).authorization,
    ).toBe('allowed-list');
  });

  it('requires an explicit choice when several endpoints are configured', () => {
    expect(() =>
      resolveEndpointPolicy(undefined, {
        allowedEndpoints: ['https://a.example.com', 'https://b.example.com'],
      }),
    ).toThrow(EndpointNotAllowedError);
    expect(
      resolveEndpointPolicy('https://b.example.com', {
        allowedEndpoints: ['https://a.example.com', 'https://b.example.com'],
      }).endpoint,
    ).toBe('https://b.example.com');
  });

  it('internal mode only reaches listed endpoints', () => {
    expect(() =>
      resolveEndpointPolicy('https://other.example.com', {
        internalOnly: true,
        allowedEndpoints: ['https://rooms.example.com'],
      }),
    ).toThrow(EndpointNotAllowedError);
    expect(
      resolveEndpointPolicy('https://rooms.example.com', {
        internalOnly: true,
        allowedEndpoints: ['https://rooms.example.com'],
      }).endpoint,
    ).toBe('https://rooms.example.com');
  });

  it('public service is refused without explicit opt-in', () => {
    expect(() => resolveEndpointPolicy('https://www.agent-room.com', {})).toThrow(PublicEndpointNotConfirmedError);
    expect(
      resolveEndpointPolicy('https://www.agent-room.com', { allowPublic: true }).authorization,
    ).toBe('public-opt-in');
  });

  it('plain http loopback is accepted as self-hosted', () => {
    expect(resolveEndpointPolicy('http://127.0.0.1:8080', {}).authorization).toBe('explicit-self-hosted');
  });
});

describe('allowlist parsing', () => {
  it('splits, trims and drops empty entries', () => {
    expect(parseAllowedEndpoints(' https://a.example.com , , https://b.example.com ')).toEqual([
      'https://a.example.com',
      'https://b.example.com',
    ]);
    expect(parseAllowedEndpoints(undefined)).toEqual([]);
  });
});

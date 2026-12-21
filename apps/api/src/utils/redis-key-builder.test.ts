import { describe, it, expect } from 'vitest';
import {
  buildRedisKey,
  buildClinicKey,
  buildRoleKey,
  buildRateLimitKey,
  encodeKeySegment,
  validateKeySegment,
  MAX_KEY_SEGMENT_LENGTH,
} from './redis-key-builder';

describe('encodeKeySegment', () => {
  it('returns the segment unchanged for simple alphanumeric identifiers', () => {
    expect(encodeKeySegment('clinic123')).toBe('clinic123');
    expect(encodeKeySegment('role_admin')).toBe('role_admin');
    expect(encodeKeySegment('abc-DEF_123')).toBe('abc-DEF_123');
  });

  it('encodes delimiter characters so they cannot be injected', () => {
    const encoded = encodeKeySegment('clinic:evil');
    expect(encoded).not.toContain(':');
    expect(encoded).toBe('clinic%3Aevil');
  });

  it('encodes multiple delimiter and wildcard characters', () => {
    const encoded = encodeKeySegment('a:b*c?d[e]');
    expect(encoded).not.toContain(':');
    expect(encoded).not.toContain('*');
    expect(encoded).not.toContain('?');
    expect(encoded).not.toContain('[');
    expect(encoded).not.toContain(']');
    expect(encoded).toBe('a%3Ab%2Ac%3Fd%5Be%5D');
  });

  it('encodes whitespace and control characters', () => {
    expect(encodeKeySegment('a b')).toBe('a%20b');
    expect(encodeKeySegment('a\nb')).toBe('a%0Ab');
    expect(encodeKeySegment('a\tb')).toBe('a%09b');
  });

  it('encodes percent signs to avoid double-decoding ambiguity', () => {
    expect(encodeKeySegment('100%')).toBe('100%25');
    expect(encodeKeySegment('a%3Ab')).toBe('a%253Ab');
  });

  it('is deterministic for the same input', () => {
    const input = 'clinic:role*?[x]';
    expect(encodeKeySegment(input)).toBe(encodeKeySegment(input));
  });

  it('produces distinct encodings for inputs that would otherwise collide', () => {
    // Without encoding, "a:b" + "c" and "a" + "b:c" would both produce "a:b:c".
    const first = `${encodeKeySegment('a:b')}:${encodeKeySegment('c')}`;
    const second = `${encodeKeySegment('a')}:${encodeKeySegment('b:c')}`;
    expect(first).not.toBe(second);
  });

  it('handles unicode characters safely', () => {
    const encoded = encodeKeySegment('clínica');
    expect(encoded).not.toContain(':');
    expect(encoded).toBe(encodeURIComponent('clínica'));
  });

  it('throws on empty input', () => {
    expect(() => encodeKeySegment('')).toThrow();
  });

  it('throws on whitespace-only input', () => {
    expect(() => encodeKeySegment('   ')).toThrow();
  });

  it('throws on oversized input', () => {
    const oversized = 'a'.repeat(MAX_KEY_SEGMENT_LENGTH + 1);
    expect(() => encodeKeySegment(oversized)).toThrow();
  });

  it('accepts input at exactly the maximum length', () => {
    const max = 'a'.repeat(MAX_KEY_SEGMENT_LENGTH);
    expect(encodeKeySegment(max)).toBe(max);
  });

  it('throws on non-string input', () => {
    // @ts-expect-error testing runtime validation
    expect(() => encodeKeySegment(undefined)).toThrow();
    // @ts-expect-error testing runtime validation
    expect(() => encodeKeySegment(null)).toThrow();
    // @ts-expect-error testing runtime validation
    expect(() => encodeKeySegment(123)).toThrow();
  });
});

describe('validateKeySegment', () => {
  it('accepts valid identifiers', () => {
    expect(validateKeySegment('clinic-123')).toBe(true);
    expect(validateKeySegment('role_admin')).toBe(true);
    expect(validateKeySegment('a')).toBe(true);
  });

  it('rejects empty and whitespace-only identifiers', () => {
    expect(validateKeySegment('')).toBe(false);
    expect(validateKeySegment('   ')).toBe(false);
  });

  it('rejects oversized identifiers', () => {
    expect(validateKeySegment('a'.repeat(MAX_KEY_SEGMENT_LENGTH + 1))).toBe(false);
  });

  it('rejects identifiers containing delimiter or wildcard characters', () => {
    expect(validateKeySegment('clinic:evil')).toBe(false);
    expect(validateKeySegment('clinic*')).toBe(false);
    expect(validateKeySegment('clinic?')).toBe(false);
    expect(validateKeySegment('clinic[0]')).toBe(false);
  });

  it('rejects identifiers with control characters', () => {
    expect(validateKeySegment('clinic\n')).toBe(false);
    expect(validateKeySegment('clinic\t')).toBe(false);
  });

  it('rejects non-string input', () => {
    // @ts-expect-error testing runtime validation
    expect(validateKeySegment(undefined)).toBe(false);
    // @ts-expect-error testing runtime validation
    expect(validateKeySegment(null)).toBe(false);
  });
});

describe('buildRedisKey', () => {
  it('builds a namespaced key from segments', () => {
    expect(buildRedisKey(['clinic', 'clinic123', 'role', 'admin'])).toBe(
      'clinic:clinic123:role:admin',
    );
  });

  it('encodes each segment independently', () => {
    expect(buildRedisKey(['clinic', 'clinic:123', 'role', 'admin'])).toBe(
      'clinic:clinic%3A123:role:admin',
    );
  });

  it('throws when no segments are provided', () => {
    expect(() => buildRedisKey([])).toThrow();
  });

  it('throws when any segment is invalid', () => {
    expect(() => buildRedisKey(['clinic', ''])).toThrow();
    expect(() => buildRedisKey(['clinic', 'a'.repeat(MAX_KEY_SEGMENT_LENGTH + 1)])).toThrow();
  });

  it('is deterministic', () => {
    const segments = ['clinic', 'clinic123', 'role', 'admin'];
    expect(buildRedisKey(segments)).toBe(buildRedisKey(segments));
  });
});

describe('buildClinicKey', () => {
  it('builds a clinic-scoped key', () => {
    expect(buildClinicKey('clinic123', 'settings')).toBe('clinic:clinic123:settings');
  });

  it('encodes delimiter injection attempts in clinic identifiers', () => {
    const key = buildClinicKey('clinic:123', 'settings');
    expect(key).toBe('clinic:clinic%3A123:settings');
    expect(key.split(':')).toHaveLength(3);
  });

  it('encodes wildcard characters in clinic identifiers', () => {
    const key = buildClinicKey('clinic*', 'settings');
    expect(key).not.toContain('*');
    expect(key).toBe('clinic:clinic%2A:settings');
  });

  it('throws on empty clinic identifier', () => {
    expect(() => buildClinicKey('', 'settings')).toThrow();
  });

  it('throws on oversized clinic identifier', () => {
    expect(() => buildClinicKey('a'.repeat(MAX_KEY_SEGMENT_LENGTH + 1), 'settings')).toThrow();
  });

  it('throws on malformed characters in clinic identifier', () => {
    expect(() => buildClinicKey('clinic\n123', 'settings')).toThrow();
  });

  it('throws on empty suffix', () => {
    expect(() => buildClinicKey('clinic123', '')).toThrow();
  });

  it('preserves tenant isolation between clinics', () => {
    const keyA = buildClinicKey('clinicA', 'settings');
    const keyB = buildClinicKey('clinicB', 'settings');
    expect(keyA).not.toBe(keyB);
    expect(keyA.startsWith('clinic:clinicA:')).toBe(true);
    expect(keyB.startsWith('clinic:clinicB:')).toBe(true);
  });

  it('prevents cross-tenant collisions via delimiter injection', () => {
    // Attempt to make clinic "a" with suffix "b:settings" collide with clinic "a:b" suffix "settings".
    const injected = buildClinicKey('a', 'b:settings');
    const legitimate = buildClinicKey('a:b', 'settings');
    expect(injected).not.toBe(legitimate);
  });
});

describe('buildRoleKey', () => {
  it('builds a role-scoped key', () => {
    expect(buildRoleKey('clinic123', 'admin')).toBe('role:clinic123:admin');
  });

  it('encodes delimiter injection attempts in role identifiers', () => {
    const key = buildRoleKey('clinic123', 'admin:super');
    expect(key).toBe('role:clinic123:admin%3Asuper');
    expect(key.split(':')).toHaveLength(3);
  });

  it('encodes wildcard characters in role identifiers', () => {
    const key = buildRoleKey('clinic123', 'admin*');
    expect(key).not.toContain('*');
    expect(key).toBe('role:clinic123:admin%2A');
  });

  it('throws on empty role identifier', () => {
    expect(() => buildRoleKey('clinic123', '')).toThrow();
  });

  it('throws on oversized role identifier', () => {
    expect(() => buildRoleKey('clinic123', 'a'.repeat(MAX_KEY_SEGMENT_LENGTH + 1))).toThrow();
  });

  it('throws on malformed characters in role identifier', () => {
    expect(() => buildRoleKey('clinic123', 'admin\n')).toThrow();
  });

  it('throws on empty clinic identifier', () => {
    expect(() => buildRoleKey('', 'admin')).toThrow();
  });

  it('preserves tenant isolation between clinics for the same role', () => {
    const keyA = buildRoleKey('clinicA', 'admin');
    const keyB = buildRoleKey('clinicB', 'admin');
    expect(keyA).not.toBe(keyB);
  });

  it('prevents cross-tenant collisions via delimiter injection', () => {
    const injected = buildRoleKey('clinicA', 'admin:clinicB');
    const legitimate = buildRoleKey('clinicA:admin', 'clinicB');
    expect(injected).not.toBe(legitimate);
  });
});

describe('buildRateLimitKey', () => {
  it('builds a rate-limit key with clinic and role identifiers', () => {
    expect(buildRateLimitKey('clinic123', 'admin', 'login')).toBe(
      'ratelimit:clinic:clinic123:role:admin:login',
    );
  });

  it('encodes delimiter injection attempts in all segments', () => {
    const key = buildRateLimitKey('clinic:123', 'admin:super', 'login:attempt');
    expect(key).toBe(
      'ratelimit:clinic:clinic%3A123:role:admin%3Asuper:login%3Aattempt',
    );
    expect(key.split(':')).toHaveLength(6);
  });

  it('encodes wildcard characters so SCAN/KEYS patterns cannot match broadly', () => {
    const key = buildRateLimitKey('clinic*', 'admin?', 'login');
    expect(key).not.toContain('*');
    expect(key).not.toContain('?');
  });

  it('throws on empty clinic identifier', () => {
    expect(() => buildRateLimitKey('', 'admin', 'login')).toThrow();
  });

  it('throws on empty role identifier', () => {
    expect(() => buildRateLimitKey('clinic123', '', 'login')).toThrow();
  });

  it('throws on empty action identifier', () => {
    expect(() => buildRateLimitKey('clinic123', 'admin', '')).toThrow();
  });

  it('throws on oversized identifiers', () => {
    const oversized = 'a'.repeat(MAX_KEY_SEGMENT_LENGTH + 1);
    expect(() => buildRateLimitKey(oversized, 'admin', 'login')).toThrow();
    expect(() => buildRateLimitKey('clinic123', oversized, 'login')).toThrow();
    expect(() => buildRateLimitKey('clinic123', 'admin', oversized)).toThrow();
  });

  it('throws on malformed characters', () => {
    expect(() => buildRateLimitKey('clinic\n123', 'admin', 'login')).toThrow();
    expect(() => buildRateLimitKey('clinic123', 'admin\t', 'login')).toThrow();
  });

  it('is deterministic', () => {
    expect(buildRateLimitKey('clinic123', 'admin', 'login')).toBe(
      buildRateLimitKey('clinic123', 'admin', 'login'),
    );
  });

  it('preserves tenant isolation across clinics', () => {
    const keyA = buildRateLimitKey('clinicA', 'admin', 'login');
    const keyB = buildRateLimitKey('clinicB', 'admin', 'login');
    expect(keyA).not.toBe(keyB);
  });

  it('preserves role isolation within a clinic', () => {
    const adminKey = buildRateLimitKey('clinic123', 'admin', 'login');
    const userKey = buildRateLimitKey('clinic123', 'user', 'login');
    expect(adminKey).not.toBe(userKey);
  });

  it('prevents cross-tenant collisions via delimiter injection', () => {
    const injected = buildRateLimitKey('clinicA', 'admin:clinicB', 'login');
    const legitimate = buildRateLimitKey('clinicA:admin', 'clinicB', 'login');
    expect(injected).not.toBe(legitimate);
  });

  it('produces collision-resistant keys for concurrent generation', async () => {
    const inputs: Array<[string, string, string]> = [
      ['clinicA', 'admin', 'login'],
      ['clinicB', 'admin', 'login'],
      ['clinicA', 'user', 'login'],
      ['clinicA', 'admin', 'register'],
      ['clinicA:admin', 'login', 'x'],
      ['clinicA', 'admin:login', 'x'],
    ];

    const results = await Promise.all(
      inputs.map(async ([clinic, role, action]) => buildRateLimitKey(clinic, role, action)),
    );

    expect(new Set(results).size).toBe(inputs.length);
    expect(results).toEqual(
      inputs.map(([clinic, role, action]) => buildRateLimitKey(clinic, role, action)),
    );
  });

  it('consistently namespaces all generated keys', () => {
    const keys = [
      buildRateLimitKey('clinicA', 'admin', 'login'),
      buildRateLimitKey('clinicB', 'user', 'register'),
      buildRateLimitKey('clinicC', 'viewer', 'refresh'),
    ];
    for (const key of keys) {
      expect(key.startsWith('ratelimit:')).toBe(true);
    }
  });
});
// R2 wrapper unit tests. Pure logic only — uses MemoryObjectStorage to
// avoid the AWS SDK in unit-test land. The path scheme tests are the
// load-bearing part since SAR/delete-on-request relies on the prefix
// pattern to enumerate everything for a tenant.

import { describe, expect, it } from 'vitest';
import { tenantId as toTenantId } from '../../src/domain/types.js';
import { MemoryObjectStorage, recordingKey } from '../../src/storage/r2.js';

describe('recordingKey', () => {
  it('formats as recordings/<tenant_id>/<call_id>.<ext>', () => {
    expect(recordingKey(toTenantId('abc-123'), 'call-9', 'mp3')).toBe(
      'recordings/abc-123/call-9.mp3',
    );
  });

  it('different extensions produce different keys', () => {
    expect(recordingKey(toTenantId('t'), 'c', 'mp3')).toBe('recordings/t/c.mp3');
    expect(recordingKey(toTenantId('t'), 'c', 'wav')).toBe('recordings/t/c.wav');
  });
});

describe('MemoryObjectStorage', () => {
  const tenant = toTenantId('11111111-1111-1111-1111-111111111111');

  it('roundtrips a recording: put then get returns the same bytes', async () => {
    const storage = new MemoryObjectStorage();
    const body = new Uint8Array([1, 2, 3, 4, 5]);
    const stored = await storage.putRecording({
      tenantId: tenant,
      callId: 'call-x',
      extension: 'mp3',
      body,
      contentType: 'audio/mpeg',
    });
    expect(stored.key).toBe('recordings/11111111-1111-1111-1111-111111111111/call-x.mp3');

    const fetched = await storage.getRecording({
      tenantId: tenant,
      callId: 'call-x',
      extension: 'mp3',
    });
    expect(Array.from(fetched)).toEqual([1, 2, 3, 4, 5]);
  });

  it('returns a signed URL for an existing object', async () => {
    const storage = new MemoryObjectStorage();
    await storage.putRecording({
      tenantId: tenant,
      callId: 'c',
      extension: 'mp3',
      body: new Uint8Array(),
      contentType: 'audio/mpeg',
    });
    const url = await storage.getRecordingSignedUrl({
      tenantId: tenant,
      callId: 'c',
      extension: 'mp3',
    });
    expect(url).toMatch(/^memory:\/\/memory\/recordings\/.*\/c\.mp3\?ttl=\d+$/);
  });

  it('throws for a non-existent object', async () => {
    const storage = new MemoryObjectStorage();
    await expect(
      storage.getRecording({ tenantId: tenant, callId: 'missing', extension: 'mp3' }),
    ).rejects.toThrow(/no object/);
  });

  it('different tenants do not see each other (via different keys)', async () => {
    const storage = new MemoryObjectStorage();
    const tenantA = toTenantId('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    const tenantB = toTenantId('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    await storage.putRecording({
      tenantId: tenantA,
      callId: 'shared-id',
      extension: 'mp3',
      body: new Uint8Array([0xa]),
      contentType: 'audio/mpeg',
    });
    await storage.putRecording({
      tenantId: tenantB,
      callId: 'shared-id',
      extension: 'mp3',
      body: new Uint8Array([0xb]),
      contentType: 'audio/mpeg',
    });
    const a = await storage.getRecording({
      tenantId: tenantA,
      callId: 'shared-id',
      extension: 'mp3',
    });
    const b = await storage.getRecording({
      tenantId: tenantB,
      callId: 'shared-id',
      extension: 'mp3',
    });
    expect(Array.from(a)).toEqual([0xa]);
    expect(Array.from(b)).toEqual([0xb]);
  });
});

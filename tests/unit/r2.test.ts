// R2 wrapper unit tests. Pure logic only — uses MemoryObjectStorage to
// avoid the AWS SDK in unit-test land. The path scheme tests are the
// load-bearing part since SAR/delete-on-request relies on the prefix
// pattern to enumerate everything for a customer.

import { describe, expect, it } from 'vitest';
import { customerId as toCustomerId, tenantId as toTenantId } from '../../src/domain/types.js';
import { MemoryObjectStorage, customerPrefix, recordingKey } from '../../src/storage/r2.js';

const tenant = toTenantId('11111111-1111-1111-1111-111111111111');
const customer = toCustomerId('22222222-2222-2222-2222-222222222222');

describe('recordingKey', () => {
  it('formats as recordings/<tenant_id>/<customer_id>/<call_id>.<ext>', () => {
    expect(recordingKey(tenant, customer, 'call-9', 'mp3')).toBe(
      `recordings/${tenant}/${customer}/call-9.mp3`,
    );
  });

  it('different extensions produce different keys', () => {
    expect(recordingKey(tenant, customer, 'c', 'mp3')).toBe(
      `recordings/${tenant}/${customer}/c.mp3`,
    );
    expect(recordingKey(tenant, customer, 'c', 'wav')).toBe(
      `recordings/${tenant}/${customer}/c.wav`,
    );
  });
});

describe('customerPrefix', () => {
  it('ends with a trailing slash so prefix listing is unambiguous', () => {
    expect(customerPrefix(tenant, customer)).toBe(`recordings/${tenant}/${customer}/`);
    expect(customerPrefix(tenant, customer)).toMatch(/\/$/);
  });
});

describe('MemoryObjectStorage', () => {
  it('roundtrips a recording: put then get returns the same bytes', async () => {
    const storage = new MemoryObjectStorage();
    const body = new Uint8Array([1, 2, 3, 4, 5]);
    const stored = await storage.putRecording({
      tenantId: tenant,
      customerId: customer,
      callId: 'call-x',
      extension: 'mp3',
      body,
      contentType: 'audio/mpeg',
    });
    expect(stored.key).toBe(`recordings/${tenant}/${customer}/call-x.mp3`);

    const fetched = await storage.getRecording({
      tenantId: tenant,
      customerId: customer,
      callId: 'call-x',
      extension: 'mp3',
    });
    expect(Array.from(fetched)).toEqual([1, 2, 3, 4, 5]);
  });

  it('returns a signed URL for an existing object', async () => {
    const storage = new MemoryObjectStorage();
    await storage.putRecording({
      tenantId: tenant,
      customerId: customer,
      callId: 'c',
      extension: 'mp3',
      body: new Uint8Array(),
      contentType: 'audio/mpeg',
    });
    const url = await storage.getRecordingSignedUrl({
      tenantId: tenant,
      customerId: customer,
      callId: 'c',
      extension: 'mp3',
    });
    expect(url).toMatch(/^memory:\/\/memory\/recordings\/.*\/c\.mp3\?ttl=\d+$/);
  });

  it('throws for a non-existent object', async () => {
    const storage = new MemoryObjectStorage();
    await expect(
      storage.getRecording({
        tenantId: tenant,
        customerId: customer,
        callId: 'missing',
        extension: 'mp3',
      }),
    ).rejects.toThrow(/no object/);
  });

  it("listRecordingsForCustomer returns only that customer's keys", async () => {
    const storage = new MemoryObjectStorage();
    const customerA = toCustomerId('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    const customerB = toCustomerId('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    for (const callId of ['call_a1', 'call_a2']) {
      await storage.putRecording({
        tenantId: tenant,
        customerId: customerA,
        callId,
        extension: 'mp3',
        body: new Uint8Array(),
        contentType: 'audio/mpeg',
      });
    }
    await storage.putRecording({
      tenantId: tenant,
      customerId: customerB,
      callId: 'call_b1',
      extension: 'mp3',
      body: new Uint8Array(),
      contentType: 'audio/mpeg',
    });

    const aKeys = await storage.listRecordingsForCustomer({
      tenantId: tenant,
      customerId: customerA,
    });
    expect(aKeys).toHaveLength(2);
    expect(aKeys.every((k) => k.includes(customerA))).toBe(true);
    expect(aKeys.every((k) => !k.includes(customerB))).toBe(true);
  });

  it('deleteObject removes a recording and is idempotent on a missing key', async () => {
    const storage = new MemoryObjectStorage();
    await storage.putRecording({
      tenantId: tenant,
      customerId: customer,
      callId: 'd',
      extension: 'mp3',
      body: new Uint8Array(),
      contentType: 'audio/mpeg',
    });
    const key = recordingKey(tenant, customer, 'd', 'mp3');
    await storage.deleteObject({ key });
    expect(storage.objects.has(key)).toBe(false);
    // Idempotent — second delete is a no-op.
    await expect(storage.deleteObject({ key })).resolves.toBeUndefined();
  });

  it('different tenants do not see each other (via different keys)', async () => {
    const storage = new MemoryObjectStorage();
    const tenantA = toTenantId('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    const tenantB = toTenantId('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    await storage.putRecording({
      tenantId: tenantA,
      customerId: customer,
      callId: 'shared-id',
      extension: 'mp3',
      body: new Uint8Array([0xa]),
      contentType: 'audio/mpeg',
    });
    await storage.putRecording({
      tenantId: tenantB,
      customerId: customer,
      callId: 'shared-id',
      extension: 'mp3',
      body: new Uint8Array([0xb]),
      contentType: 'audio/mpeg',
    });
    const a = await storage.getRecording({
      tenantId: tenantA,
      customerId: customer,
      callId: 'shared-id',
      extension: 'mp3',
    });
    const b = await storage.getRecording({
      tenantId: tenantB,
      customerId: customer,
      callId: 'shared-id',
      extension: 'mp3',
    });
    expect(Array.from(a)).toEqual([0xa]);
    expect(Array.from(b)).toEqual([0xb]);
  });
});

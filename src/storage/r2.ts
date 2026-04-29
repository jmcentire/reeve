// Cloudflare R2 client wrapper. R2 is S3-compatible, so we drive it with
// the standard AWS S3 SDK; the wrapper exists so callers don't carry
// AWS-shaped types and so tests can substitute an in-memory implementation
// without spinning up minio.
//
// What goes here in v0:
//   - voice-call recordings (Sprint 3c). Path:
//     `recordings/<tenant_id>/<customer_id>/<call_id>.<ext>`
//
// What does NOT go here in v0:
//   - email attachments (Sprint 4 lives entirely in the messages table)
//   - operator-uploaded files (later sprint)
//
// Object keys are tenant- and customer-scoped by path prefix. The
// customer-id segment makes right-to-delete and SAR/export cheap: the
// compliance gateway enumerates and removes everything for a customer
// via a single prefix. Cross-tenant access is prevented at the
// application layer (callers must pass a tenant id and the wrapper
// builds the prefix); R2 itself does not enforce per-tenant auth.
// When we move off the stub Signet to real Signet (v0.1+), per-tenant
// R2 credentials become an option, but at v0 a single platform-scoped
// credential pair lives in env.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { CustomerId, TenantId } from '../domain/types.js';

export interface ObjectStorage {
  putRecording(args: PutRecordingArgs): Promise<PutRecordingResult>;
  getRecordingSignedUrl(args: SignedUrlArgs): Promise<string>;
  getRecording(args: GetRecordingArgs): Promise<Uint8Array>;
  // Compliance: enumerate every recording belonging to a customer
  // (returns object keys; the caller decides whether to delete or
  // signed-URL them). Implementations MUST paginate; a customer with
  // >1000 recordings is rare but the failure mode (silent data loss)
  // is unacceptable for a compliance flow.
  listRecordingsForCustomer(args: ListForCustomerArgs): Promise<readonly string[]>;
  // Compliance: delete a single recording. Idempotent — deleting a
  // missing key is a no-op.
  deleteObject(args: DeleteObjectArgs): Promise<void>;
}

export interface DeleteObjectArgs {
  readonly key: string;
}

export interface PutRecordingArgs {
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly callId: string;
  readonly extension: string; // 'mp3', 'wav'
  readonly body: Uint8Array;
  readonly contentType: string;
}

export interface PutRecordingResult {
  readonly bucket: string;
  readonly key: string;
}

export interface SignedUrlArgs {
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly callId: string;
  readonly extension: string;
  readonly ttlSeconds?: number; // default 600
}

export interface GetRecordingArgs {
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly callId: string;
  readonly extension: string;
}

export interface ListForCustomerArgs {
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
}

export interface R2Config {
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  // Override for tests / local minio.
  readonly endpoint?: string;
  // Replace the underlying S3 client (e.g., to use a captured fetch).
  readonly clientOverride?: S3Client;
}

const DEFAULT_TTL_SECONDS = 600;

export class R2Storage implements ObjectStorage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: R2Config) {
    this.bucket = config.bucket;
    if (config.clientOverride) {
      this.client = config.clientOverride;
    } else {
      const opts: S3ClientConfig = {
        region: 'auto',
        endpoint: config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      };
      this.client = new S3Client(opts);
    }
  }

  async putRecording(args: PutRecordingArgs): Promise<PutRecordingResult> {
    const key = recordingKey(args.tenantId, args.customerId, args.callId, args.extension);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: args.body,
        ContentType: args.contentType,
      }),
    );
    return { bucket: this.bucket, key };
  }

  async getRecordingSignedUrl(args: SignedUrlArgs): Promise<string> {
    const key = recordingKey(args.tenantId, args.customerId, args.callId, args.extension);
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: args.ttlSeconds ?? DEFAULT_TTL_SECONDS,
    });
  }

  async getRecording(args: GetRecordingArgs): Promise<Uint8Array> {
    const key = recordingKey(args.tenantId, args.customerId, args.callId, args.extension);
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!response.Body) {
      throw new Error(`r2: getRecording returned no body for key ${key}`);
    }
    const bytes = await response.Body.transformToByteArray();
    return bytes;
  }

  async listRecordingsForCustomer(args: ListForCustomerArgs): Promise<readonly string[]> {
    const prefix = customerPrefix(args.tenantId, args.customerId);
    const out: string[] = [];
    // ListObjectsV2 returns at most 1000 keys per page. We must follow
    // NextContinuationToken or a customer with >1000 recordings drops
    // its tail silently — which is exactly the bug a compliance gateway
    // can least afford.
    let continuationToken: string | undefined;
    do {
      const result = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }),
      );
      for (const obj of result.Contents ?? []) {
        if (obj.Key) out.push(obj.Key);
      }
      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);
    return out;
  }

  async deleteObject(args: DeleteObjectArgs): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: args.key }));
  }
}

// Object key layout. Keep this in one place — SAR/delete-on-request
// flows enumerate by prefix; the customer id is in the path so a
// single prefix list returns everything for a single customer.
export function recordingKey(
  tenantId: TenantId,
  customerId: CustomerId,
  callId: string,
  extension: string,
): string {
  return `${customerPrefix(tenantId, customerId)}${callId}.${extension}`;
}

// Trailing slash on the prefix matters: prefix listing without it
// would include unrelated keys whose customer id starts with the
// requested one (e.g., 1234... matching 12345...).
export function customerPrefix(tenantId: TenantId, customerId: CustomerId): string {
  return `recordings/${tenantId}/${customerId}/`;
}

// In-memory implementation for tests. No SDK dependency at runtime.
export class MemoryObjectStorage implements ObjectStorage {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();
  readonly bucket = 'memory';

  async putRecording(args: PutRecordingArgs): Promise<PutRecordingResult> {
    const key = recordingKey(args.tenantId, args.customerId, args.callId, args.extension);
    this.objects.set(key, { body: args.body, contentType: args.contentType });
    return { bucket: this.bucket, key };
  }

  async getRecordingSignedUrl(args: SignedUrlArgs): Promise<string> {
    const key = recordingKey(args.tenantId, args.customerId, args.callId, args.extension);
    if (!this.objects.has(key)) throw new Error(`memory r2: no object at ${key}`);
    return `memory://${this.bucket}/${key}?ttl=${args.ttlSeconds ?? DEFAULT_TTL_SECONDS}`;
  }

  async getRecording(args: GetRecordingArgs): Promise<Uint8Array> {
    const key = recordingKey(args.tenantId, args.customerId, args.callId, args.extension);
    const obj = this.objects.get(key);
    if (!obj) throw new Error(`memory r2: no object at ${key}`);
    return obj.body;
  }

  async listRecordingsForCustomer(args: ListForCustomerArgs): Promise<readonly string[]> {
    const prefix = customerPrefix(args.tenantId, args.customerId);
    return Array.from(this.objects.keys()).filter((k) => k.startsWith(prefix));
  }

  async deleteObject(args: DeleteObjectArgs): Promise<void> {
    this.objects.delete(args.key);
  }
}

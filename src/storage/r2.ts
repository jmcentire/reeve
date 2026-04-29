// Cloudflare R2 client wrapper. R2 is S3-compatible, so we drive it with
// the standard AWS S3 SDK; the wrapper exists so callers don't carry
// AWS-shaped types and so tests can substitute an in-memory implementation
// without spinning up minio.
//
// What goes here in v0:
//   - voice-call recordings (Sprint 3c). Path:
//     `recordings/<tenant_id>/<call_id>.<ext>`
//
// What does NOT go here in v0:
//   - email attachments (Sprint 4 lives entirely in the messages table)
//   - operator-uploaded files (later sprint)
//
// Object keys are tenant-scoped by path prefix. Cross-tenant access is
// prevented at the application layer (callers must pass a tenant id and
// the wrapper builds the prefix); R2 itself does not enforce per-tenant
// auth. When we move off the stub Signet to real Signet (v0.1+), per-
// tenant R2 credentials become an option, but at v0 a single platform-
// scoped credential pair lives in env.

import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { TenantId } from '../domain/types.js';

export interface ObjectStorage {
  putRecording(args: PutRecordingArgs): Promise<PutRecordingResult>;
  getRecordingSignedUrl(args: SignedUrlArgs): Promise<string>;
  getRecording(args: GetRecordingArgs): Promise<Uint8Array>;
}

export interface PutRecordingArgs {
  readonly tenantId: TenantId;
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
  readonly callId: string;
  readonly extension: string;
  readonly ttlSeconds?: number; // default 600
}

export interface GetRecordingArgs {
  readonly tenantId: TenantId;
  readonly callId: string;
  readonly extension: string;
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
    const key = recordingKey(args.tenantId, args.callId, args.extension);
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
    const key = recordingKey(args.tenantId, args.callId, args.extension);
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: args.ttlSeconds ?? DEFAULT_TTL_SECONDS,
    });
  }

  async getRecording(args: GetRecordingArgs): Promise<Uint8Array> {
    const key = recordingKey(args.tenantId, args.callId, args.extension);
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!response.Body) {
      throw new Error(`r2: getRecording returned no body for key ${key}`);
    }
    // The SDK's body type varies by runtime. Use the documented helper.
    const bytes = await response.Body.transformToByteArray();
    return bytes;
  }
}

// Object key layout. Keep this in one place — SAR/delete-on-request
// flows will need to enumerate everything for a tenant or a customer
// and a stable prefix is what makes that cheap.
export function recordingKey(tenantId: TenantId, callId: string, extension: string): string {
  return `recordings/${tenantId}/${callId}.${extension}`;
}

// In-memory implementation for tests. No SDK dependency at runtime.
export class MemoryObjectStorage implements ObjectStorage {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();
  readonly bucket = 'memory';

  async putRecording(args: PutRecordingArgs): Promise<PutRecordingResult> {
    const key = recordingKey(args.tenantId, args.callId, args.extension);
    this.objects.set(key, { body: args.body, contentType: args.contentType });
    return { bucket: this.bucket, key };
  }

  async getRecordingSignedUrl(args: SignedUrlArgs): Promise<string> {
    const key = recordingKey(args.tenantId, args.callId, args.extension);
    if (!this.objects.has(key)) throw new Error(`memory r2: no object at ${key}`);
    return `memory://${this.bucket}/${key}?ttl=${args.ttlSeconds ?? DEFAULT_TTL_SECONDS}`;
  }

  async getRecording(args: GetRecordingArgs): Promise<Uint8Array> {
    const key = recordingKey(args.tenantId, args.callId, args.extension);
    const obj = this.objects.get(key);
    if (!obj) throw new Error(`memory r2: no object at ${key}`);
    return obj.body;
  }
}

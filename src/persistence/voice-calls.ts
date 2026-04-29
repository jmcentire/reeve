// Voice-call lifecycle persistence. Telnyx delivers a call's events
// asynchronously across three webhooks; this module is the seam where
// the orchestrator stashes partial state until all three have landed.
//
// Lifecycle:
//   1. call.initiated → recordCallInitiated (creates the row, captures
//      the customer + conversation match and the call_control_id).
//   2. call.recording.saved → attachRecording (sets recording_object_key,
//      recording_format, recording_duration_seconds).
//   3. call.transcription → attachTranscriptionMessage (links the
//      message_id once we've inserted the transcript into messages).
//
// findVoiceCall is used by webhook handlers for idempotency: a Telnyx
// retry of any of the three events is a no-op if the corresponding
// timestamp is already set.

import type { CustomerId, TenantId } from '../domain/types.js';
import { customerId as toCustomerId } from '../domain/types.js';
import type { ConversationId } from './conversations.js';
import type { MessageId } from './messages.js';
import { withTenant } from './tenant-context.js';

export interface VoiceCall {
  readonly tenantId: TenantId;
  readonly externalCallId: string;
  readonly externalVendor: string;
  readonly callControlId: string;
  readonly customerId: CustomerId;
  readonly conversationId: ConversationId;
  readonly fromNumber: string;
  readonly toNumber: string;
  readonly answeredAt: Date | null;
  readonly recordingSavedAt: Date | null;
  readonly transcribedAt: Date | null;
  readonly recordingObjectKey: string | null;
  readonly recordingFormat: string | null;
  readonly recordingDurationSeconds: number | null;
  readonly messageId: MessageId | null;
  readonly initiatedAt: Date;
  readonly updatedAt: Date;
}

interface Row {
  readonly tenant_id: string;
  readonly external_call_id: string;
  readonly external_vendor: string;
  readonly call_control_id: string;
  readonly customer_id: string;
  readonly conversation_id: string;
  readonly from_number: string;
  readonly to_number: string;
  readonly answered_at: Date | null;
  readonly recording_saved_at: Date | null;
  readonly transcribed_at: Date | null;
  readonly recording_object_key: string | null;
  readonly recording_format: string | null;
  readonly recording_duration_seconds: number | null;
  readonly message_id: string | null;
  readonly initiated_at: Date;
  readonly updated_at: Date;
}

function rowToVoiceCall(row: Row): VoiceCall {
  return {
    tenantId: row.tenant_id as TenantId,
    externalCallId: row.external_call_id,
    externalVendor: row.external_vendor,
    callControlId: row.call_control_id,
    customerId: toCustomerId(row.customer_id),
    conversationId: row.conversation_id as ConversationId,
    fromNumber: row.from_number,
    toNumber: row.to_number,
    answeredAt: row.answered_at,
    recordingSavedAt: row.recording_saved_at,
    transcribedAt: row.transcribed_at,
    recordingObjectKey: row.recording_object_key,
    recordingFormat: row.recording_format,
    recordingDurationSeconds: row.recording_duration_seconds,
    messageId: row.message_id ? (row.message_id as MessageId) : null,
    initiatedAt: row.initiated_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_COLS = `tenant_id, external_call_id, external_vendor, call_control_id,
       customer_id, conversation_id, from_number, to_number,
       answered_at, recording_saved_at, transcribed_at,
       recording_object_key, recording_format, recording_duration_seconds,
       message_id, initiated_at, updated_at`;

export async function findVoiceCall(
  tenantId: TenantId,
  externalCallId: string,
): Promise<VoiceCall | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${SELECT_COLS} FROM voice_calls WHERE external_call_id = $1`,
      [externalCallId],
    );
    const row = result.rows[0];
    return row ? rowToVoiceCall(row) : null;
  });
}

export interface RecordCallInitiatedArgs {
  readonly externalCallId: string;
  readonly externalVendor: string;
  readonly callControlId: string;
  readonly customerId: CustomerId;
  readonly conversationId: ConversationId;
  readonly fromNumber: string;
  readonly toNumber: string;
}

// Inserts a fresh voice_calls row OR is a no-op on retry. We mark
// answered_at = now() because the orchestrator answers as soon as it
// records the row; a retry sees answered_at already set and skips.
export async function recordCallInitiated(
  tenantId: TenantId,
  args: RecordCallInitiatedArgs,
): Promise<{ kind: 'created'; row: VoiceCall } | { kind: 'duplicate'; row: VoiceCall }> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO voice_calls
          (tenant_id, external_call_id, external_vendor, call_control_id,
           customer_id, conversation_id, from_number, to_number, answered_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (tenant_id, external_call_id) DO NOTHING
       RETURNING ${SELECT_COLS}`,
      [
        tenantId,
        args.externalCallId,
        args.externalVendor,
        args.callControlId,
        args.customerId,
        args.conversationId,
        args.fromNumber,
        args.toNumber,
      ],
    );
    const inserted = result.rows[0];
    if (inserted) return { kind: 'created', row: rowToVoiceCall(inserted) };
    // A retry — fetch the existing row and report duplicate.
    const existing = await client.query<Row>(
      `SELECT ${SELECT_COLS} FROM voice_calls WHERE external_call_id = $1`,
      [args.externalCallId],
    );
    const row = existing.rows[0];
    if (!row) throw new Error('recordCallInitiated: no row after ON CONFLICT');
    return { kind: 'duplicate', row: rowToVoiceCall(row) };
  });
}

export interface AttachRecordingArgs {
  readonly externalCallId: string;
  readonly recordingObjectKey: string;
  readonly recordingFormat: string;
  readonly recordingDurationSeconds: number;
}

export async function attachRecording(
  tenantId: TenantId,
  args: AttachRecordingArgs,
): Promise<VoiceCall | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE voice_calls
          SET recording_object_key = $2,
              recording_format = $3,
              recording_duration_seconds = $4,
              recording_saved_at = COALESCE(recording_saved_at, now())
        WHERE external_call_id = $1
        RETURNING ${SELECT_COLS}`,
      [
        args.externalCallId,
        args.recordingObjectKey,
        args.recordingFormat,
        args.recordingDurationSeconds,
      ],
    );
    const row = result.rows[0];
    return row ? rowToVoiceCall(row) : null;
  });
}

export async function attachTranscriptionMessage(
  tenantId: TenantId,
  externalCallId: string,
  messageId: MessageId,
): Promise<VoiceCall | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE voice_calls
          SET message_id = $2,
              transcribed_at = COALESCE(transcribed_at, now())
        WHERE external_call_id = $1
        RETURNING ${SELECT_COLS}`,
      [externalCallId, messageId],
    );
    const row = result.rows[0];
    return row ? rowToVoiceCall(row) : null;
  });
}

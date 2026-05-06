#!/usr/bin/env tsx
// Role-play harness: feeds an inbound customer message to Reeve's
// receptionist agent and prints the draft reply. State (tenant +
// customer + conversation ids + turn counter) persists in
// /tmp/reeve-roleplay-state.json so successive invocations land
// in the same conversation.
//
// Use:
//   DATABASE_URL=... ANTHROPIC_API_KEY=... \
//     tsx scripts/role-play-receptionist.ts "<inbound text>"
//
// Reset:
//   rm /tmp/reeve-roleplay-state.json
//
// Not load-bearing for production. A small dev tool for the
// closed-loop simulacrum-as-customer / Jeremy-as-Bob /
// Reeve-in-the-middle experiment.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { AnthropicTransport } from '../src/adapters/llm/anthropic.ts';
import { orchestrateInboundEmail } from '../src/agents/orchestrator.ts';
import type { ConversationId, CustomerId, TenantId } from '../src/domain/types.ts';
import { createConversation } from '../src/persistence/conversations.ts';
import { findOrCreateCustomerByEmail } from '../src/persistence/customer-emails.ts';
import { insertInboundEmail } from '../src/persistence/messages.ts';
import { createOperator } from '../src/persistence/operators.ts';
import { createTenant } from '../src/persistence/tenants.ts';

const STATE_FILE = '/tmp/reeve-roleplay-state.json';

interface RoleplayState {
  tenantId: string;
  customerId: string;
  conversationId: string;
  turnCount: number;
}

async function main(): Promise<void> {
  const inbound = process.argv[2];
  if (!inbound) {
    console.error('usage: role-play-receptionist.ts "<inbound message>"');
    process.exit(1);
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set');
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }

  let state: RoleplayState;
  if (existsSync(STATE_FILE)) {
    state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as RoleplayState;
  } else {
    console.error('[setup] bootstrapping role-play tenant + customer + conversation');
    const tenant = await createTenant({ name: "Bob's Plumbing", status: 'active' });
    // Per-tenant operator email so successive role-play runs don't
    // collide on the global operators_email_unique index.
    await createOperator(tenant.id, {
      email: `bob+${(tenant.id as string).slice(0, 8)}@bobsplumbing.invalid`,
      displayName: 'Bob',
      status: 'active',
    });
    const found = await findOrCreateCustomerByEmail(
      tenant.id,
      'roleplay-customer@example.invalid',
      'Sim Customer',
    );
    const conv = await createConversation(tenant.id, {
      customerId: found.customerId,
      externalThreadId: `roleplay-${randomUUID()}`,
      externalThreadVendor: 'roleplay',
    });
    state = {
      tenantId: tenant.id as string,
      customerId: found.customerId as string,
      conversationId: conv.id as string,
      turnCount: 0,
    };
  }

  state.turnCount += 1;
  const externalId = `roleplay-${state.turnCount}-${randomUUID().slice(0, 8)}`;
  const message = await insertInboundEmail(state.tenantId as TenantId, {
    conversationId: state.conversationId as ConversationId,
    customerId: state.customerId as CustomerId,
    externalId,
    externalVendor: 'roleplay',
    subject: state.turnCount === 1 ? 'Inquiry from a customer' : 'Re: Inquiry',
    bodyText: inbound,
    bodyHtml: null,
    inReplyToExternalId: null,
    receivedAt: new Date(),
  });
  if (!message) {
    console.error('insertInboundEmail returned null - duplicate externalId?');
    process.exit(1);
  }

  const transport = new AnthropicTransport({ apiKey: process.env.ANTHROPIC_API_KEY });
  const result = await orchestrateInboundEmail({
    transport,
    tenantId: state.tenantId as TenantId,
    tenantName: "Bob's Plumbing",
    messageId: message.id,
    customerId: state.customerId as CustomerId,
    conversationId: state.conversationId as ConversationId,
    customerEmail: 'roleplay-customer@example.invalid',
    customerDisplayName: 'Sim Customer',
    inboundSubject: state.turnCount === 1 ? 'Inquiry from a customer' : 'Re: Inquiry',
    inboundBody: inbound,
  });

  const action = result.action;
  const decision = result.decision;
  console.log('=== RECEPTIONIST DRAFT ===');
  console.log('action_type:', action.actionType);
  console.log('disposition:', action.disposition);
  console.log('review_class:', action.reviewClass);
  console.log('confidence:', action.confidence);
  console.log('hypervisor_decision:', decision.kind);
  console.log('hypervisor_reason:', decision.reason);
  console.log('---');
  const payload = action.payload as Record<string, unknown>;
  if (typeof payload.body === 'string') {
    console.log(payload.body);
  } else {
    console.log('(no body field; full payload below)');
    console.log(JSON.stringify(payload, null, 2));
  }
  console.log('---');
  console.log('rationale:', JSON.stringify(action.rationale, null, 2));

  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

main().catch((err) => {
  console.error('FAIL:', err instanceof Error ? (err.stack ?? err.message) : err);
  process.exit(1);
});

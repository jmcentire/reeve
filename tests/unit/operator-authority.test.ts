// Unit tests for the role-based authority predicates. Pure functions
// over OperatorRole — no I/O, no DB.

import { describe, expect, it } from 'vitest';
import {
  canDecideOnAction,
  canProposeFinancialActions,
  canProposePolicyChanges,
  canProposeWorkActions,
  canRequestDataAccess,
  canSeeCustomerMessages,
  canSeeFinancials,
  reviewQueueScopeFor,
} from '../../src/domain/operator-authority.js';
import type { OperatorRole } from '../../src/domain/types.js';

const ALL_ROLES: readonly OperatorRole[] = [
  'owner',
  'journeyman',
  'apprentice',
  'bookkeeper',
  'read_only',
];

describe('canProposePolicyChanges', () => {
  it('only owners may propose policy changes', () => {
    expect(canProposePolicyChanges('owner')).toBe(true);
    expect(canProposePolicyChanges('journeyman')).toBe(false);
    expect(canProposePolicyChanges('apprentice')).toBe(false);
    expect(canProposePolicyChanges('bookkeeper')).toBe(false);
    expect(canProposePolicyChanges('read_only')).toBe(false);
  });
});

describe('canProposeWorkActions', () => {
  it('owner, journeyman, and apprentice may propose work actions', () => {
    expect(canProposeWorkActions('owner')).toBe(true);
    expect(canProposeWorkActions('journeyman')).toBe(true);
    expect(canProposeWorkActions('apprentice')).toBe(true);
  });
  it('bookkeeper and read_only may not propose work actions', () => {
    expect(canProposeWorkActions('bookkeeper')).toBe(false);
    expect(canProposeWorkActions('read_only')).toBe(false);
  });
});

describe('canProposeFinancialActions', () => {
  it('owner and bookkeeper may propose financial actions', () => {
    expect(canProposeFinancialActions('owner')).toBe(true);
    expect(canProposeFinancialActions('bookkeeper')).toBe(true);
  });
  it('technicians and read_only may not propose financial actions', () => {
    expect(canProposeFinancialActions('journeyman')).toBe(false);
    expect(canProposeFinancialActions('apprentice')).toBe(false);
    expect(canProposeFinancialActions('read_only')).toBe(false);
  });
});

describe('canRequestDataAccess', () => {
  it('lets active operator roles request access but excludes read_only', () => {
    expect(canRequestDataAccess('owner')).toBe(true);
    expect(canRequestDataAccess('journeyman')).toBe(true);
    expect(canRequestDataAccess('apprentice')).toBe(true);
    expect(canRequestDataAccess('bookkeeper')).toBe(true);
    expect(canRequestDataAccess('read_only')).toBe(false);
  });
});

describe('canDecideOnAction for access_request', () => {
  it('uses the requested data scope, not just the action type', () => {
    expect(
      canDecideOnAction('bookkeeper', 'access_request', {
        requestedScope: 'financial_summary',
      }),
    ).toBe(true);
    expect(
      canDecideOnAction('bookkeeper', 'access_request', {
        requestedScope: 'customer_messages',
      }),
    ).toBe(false);
    expect(
      canDecideOnAction('journeyman', 'access_request', {
        requestedScope: 'customer_messages',
      }),
    ).toBe(true);
    expect(
      canDecideOnAction('journeyman', 'access_request', {
        requestedScope: 'financial_records',
      }),
    ).toBe(false);
    expect(
      canDecideOnAction('apprentice', 'access_request', {
        requestedScope: 'customer_messages',
      }),
    ).toBe(false);
    expect(
      canDecideOnAction('owner', 'access_request', {
        requestedScope: 'admin_controls',
      }),
    ).toBe(true);
  });
});

describe('canSeeCustomerMessages', () => {
  it('hides customer messages from bookkeeper and read_only', () => {
    expect(canSeeCustomerMessages('bookkeeper')).toBe(false);
    expect(canSeeCustomerMessages('read_only')).toBe(false);
  });
  it('lets technical roles see customer messages', () => {
    expect(canSeeCustomerMessages('owner')).toBe(true);
    expect(canSeeCustomerMessages('journeyman')).toBe(true);
    expect(canSeeCustomerMessages('apprentice')).toBe(true);
  });
});

describe('canSeeFinancials', () => {
  it('owner, bookkeeper, and read_only may see financials', () => {
    expect(canSeeFinancials('owner')).toBe(true);
    expect(canSeeFinancials('bookkeeper')).toBe(true);
    expect(canSeeFinancials('read_only')).toBe(true);
  });
  it('hides financials from journeyman and apprentice', () => {
    expect(canSeeFinancials('journeyman')).toBe(false);
    expect(canSeeFinancials('apprentice')).toBe(false);
  });
});

describe('reviewQueueScopeFor', () => {
  it('owners and read_only see everything', () => {
    expect(reviewQueueScopeFor('owner')).toEqual({ kind: 'all' });
    expect(reviewQueueScopeFor('read_only')).toEqual({ kind: 'all' });
  });
  it('journeymen see their own plus operations queue', () => {
    expect(reviewQueueScopeFor('journeyman')).toEqual({ kind: 'own_plus_operations' });
  });
  it('apprentices see only their own queue', () => {
    expect(reviewQueueScopeFor('apprentice')).toEqual({ kind: 'own_only' });
  });
  it('bookkeepers see only the financial queue', () => {
    expect(reviewQueueScopeFor('bookkeeper')).toEqual({ kind: 'financial_only' });
  });
  it('exhaustively covers every role (compile-time + runtime)', () => {
    for (const role of ALL_ROLES) {
      const scope = reviewQueueScopeFor(role);
      expect(['all', 'own_plus_operations', 'own_only', 'financial_only']).toContain(scope.kind);
    }
  });
});

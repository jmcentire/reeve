// Memory ApprenticeClient tests. Confirms the in-memory implementation
// preserves the contract callers depend on: skill phase progression
// from feedback, rolling confidence, status reporting.

import { beforeEach, describe, expect, it } from 'vitest';
import {
  type FeedbackRecord,
  MemoryApprenticeClient,
  type SkillName,
  skillNameFor,
} from '../../../src/apprentice/index.ts';
import type { TenantId } from '../../../src/domain/types.ts';

const TENANT = '00000000-0000-0000-0000-000000000001' as unknown as TenantId;
const SKILL = skillNameFor(TENANT, 'send_email_reply');

describe('MemoryApprenticeClient', () => {
  let client: MemoryApprenticeClient;

  beforeEach(() => {
    client = new MemoryApprenticeClient();
  });

  describe('run', () => {
    it('echoes input as output and returns a unique request_id', async () => {
      const a = await client.run({ task_name: SKILL, input: { hello: 'a' } });
      const b = await client.run({ task_name: SKILL, input: { hello: 'b' } });
      expect(a.task_name).toBe(SKILL);
      expect(a.output).toEqual({ hello: 'a' });
      expect(a.source).toBe('remote');
      expect(a.status).toBe('ok');
      expect(b.request_id).not.toBe(a.request_id);
    });

    it('records the run for later introspection', async () => {
      await client.run({ task_name: SKILL, input: { x: 1 } });
      await client.run({ task_name: SKILL, input: { x: 2 } });
      const runs = client.__runsFor(SKILL);
      expect(runs).toHaveLength(2);
      expect(runs[0]?.input).toEqual({ x: 1 });
    });
  });

  describe('submitFeedback', () => {
    it('records feedback and returns the numeric score', async () => {
      const run = await client.run({ task_name: SKILL, input: {} });
      const r = await client.submitFeedback({
        request_id: run.request_id,
        skill: SKILL,
        feedback_type: 'accept',
      });
      expect(r.status).toBe('recorded');
      expect(r.match_score).toBe(1.0);
    });

    it('translates feedback_type to expected scores', async () => {
      const cases: Array<[FeedbackRecord['feedback_type'], number]> = [
        ['accept', 1.0],
        ['edit', 0.5],
        ['ai_score', 0.75],
        ['ignore', 0.25],
        ['reject', 0.0],
      ];
      for (const [feedback_type, expected] of cases) {
        const r = await client.submitFeedback({
          request_id: 'r',
          skill: SKILL,
          feedback_type,
        });
        expect(r.match_score).toBe(expected);
      }
    });
  });

  describe('phase progression', () => {
    it('starts at phase_0 with confidence 0', async () => {
      await client.run({ task_name: SKILL, input: {} });
      const status = await client.getSkillStatus(SKILL);
      expect(status?.phase).toBe('phase_0');
      expect(status?.confidence).toBe(0);
    });

    it('progresses to phase_1 after 50 high-quality feedbacks', async () => {
      for (let i = 0; i < 50; i++) {
        await client.submitFeedback({
          request_id: `r${i}`,
          skill: SKILL,
          feedback_type: 'accept',
        });
      }
      const status = await client.getSkillStatus(SKILL);
      expect(status?.phase).toBe('phase_1');
      expect(status?.confidence).toBeGreaterThan(0.85);
    });

    it('does NOT progress when feedback quality is low', async () => {
      for (let i = 0; i < 60; i++) {
        await client.submitFeedback({
          request_id: `r${i}`,
          skill: SKILL,
          feedback_type: 'reject',
        });
      }
      const status = await client.getSkillStatus(SKILL);
      expect(status?.phase).toBe('phase_0');
      expect(status?.confidence).toBeLessThan(0.5);
    });

    it('does NOT progress when there are too few decisions, even at high quality', async () => {
      for (let i = 0; i < 10; i++) {
        await client.submitFeedback({
          request_id: `r${i}`,
          skill: SKILL,
          feedback_type: 'accept',
        });
      }
      const status = await client.getSkillStatus(SKILL);
      expect(status?.phase).toBe('phase_0');
    });
  });

  describe('getStatus', () => {
    it('returns all known skills with current state', async () => {
      const a = skillNameFor(TENANT, 'send_email_reply');
      const b = skillNameFor(TENANT, 'send_sms_reply');
      await client.run({ task_name: a, input: {} });
      await client.run({ task_name: b, input: {} });
      const report = await client.getStatus();
      const names = report.tasks.map((t) => t.task_name).sort();
      expect(names).toContain(a);
      expect(names).toContain(b);
    });
  });

  describe('test introspection helpers', () => {
    it('__setSkillPhase forces a phase regardless of feedback history', async () => {
      const skill: SkillName = SKILL;
      client.__setSkillPhase(skill, 'phase_3');
      const status = await client.getSkillStatus(skill);
      expect(status?.phase).toBe('phase_3');
    });

    it('__reset clears all state', async () => {
      await client.run({ task_name: SKILL, input: {} });
      client.__reset();
      const status = await client.getSkillStatus(SKILL);
      expect(status).toBeNull();
    });
  });

  describe('skillNameFor', () => {
    it('produces a deterministic tenant-scoped skill name', () => {
      const a = skillNameFor(TENANT, 'send_email_reply');
      const b = skillNameFor(TENANT, 'send_email_reply');
      expect(a).toBe(b);
      expect(a).toContain(':send_email_reply');
    });

    it('separates skills across tenants', () => {
      const tenantA = '00000000-0000-0000-0000-0000000000aa' as unknown as TenantId;
      const tenantB = '00000000-0000-0000-0000-0000000000bb' as unknown as TenantId;
      const a = skillNameFor(tenantA, 'send_email_reply');
      const b = skillNameFor(tenantB, 'send_email_reply');
      expect(a).not.toBe(b);
    });
  });
});

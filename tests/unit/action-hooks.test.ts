import { describe, expect, it } from 'vitest';
import {
  renderPostActionHook,
  renderPreActionHook,
  shouldEmitPreActionHook,
} from '../../src/agents/action-hooks.js';

describe('operator action hooks', () => {
  it('emits pre-action hooks for tools expected to take longer than the tenant threshold', () => {
    expect(shouldEmitPreActionHook('refresh_pricing_scrape', 3_000)).toBe(true);
    const hook = renderPreActionHook({
      toolName: 'refresh_pricing_scrape',
      activeHat: 'finance',
      thresholdMs: 3_000,
    });
    expect(hook?.content).toMatch(/Starting refresh pricing/);
    expect(hook?.content).toMatch(/finance/);
    expect(hook?.payload).toMatchObject({
      kind: 'action_hook',
      phase: 'pre',
      toolName: 'refresh_pricing_scrape',
      activeHat: 'finance',
    });
  });

  it('does not Goodhart on tool names with no declared hook contract', () => {
    expect(shouldEmitPreActionHook('refresh_pricing_scrape_but_fast', 3_000)).toBe(false);
    expect(
      renderPreActionHook({ toolName: 'unknown_long_job', activeHat: 'operations' }),
    ).toBeNull();
  });

  it('renders post-action citations from source refs', () => {
    const hook = renderPostActionHook({
      toolName: 'refresh_pricing_scrape',
      activeHat: 'finance',
      outcome: 'queued',
      sourceRefs: [{ kind: 'url', id: 'https://acme.example/pricing', label: 'pricing page' }],
    });
    expect(hook?.content).toMatch(/queued/);
    expect(hook?.content).toMatch(/pricing page/);
    expect(hook?.payload).toMatchObject({
      phase: 'post',
      outcome: 'queued',
    });
  });
});

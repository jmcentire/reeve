// ID-anchored component-contract drift guard (design-system plan 05, Phase 4).
//
// For each governed contract, render its component and assert the emitted
// markup actually contains the anchor id and every declared child selector, so
// a contract cannot silently drift from the component it documents. Also lints
// the contracts themselves: every selector must be ID-ANCHORED (starts with
// '#') — no body/html/*/bare-element selectors.

import { beforeAll, describe, expect, it } from 'vitest';
import { renderAllContracts } from '../../../ops/scripts/design-render.js';
import { contractRegistry } from '../../../src/web/design/contracts/index.js';
import { extractElementHtml } from '../../../src/web/design/markup.js';
import { flattenNodes } from '../../../src/web/design/rules.js';

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Which declared descendant parts of a selector are absent from `element`. */
function missingSelectorParts(element: string, selector: string): string[] {
  const tokens = selector.trim().split(/\s+/);
  const missing: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const part = tokens[i];
    if (part === undefined) continue;
    if (part.startsWith('.')) {
      const cls = part.slice(1);
      if (!new RegExp(`class="[^"]*\\b${escapeRe(cls)}\\b`).test(element)) missing.push(part);
    } else if (part.startsWith('#')) {
      if (!element.includes(`id="${part.slice(1)}"`)) missing.push(part);
    } else if (!new RegExp(`<${escapeRe(part)}(?=[\\s/>])`).test(element)) {
      missing.push(part);
    }
  }
  return missing;
}

describe('component contracts', () => {
  let rendered: Map<string, string>;
  beforeAll(async () => {
    rendered = await renderAllContracts();
  });

  it('every contract selector is ID-anchored (no body/html/*/bare-element)', () => {
    const bad: string[] = [];
    for (const contract of contractRegistry) {
      for (const node of flattenNodes(contract.root)) {
        if (!node.selector.startsWith('#')) bad.push(`${contract.id}: ${node.selector}`);
      }
    }
    expect(bad, `non-id-anchored selectors:\n${bad.join('\n')}`).toEqual([]);
  });

  it("each contract's root selector is exactly its anchor id", () => {
    for (const contract of contractRegistry) {
      expect(contract.root.selector).toBe(`#${contract.id}`);
    }
  });

  it('every anchor id + declared child selector is present in the rendered component', () => {
    const drift: string[] = [];
    for (const contract of contractRegistry) {
      const html = rendered.get(contract.id);
      if (html === undefined) {
        drift.push(`${contract.id}: not rendered`);
        continue;
      }
      if (!html.includes(`id="${contract.id}"`)) {
        drift.push(`${contract.id}: anchor id absent from markup`);
        continue;
      }
      const element = extractElementHtml(html, contract.id);
      for (const node of flattenNodes(contract.root)) {
        for (const part of missingSelectorParts(element, node.selector)) {
          drift.push(`${contract.id}: '${node.selector}' → '${part}' not in markup`);
        }
      }
    }
    expect(drift, `contract drift detected:\n${drift.join('\n')}`).toEqual([]);
  });
});

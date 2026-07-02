// src/web/design/markup.ts — pure markup helpers for the design gate
// (plan 05 Phase 5). No vendor SDK, no component import: just string parsing
// over already-rendered HTML. Kept in design/ (pure presentation) so the
// contrast gate's evaluation can be unit-tested without pulling in any
// component render.

/**
 * Extract the full markup of the element carrying `id="anchorId"` — its own
 * opening tag through its matching close tag (inclusive). Balances only the
 * anchor element's OWN tag name, so descendant elements (of other tags) are
 * captured as inner content. Handles self-closing anchors (empty element).
 * Throws if the anchor id is absent or the subtree is unbalanced.
 */
export function extractElementHtml(html: string, anchorId: string): string {
  const idMarker = `id="${anchorId}"`;
  const idPos = html.indexOf(idMarker);
  if (idPos < 0) throw new Error(`anchor id="${anchorId}" not found in rendered markup`);
  const openLt = html.lastIndexOf('<', idPos);
  if (openLt < 0) throw new Error(`no opening tag for id="${anchorId}"`);
  const tagMatch = /^<([a-zA-Z][a-zA-Z0-9]*)/.exec(html.slice(openLt));
  const tag = tagMatch?.[1];
  if (tag === undefined) throw new Error(`cannot parse tag name for id="${anchorId}"`);
  const openGt = html.indexOf('>', idPos);
  if (openGt < 0) throw new Error(`unterminated opening tag for id="${anchorId}"`);
  if (html[openGt - 1] === '/') return html.slice(openLt, openGt + 1); // self-closing

  const scanRe = new RegExp(`<(/?)${tag}(?:\\s[^>]*?)?(/?)>`, 'g');
  scanRe.lastIndex = openGt + 1;
  let depth = 1;
  let m = scanRe.exec(html);
  while (m !== null) {
    const isClose = m[1] === '/';
    const selfClose = m[2] === '/';
    if (isClose) {
      depth -= 1;
      if (depth === 0) return html.slice(openLt, m.index + m[0].length);
    } else if (!selfClose) {
      depth += 1;
    }
    m = scanRe.exec(html);
  }
  throw new Error(`unbalanced subtree for id="${anchorId}"`);
}

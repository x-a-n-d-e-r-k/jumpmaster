import { describe, expect, test } from 'vitest';
import { STYLE } from './theme.js';

interface Rule {
  selector: string;
  body: string;
}

/** Splits CSS into rules. Top-level only unless `withMedia`, which also returns the rules inside `@media` blocks. */
function rules(css: string, withMedia = false): Rule[] {
  const out: Rule[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open === -1) break;
    const selector = css.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    const body = css.slice(open + 1, j - 1);
    if (selector.startsWith('@')) {
      if (withMedia) out.push(...rules(body, true));
    } else out.push({ selector, body });
    i = j;
  }
  return out;
}

function declarations(body: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const d of body.split(';')) {
    const at = d.indexOf(':');
    if (at === -1) continue;
    m.set(d.slice(0, at).trim(), d.slice(at + 1).trim());
  }
  return m;
}

describe('the rules helper', () => {
  test('returns top-level rules only, skipping the contents of @media blocks', () => {
    expect(rules('a{x:1}@media (max-width:1px){a{x:2}}b{y:3}')).toEqual([
      { selector: 'a', body: 'x:1' },
      { selector: 'b', body: 'y:3' },
    ]);
  });
});

describe('STYLE cards (#1135)', () => {
  test('the attention bar is an inset shadow, clipped to the card radius', () => {
    const attention = rules(STYLE).filter((r) => r.selector === '.card.attention');
    expect(attention).toHaveLength(1);
    expect(declarations(attention[0]?.body ?? '').get('box-shadow')).toBe(
      'var(--shadow-xs),inset 0 0 0 1px var(--warning-light),inset 4px 0 0 var(--warning-base)',
    );
  });

  test('no .card.attention::before rule, top-level or in @media', () => {
    const selectors = rules(STYLE, true).map((r) => r.selector);
    expect(selectors.filter((s) => s.includes('.card.attention::before'))).toEqual([]);
  });

  test('a card following a card has 1.5rem above it, in a top-level rule', () => {
    const spacing = rules(STYLE).filter((r) => r.selector === '.card+.card');
    expect(spacing).toHaveLength(1);
    expect(declarations(spacing[0]?.body ?? '').get('margin-top')).toBe('1.5rem');
  });
});

describe('STYLE Pipeline on Home (#1139)', () => {
  test('a top-level #pipeline rule leaves 1.5rem below it', () => {
    const pipeline = rules(STYLE).filter((r) => r.selector === '#pipeline');
    expect(pipeline).toHaveLength(1);
    expect(declarations(pipeline[0]?.body ?? '').get('margin')).toBe('0 0 1.5rem');
  });

  test('on a phone the tiles are three per row, in the 720px @media block only', () => {
    expect(rules(STYLE).filter((r) => r.selector === '#pipeline .totals')).toEqual([]);
    const phone = [...STYLE.matchAll(/@media \(max-width:720px\)\{/g)].flatMap((m) => {
      const open = (m.index ?? 0) + m[0].length;
      let depth = 1;
      let j = open;
      while (j < STYLE.length && depth > 0) {
        if (STYLE[j] === '{') depth++;
        else if (STYLE[j] === '}') depth--;
        j++;
      }
      return rules(STYLE.slice(open, j - 1)).filter((r) => r.selector === '#pipeline .totals');
    });
    expect(phone).toHaveLength(1);
    expect(declarations(phone[0]?.body ?? '').get('grid-template-columns')).toBe(
      'repeat(3,minmax(0,1fr))',
    );
  });
});

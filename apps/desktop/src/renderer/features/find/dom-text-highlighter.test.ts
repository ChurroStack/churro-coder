// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { countSearchMatches } from './dom-text-highlighter';

describe('dom-text-highlighter — svg text is not searchable [plan-search/svg]', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('counts matches in normal text but skips text inside inline SVG (rendered mermaid)', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>needle in prose</p><svg><text>needle in diagram</text></svg>';
    document.body.appendChild(root);

    expect(countSearchMatches(root, 'needle')).toBe(1);
  });
});

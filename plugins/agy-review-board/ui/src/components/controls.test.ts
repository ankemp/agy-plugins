/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const controlsCss = readFileSync(resolve(import.meta.dirname, 'controls.module.css'), 'utf8');
const commentStepperCss = readFileSync(
  resolve(import.meta.dirname, 'CommentStepper.module.css'),
  'utf8',
);
const tokensCss = readFileSync(resolve(import.meta.dirname, '../styles/tokens.css'), 'utf8');

function extractRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  return match?.[1] ?? '';
}

describe('segmented control focus ring styles', () => {
  it('keeps overflow: hidden on .segmented and defines an inset :focus-visible ring on .segmentBtn', () => {
    const segmentedBlock = extractRuleBlock(controlsCss, '.segmented');
    expect(segmentedBlock).toContain('overflow: hidden;');

    const focusBlock = extractRuleBlock(controlsCss, '.segmentBtn:focus-visible');
    expect(focusBlock).toContain('position: relative;');
    expect(focusBlock).toContain('z-index: 1;');
    expect(focusBlock).toContain('outline: 2px solid var(--ui-ring);');
    expect(focusBlock).toContain('outline-offset: -2px;');
  });

  it('removes the duplicate local .scopeBtn:focus-visible workaround from CommentStepper', () => {
    expect(commentStepperCss).not.toMatch(/\.scopeBtn:focus-visible\b/);
  });

  it('defines --ui-ring for both light and dark themes', () => {
    const lightBlock = extractRuleBlock(tokensCss, ':root');
    const darkBlock = extractRuleBlock(tokensCss, ':root[data-theme="dark"]');
    expect(lightBlock).toMatch(/--ui-ring:\s*[^;]+;/);
    expect(darkBlock).toMatch(/--ui-ring:\s*[^;]+;/);
  });
});

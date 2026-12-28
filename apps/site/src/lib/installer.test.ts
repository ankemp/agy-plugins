import { describe, expect, it } from 'vitest';
import type { AgyCatalog } from 'virtual:agy-catalog';
import { renderPage } from '../render/page';
import {
  buildInstallerCommand,
  detectPlatform,
  getInstallerHref,
  getInstallerScriptUrl,
  initInstallerController,
} from './installer';

const sampleCatalog: AgyCatalog = {
  marketplaceName: 'ankemp-agy-plugins',
  owner: 'ankemp',
  repositoryUrl: 'https://github.com/ankemp/agy-plugins',
  releasesUrl: 'https://github.com/ankemp/agy-plugins/releases',
  marketplaceRawUrl: 'https://raw.githubusercontent.com/ankemp/agy-plugins/main/marketplace.json',
  installerUrls: {
    unix: 'https://ankemp.github.io/agy-plugins/install.sh',
    windows: 'https://ankemp.github.io/agy-plugins/install.ps1',
  },
  plugins: [
    {
      name: 'agy-review-board',
      displayName: 'AGY Review Board',
      version: '0.5.0',
      description: 'Review diffs.',
      zipUrl:
        'https://github.com/ankemp/agy-plugins/releases/download/agy-review-board-v0.5.0/agy-review-board-v0.5.0.zip',
      sha256: 'a'.repeat(64),
      archiveName: 'agy-review-board-v0.5.0.zip',
      installCommand:
        'curl -fsSL https://ankemp.github.io/agy-plugins/install.sh | bash -s -- agy-review-board',
      logoDataUri: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E',
      author: 'ankemp',
      suggestedPrompts: [],
    },
    {
      name: 'agy-todo',
      displayName: 'AGY Todo',
      version: '1.1.0',
      description: 'Project notes.',
      zipUrl:
        'https://github.com/ankemp/agy-plugins/releases/download/agy-todo-v1.1.0/agy-todo-v1.1.0.zip',
      sha256: 'b'.repeat(64),
      archiveName: 'agy-todo-v1.1.0.zip',
      installCommand:
        'curl -fsSL https://ankemp.github.io/agy-plugins/install.sh | bash -s -- agy-todo',
      logoDataUri: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E',
      author: 'ankemp',
      suggestedPrompts: [],
    },
    {
      name: 'agy-project-manager',
      displayName: 'AGY Project Manager',
      version: '0.3.0',
      description: 'Clean up worktrees.',
      zipUrl:
        'https://github.com/ankemp/agy-plugins/releases/download/agy-project-manager-v0.3.0/agy-project-manager-v0.3.0.zip',
      sha256: 'c'.repeat(64),
      archiveName: 'agy-project-manager-v0.3.0.zip',
      installCommand:
        'curl -fsSL https://ankemp.github.io/agy-plugins/install.sh | bash -s -- agy-project-manager',
      logoDataUri: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E',
      author: 'ankemp',
      suggestedPrompts: [],
    },
  ],
};

describe('installer helpers', () => {
  it('detects Windows vs Unix platforms from navigator metadata', () => {
    expect(detectPlatform({ platform: 'Win32', userAgent: 'Mozilla/5.0' })).toBe('windows');
    expect(
      detectPlatform({ platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64)' }),
    ).toBe('windows');
    expect(detectPlatform({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh)' })).toBe(
      'unix',
    );
    expect(detectPlatform({ platform: 'Linux x86_64', userAgent: '' })).toBe('unix');
  });

  it('builds subpath-safe installer hrefs and absolute script URLs', () => {
    expect(getInstallerHref('/agy-plugins/', 'unix')).toBe('/agy-plugins/install.sh');
    expect(getInstallerHref('/agy-plugins', 'windows')).toBe('/agy-plugins/install.ps1');
    expect(getInstallerHref('/', 'unix')).toBe('/install.sh');

    expect(getInstallerScriptUrl('/agy-plugins/', 'unix')).toBe(
      'https://ankemp.github.io/agy-plugins/install.sh',
    );
    expect(getInstallerScriptUrl('/custom', 'windows', 'https://example.test/')).toBe(
      'https://example.test/custom/install.ps1',
    );
  });

  it('formats interactive and explicit installer commands for Unix and Windows', () => {
    const unixUrl = 'https://ankemp.github.io/agy-plugins/install.sh';
    const winUrl = 'https://ankemp.github.io/agy-plugins/install.ps1';

    expect(buildInstallerCommand('unix', unixUrl, [])).toBe(`curl -fsSL ${unixUrl} | bash`);
    expect(buildInstallerCommand('unix', unixUrl, ['agy-review-board', 'agy-todo'])).toBe(
      `curl -fsSL ${unixUrl} | bash -s -- agy-review-board agy-todo`,
    );
    expect(buildInstallerCommand('windows', winUrl, [])).toBe(`irm ${winUrl} | iex`);
    expect(buildInstallerCommand('windows', winUrl, ['agy-todo'])).toBe(
      `& ([scriptblock]::Create((irm ${winUrl}))) agy-todo`,
    );
  });

  it('syncs OS switchers, plugin checkboxes, select-all/clear, and cleans up listeners', () => {
    const root = document.createElement('div');
    root.innerHTML = renderPage(sampleCatalog, '/agy-plugins/', 'light');

    const cleanup = initInstallerController(root, {
      baseUrl: '/agy-plugins/',
      orderedPluginNames: ['agy-review-board', 'agy-todo', 'agy-project-manager'],
      initialPlatform: 'unix',
    });

    const mainCmd = root.querySelector<HTMLElement>('[data-installer-command]')!;
    const mainCopy = root.querySelector<HTMLButtonElement>('[data-installer-copy]')!;
    const sourceLink = root.querySelector<HTMLAnchorElement>('[data-installer-source]')!;
    const summary = root.querySelector<HTMLElement>('[data-installer-summary]')!;
    const selectAll = root.querySelector<HTMLButtonElement>('[data-installer-select-all]')!;
    const clearBtn = root.querySelector<HTMLButtonElement>('[data-installer-clear]')!;
    const todoCheckbox = root.querySelector<HTMLInputElement>('[data-plugin-select="agy-todo"]')!;
    const winBtn = root.querySelector<HTMLButtonElement>(
      '#install [data-installer-platform="windows"]',
    )!;
    const todoCmd = root.querySelector<HTMLElement>('[data-plugin-command="agy-todo"]')!;
    const todoCopy = root.querySelector<HTMLButtonElement>('[data-plugin-copy="agy-todo"]')!;

    expect(mainCmd.textContent).toBe(
      'curl -fsSL https://ankemp.github.io/agy-plugins/install.sh | bash',
    );
    expect(clearBtn.disabled).toBe(true);
    expect(selectAll.disabled).toBe(false);

    todoCheckbox.checked = true;
    todoCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    expect(mainCmd.textContent).toBe(
      'curl -fsSL https://ankemp.github.io/agy-plugins/install.sh | bash -s -- agy-todo',
    );
    expect(mainCopy.getAttribute('data-copy-text')).toBe(mainCmd.textContent);
    expect(summary.textContent).toBe('Installing 1 selected: agy-todo');
    expect(clearBtn.disabled).toBe(false);

    winBtn.click();
    expect(mainCmd.textContent).toBe(
      '& ([scriptblock]::Create((irm https://ankemp.github.io/agy-plugins/install.ps1))) agy-todo',
    );
    expect(mainCopy.getAttribute('data-copy-text')).toBe(mainCmd.textContent);
    expect(sourceLink.getAttribute('href')).toBe('/agy-plugins/install.ps1');
    expect(sourceLink.textContent).toBe('install.ps1');
    expect(todoCmd.textContent).toBe(
      '& ([scriptblock]::Create((irm https://ankemp.github.io/agy-plugins/install.ps1))) agy-todo',
    );
    expect(todoCopy.getAttribute('data-copy-text')).toBe(todoCmd.textContent);

    const allToggleButtons = Array.from(
      root.querySelectorAll<HTMLButtonElement>('[data-installer-platform]'),
    );
    for (const btn of allToggleButtons) {
      expect(btn.getAttribute('aria-pressed')).toBe(
        String(btn.getAttribute('data-installer-platform') === 'windows'),
      );
    }

    selectAll.click();
    expect(mainCmd.textContent).toBe(
      '& ([scriptblock]::Create((irm https://ankemp.github.io/agy-plugins/install.ps1))) agy-review-board agy-todo agy-project-manager',
    );
    expect(selectAll.disabled).toBe(true);

    clearBtn.click();
    expect(mainCmd.textContent).toBe('irm https://ankemp.github.io/agy-plugins/install.ps1 | iex');
    expect(summary.textContent).toBe('Interactive picker (or check plugins below)');
    expect(clearBtn.disabled).toBe(true);
    expect(selectAll.disabled).toBe(false);

    cleanup();

    todoCheckbox.checked = true;
    todoCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    expect(mainCmd.textContent).toBe('irm https://ankemp.github.io/agy-plugins/install.ps1 | iex');
  });
});

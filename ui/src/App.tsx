import { useEffect, useState } from 'react';
import { PatchDiff } from '@pierre/diffs/react';
import { initAuthFromUrl } from './api/client';
import type { DiffTheme, DiffViewStyle } from './api/types';
import {
  ANNOTATION_SLOT_MODE,
  DiffWorkerProvider,
  buildBaseDiffOptions,
} from './lib/pierreConfig';

const SAMPLE_PATCH = `diff --git a/src/example.ts b/src/example.ts
index 1111111..2222222 100644
--- a/src/example.ts
+++ b/src/example.ts
@@ -1,4 +1,5 @@
 export function greet(name: string): string {
-  return "Hello, " + name;
+  const trimmed = name.trim();
+  return \`Hello, \${trimmed || "world"}!\`;
 }
`;

function detectInitialTheme(): DiffTheme {
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark';
  }
  return 'light';
}

export function App() {
  const [auth, setAuth] = useState<{
    conversationId: string | null;
    repoRoot: string | null;
    hasToken: boolean;
  }>({ conversationId: null, repoRoot: null, hasToken: false });
  const [theme, setTheme] = useState<DiffTheme>(detectInitialTheme);
  const [viewStyle, setViewStyle] = useState<DiffViewStyle>('split');

  useEffect(() => {
    setAuth(initAuthFromUrl());
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  return (
    <DiffWorkerProvider>
      <div className="spike-shell">
        <header className="spike-header">
          <div>
            <h1 className="spike-title">AGY Review Board</h1>
            <div className="spike-meta">
              auth: {auth.hasToken ? 'token loaded' : 'no token'} · slot mode:{' '}
              {ANNOTATION_SLOT_MODE}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              onClick={() =>
                setViewStyle((prev) => (prev === 'split' ? 'unified' : 'split'))
              }
            >
              {viewStyle === 'split' ? 'Unified' : 'Split'}
            </button>
            <button
              type="button"
              onClick={() =>
                setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))
              }
            >
              {theme === 'light' ? 'Dark' : 'Light'}
            </button>
          </div>
        </header>

        <p className="spike-note">
          Scaffold placeholder verifying <code>@pierre/diffs</code>{' '}
          <code>shiki-js</code> worker bundling (zero WASM).
        </p>

        <div className="spike-diff-card">
          <PatchDiff
            patch={SAMPLE_PATCH}
            options={buildBaseDiffOptions(theme, viewStyle, {
              enableLineSelection: true,
            })}
          />
        </div>
      </div>
    </DiffWorkerProvider>
  );
}

export default App;

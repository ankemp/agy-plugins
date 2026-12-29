import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';
import { ALLOWED_LOGO_EXTENSIONS, validateLogoFile } from './logo.mjs';

export { ALLOWED_LOGO_EXTENSIONS, validateLogoFile };

export const DEFAULT_MAX_HTML_BYTES = 10 * 1024 * 1024;
export const CREATE_REQUIRE_BANNER =
  "import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);";

const ALLOWED_MANIFEST_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
]);

const DEFAULT_COPY_EXCLUDES = new Set(['.DS_Store', '__pycache__']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Remove directory if present and recreate it empty. */
export function cleanDir(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
  fs.mkdirSync(dirPath, { recursive: true });
}

/** Ensure a directory exists. */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Recursively copy a file or directory, skipping noisy metadata files.
 * @param {string} src
 * @param {string} dest
 * @param {{ exclude?: Iterable<string> }} [options]
 */
export function copyFiltered(src, dest, options = {}) {
  const excluded = new Set(options.exclude ?? DEFAULT_COPY_EXCLUDES);
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (excluded.has(entry)) continue;
      copyFiltered(path.join(src, entry), path.join(dest, entry), { exclude: excluded });
    }
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

/**
 * Bundle a Node ESM entrypoint (MCP server, sidecar main, hook script) with esbuild.
 * @param {object} opts
 * @param {string} opts.entryPoint
 * @param {string} opts.outfile
 * @param {string[]} [opts.external]
 * @param {string | null} [opts.banner]
 * @param {string} [opts.target]
 * @param {boolean} [opts.minify]
 * @param {boolean} [opts.sourcemap]
 * @param {boolean} [opts.executable]
 */
export async function bundleNodeEntry({
  entryPoint,
  outfile,
  external = [],
  banner = CREATE_REQUIRE_BANNER,
  target = 'node22',
  minify = false,
  sourcemap = false,
  executable = false,
}) {
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target,
    outfile,
    external,
    minify,
    sourcemap,
    ...(banner ? { banner: { js: banner } } : {}),
  });
  if (executable) {
    fs.chmodSync(outfile, 0o755);
  }
  return result;
}

/**
 * Bundle a browser entrypoint (e.g. CM6 vendor bundle) with esbuild.
 * @param {object} opts
 * @param {string} opts.entryPoint
 * @param {string} opts.outfile
 * @param {'iife' | 'esm'} [opts.format]
 * @param {string} [opts.globalName]
 * @param {string[]} [opts.target]
 * @param {boolean} [opts.minify]
 * @param {string} [opts.banner]
 */
export async function bundleBrowserEntry({
  entryPoint,
  outfile,
  format = 'iife',
  globalName,
  target = ['es2022'],
  minify = true,
  banner,
}) {
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  return esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'browser',
    format,
    ...(globalName ? { globalName } : {}),
    target,
    minify,
    outfile,
    ...(banner ? { banner: { js: banner } } : {}),
  });
}

/**
 * Validate that an HTML file exists, is under maxBytes, and has no external script/stylesheet links.
 * @param {string} htmlPath
 * @param {{ maxBytes?: number }} [options]
 * @returns {string[]} errors
 */
export function validateSelfContainedHtml(htmlPath, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_HTML_BYTES;
  const errors = [];
  if (!fs.existsSync(htmlPath)) {
    return [`Missing self-contained HTML file: ${htmlPath}`];
  }
  const buf = fs.readFileSync(htmlPath);
  if (buf.length === 0) {
    errors.push(`HTML file is empty: ${htmlPath}`);
  }
  if (buf.length >= maxBytes) {
    errors.push(`HTML file exceeds ${maxBytes} bytes (${buf.length} bytes): ${htmlPath}`);
  }
  const html = buf.toString('utf8');
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    errors.push(`HTML file contains external <script src=...>: ${htmlPath}`);
  }
  if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html)) {
    errors.push(`HTML file contains external <link rel="stylesheet">: ${htmlPath}`);
  }
  if (/<link\b[^>]*\bhref\s*=\s*["']https?:/i.test(html)) {
    errors.push(`HTML file contains external http(s) <link href>: ${htmlPath}`);
  }
  return errors;
}

/**
 * Build a single-file self-contained HTML bundle by inlining CSS and esbuild-bundled JS
 * into template.html placeholders (`/*__INLINE_CSS__* /` and `/*__INLINE_JS__* /`).
 */
export async function buildInlineHtml({
  templatePath,
  cssPath,
  entryPoint,
  outPath,
  maxBytes = DEFAULT_MAX_HTML_BYTES,
  target = ['es2022'],
  minify = true,
}) {
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    minify,
    write: false,
    target,
  });

  const jsCode = result.outputFiles[0].text;
  const template = fs.readFileSync(templatePath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');

  const safeCss = css.replace(/<\/style/gi, '<\\/style');
  const safeJs = jsCode.replace(/<\/script/gi, '<\\/script');

  if (!template.includes('/*__INLINE_CSS__*/')) {
    throw new Error(`Template missing /*__INLINE_CSS__*/ placeholder: ${templatePath}`);
  }
  if (!template.includes('/*__INLINE_JS__*/')) {
    throw new Error(`Template missing /*__INLINE_JS__*/ placeholder: ${templatePath}`);
  }

  const outputHtml = template
    .replace('/*__INLINE_CSS__*/', () => safeCss)
    .replace('/*__INLINE_JS__*/', () => safeJs);

  const byteSize = Buffer.byteLength(outputHtml, 'utf8');
  if (byteSize === 0 || byteSize >= maxBytes) {
    throw new Error(
      `Built HTML byte size out of bounds (0 < ${byteSize} < ${maxBytes}): ${outPath}`,
    );
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, outputHtml, 'utf8');

  const htmlErrors = validateSelfContainedHtml(outPath, { maxBytes });
  if (htmlErrors.length > 0) {
    throw new Error(htmlErrors.join('\n'));
  }
  return { outPath, byteSize };
}

/**
 * Find any `node_modules` directory nested inside `rootDir`.
 * @param {string} rootDir
 * @returns {string[]}
 */
function findNodeModules(rootDir) {
  const found = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.name === 'node_modules') {
        found.push(fullPath);
      } else {
        stack.push(fullPath);
      }
    }
  }
  return found;
}

/**
 * Validate a built plugin directory against strict monorepo packaging rules.
 * @param {string} pluginDir
 * @param {object} [options]
 * @param {string[]} [options.requiredFiles]
 * @param {string[]} [options.selfContainedHtmlFiles]
 * @param {boolean} [options.requirePluginRootInMcp]
 * @param {number} [options.maxHtmlBytes]
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validatePluginBundle(pluginDir, options = {}) {
  const errors = [];
  const warnings = [];
  const requiredFiles = options.requiredFiles ?? [];
  const selfContainedHtmlFiles = options.selfContainedHtmlFiles ?? [];
  const requirePluginRootInMcp = options.requirePluginRootInMcp ?? true;

  if (!fs.existsSync(pluginDir) || !fs.statSync(pluginDir).isDirectory()) {
    return {
      ok: false,
      errors: [`Plugin bundle directory does not exist: ${pluginDir}`],
      warnings,
    };
  }

  for (const nm of findNodeModules(pluginDir)) {
    errors.push(`Bundled plugin must not contain node_modules: ${path.relative(pluginDir, nm)}`);
  }

  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    errors.push('Missing plugin.json');
  } else {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`Invalid JSON in plugin.json: ${err.message}`);
    }
    if (manifest !== undefined) {
      if (!isPlainObject(manifest)) {
        errors.push('plugin.json must be a JSON object');
      } else {
        for (const key of Object.keys(manifest)) {
          if (!ALLOWED_MANIFEST_KEYS.has(key)) {
            warnings.push(`Unexpected plugin.json field: ${key}`);
          }
        }
        for (const field of ['name', 'displayName', 'version', 'description', 'logo']) {
          if (typeof manifest[field] !== 'string' || manifest[field].trim() === '') {
            errors.push(`plugin.json missing required non-empty string field: ${field}`);
          }
        }
        if (typeof manifest.name === 'string' && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name)) {
          errors.push(`plugin.json name must be kebab-case: ${manifest.name}`);
        }
        if (manifest.suggestedPrompts !== undefined) {
          if (!Array.isArray(manifest.suggestedPrompts)) {
            errors.push('plugin.json suggestedPrompts must be an array');
          } else {
            if (manifest.suggestedPrompts.length > 3) {
              errors.push('plugin.json suggestedPrompts must have at most 3 items');
            }
            for (const p of manifest.suggestedPrompts) {
              if (typeof p !== 'string' || p.trim() === '') {
                errors.push('plugin.json suggestedPrompts entries must be non-empty strings');
              }
            }
          }
        }
        if (typeof manifest.logo === 'string' && manifest.logo.trim() !== '') {
          const logoCheck = validateLogoFile(pluginDir, manifest.logo);
          if (!logoCheck.ok) {
            errors.push(`plugin.json ${logoCheck.error}`);
          }
        }
      }
    }
  }

  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  if (fs.existsSync(mcpPath)) {
    let mcp;
    try {
      mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    } catch (err) {
      errors.push(`Invalid JSON in mcp_config.json: ${err.message}`);
    }
    if (mcp !== undefined) {
      if (
        !isPlainObject(mcp) ||
        !isPlainObject(mcp.mcpServers) ||
        Object.keys(mcp.mcpServers).length === 0
      ) {
        errors.push('mcp_config.json must contain a non-empty mcpServers object');
      } else {
        const serialized = JSON.stringify(mcp);
        if (requirePluginRootInMcp && !serialized.includes('${PLUGIN_ROOT}')) {
          errors.push('mcp_config.json must use ${PLUGIN_ROOT} for plugin-local server paths');
        }
        for (const [serverName, def] of Object.entries(mcp.mcpServers)) {
          if (!isPlainObject(def)) {
            errors.push(`mcp_config.json server "${serverName}" must be an object`);
            continue;
          }
          if (isPlainObject(def.env)) {
            for (const [k, v] of Object.entries(def.env)) {
              if (/(TOKEN|SECRET|PASSWORD)/i.test(k)) {
                if (typeof v !== 'string' || !/^\$\{[A-Z0-9_]+\}$/.test(v)) {
                  errors.push(
                    `mcp_config.json server "${serverName}" env "${k}" must reference a \${VAR} placeholder`,
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  for (const rel of requiredFiles) {
    const abs = path.join(pluginDir, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
      errors.push(`Missing or empty required bundle file: ${rel}`);
    }
  }

  for (const rel of selfContainedHtmlFiles) {
    const abs = path.join(pluginDir, rel);
    errors.push(...validateSelfContainedHtml(abs, { maxBytes: options.maxHtmlBytes }));
  }

  return {
    ok: errors.length === 0 && warnings.length === 0,
    errors,
    warnings,
  };
}

/**
 * Run `agy plugin validate` on a built plugin directory or marketplace.json.
 * @param {string} target
 * @param {{ strict?: boolean }} [options]
 */
export function runAgyValidate(target, options = {}) {
  const strict = options.strict ?? true;
  const args = ['plugin', 'validate', ...(strict ? ['--strict'] : []), target];
  const res = spawnSync('agy', args, { stdio: 'inherit' });
  if (res.error) {
    throw new Error(`Failed to execute agy CLI: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`agy ${args.join(' ')} failed with exit code ${res.status}`);
  }
}

/**
 * Assert bundle validation + `agy plugin validate --strict` pass, exiting non-zero on failure.
 */
export function assertValidPluginBundle(pluginDir, options = {}) {
  const report = validatePluginBundle(pluginDir, options);
  if (!report.ok) {
    for (const err of report.errors) console.error(`[ERROR] ${err}`);
    for (const warn of report.warnings) console.error(`[WARN]  ${warn}`);
    throw new Error(`Bundle validation failed for ${pluginDir}`);
  }
  console.log(`Bundle validation passed: ${pluginDir}`);
  if (options.runAgy === false) return;
  if (process.env.AGY_SKIP_CLI_VALIDATE === '1') {
    console.log(`Skipping agy CLI validation (AGY_SKIP_CLI_VALIDATE=1): ${pluginDir}`);
    return;
  }
  runAgyValidate(pluginDir, { strict: options.strict ?? true });
}

/**
 * Run a plugin build script in one-shot or debounced `--watch` mode.
 * @param {object} opts
 * @param {string} opts.name
 * @param {() => Promise<unknown>} opts.build
 * @param {string} opts.pluginRoot
 * @param {string[]} opts.watchPaths
 * @param {number} [opts.debounceMs]
 * @param {string[]} [opts.argv]
 * @returns {Promise<{ close: () => void, watchers: fs.FSWatcher[] } | undefined>}
 */
export async function runPluginBuildCli({
  name,
  build,
  pluginRoot,
  watchPaths,
  debounceMs = 150,
  argv = process.argv,
}) {
  if (!argv.includes('--watch')) {
    await build();
    return undefined;
  }

  await build();
  let timer = null;
  let closed = false;
  const trigger = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = null;
      if (closed) return;
      try {
        await build();
      } catch (err) {
        console.error(err);
      }
    }, debounceMs);
  };

  /** @type {fs.FSWatcher[]} */
  const watchers = [];
  try {
    for (const rel of watchPaths) {
      watchers.push(fs.watch(path.join(pluginRoot, rel), { recursive: true }, trigger));
    }
  } catch (err) {
    closed = true;
    clearTimeout(timer);
    for (const watcher of watchers) {
      watcher.close();
    }
    throw err;
  }

  console.log(`Watching ${name} for changes...`);
  return {
    watchers,
    close() {
      closed = true;
      clearTimeout(timer);
      timer = null;
      for (const watcher of watchers) {
        watcher.close();
      }
    },
  };
}

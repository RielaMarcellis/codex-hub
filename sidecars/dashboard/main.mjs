#!/usr/bin/env node
// Codex Hub Official Antigravity Sidecar Dashboard Server (`sidecars/dashboard/main.mjs`)
// Zero dependencies. Loopback-only HTTP server with strict token authentication on all /api/*
// routes, host credential exchange on /, exact-port Origin checks, hardened postMessage &
// same-origin fetch shim, trusted Windows Explorer reveal, and manifest-aware hot-reload.

import { createServer } from 'node:http';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  getActiveDashboardState,
  getAgyConversationTranscript,
  getSessionDetail,
  getFilePreviewOrDiff,
  archiveCodexSession,
  unarchiveCodexSession,
  deleteCodexSession,
  inspectCodexEnvironment,
  startCodexOAuthLogin,
  configureCodexApiKey,
  isOAuthLoginRunning,
  cancelOAuthLoginAsync,
  listDashboardJobs,
  cancelCodexJob,
} from '../../scripts/lib-codex-native.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const MAIN_MJS_PATH = resolve(__dirname, 'main.mjs');
const INDEX_HTML_PATH = resolve(__dirname, 'index.html');
const CORE_LIB_PATH = resolve(PLUGIN_ROOT, 'scripts', 'lib-codex-native.mjs');
const MANIFEST_JSON_PATH = resolve(PLUGIN_ROOT, '.codex-hub-manifest.json');
const MANIFEST_VERIFY_RELS = [
  'sidecars/dashboard/main.mjs',
  'sidecars/dashboard/index.html',
  'scripts/lib-codex-native.mjs',
];

const PLUGIN_ID = 'codex-hub';
const MAX_JSON_BODY_BYTES = 256 * 1024;
const WATCH_INTERVAL_MS = 2500;
const RELOAD_DEBOUNCE_MS = 600;

const PRELOAD_SHIM_JS = `(function() {
  'use strict';
  var injectedCfg =
    typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' &&
    window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
      ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
      : null;
  var rawSearch =
    typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
    window.__ANTIGRAVITY_SIDECAR_SEARCH__
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : (window.location.search || '');
  var search = rawSearch && !rawSearch.startsWith('?') ? ('?' + rawSearch) : rawSearch;
  var params = new URLSearchParams(search);
  var boot = (window.__SIDECAR_BOOT__ && typeof window.__SIDECAR_BOOT__ === 'object') ? window.__SIDECAR_BOOT__ : {};
  // Prefer host gateway token (SafeContentFrame config / URL query) or authenticated __SIDECAR_BOOT__ token
  // so Antigravity's local reverse-proxy gateway validates X-Sidecar-Token without returning HTTP 401.
  var apiToken =
    (injectedCfg && typeof injectedCfg.token === 'string' && injectedCfg.token.trim()) ||
    (params.get('token') || '').trim() ||
    (typeof boot.token === 'string' ? boot.token.trim() : '');
  var conversationId =
    (injectedCfg && typeof injectedCfg.conversationId === 'string' && injectedCfg.conversationId.trim()) ||
    (typeof boot.conversationId === 'string' && boot.conversationId.trim()) ||
    (params.get('conversationId') || '').trim();
  var workspaceUris = [];
  var wsListeners = new Set();

  var CSS_VAR_KEY_RE = /^--[a-zA-Z0-9_-]{1,64}$/;
  var UNSAFE_CSS_VAL_RE = /[;{}<>]|url\\s*\\(|expression\\s*\\(|@import/i;
  var CONV_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
  var TRUSTED_HOST_ORIGIN_RE = /^(?:vscode-webview|plugin|app|antigravity|vscode-file|sidecar):\\/\\/[a-z0-9._-]+$/i;
  var LOOPBACK_ORIGIN_RE = /^https?:\\/\\/(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::\\d{1,5})?$/i;

  function isPlainObject(val) {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
  }

  function isAllowedMessageOrigin(origin) {
    if (typeof origin !== 'string' || !origin) return false;
    if (origin === 'null') return window.location.origin === 'null';
    if (origin === window.location.origin) return true;
    return TRUSTED_HOST_ORIGIN_RE.test(origin) || LOOPBACK_ORIGIN_RE.test(origin);
  }

  function isTrustedMessageSource(source, origin) {
    if (!source) return false;
    var isEmbedded = Boolean(window.parent && window.parent !== window);
    if (isEmbedded) {
      if (source !== window.parent) return false;
      return isAllowedMessageOrigin(origin);
    }
    return source === window && origin === window.location.origin;
  }

  function inferThemeFromColor(raw) {
    if (!raw || typeof raw !== 'string') return '';
    var hex = raw.trim();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
    if (!m) return '';
    var h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16);
    var g = parseInt(h.slice(2, 4), 16);
    var b = parseInt(h.slice(4, 6), 16);
    var luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luma > 0.58 ? 'light' : 'dark';
  }

  function applyThemePayload(payload) {
    if (!isPlainObject(payload)) return;
    var vars = isPlainObject(payload.cssVariables)
      ? payload.cssVariables
      : (isPlainObject(payload.variables) ? payload.variables : {});
    var sanitizedVars = {};
    Object.keys(vars).forEach(function(key) {
      if (!CSS_VAR_KEY_RE.test(key)) return;
      var rawVal = vars[key];
      if (typeof rawVal !== 'string') return;
      var trimmed = rawVal.trim();
      if (!trimmed || trimmed.length > 200 || UNSAFE_CSS_VAL_RE.test(trimmed)) return;
      sanitizedVars[key] = trimmed;
      document.documentElement.style.setProperty(key, trimmed);
    });
    var rawTheme = typeof payload.theme === 'string' && payload.theme.length <= 32
      ? payload.theme.toLowerCase().trim()
      : '';
    var normalized = '';
    if (rawTheme.indexOf('light') !== -1) normalized = 'light';
    else if (rawTheme.indexOf('dark') !== -1) normalized = 'dark';
    else {
      normalized = inferThemeFromColor(
        sanitizedVars['--background'] ||
        sanitizedVars['--color-background-primary'] ||
        sanitizedVars['--vscode-editor-background'] ||
        ''
      );
    }
    if (normalized) {
      document.documentElement.setAttribute('data-theme', normalized);
      document.documentElement.style.colorScheme = normalized;
    }
    window.dispatchEvent(new CustomEvent('codex-hub-theme', { detail: { theme: normalized, cssVariables: sanitizedVars } }));
  }

  window.addEventListener('message', function(event) {
    if (!event || !isTrustedMessageSource(event.source, event.origin)) return;
    var msg = event.data;
    if (!isPlainObject(msg) || typeof msg.type !== 'string') return;

    if (msg.type === 'theme-change') {
      var themePayload = isPlainObject(msg.payload) ? msg.payload : msg;
      applyThemePayload(themePayload);
    } else if (msg.type === 'workspace-change') {
      var wsPayload = isPlainObject(msg.payload) ? msg.payload : msg;
      if (!Array.isArray(wsPayload.workspaceUris)) return;
      var filtered = [];
      for (var i = 0; i < wsPayload.workspaceUris.length && filtered.length < 64; i++) {
        var uri = wsPayload.workspaceUris[i];
        if (typeof uri === 'string' && uri.length > 0 && uri.length <= 1024) {
          filtered.push(uri);
        }
      }
      workspaceUris = filtered;
      wsListeners.forEach(function(fn) {
        try { fn(workspaceUris.slice()); } catch (_) {}
      });
      window.dispatchEvent(new CustomEvent('codex-hub-workspace', { detail: { workspaceUris: workspaceUris.slice() } }));
    } else if (msg.type === 'conversation-change' || msg.type === 'context-change') {
      var convPayload = isPlainObject(msg.payload) ? msg.payload : msg;
      var rawConvId = convPayload.conversationId;
      if (typeof rawConvId !== 'string') return;
      var nextConvId = rawConvId.trim();
      if (nextConvId !== '' && !CONV_ID_RE.test(nextConvId)) return;
      if (nextConvId !== conversationId) {
        conversationId = nextConvId;
        if (window.sidecar) window.sidecar.conversationId = conversationId;
        window.dispatchEvent(new CustomEvent('codex-hub-conversation', { detail: { conversationId: conversationId } }));
      }
    }
  });

  function resolveSameOriginApiUrl(inputUrl) {
    if (typeof inputUrl !== 'string') return null;
    var raw = inputUrl.trim();
    // Only allow relative /api/... paths (reject absolute URLs and protocol-relative //...)
    if (!raw.startsWith('/api/') || raw.startsWith('//')) return null;
    try {
      var baseOrigin =
        window.location.origin && window.location.origin !== 'null'
          ? window.location.origin
          : 'http://127.0.0.1';
      var parsed = new URL(raw, baseOrigin);
      if (parsed.origin !== baseOrigin) return null;
      if (!parsed.pathname.startsWith('/api/')) return null;
      return parsed.pathname + parsed.search;
    } catch (_) {
      return null;
    }
  }

  var origFetch =
    window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch.bind(window.sidecar)
      : window.fetch.bind(window);

  function secureApiFetch(url, options) {
    var safeApiPath = resolveSameOriginApiUrl(url);
    if (!safeApiPath) {
      return Promise.reject(
        new TypeError('ERR_FORBIDDEN_FETCH_URL: Authenticated sidecar fetch only permits relative same-origin /api/* paths')
      );
    }
    var init = Object.assign({}, options || {});
    var headers = new Headers(init.headers || {});
    headers.delete('X-Sidecar-Token');
    if (apiToken) headers.set('X-Sidecar-Token', apiToken);
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    init.headers = headers;
    init.credentials = 'same-origin';
    init.redirect = 'error';
    return origFetch(safeApiPath, init);
  }

  function createUiFallback() {
    return {
      toggleAuxPane: function(request) {
        try {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'toggle-aux-pane', payload: request || {} }, '*');
          }
        } catch (_) {}
      }
    };
  }

  if (!window.sidecar) {
    window.sidecar = {
      conversationId: conversationId,
      fetch: secureApiFetch,
      __codexFetch: secureApiFetch,
      getWorkspaceUris: function() { return Promise.resolve(workspaceUris.slice()); },
      onWorkspaceChange: function(fn) {
        if (typeof fn !== 'function') return function() {};
        wsListeners.add(fn);
        return function() { wsListeners.delete(fn); };
      },
      ui: createUiFallback()
    };
  } else {
    window.sidecar.__codexFetch = secureApiFetch;
    if (!window.sidecar.conversationId && conversationId) {
      window.sidecar.conversationId = conversationId;
    }
    if (!window.sidecar.ui) {
      window.sidecar.ui = createUiFallback();
    } else if (typeof window.sidecar.ui.toggleAuxPane !== 'function') {
      window.sidecar.ui.toggleAuxPane = createUiFallback().toggleAuxPane;
    }
  }
})();`;

function safeCompareTokens(candidate, expected) {
  if (!candidate || !expected) return false;
  const a = Buffer.from(String(candidate), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isLoopbackHostHeader(hostHeader) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(String(hostHeader || '').trim());
}

function isAllowedOriginHeader(originHeader) {
  if (originHeader === undefined) return true; // Non-browser clients may omit Origin.
  const orig = String(originHeader).trim();
  // Antigravity Desktop SafeContentFrame (blob:/srcdoc) may emit Origin: null;
  // all /api/* routes still strictly require a valid 256-bit X-Sidecar-Token.
  if (!orig || orig.toLowerCase() === 'null') return true;
  if (/^(?:vscode-webview|vscode-file|sidecar|plugin|app|antigravity):\/\/[a-z0-9._-]+$/i.test(orig)) {
    return true;
  }
  try {
    const parsed = new URL(orig);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const hostLower = parsed.hostname.toLowerCase();
    if (hostLower !== '127.0.0.1' && hostLower !== 'localhost' && hostLower !== '[::1]') {
      return false;
    }
    return parsed.pathname === '/' && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

function injectBootIntoHtml(rawHtml, token, conversationId = '', { preloadToken = token } = {}) {
  const bootPayload = JSON.stringify({ token, conversationId }).replace(/</g, '\\u003c');
  const bootScript = `<script>window.__SIDECAR_BOOT__=${bootPayload};</script>`;
  const preloadTagRe = /<script\b[^>]*\bsrc=(["'])\/preload\.js\1[^>]*>/i;
  let html;
  if (preloadTagRe.test(rawHtml)) {
    html = rawHtml.replace(preloadTagRe, (match) => `${bootScript}\n  ${match}`);
  } else if (rawHtml.includes('</head>')) {
    html = rawHtml.replace('</head>', `${bootScript}\n</head>`);
  } else {
    html = `${bootScript}\n${rawHtml}`;
  }
  const effectivePreloadToken = typeof preloadToken === 'string' ? preloadToken.trim() : '';
  if (effectivePreloadToken) {
    html = html.replace(
      /src=(["'])\/preload\.js\1/g,
      `src=$1/preload.js?token=${encodeURIComponent(effectivePreloadToken)}$1`,
    );
  }
  return html;
}

function sendJson(res, status, payload) {
  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Length': String(bodyBuf.length),
  });
  res.end(bodyBuf);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('ERR_BODY_TOO_LARGE: JSON request body exceeds limit');
        err.statusCode = 413;
        rejectPromise(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolvePromise(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (err) {
        const parseErr = new Error(`ERR_INVALID_JSON: ${err?.message || String(err)}`);
        parseErr.statusCode = 400;
        rejectPromise(parseErr);
      }
    });
    req.on('error', rejectPromise);
  });
}

function spawnDetachedVerified(spawnImpl, executable, args, spawnOptions) {
  return new Promise((resolveSpawn) => {
    let child;
    try {
      child = spawnImpl(executable, args, spawnOptions);
    } catch (err) {
      resolveSpawn({ ok: false, status: 500, error: `Failed to spawn file manager: ${err?.message || String(err)}` });
      return;
    }
    if (!child || typeof child.once !== 'function') {
      resolveSpawn({ ok: true });
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off?.('spawn', onSpawn);
      child.off?.('error', onError);
      resolveSpawn(result);
    };
    const onSpawn = () => {
      child.unref?.();
      finish({ ok: true });
    };
    const onError = (err) => {
      finish({ ok: false, status: 500, error: `Failed to launch file manager: ${err?.message || String(err)}` });
    };
    const timer = setTimeout(() => {
      child.unref?.();
      finish({ ok: false, status: 500, error: 'Timed out waiting for file manager process to spawn' });
    }, 3000);
    timer.unref?.();
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

function isPathContainedInRoot(canonicalRoot, canonicalTarget, { allowEqual = false } = {}) {
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const rootNorm = norm(canonicalRoot);
  const targetNorm = norm(canonicalTarget);
  if (rootNorm === targetNorm) return allowEqual;
  const rel = relative(rootNorm, targetNorm);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) {
    return false;
  }
  return true;
}

async function revealPathInFileManager(absPath, sessionCwd, spawnImpl = spawn) {
  if (!sessionCwd || typeof sessionCwd !== 'string') {
    return {
      ok: false,
      status: 403,
      error: 'ERR_MISSING_WORKSPACE_ROOT: Session workspace root is required for reveal-file',
    };
  }
  const normalizedRoot = resolve(sessionCwd);
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(normalizedRoot);
  } catch (err) {
    return {
      ok: false,
      status: 403,
      error: `Unable to canonicalize session workspace root: ${err?.message || String(err)}`,
    };
  }

  const normalized = resolve(String(absPath || ''));
  const exists = existsSync(normalized);
  const parentDir = dirname(normalized);
  const targetExists = exists || existsSync(parentDir);
  if (!targetExists) {
    return { ok: false, status: 404, error: 'File and parent directory no longer exist on disk' };
  }

  let canonicalTarget;
  try {
    canonicalTarget = realpathSync(exists ? normalized : parentDir);
  } catch (err) {
    return {
      ok: false,
      status: 403,
      error: `Unable to canonicalize target path: ${err?.message || String(err)}`,
    };
  }

  // Final root-containment check right before spawning file manager (closes symlink-race gap)
  if (!isPathContainedInRoot(canonicalRoot, canonicalTarget, { allowEqual: !exists })) {
    return {
      ok: false,
      status: 403,
      error: 'ERR_PATH_ESCAPE: Canonical reveal path escapes session workspace root',
    };
  }

  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const explorerExe = win32.join(systemRoot, 'explorer.exe');
    if (!existsSync(explorerExe)) {
      return { ok: false, status: 500, error: `Trusted Windows Explorer not found at ${explorerExe}` };
    }
    const safePath = canonicalTarget.replace(/"/g, '');
    const winPath = win32.normalize(safePath);
    const args = exists ? [`/select,"${winPath}"`] : [`"${winPath}"`];
    const spawned = await spawnDetachedVerified(spawnImpl, explorerExe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true,
    });
    if (!spawned.ok) return spawned;
    return { ok: true, revealed: exists ? 'file' : 'parent', absPath: winPath };
  }

  if (process.platform === 'darwin') {
    const args = exists ? ['-R', canonicalTarget] : [canonicalTarget];
    const spawned = await spawnDetachedVerified(spawnImpl, '/usr/bin/open', args, {
      detached: true,
      stdio: 'ignore',
    });
    if (!spawned.ok) return spawned;
    return { ok: true, revealed: exists ? 'file' : 'parent', absPath: canonicalTarget };
  }

  const spawned = await spawnDetachedVerified(spawnImpl, 'xdg-open', [canonicalTarget], {
    detached: true,
    stdio: 'ignore',
  });
  if (!spawned.ok) return spawned;
  return { ok: true, revealed: 'parent', absPath: canonicalTarget };
}

function resolveErrorStatus(result, fallback = 400) {
  if (result && Number.isInteger(result.status) && result.status >= 400 && result.status < 600) {
    return result.status;
  }
  const code = typeof result?.errorCode === 'string' ? result.errorCode : '';
  if (code === 'ERR_JOB_NOT_FOUND') return 404;
  if (
    code === 'ERR_JOB_ALREADY_TERMINAL' ||
    code === 'ERR_PID_START_TIME_MISMATCH' ||
    code === 'ERR_SESSION_HAS_ACTIVE_JOB'
  ) {
    return 409;
  }
  const msg = String(result?.error || '');
  if (/traversal|outside|forbidden|escape|denied|unauthorized|not\s+in\s+filesTouched/i.test(msg)) return 403;
  if (/not\s*found|missing\s*session/i.test(msg)) return 404;
  return fallback;
}

function normalizeDashboardJobSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const jobId = typeof raw.jobId === 'string' ? raw.jobId.trim() : '';
  if (!jobId) return null;
  const agyConversationId =
    typeof raw.agyConversationId === 'string' && raw.agyConversationId.trim()
      ? raw.agyConversationId.trim()
      : typeof raw.agyRootConversationId === 'string' && raw.agyRootConversationId.trim()
        ? raw.agyRootConversationId.trim()
        : 'unbound';
  const agyRootConversationId =
    typeof raw.agyRootConversationId === 'string' && raw.agyRootConversationId.trim()
      ? raw.agyRootConversationId.trim()
      : agyConversationId;
  const sandbox = typeof raw.sandbox === 'string' && raw.sandbox.trim() ? raw.sandbox.trim() : 'workspace-write';
  return {
    jobId,
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : null,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : jobId,
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'unknown',
    mode: typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : 'run',
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    worktreeRoot: typeof raw.worktreeRoot === 'string' && raw.worktreeRoot.trim() ? raw.worktreeRoot.trim() : null,
    worktree: Boolean(raw.worktree),
    sandbox,
    isWriter: raw.isWriter !== false && sandbox !== 'read-only',
    startedAt: raw.startedAt || null,
    updatedAt: raw.updatedAt || null,
    completedAt: raw.completedAt || null,
    elapsedMs:
      typeof raw.elapsedMs === 'number' && Number.isFinite(raw.elapsedMs)
        ? Math.max(0, Math.round(raw.elapsedMs))
        : 0,
    lastEvent: typeof raw.lastEvent === 'string' && raw.lastEvent.trim() ? raw.lastEvent.trim() : null,
    agyConversationId,
    agyRootConversationId,
    agyConversationTitle: typeof raw.agyConversationTitle === 'string' ? raw.agyConversationTitle : '',
    agyCallerKind: typeof raw.agyCallerKind === 'string' ? raw.agyCallerKind : 'unbound',
    agyCallerRole: typeof raw.agyCallerRole === 'string' ? raw.agyCallerRole : '',
    error: typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim() : null,
    errorCode: typeof raw.errorCode === 'string' && raw.errorCode.trim() ? raw.errorCode.trim() : null,
  };
}

export async function createDashboardServer(options = {}) {
  const indexHtmlPath = options.indexHtmlPath || INDEX_HTML_PATH;
  const host = options.host || '127.0.0.1';
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;

  const apiOverrides = options.api && typeof options.api === 'object' ? options.api : {};
  const api = {
    getActiveDashboardState:
      apiOverrides.getActiveDashboardState ||
      options.getActiveDashboardState ||
      getActiveDashboardState,
    getSessionDetail:
      apiOverrides.getSessionDetail || options.getSessionDetail || getSessionDetail,
    getAgyConversationTranscript:
      apiOverrides.getAgyConversationTranscript ||
      options.getAgyConversationTranscript ||
      getAgyConversationTranscript,
    getFilePreviewOrDiff:
      apiOverrides.getFilePreviewOrDiff || options.getFilePreviewOrDiff || getFilePreviewOrDiff,
    archiveCodexSession:
      apiOverrides.archiveCodexSession || options.archiveCodexSession || archiveCodexSession,
    unarchiveCodexSession:
      apiOverrides.unarchiveCodexSession || options.unarchiveCodexSession || unarchiveCodexSession,
    deleteCodexSession:
      apiOverrides.deleteCodexSession || options.deleteCodexSession || deleteCodexSession,
    inspectCodexEnvironment:
      apiOverrides.inspectCodexEnvironment ||
      options.inspectCodexEnvironment ||
      inspectCodexEnvironment,
    startCodexOAuthLogin:
      apiOverrides.startCodexOAuthLogin || options.startCodexOAuthLogin || startCodexOAuthLogin,
    configureCodexApiKey:
      apiOverrides.configureCodexApiKey || options.configureCodexApiKey || configureCodexApiKey,
    isOAuthLoginRunning:
      apiOverrides.isOAuthLoginRunning ||
      options.isOAuthLoginRunning ||
      isOAuthLoginRunning ||
      (() => false),
    cancelOAuthLoginAsync:
      apiOverrides.cancelOAuthLoginAsync ||
      options.cancelOAuthLoginAsync ||
      cancelOAuthLoginAsync ||
      (async () => ({ ok: true })),
    listDashboardJobs:
      apiOverrides.listDashboardJobs ||
      options.listDashboardJobs ||
      listDashboardJobs ||
      (() => []),
    cancelCodexJob:
      apiOverrides.cancelCodexJob ||
      options.cancelCodexJob ||
      cancelCodexJob,
  };
  const hasCustomListJobs = Boolean(
    apiOverrides.listDashboardJobs || options.listDashboardJobs,
  );

  // Per-instance 256-bit ephemeral API token (handed out in __SIDECAR_BOOT__ after host auth)
  const generatedSideToken = options.sideToken || randomBytes(32).toString('hex');
  // Optional host bootstrap credential (NEVER echoed into HTML, __SIDECAR_BOOT__, or URLs)
  const hostEnvToken = String(
    options.hostEnvToken !== undefined
      ? options.hostEnvToken
      : process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
          process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
          process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
          '',
  ).trim();
  const hostAuthMode = hostEnvToken ? 'enabled' : 'standalone';
  const trustedStandalone =
    options.allowTrustedStandalone === true || options.trustedLocal === true;
  const allowStandaloneOnboarding =
    options.allowStandaloneOnboarding === true || trustedStandalone;

  function canAccessSessions() {
    return hostAuthMode === 'enabled' || trustedStandalone;
  }

  function canMutateCredentials() {
    return hostAuthMode === 'enabled' || allowStandaloneOnboarding;
  }

  function attachDashboardMeta(state) {
    if (!state || typeof state !== 'object') return state;
    const locked = !canAccessSessions();
    return {
      ...state,
      jobs: locked ? [] : Array.isArray(state.jobs) ? state.jobs : [],
      hostAuthMode,
      standaloneLocked: locked,
      canAccessSessions: !locked,
      canMutateCredentials: canMutateCredentials(),
    };
  }

  async function buildAuthedState(conversationId) {
    const rawState = await api.getActiveDashboardState(conversationId);
    let rawJobs = [];
    if (!hasCustomListJobs && Array.isArray(rawState?.jobs)) {
      rawJobs = rawState.jobs;
    } else {
      try {
        const listed = await api.listDashboardJobs();
        rawJobs = Array.isArray(listed) ? listed : [];
      } catch {
        rawJobs = Array.isArray(rawState?.jobs) ? rawState.jobs : [];
      }
    }
    const jobs = rawJobs.map(normalizeDashboardJobSummary).filter(Boolean);
    return attachDashboardMeta({
      ...(rawState && typeof rawState === 'object' ? rawState : {}),
      jobs,
    });
  }

  async function buildDiagnosticOnlyState() {
    const setupStatus = await api.inspectCodexEnvironment();
    const codexReady = Boolean(setupStatus?.cli?.found);
    return attachDashboardMeta({
      currentConversationId: null,
      stale: false,
      sqliteStatus: 'locked',
      sqliteError: null,
      setupStatus,
      currentSessions: [],
      latestResumable: null,
      archivedSessions: [],
      agyGroups: [],
      jobs: [],
      stats: {
        totalAlive: 0,
        runningCount: 0,
        currentCount: 0,
        archivedCount: 0,
        agyGroupCount: 0,
        totalFilesTouched: 0,
      },
      codexStatus: {
        available: codexReady,
        path: null,
        source: setupStatus?.cli?.source || null,
        version: setupStatus?.cli?.version || null,
        loginStatus: setupStatus?.auth?.status || 'unknown',
        sqliteAvailable: null,
        sqliteStatus: 'locked',
        sqliteError: null,
      },
    });
  }

  const envPort = parseInt(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ||
      process.env.ANTIGRAVITY_SIDECAR_PORT ||
      process.env.PORT ||
      '',
    10,
  );
  const listenPort =
    options.port !== undefined
      ? Number(options.port)
      : Number.isFinite(envPort)
        ? envPort
        : 0;

  let actualPort = listenPort;
  let inFlightMutations = 0;

  function canRestartForDiskUpdate() {
    let oauthActive = false;
    try {
      oauthActive = Boolean(api.isOAuthLoginRunning());
    } catch {
      oauthActive = false;
    }
    return inFlightMutations === 0 && !oauthActive;
  }

  const validApiTokens = [generatedSideToken, hostEnvToken].filter(Boolean);

  function verifyApiRequestAuth(req) {
    if (!isAllowedOriginHeader(req.headers.origin)) {
      return {
        ok: false,
        status: 403,
        errorCode: 'ERR_CSRF_ORIGIN',
        error: 'ERR_CSRF_ORIGIN: Disallowed Origin header',
      };
    }
    const reqTok =
      typeof req.headers['x-sidecar-token'] === 'string'
        ? req.headers['x-sidecar-token'].trim()
        : '';
    // Accept both per-instance generatedSideToken (from __SIDECAR_BOOT__) and hostEnvToken
    // (injected by Antigravity Desktop's official sidecar_sdk/preload.js window.sidecar.fetch).
    const matched = validApiTokens.some((expected) => safeCompareTokens(reqTok, expected));
    if (!matched) {
      return {
        ok: false,
        status: 403,
        errorCode: 'ERR_CSRF_TOKEN',
        error: 'ERR_CSRF_TOKEN: Missing or invalid X-Sidecar-Token header',
      };
    }
    return { ok: true };
  }

  function verifyIndexPageAccess(req, urlObj) {
    if (!isAllowedOriginHeader(req.headers.origin)) {
      return { ok: false, status: 403, error: 'ERR_CSRF_ORIGIN: Disallowed Origin header' };
    }
    if (!hostEnvToken) {
      return { ok: true };
    }
    const reqQueryToken = String(urlObj.searchParams.get('token') || '').trim();
    const reqHeaderToken =
      typeof req.headers['x-sidecar-token'] === 'string'
        ? req.headers['x-sidecar-token'].trim()
        : '';
    const ok =
      safeCompareTokens(reqQueryToken, hostEnvToken) ||
      safeCompareTokens(reqHeaderToken, hostEnvToken) ||
      safeCompareTokens(reqQueryToken, generatedSideToken) ||
      safeCompareTokens(reqHeaderToken, generatedSideToken);
    if (!ok) {
      return { ok: false, status: 403, error: 'ERR_AUTH_REQUIRED: Missing or invalid host sidecar token' };
    }
    return { ok: true };
  }

  async function dispatchRequest(req, res) {
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'ERR_INVALID_HOST: Expected a loopback host' });
      return;
    }

    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${actualPort || 80}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { ok: true, plugin: PLUGIN_ID, pid: process.pid });
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      if (!isAllowedOriginHeader(req.headers.origin)) {
        sendJson(res, 403, { ok: false, error: 'ERR_CSRF_ORIGIN: Disallowed Origin header' });
        return;
      }
      const body = Buffer.from(PRELOAD_SHIM_JS, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Length': String(body.length),
      });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const pageAuth = verifyIndexPageAccess(req, urlObj);
      if (!pageAuth.ok) {
        sendJson(res, pageAuth.status, { ok: false, error: pageAuth.error });
        return;
      }
      const rawHtml = existsSync(indexHtmlPath)
        ? readFileSync(indexHtmlPath, 'utf8')
        : '<!doctype html><html lang="zh-CN"><body><p>Codex Hub Dashboard UI (index.html) not found.</p></body></html>';
      const convId = urlObj.searchParams.get('conversationId') || '';
      // Antigravity's local reverse-proxy gateway authenticates /preload.js and /api/* strictly
      // against hostEnvToken (returning HTTP 401 if a server-only token is sent).
      // verifyIndexPageAccess() already verified the caller holds hostEnvToken before reaching here.
      const bootToken = hostEnvToken || generatedSideToken;
      const htmlBuf = Buffer.from(
        injectBootIntoHtml(rawHtml, bootToken, convId, { preloadToken: hostEnvToken }),
        'utf8',
      );
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Length': String(htmlBuf.length),
      });
      res.end(htmlBuf);
      return;
    }

    // All /api/* routes (both GET and POST) require Origin check + X-Sidecar-Token authentication
    if (pathname.startsWith('/api/')) {
      const auth = verifyApiRequestAuth(req);
      if (!auth.ok) {
        const originLabel = req.headers.origin === undefined ? '(none)' : String(req.headers.origin).slice(0, 80);
        process.stderr.write(
          `[codex-hub/dashboard] ${auth.status} ${req.method} ${pathname} code=${auth.errorCode || 'ERR_AUTH'} origin=${originLabel} hasToken=${Boolean(req.headers['x-sidecar-token'])}\n`,
        );
        sendJson(res, auth.status, { ok: false, errorCode: auth.errorCode, error: auth.error });
        return;
      }
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      if (!canAccessSessions()) {
        sendJson(res, 200, await buildDiagnosticOnlyState());
        return;
      }
      const conversationId = (urlObj.searchParams.get('conversationId') || '').trim();
      const state = await buildAuthedState(conversationId);
      sendJson(res, 200, state);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/session') {
      if (!canAccessSessions()) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'ERR_HOST_AUTH_REQUIRED',
          error:
            'Standalone mode is restricted to diagnostics; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
        });
        return;
      }
      const sessionId = (
        urlObj.searchParams.get('id') ||
        urlObj.searchParams.get('sessionId') ||
        ''
      ).trim();
      if (!sessionId) {
        sendJson(res, 400, { ok: false, error: 'ERR_MISSING_SESSION_ID: Query parameter "id" is required' });
        return;
      }
      const detail = await api.getSessionDetail(sessionId);
      if (!detail || detail.ok === false) {
        sendJson(res, 404, { ok: false, error: detail?.error || `Session "${sessionId}" not found` });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/agy-conversation') {
      if (!canAccessSessions()) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'ERR_HOST_AUTH_REQUIRED',
          error:
            'Standalone mode is restricted to diagnostics; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
        });
        return;
      }
      const convId = (
        urlObj.searchParams.get('id') ||
        urlObj.searchParams.get('conversationId') ||
        ''
      ).trim();
      const limitParam = urlObj.searchParams.get('limit') || '60';
      if (!convId) {
        sendJson(res, 400, {
          ok: false,
          error: 'ERR_MISSING_CONVERSATION_ID: Query parameter "id" is required',
        });
        return;
      }
      const transcript = await api.getAgyConversationTranscript(convId, { limit: limitParam });
      if (!transcript || transcript.ok === false) {
        sendJson(res, resolveErrorStatus(transcript, 400), {
          ok: false,
          error: transcript?.error || `Conversation "${convId}" not available`,
        });
        return;
      }
      sendJson(res, 200, transcript);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/file-diff') {
      if (!canAccessSessions()) {
        sendJson(res, 403, {
          ok: false,
          errorCode: 'ERR_HOST_AUTH_REQUIRED',
          error:
            'Standalone mode is restricted to diagnostics; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
        });
        return;
      }
      const sessionId = (
        urlObj.searchParams.get('sessionId') ||
        urlObj.searchParams.get('id') ||
        ''
      ).trim();
      const relPath = urlObj.searchParams.get('path') || '';
      if (!sessionId || !relPath) {
        sendJson(res, 400, {
          ok: false,
          error: 'ERR_MISSING_PARAMS: Query parameters "sessionId" and "path" are required',
        });
        return;
      }
      if (relPath.includes('\0')) {
        sendJson(res, 400, { ok: false, error: 'ERR_INVALID_PATH: Null byte not allowed in path' });
        return;
      }
      const preview = await api.getFilePreviewOrDiff(sessionId, relPath);
      if (!preview || preview.ok === false) {
        const status = resolveErrorStatus(preview, 400);
        sendJson(res, status, {
          ok: false,
          error: preview?.error || 'Failed to read file preview or diff',
        });
        return;
      }
      sendJson(res, 200, preview);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/action') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || String(err) });
        return;
      }

      const action = typeof body.action === 'string' ? body.action.trim() : '';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      const conversationId =
        typeof body.conversationId === 'string' ? body.conversationId.trim() : '';

      inFlightMutations += 1;
      try {
        if (action === 'archive') {
          if (!canAccessSessions()) {
            sendJson(res, 403, {
              ok: false,
              action: 'archive',
              errorCode: 'ERR_HOST_AUTH_REQUIRED',
              error:
                'Standalone mode disables session mutations; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
            });
            return;
          }
          if (!sessionId) {
            sendJson(res, 400, { ok: false, error: 'ERR_MISSING_SESSION_ID: sessionId is required' });
            return;
          }
          const result = await api.archiveCodexSession(sessionId);
          if (result && result.ok === false) {
            sendJson(res, resolveErrorStatus(result, 400), { ok: false, ...result });
            return;
          }
          const state = await buildAuthedState(conversationId);
          sendJson(res, 200, { ok: true, action: 'archive', sessionId, result, state });
          return;
        }

        if (action === 'unarchive') {
          if (!canAccessSessions()) {
            sendJson(res, 403, {
              ok: false,
              action: 'unarchive',
              errorCode: 'ERR_HOST_AUTH_REQUIRED',
              error:
                'Standalone mode disables session mutations; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
            });
            return;
          }
          if (!sessionId) {
            sendJson(res, 400, { ok: false, error: 'ERR_MISSING_SESSION_ID: sessionId is required' });
            return;
          }
          const result = await api.unarchiveCodexSession(sessionId);
          if (result && result.ok === false) {
            sendJson(res, resolveErrorStatus(result, 400), { ok: false, ...result });
            return;
          }
          const state = await buildAuthedState(conversationId);
          sendJson(res, 200, { ok: true, action: 'unarchive', sessionId, result, state });
          return;
        }

        if (action === 'delete') {
          if (!canAccessSessions()) {
            sendJson(res, 403, {
              ok: false,
              action: 'delete',
              errorCode: 'ERR_HOST_AUTH_REQUIRED',
              error:
                'Standalone mode disables session mutations; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
            });
            return;
          }
          if (!sessionId) {
            sendJson(res, 400, { ok: false, error: 'ERR_MISSING_SESSION_ID: sessionId is required' });
            return;
          }
          const result = await api.deleteCodexSession(sessionId);
          if (result && result.ok === false) {
            sendJson(res, resolveErrorStatus(result, 400), { ok: false, ...result });
            return;
          }
          const state = await buildAuthedState(conversationId);
          sendJson(res, 200, { ok: true, action: 'delete', sessionId, result, state });
          return;
        }

        if (action === 'cancel-job') {
          if (!canAccessSessions()) {
            sendJson(res, 403, {
              ok: false,
              action: 'cancel-job',
              errorCode: 'ERR_HOST_AUTH_REQUIRED',
              error:
                'Standalone mode disables job mutations; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
            });
            return;
          }
          const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
          if (!jobId) {
            sendJson(res, 400, {
              ok: false,
              action: 'cancel-job',
              errorCode: 'ERR_MISSING_JOB_ID',
              error: 'ERR_MISSING_JOB_ID: jobId is required',
            });
            return;
          }
          let result;
          try {
            result = await api.cancelCodexJob(jobId);
          } catch (err) {
            const errStatus =
              Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
                ? err.statusCode
                : 400;
            sendJson(res, errStatus, {
              ok: false,
              action: 'cancel-job',
              jobId,
              errorCode: err?.errorCode || 'ERR_INVALID_JOB_ID',
              error: err?.message || String(err),
            });
            return;
          }
          const state = await buildAuthedState(conversationId);
          if (!result || result.ok === false) {
            sendJson(res, resolveErrorStatus(result, 400), {
              ok: false,
              action: 'cancel-job',
              jobId,
              ...(result && typeof result === 'object' ? result : {}),
              error: result?.error || 'Failed to cancel Codex job',
              state,
            });
            return;
          }
          sendJson(res, 200, { ok: true, action: 'cancel-job', jobId, result, state });
          return;
        }

        if (action === 'reveal-file') {
          if (!canAccessSessions()) {
            sendJson(res, 403, {
              ok: false,
              action: 'reveal-file',
              errorCode: 'ERR_HOST_AUTH_REQUIRED',
              error:
                'Standalone mode disables file manager access; launch Codex Hub via Antigravity Desktop or pass --trusted-local.',
            });
            return;
          }
          const relPath = typeof body.path === 'string' ? body.path : '';
          if (!sessionId || !relPath) {
            sendJson(res, 400, {
              ok: false,
              error: 'ERR_MISSING_PARAMS: sessionId and path are required',
            });
            return;
          }
          if (relPath.includes('\0')) {
            sendJson(res, 400, { ok: false, error: 'ERR_INVALID_PATH: Null byte not allowed in path' });
            return;
          }
          const validated = await api.getFilePreviewOrDiff(sessionId, relPath);
          if (!validated || validated.ok === false || !validated.absPath) {
            sendJson(res, resolveErrorStatus(validated, 403), {
              ok: false,
              error: validated?.error || 'Path validation failed',
            });
            return;
          }
          let sessionCwd =
            (typeof validated.rootDir === 'string' && validated.rootDir.trim()) ||
            (typeof validated.cwd === 'string' && validated.cwd.trim()) ||
            '';
          if (!sessionCwd) {
            const detail = await api.getSessionDetail(sessionId);
            sessionCwd = typeof detail?.cwd === 'string' ? detail.cwd.trim() : '';
          }
          const revealResult = await revealPathInFileManager(validated.absPath, sessionCwd, spawnImpl);
          if (!revealResult.ok) {
            sendJson(res, revealResult.status || 500, revealResult);
            return;
          }
          sendJson(res, 200, {
            ok: true,
            action: 'reveal-file',
            sessionId,
            path: relPath,
            absPath: revealResult.absPath,
            revealed: revealResult.revealed,
          });
          return;
        }

        if (action === 'check-env') {
          const setupStatus = await api.inspectCodexEnvironment({ force: true });
          const state = canAccessSessions()
            ? await buildAuthedState(conversationId)
            : await buildDiagnosticOnlyState();
          sendJson(res, 200, { ok: true, action: 'check-env', setupStatus, state });
          return;
        }

        if (action === 'start-oauth-login') {
          if (!canMutateCredentials()) {
            sendJson(res, 403, {
              ok: false,
              action: 'start-oauth-login',
              errorCode: 'ERR_HOST_AUTH_REQUIRED',
              error:
                'Standalone mode disables credential mutations; launch via Antigravity Desktop with hostAuth enabled.',
            });
            return;
          }
          const result = await api.startCodexOAuthLogin();
          if (!result || result.ok === false) {
            const status = resolveErrorStatus(result, 500);
            sendJson(res, status, {
              ok: false,
              action: 'start-oauth-login',
              errorCode: result?.errorCode,
              error: result?.error || 'Failed to start Codex OAuth login',
            });
            return;
          }
          sendJson(res, 200, { ok: true, action: 'start-oauth-login', ...result });
          return;
        }

        if (action === 'setup-api-key') {
          if (!canMutateCredentials()) {
            sendJson(res, 403, {
              ok: false,
              action: 'setup-api-key',
              errorCode: 'ERR_HOST_AUTH_REQUIRED',
              error:
                'Standalone mode disables credential mutations; launch via Antigravity Desktop with hostAuth enabled.',
            });
            return;
          }
          const result = await api.configureCodexApiKey({
            apiKey: body.apiKey,
            baseUrl: body.baseUrl,
            model: body.model,
            overwriteConfig: body.overwriteConfig === true,
          });
          if (!result || result.ok === false) {
            const status =
              result?.errorCode === 'ERR_CONFIG_EXISTS' ||
              result?.errorCode === 'ERR_CONFIG_CONCURRENT_MODIFY'
                ? 409
                : resolveErrorStatus(result, 400);
            sendJson(res, status, {
              ok: false,
              action: 'setup-api-key',
              errorCode: result?.errorCode,
              error: result?.error || 'Failed to configure Codex API key',
              ...(result?.credentialsUpdated !== undefined
                ? { credentialsUpdated: Boolean(result.credentialsUpdated) }
                : {}),
              ...(result?.configUpdated !== undefined
                ? { configUpdated: Boolean(result.configUpdated) }
                : {}),
              ...(result?.setupStatus ? { setupStatus: result.setupStatus } : {}),
            });
            return;
          }
          const state = canAccessSessions()
            ? await buildAuthedState(conversationId)
            : await buildDiagnosticOnlyState();
          sendJson(res, 200, {
            ok: true,
            action: 'setup-api-key',
            setupStatus: result.setupStatus,
            ...(result?.credentialsUpdated !== undefined
              ? { credentialsUpdated: Boolean(result.credentialsUpdated) }
              : {}),
            ...(result?.configUpdated !== undefined
              ? { configUpdated: Boolean(result.configUpdated) }
              : {}),
            state,
          });
          return;
        }

        sendJson(res, 400, {
          ok: false,
          error: `ERR_UNKNOWN_ACTION: Unsupported action "${action}"`,
        });
        return;
      } finally {
        inFlightMutations = Math.max(0, inFlightMutations - 1);
      }
    }

    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' || req.method === 'PATCH') {
      const auth = verifyApiRequestAuth(req);
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.error });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: `Not Found: ${req.method} ${pathname}` });
  }

  let server = createServer((req, res) => {
    Promise.resolve(dispatchRequest(req, res)).catch((err) => {
      console.error('[codex-hub/dashboard] request error:', err?.message || 'Internal Server Error');
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || 'Internal Server Error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, host);
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
  const origin = `http://${host}:${actualPort}`;

  const close = async () => {
    try {
      await api.cancelOAuthLoginAsync(2000);
    } catch {
      /* ignore OAuth cancellation error during shutdown */
    }
    if (!server) return;
    const srv = server;
    server = null;
    srv.closeAllConnections?.();
    await new Promise((resolveClose) => srv.close(() => resolveClose()));
  };

  return {
    server,
    port: actualPort,
    origin,
    url: origin,
    token: generatedSideToken,
    sideToken: generatedSideToken,
    hostAuthMode,
    standaloneLocked: !canAccessSessions(),
    canRestartForDiskUpdate,
    close,
  };
}

function readDiskMtimeMs(filePath) {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

export function verifyManifestBundleReady(pluginRoot = PLUGIN_ROOT) {
  const manifestPath = resolve(pluginRoot, '.codex-hub-manifest.json');
  const requiredPaths = MANIFEST_VERIFY_RELS.map((rel) => ({
    rel,
    abs: resolve(pluginRoot, ...rel.split('/')),
  }));

  for (const { abs } of requiredPaths) {
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size <= 0) {
        return { ok: false, reason: `missing-or-empty:${abs}` };
      }
    } catch {
      return { ok: false, reason: `stat-failed:${abs}` };
    }
  }

  if (!existsSync(manifestPath)) {
    return { ok: true, mode: 'no-manifest' };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `invalid-manifest-json:${err?.message || String(err)}` };
  }

  if (
    !manifest ||
    manifest.plugin !== PLUGIN_ID ||
    !manifest.files ||
    typeof manifest.files !== 'object'
  ) {
    return { ok: false, reason: 'invalid-manifest-schema' };
  }

  for (const { rel, abs } of requiredPaths) {
    const entry = manifest.files[rel];
    const expectedHash =
      typeof entry?.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
      return { ok: false, reason: `missing-manifest-hash:${rel}` };
    }
    let buf;
    try {
      buf = readFileSync(abs);
    } catch {
      return { ok: false, reason: `read-failed:${rel}` };
    }
    if (typeof entry.size === 'number' && buf.length !== entry.size) {
      return { ok: false, reason: `size-mismatch:${rel}` };
    }
    const actualHash = createHash('sha256').update(buf).digest('hex');
    if (actualHash !== expectedHash) {
      return { ok: false, reason: `sha256-mismatch:${rel}` };
    }
  }

  return { ok: true, mode: 'manifest-verified', syncedAt: manifest.syncedAt || '' };
}

export function isMainEntry(argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const resolvedArgv = resolve(argv1);
    if (import.meta.url === pathToFileURL(resolvedArgv).href) return true;
    const metaPath = fileURLToPath(import.meta.url);
    const norm = (p) => {
      const r = resolve(p);
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    if (norm(metaPath) === norm(resolvedArgv)) return true;
    const toReal = (p) => {
      try {
        return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
      } catch {
        return p;
      }
    };
    return norm(toReal(metaPath)) === norm(toReal(resolvedArgv));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const cliArgs = new Set(process.argv.slice(2));
  const trustedLocal = cliArgs.has('--trusted-local');
  const instance = await createDashboardServer({ trustedLocal });
  const requiredFiles = [MAIN_MJS_PATH, INDEX_HTML_PATH, CORE_LIB_PATH];
  const watchedFiles = [...requiredFiles, MANIFEST_JSON_PATH];
  const bootMtimes = new Map(watchedFiles.map((f) => [f, readDiskMtimeMs(f)]));
  console.log(
    `[codex-hub/dashboard] listening on ${instance.origin} (pid=${process.pid}, hostAuth=${instance.hostAuthMode}${trustedLocal ? ', trustedLocal=true' : ''})`,
  );

  let closing = false;
  let watchTimer = null;
  let reloadTimer = null;

  const shutdown = (exitCode = 0) => {
    if (closing) return;
    closing = true;
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    instance.close().finally(() => process.exit(exitCode));
  };

  watchTimer = setInterval(() => {
    if (closing || reloadTimer || !instance.canRestartForDiskUpdate()) return;
    let changedPath = '';
    for (const filePath of watchedFiles) {
      const bootMtime = bootMtimes.get(filePath) || 0;
      const currentMtime = readDiskMtimeMs(filePath);
      if (currentMtime > 0 && currentMtime !== bootMtime) {
        // Ignore initial non-existence of optional manifest until created or modified
        if (bootMtime > 0 || filePath === MANIFEST_JSON_PATH) {
          changedPath = filePath;
          break;
        }
      }
    }
    if (!changedPath) return;
    // Debounce & verify manifest SHA-256 readiness before exiting for restart_policy reload
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      if (closing || !instance.canRestartForDiskUpdate()) return;
      const readiness = verifyManifestBundleReady(PLUGIN_ROOT);
      if (!readiness.ok) return;
      console.log(
        `[codex-hub/dashboard] verified bundle update (${changedPath}, ${readiness.mode}); exiting for restart_policy reload`,
      );
      shutdown(1);
    }, RELOAD_DEBOUNCE_MS);
    reloadTimer.unref?.();
  }, WATCH_INTERVAL_MS);
  watchTimer.unref?.();

  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
}

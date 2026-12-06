#!/usr/bin/env node
// Codex Hub Verification Suite (Offline & Isolated by Default — 0 Tokens, 0 User-State Mutation)
// Zero dependencies. Flags:
//   --live   Also run live 2-turn Codex CLI E2E (invokes real codex-cli and consumes model quota)
//   --sync   Also sync repository into the real ~/.gemini/config/plugins/codex-hub directory

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.error(
    `codex-hub verify requires built-in node:sqlite (Node.js >= 22.13; verified on v24). Current Node: ${process.version}`,
  );
  process.exit(1);
}

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const CLI_ARGS = new Set(process.argv.slice(2));
const ENABLE_LIVE = CLI_ARGS.has('--live');
const ENABLE_SYNC = CLI_ARGS.has('--sync');

const RUN_TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-verify-'));
const SCRATCH_DIR = path.join(RUN_TMP_ROOT, 'scratch');
const TEST_CONV_ID = crypto.randomUUID();
const ISOLATED_DATA_DIR = path.join(RUN_TMP_ROOT, 'plugin-data');
const ISOLATED_CODEX_HOME = path.join(RUN_TMP_ROOT, 'codex-home');
const ISOLATED_SYNC_DEST = path.join(RUN_TMP_ROOT, 'deployed-plugin');
const REAL_SYNC_DEST = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-hub');

let MOCK_CODEX_SHIM = null;

function createOfflineMockCodexCli(baseDir) {
  const binRoot = path.join(baseDir, 'mock-codex-npm');
  const codexJs = path.join(binRoot, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(codexJs), { recursive: true });
  const mockScript = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
async function main() {
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME || '';
if (args[0] === '--version') {
  console.log('codex-cli 0.173.0-offline-mock');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  if (home && fs.existsSync(path.join(home, 'auth.json'))) {
    console.log('Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}
if (args[0] === 'login' && args[1] === '--with-api-key') {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { buf += c; });
  process.stdin.on('end', () => {
    if (!buf.trim()) process.exit(1);
    if (home) {
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ mock: true }), 'utf8');
    }
    console.log('Logged in using API key');
    process.exit(0);
  });
  return;
}
if (args[0] === 'login') {
  console.log('Open this URL to sign in: https://auth.openai.com/mock-cross-proc-oauth');
  setTimeout(() => process.exit(0), 20000);
  return;
}
if (args[0] === 'archive') {
  const sid = args[1] || '';
  if (home && fs.existsSync(path.join(home, 'state_5.sqlite'))) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(sid);
    db.close();
  }
  console.log('Archived session ' + sid + '.');
  process.exit(0);
}
if (args[0] === 'delete') {
  const sid = args[args.length - 1] || '';
  if (sid.startsWith('deadbeef-')) {
    console.error('Session not found: ' + sid);
    process.exit(1);
  }
  if (home && fs.existsSync(path.join(home, 'state_5.sqlite'))) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.prepare('DELETE FROM threads WHERE id = ?').run(sid);
    db.close();
  }
  console.log('Deleted session ' + sid + '.');
  process.exit(0);
}
process.exit(0);
}
main();
`;
  fs.writeFileSync(codexJs, mockScript, 'utf8');
  const shimPath =
    process.platform === 'win32'
      ? path.join(binRoot, 'codex.cmd')
      : path.join(binRoot, 'codex');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      shimPath,
      '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'utf8',
    );
  } else {
    fs.writeFileSync(
      shimPath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${codexJs}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  return shimPath;
}

function seedIsolatedCodexHome(codexHome) {
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ mock: true }), 'utf8');
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      created_at_ms INTEGER,
      updated_at INTEGER,
      updated_at_ms INTEGER,
      title TEXT,
      name TEXT,
      cwd TEXT,
      sandbox_policy TEXT,
      tokens_used INTEGER,
      archived INTEGER DEFAULT 0,
      archived_at INTEGER,
      git_branch TEXT,
      first_user_message TEXT,
      model TEXT,
      reasoning_effort TEXT
    );
  `);
  db.close();
  return dbPath;
}

if (!ENABLE_LIVE) {
  process.env.CODEX_HUB_DATA_DIR = ISOLATED_DATA_DIR;
  process.env.CODEX_HOME = ISOLATED_CODEX_HOME;
  seedIsolatedCodexHome(ISOLATED_CODEX_HOME);
  MOCK_CODEX_SHIM = createOfflineMockCodexCli(RUN_TMP_ROOT);
  process.env.CODEX_BIN = MOCK_CODEX_SHIM;
}

const CODEX_HOME = process.env.CODEX_HOME
  ? path.resolve(process.env.CODEX_HOME)
  : path.join(os.homedir(), '.codex');
const STATE_DB_PATH = path.join(CODEX_HOME, 'state_5.sqlite');
const BINDINGS_DIR = ENABLE_LIVE
  ? path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-hub', 'bindings')
  : path.join(ISOLATED_DATA_DIR, 'bindings');
const SYNC_DEST_DIR = ENABLE_SYNC ? REAL_SYNC_DEST : ISOLATED_SYNC_DEST;

const results = [];
const metrics = {
  mode: ENABLE_LIVE ? 'live' : 'offline-isolated',
  syncTarget: ENABLE_SYNC ? 'real-agy-plugin-dir' : 'isolated-temp-dir',
  codexVersion: null,
  codexBinary: null,
  codexStartupMs: null,
  loginStatus: null,
  sessionId: null,
  turn1: null,
  turn2: null,
  sessionDetailUsage: null,
  syncCopiedFiles: null,
};

function record(section, name, status, detail = '') {
  results.push({ section, name, status, detail });
  const icon = status === 'PASS' ? 'PASS' : 'FAIL';
  console.log(`[${icon}] (${section}) ${name}${detail ? ` — ${detail}` : ''}`);
}

async function runCheck(section, name, fn) {
  try {
    const detail = await fn();
    record(section, name, 'PASS', typeof detail === 'string' ? detail : '');
    return true;
  } catch (err) {
    const msg = err?.stack || err?.message || String(err);
    record(section, name, 'FAIL', err?.message || String(err));
    console.error(`  >>> Detail:\n${msg}`);
    return false;
  }
}

function queryThreadRow(sessionId) {
  const db = new DatabaseSync(STATE_DB_PATH, { readOnly: true });
  try {
    return db
      .prepare('SELECT id, archived, cwd, rollout_path, model, tokens_used FROM threads WHERE id = ?')
      .get(sessionId);
  } finally {
    db.close();
  }
}

function listMjsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listMjsFiles(full));
    } else if (ent.isFile() && ent.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function snapshotDirHashes(rootDir) {
  const map = new Map();
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        map.set(rel, sha256File(full));
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return map;
}

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function acquireExclusiveWindowsFileLock(filePath) {
  return new Promise((resolve, reject) => {
    const escaped = filePath.replace(/'/g, "''");
    const psCmd =
      `$fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); ` +
      `[Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); ` +
      `[void][Console]::In.ReadLine(); $fs.Dispose()`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Timed out acquiring exclusive file lock on ${filePath}: ${err}`));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (!settled && out.includes('LOCKED')) {
        settled = true;
        clearTimeout(timer);
        resolve({
          release: () =>
            new Promise((resRelease) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                resRelease();
              };
              const t = setTimeout(() => {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // ignore
                }
                finish();
              }, 3000);
              child.once('exit', () => {
                clearTimeout(t);
                finish();
              });
              try {
                child.stdin.write('\n');
                child.stdin.end();
              } catch {
                // ignore
              }
            }),
        });
      }
    });
    child.stderr.on('data', (c) => {
      err += c.toString('utf8');
    });
    child.on('error', (e) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(e);
      }
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Lock holder exited early (code=${code}): ${err}`));
      }
    });
  });
}

class McpStdioClient {
  constructor(scriptPath) {
    this.scriptPath = scriptPath;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.rawListeners = new Set();
    this.stdoutBuf = '';
    this.stderrLog = '';
    this.stdoutPollution = [];
    this.nullIdErrors = [];
    this.rawStdoutLines = 0;
  }

  start() {
    this.child = spawn(process.execPath, [this.scriptPath], {
      cwd: REPO_ROOT,
      env: process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        this.rawStdoutLines++;
        this._handleLine(line);
      }
    });

    this.child.stderr.on('data', (chunk) => {
      this.stderrLog += chunk.toString('utf8');
    });

    this.child.on('exit', (code, signal) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`MCP server exited prematurely (code=${code}, signal=${signal}) waiting for id=${id}`),
        );
      }
      this.pending.clear();
    });
  }

  onMessage(fn) {
    this.rawListeners.add(fn);
    return () => this.rawListeners.delete(fn);
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.stdoutPollution.push(line);
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      this.stdoutPollution.push(line);
      return;
    }
    for (const fn of this.rawListeners) {
      try {
        fn(msg);
      } catch {
        // ignore
      }
    }
    if (msg.id === null && msg.error) {
      this.nullIdErrors.push(msg.error);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
        err.rpcCode = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  writeRaw(textOrBuf) {
    this.child.stdin.write(textOrBuf);
  }

  notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params, timeoutMs = 300000) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async callTool(name, args = {}, timeoutMs = 300000) {
    const res = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    const parsed =
      res?.structuredContent !== undefined
        ? res.structuredContent
        : JSON.parse(res?.content?.[0]?.text || '{}');
    return { raw: res, data: parsed };
  }

  async stop() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const t = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(t);
        finish();
      });
    });
  }
}

async function main() {
  console.log('=== Codex Hub Verification Suite ===');
  console.log(`Mode: ${ENABLE_LIVE ? 'LIVE (--live: invokes real Codex CLI and consumes quota)' : 'OFFLINE ISOLATED (0 tokens, zero mutation of real user state)'}`);
  console.log(`Sync: ${ENABLE_SYNC ? `REAL (${REAL_SYNC_DEST})` : `ISOLATED TEMP (${ISOLATED_SYNC_DEST})`}`);
  console.log(`Repo: ${REPO_ROOT}`);
  console.log(`Node: ${process.version}`);
  console.log('');

  let mcp = null;
  let mcpFraming = null;
  let dashboardSrv = null;
  let hostGatedSrv = null;
  let revealMockSrv = null;
  let onboardingMockSrv = null;
  let createdSessionId = null;
  let sessionDeleted = false;
  const tempDirsToClean = [];
  const tempTombstonesToClean = [];

  const lib = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs')).href);
  const syncMod = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'sync-to-agy.mjs')).href);
  const dashMod = await import(
    pathToFileURL(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'main.mjs')).href
  );

  try {
    // =========================================================================
    // 1. Static & Schema Checks
    // =========================================================================
    await runCheck('1.Static', 'node --check on all scripts/ and sidecars/dashboard/ .mjs files', () => {
      const files = [
        ...listMjsFiles(path.join(REPO_ROOT, 'scripts')),
        ...listMjsFiles(path.join(REPO_ROOT, 'sidecars', 'dashboard')),
      ];
      assert.ok(files.length >= 5, `Expected >= 5 .mjs files, found ${files.length}`);
      for (const f of files) {
        execFileSync(process.execPath, ['--check', f], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      return `${files.length} .mjs files passed syntax check`;
    });

    await runCheck('1.Static', 'plugin.json + assets/logo.svg + rules/AGENTS.md + SKILL.md + README.md', () => {
      const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
      assert.equal(pluginJson.name, 'codex-hub');
      assert.ok(typeof pluginJson.displayName === 'string' && pluginJson.displayName.length > 0);
      assert.ok(typeof pluginJson.version === 'string' && /^\d+\.\d+\.\d+/.test(pluginJson.version));
      assert.ok(typeof pluginJson.description === 'string' && pluginJson.description.length > 10);
      assert.equal(pluginJson.logo, 'assets/logo.svg');
      assert.ok(Array.isArray(pluginJson.suggestedPrompts) && pluginJson.suggestedPrompts.length === 3);

      const logo = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'logo.svg'), 'utf8').trim();
      assert.ok(logo.startsWith('<svg') && logo.endsWith('</svg>'), 'Invalid SVG markup');
      assert.ok(logo.includes('viewBox="0 0 64 64"'), 'Expected viewBox="0 0 64 64"');

      const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
      assert.ok(!agentsMd.trimStart().startsWith('---'), 'rules/AGENTS.md must NOT have YAML frontmatter');
      assert.ok(agentsMd.includes('sandbox: "read-only"'), 'rules/AGENTS.md missing explicit read-only sandbox rule');
      assert.ok(agentsMd.includes('agyConversationId') && agentsMd.includes('codex_resume') && agentsMd.includes('codex_archive'));

      const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'codex-hub', 'SKILL.md'), 'utf8');
      const skillLines = skillMd.trimEnd().split(/\r?\n/);
      assert.ok(skillLines.length <= 100, `SKILL.md must be <= 100 lines, got ${skillLines.length}`);
      assert.ok(
        skillMd.startsWith('---') && /name:\s*codex-hub/.test(skillMd) && /description:\s*/.test(skillMd),
        'SKILL.md missing valid YAML frontmatter (name + description)',
      );
      for (const reqToken of [
        'codex_run',
        'codex_resume',
        'codex_list',
        'codex_archive',
        'codex_delete',
        'codex_doctor',
        'CODEX_CLI_MISSING',
        'CODEX_AUTH_REQUIRED',
        'state_<N>.sqlite',
        'destructiveHint: true',
      ]) {
        assert.ok(skillMd.includes(reqToken), `SKILL.md missing required token: ${reqToken}`);
      }
      assert.ok(!skillMd.includes('state_5.sqlite'), 'SKILL.md must reference state_<N>.sqlite, not hardcoded state_5.sqlite');
      for (const forbiddenUi of ['sidecar://', 'Aux Pane', '侧边调度台', '当前对话', '全局总览', 'Dashboard']) {
        assert.ok(
          !skillMd.includes(forbiddenUi),
          `SKILL.md must contain ZERO Dashboard/Sidecar UI prose (found "${forbiddenUi}")`,
        );
      }

      const licenseText = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
      assert.ok(/MIT License/i.test(licenseText), 'LICENSE must exist with valid MIT text');
      const gitignoreText = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
      assert.ok(gitignoreText.includes('.env') && gitignoreText.includes('node_modules/'), '.gitignore missing hygiene patterns');

      const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
      assert.ok(readme.includes('X-Sidecar-Token') && readme.includes('.codex-hub-manifest.json'));
      assert.ok(readme.includes('22.13') && readme.includes('v24') && readme.includes('MIT License'));
      assert.ok(
        !/[A-Z]:\\Users\\[^\\\s`"']+|\/Users\/[^/\s`"']+\/|\b[A-Z]:\\Project\\/i.test(readme),
        'README.md must not contain hardcoded personal user or drive paths',
      );
      return `name=${pluginJson.name}, v${pluginJson.version}, LICENSE+gitignore, pure SKILL.md (${skillLines.length} lines, 0 UI prose) & clean README verified`;
    });

    await runCheck('1.Static', 'mcp_config.json strict JSON & timeoutSeconds > 1200 (P1-11)', () => {
      const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
      const srv = mcpCfg?.mcpServers?.codex_hub;
      assert.ok(srv, 'mcpServers.codex_hub missing');
      assert.equal(srv.command, 'node');
      assert.ok(Array.isArray(srv.args) && srv.args.includes('${PLUGIN_ROOT}/scripts/mcp-server.mjs'));
      assert.ok(
        typeof srv.timeoutSeconds === 'number' && srv.timeoutSeconds > 1200,
        `Expected timeoutSeconds > 1200, got ${srv.timeoutSeconds}`,
      );
      return `codex_hub -> node ${srv.args.join(' ')} (timeout=${srv.timeoutSeconds}s > 1200s)`;
    });

    await runCheck('1.Static', 'sidecars/dashboard/sidecar.json & index.html strict schema', () => {
      const sidecar = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'sidecar.json'), 'utf8'),
      );
      assert.equal(sidecar.command, 'node');
      assert.deepEqual(sidecar.args, ['main.mjs']);
      assert.equal(sidecar.restart_policy, 'on-failure');
      assert.equal(sidecar.has_web_ui, true);
      assert.equal(sidecar.display_name, 'Codex Hub');
      const view = sidecar?.ui_config?.views?.[0];
      assert.ok(view, 'ui_config.views[0] missing');
      assert.equal(view.path, '/');
      assert.equal(view.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
      assert.equal(view.title, 'Codex Hub');

      const html = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'index.html'), 'utf8');
      assert.ok(html.includes('当前对话') && html.includes('全局总览'), 'Missing required two primary tabs');
      assert.ok(
        html.includes('CODEX_CLI_MISSING') &&
          html.includes('CODEX_AUTH_REQUIRED') &&
          html.includes('type="password"') &&
          html.includes('autocomplete="off"'),
        'index.html missing conditional first-run onboarding UI markers',
      );
      assert.ok(!/<(script|link)\b[^>]+https?:\/\//i.test(html), 'index.html must be zero-CDN');
      assert.ok(
        html.includes('__ANTIGRAVITY_SIDECAR_CONFIG__') &&
          html.includes('app.apiError') &&
          html.includes("ev.data.type === 'theme-change'") &&
          html.includes('pane-resizer') &&
          html.includes('btn-toggle-sidebar') &&
          html.includes('function renderMarkdown'),
        'index.html missing SafeContentFrame config, fail-loud error banner, theme-change sync, resizable/collapsible split pane, or GFM Markdown renderer',
      );
      return `entrypoint=${view.entrypoint}, zero-CDN + onboarding + fail-loud host contract + GFM Markdown + resizable/collapsible sidebar verified`;
    });

    await runCheck('1.Static', 'Export contract match between lib-codex-native.mjs and sidecars/dashboard/main.mjs', () => {
      const requiredLibExports = [
        'DATA_DIR',
        'BINDINGS_DIR',
        'TOMBSTONES_DIR',
        'CODEX_HOME',
        'resolveCodexCliBinary',
        'inspectCodexEnvironment',
        'startCodexOAuthLogin',
        'isOAuthLoginRunning',
        'cancelOAuthLoginAsync',
        'configureCodexApiKey',
        'ALLOWED_AUTH_STATUS_ENUMS',
        'isLockMetadataStale',
        'withSessionLock',
        'runCodexDoctor',
        'readNativeThreadsMap',
        'parseRolloutDetails',
        'resolveAgyCallerInfo',
        'resolveAgyConversationMeta',
        'getCallerActiveSessionsSnapshot',
        'loadAllBindings',
        'loadBinding',
        'saveBindingAtomic',
        'deleteBindingFile',
        'hasSessionTombstone',
        'clearSessionTombstone',
        'captureWorkspaceSnapshot',
        'compareWorkspaceSnapshots',
        'diffWorkspaceSnapshots',
        'getActiveDashboardState',
        'getSessionDetail',
        'getFilePreviewOrDiff',
        'dispatchCodexRun',
        'dispatchCodexResume',
        'archiveCodexSession',
        'deleteCodexSession',
      ];
      for (const exp of requiredLibExports) {
        assert.ok(exp in lib, `Missing required export "${exp}" in lib-codex-native.mjs`);
      }

      const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'main.mjs'), 'utf8');
      const importMatch = mainSrc.match(
        /import\s*\{([^{}]*)\}\s*from\s*['"]\.\.\/\.\.\/scripts\/lib-codex-native\.mjs['"]/,
      );
      assert.ok(importMatch, 'sidecars/dashboard/main.mjs must import from ../../scripts/lib-codex-native.mjs');
      const importedNames = importMatch[1]
        .split(',')
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);
      assert.ok(importedNames.length >= 5, 'Expected >= 5 imports from lib-codex-native.mjs');
      for (const name of importedNames) {
        assert.equal(typeof lib[name], 'function', `Imported "${name}" is not a function export on lib-codex-native.mjs`);
      }
      assert.equal(typeof dashMod.createDashboardServer, 'function', 'createDashboardServer export missing');
      assert.equal(typeof dashMod.verifyManifestBundleReady, 'function', 'verifyManifestBundleReady export missing');
      return `${requiredLibExports.length} core exports verified; ${importedNames.length} dashboard imports + verifyManifestBundleReady matched`;
    });

    // =========================================================================
    // 2. P0-1 & Regression 4: Windows Launcher Guard & npm Shim Parser
    // =========================================================================
    await runCheck('2.P0-1/Reg4', 'Windows launcher: no cmd.exe /c, rejects bare node.exe shim, resolves valid @openai/codex npm shim', () => {
      const libSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs'), 'utf8');
      assert.ok(!/ComSpec/i.test(libSrc), 'lib-codex-native.mjs must not reference ComSpec');
      assert.ok(!/['"]\/c['"]/.test(libSrc), 'lib-codex-native.mjs must not invoke cmd /c');

      const resolvedReal = lib.resolveCodexCliBinary({ noCache: true });
      assert.ok(resolvedReal.path, `Expected resolved Codex binary, got ${JSON.stringify(resolvedReal)}`);
      assert.equal(resolvedReal.isCmd, false);
      assert.ok(!/[\\/]app[\\/]Codex\.exe$/.test(resolvedReal.path), 'Must never resolve GUI Codex.exe');
      if (ENABLE_LIVE && process.platform === 'win32') {
        assert.match(resolvedReal.path, /\.exe$/i, `Expected native .exe in live win32 mode, got ${JSON.stringify(resolvedReal)}`);
        assert.equal(resolvedReal.launchMode, 'exe');
      }

      const shimTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p01-reg4-'));
      tempDirsToClean.push(shimTmp);

      // 2a. Unknown batch shim rejected
      const maliciousShim = path.join(shimTmp, 'evil-codex.cmd');
      fs.writeFileSync(maliciousShim, '@echo off\r\necho pwned\r\n', 'utf8');

      // 2b. Regression 4 negative: .cmd referencing bare node.exe (both %dp0%\ and %~dp0\ forms) MUST be rejected!
      const fakeNodeExe = path.join(shimTmp, 'node.exe');
      fs.writeFileSync(fakeNodeExe, 'MZ-dummy', 'utf8');
      const nodeOnlyShimDp0 = path.join(shimTmp, 'node-only-dp0.cmd');
      fs.writeFileSync(
        nodeOnlyShimDp0,
        '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node.exe" -e "console.log(1)" %*\r\n',
        'utf8',
      );
      const nodeOnlyShimTilde = path.join(shimTmp, 'node-only-tilde.cmd');
      fs.writeFileSync(nodeOnlyShimTilde, '@ECHO off\r\n"%~dp0\\node.exe" -e "console.log(1)" %*\r\n', 'utf8');

      // 2c. Regression 4 positive: realistic npm @openai/codex shims (%dp0%\ AND %~dp0\) referencing BOTH node.exe AND @openai\codex\bin\codex.js
      const codexJsPath = path.join(shimTmp, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      fs.mkdirSync(path.dirname(codexJsPath), { recursive: true });
      fs.writeFileSync(codexJsPath, '// verified openai codex entrypoint\n', 'utf8');
      const validNpmShimDp0 = path.join(shimTmp, 'codex-dp0.cmd');
      fs.writeFileSync(
        validNpmShimDp0,
        '@ECHO off\r\nSET dp0=%~dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  "%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
        'utf8',
      );
      const validNpmShimTilde = path.join(shimTmp, 'codex-tilde.cmd');
      fs.writeFileSync(
        validNpmShimTilde,
        '@ECHO off\r\nIF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
        'utf8',
      );

      const prevEnv = process.env.CODEX_BIN;
      try {
        process.env.CODEX_BIN = maliciousShim;
        const rej1 = lib.resolveCodexCliBinary({ noCache: true });
        assert.equal(rej1.path, null);
        assert.equal(rej1.source, 'rejected-batch-shim');

        for (const badNodeShim of [nodeOnlyShimDp0, nodeOnlyShimTilde]) {
          process.env.CODEX_BIN = badNodeShim;
          const rejNode = lib.resolveCodexCliBinary({ noCache: true });
          assert.equal(
            rejNode.path,
            null,
            `Shim referencing only node.exe MUST NOT resolve as Codex (${badNodeShim})! Got: ${JSON.stringify(rejNode)}`,
          );
          assert.equal(rejNode.source, 'rejected-batch-shim');
        }

        for (const goodNpmShim of [validNpmShimDp0, validNpmShimTilde]) {
          process.env.CODEX_BIN = goodNpmShim;
          const okNpm = lib.resolveCodexCliBinary({ noCache: true });
          assert.equal(okNpm.launchMode, 'node', `Expected launchMode='node' for ${goodNpmShim}, got ${JSON.stringify(okNpm)}`);
          assert.equal(okNpm.isCmd, false);
          assert.equal(okNpm.launcherPath, process.execPath);
          assert.equal(path.resolve(okNpm.path), fs.realpathSync(codexJsPath));
          assert.deepEqual(okNpm.entryArgs, [fs.realpathSync(codexJsPath)]);
        }
      } finally {
        if (prevEnv === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevEnv;
        lib.resolveCodexCliBinary({ noCache: true });
      }
      return `native .exe OK; unknown .cmd & bare node.exe shim rejected; valid @openai/codex shim resolved -> node`;
    });

    // =========================================================================
    // 3. Blocker #2/#15 & Regressions 1-2: sync-to-agy.mjs + Sidecar Manifest Check
    // =========================================================================
    await runCheck('3.Sync-Hardening', 'Blocker #2/#15 & Reg 1-2: source-closure guard, overwrite guard, pendingDeletes retry, sha256 manifest, junctions', async () => {
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-sync-optA-'));
      tempDirsToClean.push(tmpBase);

      // 3a. Overlapping src/dest rejected
      assert.throws(() => syncMod.syncPluginToAntigravity(REPO_ROOT, REPO_ROOT), /overlapping/i);
      assert.throws(
        () => syncMod.syncPluginToAntigravity(REPO_ROOT, path.join(REPO_ROOT, 'sub-inside-src')),
        /overlapping/i,
      );

      // 3b. First-deploy overwrite guard (non-empty unknown --dest without manifest refuses colliding file unless --force)
      const noManifestDest = path.join(tmpBase, 'no-manifest-dest');
      fs.mkdirSync(noManifestDest, { recursive: true });
      fs.writeFileSync(path.join(noManifestDest, 'plugin.json'), '{"userOwned":true}\n', 'utf8');
      assert.throws(
        () => syncMod.syncPluginToAntigravity(REPO_ROOT, noManifestDest),
        /Refusing to overwrite|manifest|--force/i,
        'Must refuse overwriting colliding file without manifest unless force=true',
      );
      assert.equal(
        fs.readFileSync(path.join(noManifestDest, 'plugin.json'), 'utf8'),
        '{"userOwned":true}\n',
        'Colliding file must remain untouched after refusal',
      );
      const forcedRes = syncMod.syncPluginToAntigravity(REPO_ROOT, noManifestDest, { force: true });
      assert.equal(forcedRes.ok, true);
      assert.ok(fs.existsSync(path.join(noManifestDest, '.codex-hub-manifest.json')));

      // Verify Sidecar #15 verifyManifestBundleReady: valid -> ok:true, tampered -> ok:false
      const readyOk = dashMod.verifyManifestBundleReady(noManifestDest);
      assert.equal(readyOk.ok, true, `Expected manifest bundle ready: ${JSON.stringify(readyOk)}`);
      const mainMjsCopy = path.join(noManifestDest, 'sidecars', 'dashboard', 'main.mjs');
      const origMainBuf = fs.readFileSync(mainMjsCopy);
      fs.appendFileSync(mainMjsCopy, '\n// tamper\n');
      const readyTampered = dashMod.verifyManifestBundleReady(noManifestDest);
      assert.equal(readyTampered.ok, false, 'Tampered bundle SHA-256 MUST fail verifyManifestBundleReady');
      fs.writeFileSync(mainMjsCopy, origMainBuf);

      // 3c. Required source-closure check: missing mcp_config.json / scripts / sidecar fails with 0 dest SHA-256 changes!
      const cloneSrc = path.join(tmpBase, 'cloned-src');
      syncMod.syncPluginToAntigravity(REPO_ROOT, cloneSrc);
      fs.rmSync(path.join(cloneSrc, '.codex-hub-manifest.json'), { force: true });

      const closureDest = path.join(tmpBase, 'closure-dest');
      const initialSync = syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
      assert.equal(initialSync.ok, true);
      const hashesBefore = snapshotDirHashes(closureDest);

      // Verify per-file sha256 in .codex-hub-manifest.json matches disk
      const manifestData = JSON.parse(
        fs.readFileSync(path.join(closureDest, '.codex-hub-manifest.json'), 'utf8'),
      );
      for (const [rel, meta] of Object.entries(manifestData.files)) {
        assert.match(meta.sha256, /^[0-9a-f]{64}$/, `Invalid sha256 for ${rel}`);
        assert.equal(meta.sha256, hashesBefore.get(rel), `Manifest sha256 mismatch for ${rel}`);
      }

      for (const requiredRel of [
        'LICENSE',
        'mcp_config.json',
        'assets/logo.svg',
        'scripts/mcp-server.mjs',
        'sidecars/dashboard/main.mjs',
      ]) {
        const absReq = path.join(cloneSrc, ...requiredRel.split('/'));
        const backup = fs.readFileSync(absReq);
        fs.unlinkSync(absReq);
        try {
          assert.throws(
            () => syncMod.syncPluginToAntigravity(cloneSrc, closureDest),
            /missing|required/i,
            `Missing required source ${requiredRel} MUST throw`,
          );
          const hashesAfter = snapshotDirHashes(closureDest);
          assert.deepEqual(
            [...hashesAfter.entries()].sort(),
            [...hashesBefore.entries()].sort(),
            `Dest files mutated when required source ${requiredRel} was missing!`,
          );
        } finally {
          fs.writeFileSync(absReq, backup);
        }
      }

      // Turn-3 polish: Manifest-tracked upgrade MUST refuse overwriting a pre-existing UNOWNED file at a newly added source path unless --force!
      const newSrcExtra = path.join(cloneSrc, 'assets', 'new-extra.txt');
      const unownedDestExtra = path.join(closureDest, 'assets', 'new-extra.txt');
      fs.writeFileSync(newSrcExtra, 'from-new-plugin-version\n', 'utf8');
      fs.writeFileSync(unownedDestExtra, 'pre-existing-unowned-user-file\n', 'utf8');
      try {
        assert.throws(
          () => syncMod.syncPluginToAntigravity(cloneSrc, closureDest),
          /Refusing to overwrite|unowned|--force/i,
          'Manifest-tracked upgrade must refuse overwriting unowned colliding file without force',
        );
        assert.equal(
          fs.readFileSync(unownedDestExtra, 'utf8'),
          'pre-existing-unowned-user-file\n',
          'Pre-existing unowned file must remain intact after refusal',
        );
        const forcedUpgrade = syncMod.syncPluginToAntigravity(cloneSrc, closureDest, { force: true });
        assert.equal(forcedUpgrade.ok, true);
        assert.equal(fs.readFileSync(unownedDestExtra, 'utf8'), 'from-new-plugin-version\n');
      } finally {
        fs.rmSync(newSrcExtra, { force: true });
        syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
      }

      // 3d. pendingDeletes recorded on Windows FileShare.None lock & retried cleanly once released!
      if (process.platform === 'win32') {
        const userKeep = path.join(closureDest, 'scripts', 'user-keep.txt');
        fs.writeFileSync(userKeep, 'do not delete', 'utf8');
        const lockedStale = path.join(closureDest, 'scripts', 'locked-stale.mjs');
        fs.writeFileSync(lockedStale, '// locked stale file\n', 'utf8');
        const mPath = path.join(closureDest, '.codex-hub-manifest.json');
        const mObj = JSON.parse(fs.readFileSync(mPath, 'utf8'));
        mObj.files['scripts/locked-stale.mjs'] = { sha256: sha256File(lockedStale), size: 22 };
        fs.writeFileSync(mPath, JSON.stringify(mObj, null, 2), 'utf8');

        const lockHandle = await acquireExclusiveWindowsFileLock(lockedStale);
        try {
          const lockedSyncRes = syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
          assert.equal(lockedSyncRes.ok, false, 'Sync with failed stale unlink must return ok: false');
          assert.equal(lockedSyncRes.cleanupPending, true);
          assert.ok(
            lockedSyncRes.pendingDeletes.includes('scripts/locked-stale.mjs'),
            `Expected pendingDeletes to include scripts/locked-stale.mjs: ${JSON.stringify(lockedSyncRes)}`,
          );
          const persistedManifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
          assert.ok(persistedManifest.pendingDeletes.includes('scripts/locked-stale.mjs'));
        } finally {
          await lockHandle.release();
        }

        const retrySyncRes = syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
        assert.equal(retrySyncRes.ok, true, `Retry sync after unlock must succeed: ${JSON.stringify(retrySyncRes)}`);
        assert.equal(retrySyncRes.cleanupPending, false);
        assert.equal(retrySyncRes.pendingDeletes.length, 0);
        assert.ok(retrySyncRes.removedStale >= 1);
        assert.equal(fs.existsSync(lockedStale), false, 'Locked stale file must be deleted on retry');
        assert.equal(fs.existsSync(userKeep), true, 'Unrelated user file must remain untouched');
      }

      // 3e. Root + subdir symlink/junction rejection
      const outsideDir = path.join(tmpBase, 'outside-target');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'canary.txt'), 'untouched', 'utf8');

      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      const juncRoot = path.join(tmpBase, 'junc-root');
      fs.symlinkSync(outsideDir, juncRoot, linkType);
      assert.throws(() => syncMod.syncPluginToAntigravity(REPO_ROOT, juncRoot), /symlink|junction/i);
      assert.equal(fs.existsSync(path.join(outsideDir, 'plugin.json')), false);

      const juncSubDest = path.join(tmpBase, 'junc-sub-dest');
      fs.mkdirSync(juncSubDest, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(juncSubDest, 'scripts'), linkType);
      assert.throws(() => syncMod.syncPluginToAntigravity(REPO_ROOT, juncSubDest), /symlink|junction|escapes/i);

      return `closure guard (5 missing files incl. LICENSE+logo.svg -> 0 hash changes), unowned overwrite guard, pendingDeletes, sha256 + verifyManifestBundleReady, symlinks/junctions rejected`;
    });

    // =========================================================================
    // 4. Core Regressions & Phase 2 Environment / Onboarding / Turn-3 Polish
    // =========================================================================
    await runCheck('4.Phase2-Env', 'inspectCodexEnvironment() auto-scan + P1-2 enum allowlist + P1-4 prototype safety & env_key readiness', async () => {
      const allowedEnums = new Set([
        'logged-in-chatgpt',
        'logged-in-api-key',
        'logged-in',
        'not-logged-in',
        'unknown',
      ]);

      // 4a. Real machine environment -> ready: true, zero secrets leaked, zero raw CLI statusText
      const realEnv = lib.inspectCodexEnvironment({ force: true });
      assert.equal(realEnv.ready, true, `Real environment expected ready=true: ${JSON.stringify(realEnv)}`);
      assert.equal(realEnv.reasonCode, null);
      assert.equal(realEnv.cli?.found, true);
      assert.equal('statusText' in (realEnv.auth || {}), false, 'P1-2: auth.statusText raw CLI output must NOT exist');
      if (realEnv.auth?.status !== undefined) {
        assert.ok(
          allowedEnums.has(realEnv.auth.status),
          `P1-2: auth.status "${realEnv.auth.status}" not in fixed enum allowlist`,
        );
      }
      const realJson = JSON.stringify(realEnv);
      assert.ok(!/sk-[a-zA-Z0-9]{16,}/.test(realJson), 'inspectCodexEnvironment must never return raw API keys');

      const dashState = lib.getActiveDashboardState(TEST_CONV_ID);
      assert.equal(dashState.setupStatus?.ready, true);

      // 4b. Isolated empty temp CODEX_HOME (never mutating real ~/.codex!) -> CODEX_AUTH_REQUIRED + dispatchCodexRun fast-fail
      const envTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p2-env-'));
      tempDirsToClean.push(envTmp);
      const emptyHome = path.join(envTmp, 'empty-codex-home');
      fs.mkdirSync(emptyHome, { recursive: true });

      const prevApiKey = process.env.OPENAI_API_KEY;
      const prevCodexHome = process.env.CODEX_HOME;
      const prevMissingTestKey = process.env.CODEX_HUB_MISSING_TEST_KEY;
      try {
        delete process.env.OPENAI_API_KEY;
        delete process.env.CODEX_HUB_MISSING_TEST_KEY;
        const emptyStatus = lib.inspectCodexEnvironment({ force: true, codexHome: emptyHome });
        assert.equal(emptyStatus.ready, false, `Empty CODEX_HOME expected ready=false: ${JSON.stringify(emptyStatus)}`);
        assert.equal(emptyStatus.reasonCode, 'CODEX_AUTH_REQUIRED');
        assert.equal('statusText' in (emptyStatus.auth || {}), false);
        if (emptyStatus.auth?.status !== undefined) {
          assert.ok(allowedEnums.has(emptyStatus.auth.status));
        }

        process.env.CODEX_HOME = emptyHome;
        const fastFail = await lib.dispatchCodexRun({
          cwd: REPO_ROOT,
          prompt: 'should fail fast before spawning codex',
          sandbox: 'read-only',
        });
        assert.equal(fastFail.ok, false);
        assert.equal(fastFail.errorCode, 'CODEX_AUTH_REQUIRED');
        assert.equal(fastFail.setupStatus?.ready, false);

        // 4c. Isolated custom config.toml with requires_openai_auth=false + bearer token -> ready (0 secret leak)
        const customHome = path.join(envTmp, 'custom-codex-home');
        fs.mkdirSync(customHome, { recursive: true });
        const secretCanary = 'sk-canary-must-never-leak-778899';
        fs.writeFileSync(
          path.join(customHome, 'config.toml'),
          [
            'model_provider = "custom"',
            'model = "gpt-test-custom"',
            '',
            '[model_providers.custom]',
            'base_url = "https://custom.example.invalid/v1"',
            'requires_openai_auth = false',
            `experimental_bearer_token = "${secretCanary}"`,
            '',
          ].join('\n'),
          'utf8',
        );
        const customStatus = lib.inspectCodexEnvironment({ force: true, codexHome: customHome });
        assert.equal(customStatus.ready, true, `Custom config.toml expected ready=true: ${JSON.stringify(customStatus)}`);
        assert.equal(customStatus.authMethod, 'config-toml');
        assert.equal(customStatus.config?.activeProvider?.requiresOpenaiAuth, false);
        assert.equal(customStatus.config?.activeProvider?.hasBearerToken, true);
        assert.equal(customStatus.config?.activeProvider?.hasBaseUrl, true);
        assert.ok(
          !JSON.stringify(customStatus).includes(secretCanary),
          'inspectCodexEnvironment MUST NEVER leak bearer token value!',
        );

        // 4d. P1-4 Prototype safety: [model_providers.constructor] & [model_providers.__proto__] MUST NOT pollute Object.prototype!
        const protoHome = path.join(envTmp, 'proto-codex-home');
        fs.mkdirSync(protoHome, { recursive: true });
        fs.writeFileSync(
          path.join(protoHome, 'config.toml'),
          [
            'model_provider = "constructor"',
            '',
            '[model_providers.__proto__]',
            'polluted = "yes"',
            'requires_openai_auth = false',
            '',
            '[model_providers.constructor]',
            'base_url = "https://proto.example.invalid/v1"',
            'requires_openai_auth = false',
            'env_key = "CODEX_HUB_MISSING_TEST_KEY"',
            '',
          ].join('\n'),
          'utf8',
        );
        const protoStatus = lib.inspectCodexEnvironment({ force: true, codexHome: protoHome });
        assert.equal(({}).polluted, undefined, 'P1-4: Object.prototype MUST NOT be polluted!');
        assert.equal(Object.prototype.polluted, undefined);
        assert.equal(
          Object.getPrototypeOf(protoStatus.config?.providers),
          null,
          'P1-4: providers map must use Object.create(null)',
        );
        // P1-4 env_key accuracy: declared env_key is missing -> MUST be ready=false (CODEX_AUTH_REQUIRED), even with requires_openai_auth=false!
        assert.equal(
          protoStatus.ready,
          false,
          `P1-4: Missing declared env_key MUST report ready=false, got ${JSON.stringify(protoStatus)}`,
        );
        assert.equal(protoStatus.reasonCode, 'CODEX_AUTH_REQUIRED');

        // Once env_key IS set -> ready=true without leaking env value!
        const envKeyCanary = 'sk-env-key-canary-never-leak-554433';
        process.env.CODEX_HUB_MISSING_TEST_KEY = envKeyCanary;
        const envKeyReady = lib.inspectCodexEnvironment({ force: true, codexHome: protoHome });
        assert.equal(envKeyReady.ready, true, `Expected ready=true when declared env_key is set: ${JSON.stringify(envKeyReady)}`);
        assert.equal(envKeyReady.authMethod, 'config-toml');
        assert.ok(!JSON.stringify(envKeyReady).includes(envKeyCanary), 'Must never leak env_key value');
      } finally {
        if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevApiKey;
        if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevCodexHome;
        if (prevMissingTestKey === undefined) delete process.env.CODEX_HUB_MISSING_TEST_KEY;
        else process.env.CODEX_HUB_MISSING_TEST_KEY = prevMissingTestKey;
        lib.inspectCodexEnvironment({ force: true });
      }

      return `real=ready(${realEnv.authMethod}), enum-only auth OK, proto-safe (null proto), missing env_key -> CODEX_AUTH_REQUIRED, set env_key -> ready`;
    });

    await runCheck('4.Phase2-ApiKey', 'configureCodexApiKey() P1-3 HTTPS non-loopback check, injection guard & 409 ERR_CONFIG_EXISTS', async () => {
      const cfgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p2-apikey-'));
      tempDirsToClean.push(cfgTmp);
      const existingTomlPath = path.join(cfgTmp, 'config.toml');
      const origToml = 'model = "keep-original"\n';
      fs.writeFileSync(existingTomlPath, origToml, 'utf8');

      // Newline / control-char injection in apiKey -> 400 without echoing secret
      const badKey = 'sk-injected-secret-112233\nline2';
      const rBadKey = await lib.configureCodexApiKey({ apiKey: badKey, codexHome: cfgTmp });
      assert.equal(rBadKey.ok, false);
      assert.equal(rBadKey.status, 400);
      assert.ok(!JSON.stringify(rBadKey).includes('sk-injected-secret-112233'), 'Must never echo apiKey');

      // P1-3: Non-loopback plain HTTP MUST be rejected (400 ERR_INVALID_BASE_URL), along with bad schemes/injections
      for (const badUrl of [
        'http://api.example.com/v1',
        'http://192.168.1.10:8080/v1',
        'https://ok.example/v1\nfoo',
        'ftp://bad.example/v1',
        'https://bad"quote.example/v1',
      ]) {
        const rBadUrl = await lib.configureCodexApiKey({
          apiKey: 'sk-valid-key-999',
          baseUrl: badUrl,
          codexHome: cfgTmp,
        });
        assert.equal(rBadUrl.ok, false, `Bad/non-loopback-http baseUrl must fail: ${badUrl}`);
        assert.equal(rBadUrl.status, 400, `Expected 400 for ${badUrl}, got ${rBadUrl.status}`);
        assert.equal(rBadUrl.errorCode, 'ERR_INVALID_BASE_URL');
        assert.ok(!JSON.stringify(rBadUrl).includes('sk-valid-key-999'));
      }

      // Injection in model -> 400
      const rBadModel = await lib.configureCodexApiKey({
        apiKey: 'sk-valid-key-999',
        model: 'gpt-5\n[evil]',
        codexHome: cfgTmp,
      });
      assert.equal(rBadModel.ok, false);
      assert.equal(rBadModel.status, 400);

      // P1-3 positive + 409 check: BOTH https:// and loopback http://127.0.0.1:... pass URL validation and reach 409 ERR_CONFIG_EXISTS (without running codex login!)
      const secretKey = 'sk-must-never-echo-445566';
      for (const allowedUrl of ['https://custom.example.invalid/v1', 'http://127.0.0.1:11434/v1', 'http://localhost:11434/v1']) {
        const rConflict = await lib.configureCodexApiKey({
          apiKey: secretKey,
          baseUrl: allowedUrl,
          model: 'gpt-5',
          overwriteConfig: false,
          codexHome: cfgTmp,
        });
        assert.equal(rConflict.ok, false);
        assert.equal(
          rConflict.status,
          409,
          `Allowed URL ${allowedUrl} should pass URL validation and hit 409 ERR_CONFIG_EXISTS, got ${JSON.stringify(rConflict)}`,
        );
        assert.equal(rConflict.errorCode, 'ERR_CONFIG_EXISTS');
        assert.ok(!JSON.stringify(rConflict).includes(secretKey), '409 response must never echo apiKey');
      }
      assert.equal(fs.readFileSync(existingTomlPath, 'utf8'), origToml, 'Existing temp config.toml must remain untouched');

      return `non-loopback http:// rejected (400), https:// & loopback http:// accepted -> 409 ERR_CONFIG_EXISTS, 0 secret echo`;
    });

    await runCheck('4.P1-3-CrossProc', 'Two-process OAuth lease lock (same CODEX_HOME, DIFFERENT CODEX_HUB_DATA_DIR): Process 2 returns 409 until Process 1 cancels', async () => {
      const raceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p13-race-'));
      tempDirsToClean.push(raceRoot);
      const raceCodexHome = path.join(raceRoot, 'codex-home');
      const raceDataDir1 = path.join(raceRoot, 'data-dir-proc-1');
      const raceDataDir2 = path.join(raceRoot, 'data-dir-proc-2');
      fs.mkdirSync(raceCodexHome, { recursive: true });
      const mockBin = MOCK_CODEX_SHIM || createOfflineMockCodexCli(raceRoot);
      const libUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs')).href;
      const raceEnv1 = {
        ...process.env,
        CODEX_HOME: raceCodexHome,
        CODEX_HUB_DATA_DIR: raceDataDir1,
        CODEX_BIN: mockBin,
      };
      const raceEnv2 = {
        ...process.env,
        CODEX_HOME: raceCodexHome,
        CODEX_HUB_DATA_DIR: raceDataDir2,
        CODEX_BIN: mockBin,
      };

      const holderScript = `
        import { startCodexOAuthLogin, cancelOAuthLoginAsync } from ${JSON.stringify(libUrl)};
        const r = await startCodexOAuthLogin({ codexHome: process.env.CODEX_HOME, waitMs: 1200 });
        if (!r.ok || r.status !== 'started') {
          console.error('HOLDER_START_FAIL', JSON.stringify(r));
          process.exit(2);
        }
        console.log('HOLDER_READY ' + JSON.stringify({ status: r.status, authUrl: r.authUrl }));
        process.stdin.resume();
        process.stdin.once('data', async () => {
          await cancelOAuthLoginAsync(2000);
          console.log('HOLDER_CANCELLED');
          process.exit(0);
        });
      `;
      const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
        env: raceEnv1,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let holderOut = '';
      let holderErr = '';
      try {
        await new Promise((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error(`Holder timed out: ${holderOut} / ${holderErr}`)), 10000);
          holder.stdout.on('data', (c) => {
            holderOut += c.toString('utf8');
            if (holderOut.includes('HOLDER_READY')) {
              clearTimeout(timer);
              resolveReady();
            }
          });
          holder.stderr.on('data', (c) => { holderErr += c.toString('utf8'); });
          holder.once('exit', (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`Holder exited early (${code}): ${holderErr}`));
          });
        });

        // Verify lockfile lives directly under CODEX_HOME (not under CODEX_HUB_DATA_DIR)
        assert.ok(
          fs.existsSync(path.join(raceCodexHome, '.codex-hub-onboarding.lock')),
          'Expected per-CODEX_HOME lockfile inside CODEX_HOME',
        );

        // Process 2 (separate OS process AND different CODEX_HUB_DATA_DIR!) tries BOTH configureCodexApiKey and startCodexOAuthLogin on same CODEX_HOME
        const contenderScript = `
          import { configureCodexApiKey, startCodexOAuthLogin } from ${JSON.stringify(libUrl)};
          const rApi = await configureCodexApiKey({ apiKey: 'sk-race-secret-999', codexHome: process.env.CODEX_HOME });
          const rOauth = await startCodexOAuthLogin({ codexHome: process.env.CODEX_HOME, waitMs: 500 });
          console.log(JSON.stringify({ rApi, rOauth }));
        `;
        const contenderRaw = execFileSync(process.execPath, ['--input-type=module', '-e', contenderScript], {
          env: raceEnv2,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10000,
        });
        assert.ok(!contenderRaw.includes('sk-race-secret-999'), 'Contender 409 must not echo apiKey');
        const { rApi, rOauth } = JSON.parse(contenderRaw);
        assert.equal(rApi.ok, false);
        assert.equal(rApi.status, 409, `Cross-process configureCodexApiKey expected 409, got ${JSON.stringify(rApi)}`);
        assert.equal(rApi.errorCode, 'ERR_ONBOARDING_BUSY');
        assert.equal(rOauth.ok, false);
        assert.equal(rOauth.status, 409, `Cross-process startCodexOAuthLogin expected 409, got ${JSON.stringify(rOauth)}`);
        assert.equal(rOauth.errorCode, 'ERR_ONBOARDING_BUSY');

        // Tell Process 1 to cancel OAuth and exit -> releases cross-process lease lock
        await new Promise((resolveExit, rejectExit) => {
          const timer = setTimeout(() => rejectExit(new Error('Holder cancel timed out')), 8000);
          holder.once('exit', () => {
            clearTimeout(timer);
            resolveExit();
          });
          holder.stdin.write('cancel\n');
          holder.stdin.end();
        });

        assert.equal(
          fs.existsSync(path.join(raceCodexHome, '.codex-hub-onboarding.lock')),
          false,
          'Per-CODEX_HOME lockfile must be cleaned up after OAuth cancel',
        );

        // Process 3 (with raceEnv2) retries configureCodexApiKey -> lock is released and call succeeds!
        const afterScript = `
          import { configureCodexApiKey } from ${JSON.stringify(libUrl)};
          const r = await configureCodexApiKey({ apiKey: 'sk-after-release-111', codexHome: process.env.CODEX_HOME });
          console.log(JSON.stringify(r));
        `;
        const afterRaw = execFileSync(process.execPath, ['--input-type=module', '-e', afterScript], {
          env: raceEnv2,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10000,
        });
        assert.ok(!afterRaw.includes('sk-after-release-111'));
        const afterRes = JSON.parse(afterRaw);
        assert.equal(afterRes.ok, true, `Expected configureCodexApiKey to succeed after OAuth cancel, got ${afterRaw}`);
        assert.equal(afterRes.credentialsUpdated, true);
      } finally {
        try { holder.kill('SIGKILL'); } catch {}
      }
      return `Same CODEX_HOME + distinct DATA_DIRs: Process 2 apiKey & OAuth both 409 ERR_ONBOARDING_BUSY -> post-cancel lock removed & Process 3 succeeds`;
    });

    await runCheck('4.P2-CallerAndRoster', 'Caller origin detection (main/swarm/subagent/unknown/unbound) & activeSessions scope isolation', async () => {
      const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p2-brain-'));
      tempDirsToClean.push(tmpBrain);
      const rootConv = crypto.randomUUID();
      const swarmConv = crypto.randomUUID();
      const subConv = crypto.randomUUID();
      const sibConv = crypto.randomUUID();

      fs.mkdirSync(path.join(tmpBrain, rootConv, '.system_generated', 'swarm'), { recursive: true });
      fs.mkdirSync(path.join(tmpBrain, rootConv, '.system_generated', 'subagents'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpBrain, rootConv, '.system_generated', 'swarm', 'members.json'),
        JSON.stringify({ members: { core: { conversation_id: swarmConv, role: 'worker' } } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpBrain, rootConv, '.system_generated', 'subagents', `${subConv}.json`),
        JSON.stringify({ conversationId: subConv, subagentDescriptor: { typeName: 'research', role: 'Codebase Researcher' } }),
        'utf8',
      );

      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: rootConv, agyRootConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'main', callerRole: '' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: swarmConv, agyRootConversationId: rootConv, parentConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'swarm', callerRole: 'core' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: subConv, agyRootConversationId: rootConv, parentConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'subagent', callerRole: 'Codebase Researcher' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: '../../evil', agyRootConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'subagent', callerRole: '' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: 'unbound', agyRootConversationId: 'unbound', brainDir: tmpBrain }), { callerKind: 'unbound', callerRole: '' });

      // Missing host LS address -> honest callerKind='unknown' (does not falsely claim 'main')
      const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
      try {
        delete process.env.ANTIGRAVITY_LS_ADDRESS;
        const noHostMeta = await lib.resolveAgyConversationMeta(subConv);
        assert.equal(noHostMeta.callerKind, 'unknown');
      } finally {
        if (prevLs !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
      }

      // activeSessions scoping: root sees main + swarm + sibling; worker sees only own; unbound -> empty
      const sMain = crypto.randomUUID();
      const sSwarm = crypto.randomUUID();
      const sSib = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const leaseEnd = Date.now() + 60000;
      try {
        for (const [sid, conv, kind, role, title] of [
          [sMain, rootConv, 'main', '', 'Task Main'],
          [sSwarm, swarmConv, 'swarm', 'core', 'Task Core'],
          [sSib, sibConv, 'swarm', 'dashboard', 'Task Sibling'],
        ]) {
          lib.saveBindingAtomic({
            sessionId: sid,
            title,
            cwd: REPO_ROOT,
            sandbox: 'read-only',
            agyConversationId: conv,
            agyRootConversationId: rootConv,
            agyCallerKind: kind,
            agyCallerRole: role,
            running: true,
            runningPid: process.pid,
            leaseExpiresAtMs: leaseEnd,
            archived: false,
            createdAt: nowIso,
            updatedAt: nowIso,
            turns: [{ turnIndex: 1 }],
            filesTouched: [],
          });
        }
        const rootSnap = lib.getCallerActiveSessionsSnapshot(rootConv);
        assert.equal(rootSnap.activeSessionCount, 3);
        const swarmSnap = lib.getCallerActiveSessionsSnapshot(swarmConv);
        assert.equal(swarmSnap.activeSessionCount, 1);
        assert.equal(swarmSnap.activeSessions[0].sessionId, sSwarm);
        assert.equal(swarmSnap.activeSessions[0].caller, 'swarm:core');
        assert.deepEqual(lib.getCallerActiveSessionsSnapshot('unbound'), { activeSessionCount: 0, activeSessions: [] });
      } finally {
        lib.deleteBindingFile(sMain);
        lib.deleteBindingFile(sSwarm);
        lib.deleteBindingFile(sSib);
      }
      return `callerKind (main/swarm/subagent/unknown/unbound) + root/sibling/unbound activeSessions isolation verified`;
    });

    await runCheck('4.Turn3-Polish', 'Live PID lock protection (no TTL steal while PID alive) & deleteCodexSession cancelled-unverified', async () => {
      // 4d. Live PID lock staleness check: expired TTL with alive process.pid is NEVER stale!
      assert.equal(
        lib.isLockMetadataStale({ pid: process.pid, owner: 'alive-test', createdAtMs: 1, expiresAtMs: 1 }),
        false,
        'Live PID lock MUST NOT be considered stale even when TTL expired',
      );
      assert.equal(
        lib.isLockMetadataStale({ pid: 999999999, owner: 'dead-test', createdAtMs: 1, expiresAtMs: Date.now() + 999999 }),
        true,
        'Dead PID lock MUST be considered stale',
      );

      const lockTestId = 'cccccccc-0000-4000-8000-00000000000c';
      const locksDir = path.join(BINDINGS_DIR, '.locks');
      const lockFile = path.join(locksDir, `${lockTestId}.lock`);
      fs.mkdirSync(locksDir, { recursive: true });
      const liveMeta = JSON.stringify({
        pid: process.pid,
        owner: 'live-pid-holder-sentinel',
        createdAtMs: 1,
        expiresAtMs: 1,
      });
      fs.writeFileSync(lockFile, liveMeta, 'utf8');
      try {
        assert.throws(
          () => lib.withSessionLock(lockTestId, () => 'should-not-run', { timeoutMs: 180 }),
          /lock|timed out/i,
          'withSessionLock MUST NOT steal lock held by alive PID even when TTL expired!',
        );
        assert.ok(
          fs.readFileSync(lockFile, 'utf8').includes('live-pid-holder-sentinel'),
          'Live PID lockfile must remain untouched',
        );
      } finally {
        fs.rmSync(lockFile, { force: true });
      }

      // 4e. deleteCodexSession cancelled/aborted -> cancelled-unverified, nativeDeleted: null, binding preserved!
      const cancelId = 'dddddddd-0000-4000-8000-00000000000d';
      const cancelBindingPath = path.join(BINDINGS_DIR, `${cancelId}.json`);
      try {
        lib.saveBindingAtomic({
          sessionId: cancelId,
          title: 'cancel-delete-test',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: TEST_CONV_ID,
          agyRootConversationId: TEST_CONV_ID,
          running: false,
          archived: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          turns: [],
          filesTouched: [],
        });
        const ac = new AbortController();
        ac.abort('verifier-test-cancel');
        const cancelRes = await lib.deleteCodexSession(cancelId, { signal: ac.signal });
        assert.equal(cancelRes.ok, false);
        assert.equal(cancelRes.status, 'cancelled-unverified');
        assert.equal(cancelRes.nativeDeleted, null);
        assert.equal(cancelRes.bindingDeleted, false);
        assert.ok(fs.existsSync(cancelBindingPath), 'Binding MUST be preserved when delete is cancelled!');
      } finally {
        lib.deleteBindingFile(cancelId);
      }

      return `live-PID expired-TTL lock preserved (no steal); cancelled delete -> cancelled-unverified, nativeDeleted=null, binding preserved`;
    });

    await runCheck('4.Core', 'P1-4 deleteCodexSession preserves binding on native failure + #10 Git-vs-FS snapshotComplete=false', async () => {
      const fakeId = 'deadbeef-0000-4000-8000-000000000404';
      const fakeBindingPath = path.join(BINDINGS_DIR, `${fakeId}.json`);
      try {
        lib.saveBindingAtomic({
          sessionId: fakeId,
          title: 'p1-4-regression-test',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: TEST_CONV_ID,
          agyRootConversationId: TEST_CONV_ID,
          running: false,
          archived: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          turns: [],
          filesTouched: [],
        });
        assert.ok(fs.existsSync(fakeBindingPath));

        const delRes = await lib.deleteCodexSession(fakeId);
        assert.equal(delRes.ok, false);
        assert.equal(delRes.status, 'native-delete-failed');
        assert.equal(delRes.nativeDeleted, false);
        assert.equal(delRes.bindingDeleted, false);
        assert.ok(fs.existsSync(fakeBindingPath), 'Binding MUST be preserved when native delete fails!');
      } finally {
        lib.deleteBindingFile(fakeId);
      }

      // #10: Git-vs-FS snapshot mismatch MUST yield comparable=false, complete=false (never true!)
      const snapGit = {
        cwd: REPO_ROOT,
        mode: 'git',
        isGit: true,
        root: REPO_ROOT,
        gitRoot: REPO_ROOT,
        head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        statusMap: new Map(),
        numstatMap: new Map(),
        files: new Map(),
        complete: true,
        truncated: false,
        error: null,
      };
      const snapFs = {
        cwd: REPO_ROOT,
        mode: 'fs',
        isGit: false,
        root: REPO_ROOT,
        gitRoot: null,
        head: null,
        statusMap: new Map(),
        numstatMap: new Map(),
        files: new Map(),
        complete: true,
        truncated: false,
        error: null,
      };
      const cmp = lib.compareWorkspaceSnapshots(REPO_ROOT, snapGit, snapFs);
      assert.equal(cmp.comparable, false, `Expected comparable=false on Git-vs-FS mismatch: ${JSON.stringify(cmp)}`);
      assert.equal(cmp.complete, false, `Expected complete=false on Git-vs-FS mismatch: ${JSON.stringify(cmp)}`);

      const diffArr = lib.diffWorkspaceSnapshots(REPO_ROOT, snapGit, snapFs);
      assert.equal(diffArr.comparable, false);
      assert.equal(diffArr.complete, false);

      return `P1-4 native-delete-failed preserved binding; #10 Git-vs-FS -> comparable=false, complete=false`;
    });

    await runCheck('4.Core', 'P1-9 tri-state SQLite, P2-16 unbound fallback & Regression 5 `codex-ctl list --scope current` text==JSON', async () => {
      const nativeRes = lib.readNativeThreadsMap();
      assert.equal(nativeRes.status, 'ok');
      assert.ok(nativeRes.threads instanceof Map);

      const dashState = lib.getActiveDashboardState(TEST_CONV_ID);
      assert.equal(dashState.stale, false);
      assert.equal(dashState.sqliteStatus, 'ok');
      assert.equal(dashState.codexStatus?.sqliteAvailable, true);

      // P2-16: missing explicit & env conv ID -> unbound
      const prevConvEnv = process.env.ANTIGRAVITY_CONVERSATION_ID;
      try {
        delete process.env.ANTIGRAVITY_CONVERSATION_ID;
        const meta = await lib.resolveAgyConversationMeta();
        assert.equal(meta.rootConversationId, 'unbound');
        assert.equal(meta.title, '');
      } finally {
        if (prevConvEnv !== undefined) process.env.ANTIGRAVITY_CONVERSATION_ID = prevConvEnv;
      }

      // Regression 5: codex-ctl.mjs list --scope current text excludes other AGY conversations just like --json
      const convA = '11111111-1111-4111-8111-111111111111';
      const convB = '22222222-2222-4222-8222-222222222222';
      const sessA = 'aaaaaaaa-0000-4000-8000-00000000000a';
      const sessB = 'bbbbbbbb-0000-4000-8000-00000000000b';
      const leaseEnd = Date.now() + 60000;
      const nowIso = new Date().toISOString();
      try {
        lib.saveBindingAtomic({
          sessionId: sessA,
          title: 'ONLY_IN_CONV_A_TITLE',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: convA,
          agyRootConversationId: convA,
          agyConversationTitle: 'Conv A',
          running: true,
          runningPid: process.pid,
          leaseExpiresAtMs: leaseEnd,
          archived: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          turns: [],
          filesTouched: [],
        });
        lib.saveBindingAtomic({
          sessionId: sessB,
          title: 'SECRET_CONV_B_TITLE',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: convB,
          agyRootConversationId: convB,
          agyConversationTitle: 'Conv B',
          running: true,
          runningPid: process.pid,
          leaseExpiresAtMs: leaseEnd,
          archived: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          turns: [],
          filesTouched: [],
        });

        const ctlPath = path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs');
        const txt = execFileSync(
          process.execPath,
          [ctlPath, 'list', '--agy-conv', convA, '--scope', 'current'],
          { encoding: 'utf8', windowsHide: true, timeout: 10000 },
        );
        const jsOut = JSON.parse(
          execFileSync(
            process.execPath,
            [ctlPath, 'list', '--agy-conv', convA, '--scope', 'current', '--json'],
            { encoding: 'utf8', windowsHide: true, timeout: 10000 },
          ),
        );

        assert.ok(txt.includes('ONLY_IN_CONV_A_TITLE'), `Expected Conv A in text output:\n${txt}`);
        assert.ok(!txt.includes('SECRET_CONV_B_TITLE'), `Conv B leaked into --scope current text output:\n${txt}`);
        assert.ok(!txt.includes(convB), `Conv B ID leaked into --scope current text output:\n${txt}`);
        assert.ok((jsOut.currentSessions || []).some((s) => s.sessionId === sessA));
        assert.equal((jsOut.currentSessions || []).some((s) => s.sessionId === sessB), false);
      } finally {
        lib.deleteBindingFile(sessA);
        lib.deleteBindingFile(sessB);
      }

      return `sqlite=ok, missing convId -> unbound, --scope current text & JSON strictly filtered to convA`;
    });

    // =========================================================================
    // 5. CLI `doctor` Check
    // =========================================================================
    await runCheck('5.Doctor', 'CLI `codex-ctl.mjs doctor` + P1-2 enum-only loginStatus + P1-6 strictly read-only (0 probe writes)', async () => {
      const allowedEnums = new Set([
        'logged-in-chatgpt',
        'logged-in-api-key',
        'logged-in',
        'not-logged-in',
        'unknown',
      ]);

      // P1-6: Ensure runCodexDoctor() is 100% read-only (no probe file created/unlinked in BINDINGS_DIR)
      const libSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs'), 'utf8');
      assert.ok(!libSrc.includes('.doctor-probe-'), 'P1-6: runCodexDoctor must NOT write .doctor-probe-* files');
      fs.mkdirSync(BINDINGS_DIR, { recursive: true });
      const beforeEntries = fs.readdirSync(BINDINGS_DIR).sort();
      const beforeMtimeMs = fs.statSync(BINDINGS_DIR).mtimeMs;
      const directDoc = await lib.runCodexDoctor();
      const afterEntries = fs.readdirSync(BINDINGS_DIR).sort();
      const afterMtimeMs = fs.statSync(BINDINGS_DIR).mtimeMs;
      assert.deepEqual(afterEntries, beforeEntries, 'runCodexDoctor mutated BINDINGS_DIR contents');
      assert.equal(afterMtimeMs, beforeMtimeMs, 'runCodexDoctor mutated BINDINGS_DIR mtime (wrote/unlinked probe!)');
      assert.equal(directDoc.ok, true);
      assert.ok(allowedEnums.has(directDoc.codex?.loginStatus), `P1-2: unexpected loginStatus enum: ${directDoc.codex?.loginStatus}`);

      const ctlPath = path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs');
      const textOut = execFileSync(process.execPath, [ctlPath, 'doctor'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
      });
      assert.ok(/codex-cli/i.test(textOut), `Expected Rust codex-cli in text output:\n${textOut}`);
      assert.ok(/logged-in(-chatgpt|-api-key)?/i.test(textOut), `Expected fixed auth enum in text output:\n${textOut}`);
      assert.ok(/node:sqlite/i.test(textOut), `Expected node:sqlite in text output:\n${textOut}`);

      const jsonOut = execFileSync(process.execPath, [ctlPath, 'doctor', '--json'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
      });
      const doc = JSON.parse(jsonOut);
      assert.equal(doc.ok, true, `doctor.ok expected true: ${jsonOut}`);
      assert.equal(doc.nodeSqliteAvailable, true);
      assert.ok(doc.codex?.path && !/[\\/]app[\\/]Codex\.exe$/.test(doc.codex.path), 'Must not resolve GUI Codex.exe');
      assert.ok(/codex-cli/i.test(doc.codex.version), `Unexpected version: ${doc.codex.version}`);
      assert.equal(typeof doc.codex.startupMs, 'number');
      if (ENABLE_LIVE) {
        assert.ok(doc.codex.startupMs < 200, `Expected live startup < 200ms, got ${doc.codex.startupMs}ms`);
      }
      assert.equal(doc.codex.loggedIn, true);
      assert.ok(
        allowedEnums.has(doc.codex.loginStatus),
        `P1-2: doctor.codex.loginStatus must be fixed enum, got "${doc.codex.loginStatus}"`,
      );
      assert.equal(doc.sqlite?.ok, true);
      assert.equal(doc.bindingsDir?.ok, true);

      metrics.codexVersion = doc.codex.version;
      metrics.codexBinary = doc.codex.path;
      metrics.codexStartupMs = doc.codex.startupMs;
      metrics.loginStatus = doc.codex.loginStatus;
      return `${doc.codex.version}, startup=${doc.codex.startupMs}ms, enum=${doc.codex.loginStatus}, read-only (0 probe writes), sqlite threads=${doc.sqlite.threadCount}`;
    });

    // =========================================================================
    // 6. P1-7, P2-14 & Regression 3: MCP Framing, Strict Validation & Duplicate ID
    // =========================================================================
    mcpFraming = new McpStdioClient(path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs'));
    mcpFraming.start();

    await runCheck('6.MCP-Hardening', 'Protocol negotiation, strict validation, malformed/17MiB recovery & Reg 3 duplicate in-flight id', async () => {
      const initRes = await mcpFraming.request('initialize', {
        protocolVersion: '1999-01-01',
        capabilities: {},
        clientInfo: { name: 'codex-hub-verifier', version: '0.1.0' },
      });
      assert.equal(initRes.protocolVersion, '2025-03-26');
      mcpFraming.notify('notifications/initialized', {});

      // Invalid sandbox enum, string "false" worktree, unknown key, out-of-range timeoutMs
      for (const [tool, badArgs, label] of [
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', sandbox: 'root-all' }, 'invalid sandbox enum'],
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', worktree: 'false' }, 'string "false" worktree'],
        ['codex_list', { unexpectedFlag: true }, 'unknown param'],
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', timeoutMs: 99999999 }, 'out-of-range timeoutMs'],
      ]) {
        const res = await mcpFraming.callTool(tool, badArgs);
        assert.equal(res.raw.isError, true, `Expected isError=true for ${label}`);
        assert.equal(res.data.ok, false, `Expected ok=false for ${label}`);
      }

      // Regression 3: Duplicate in-flight JSON-RPC id rejected cleanly (-32600) while original completes!
      const dupId = 9001;
      const dupMsgs = [];
      const gotBoth = new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error(`Timed out waiting for duplicate id=${dupId} responses (got ${dupMsgs.length})`)),
          15000,
        );
        const unsub = mcpFraming.onMessage((msg) => {
          if (msg.id === dupId) {
            dupMsgs.push(msg);
            if (dupMsgs.length >= 2) {
              clearTimeout(t);
              unsub();
              resolve();
            }
          }
        });
      });
      // Send a slow tool call (`codex_doctor` runs child processes ~100ms) followed immediately by duplicate id
      mcpFraming.writeRaw(
        JSON.stringify({
          jsonrpc: '2.0',
          id: dupId,
          method: 'tools/call',
          params: { name: 'codex_doctor', arguments: {} },
        }) +
          '\n' +
          JSON.stringify({
            jsonrpc: '2.0',
            id: dupId,
            method: 'ping',
            params: {},
          }) +
          '\n',
      );
      await gotBoth;
      const dupErr = dupMsgs.find((m) => m.error);
      const dupOk = dupMsgs.find((m) => m.result);
      assert.ok(dupErr && dupErr.error.code === -32600, `Expected -32600 duplicate error: ${JSON.stringify(dupMsgs)}`);
      assert.ok(
        dupOk && dupOk.result?.structuredContent?.ok === true,
        `Original in-flight codex_doctor must complete unclobbered: ${JSON.stringify(dupMsgs)}`,
      );

      // Malformed JSON line -> error, next ping succeeds
      const prevNullErrs = mcpFraming.nullIdErrors.length;
      mcpFraming.writeRaw('{not-valid-json\n');
      assert.deepEqual(await mcpFraming.request('ping', {}, 5000), {});
      assert.ok(mcpFraming.nullIdErrors.length > prevNullErrs);

      // Oversized 17 MiB NDJSON line -> error, next ping succeeds
      const prevNullErrs2 = mcpFraming.nullIdErrors.length;
      const chunk1MB = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 17; i++) mcpFraming.writeRaw(chunk1MB);
      mcpFraming.writeRaw('\n');
      assert.deepEqual(await mcpFraming.request('ping', {}, 10000), {});
      assert.ok(mcpFraming.nullIdErrors.length > prevNullErrs2);
      assert.equal(mcpFraming.stdoutPollution.length, 0);

      return `negotiated=${initRes.protocolVersion}, 4 invalid payloads rejected, dup-id -> -32600 + original OK, malformed + 17MiB recovered`;
    });

    await mcpFraming.stop();
    mcpFraming = null;

    // =========================================================================
    // 7. Real 2-Turn MCP Stdio JSON-RPC E2E + Prompt Cache + File Snapshot
    // =========================================================================
    fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });

    mcp = new McpStdioClient(path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs'));
    mcp.start();

    await runCheck('7.MCP-E2E', 'stdio initialize -> notifications/initialized -> tools/list (6 tools, zero stdout pollution)', async () => {
      const initRes = await mcp.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'codex-hub-verifier', version: '0.1.0' },
      });
      assert.equal(initRes?.serverInfo?.name, 'codex-hub');
      assert.ok(initRes?.capabilities?.tools);

      mcp.notify('notifications/initialized', {});

      const listRes = await mcp.request('tools/list', {});
      const tools = listRes?.tools || [];
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'codex_archive',
        'codex_delete',
        'codex_doctor',
        'codex_list',
        'codex_resume',
        'codex_run',
      ]);

      // Phase 2: Verify MCP Tool Annotations on all 6 tools
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const toolName of names) {
        const ann = byName.get(toolName)?.annotations;
        assert.ok(ann && typeof ann === 'object', `Tool ${toolName} missing annotations`);
        for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
          assert.equal(typeof ann[k], 'boolean', `Tool ${toolName}.annotations.${k} must be boolean`);
        }
      }
      assert.equal(byName.get('codex_list').annotations.readOnlyHint, true);
      assert.equal(byName.get('codex_list').annotations.destructiveHint, false);
      assert.equal(byName.get('codex_doctor').annotations.readOnlyHint, true);
      assert.equal(byName.get('codex_doctor').annotations.destructiveHint, false);
      assert.equal(byName.get('codex_delete').annotations.destructiveHint, true);
      assert.equal(byName.get('codex_run').annotations.destructiveHint, true);
      assert.equal(byName.get('codex_run').annotations.openWorldHint, true);
      assert.equal(byName.get('codex_resume').annotations.destructiveHint, true);
      assert.equal(byName.get('codex_resume').annotations.openWorldHint, true);
      assert.equal(byName.get('codex_archive').annotations.idempotentHint, true);

      const docCall = await mcp.callTool('codex_doctor', {});
      assert.equal(docCall.data?.ok, true);
      assert.equal(docCall.data?.setupStatus?.ready, true);
      assert.equal(mcp.stdoutPollution.length, 0);
      return `6 tools + Turn-4 conservative annotations verified (run/resume destructiveHint=true, doctor/list readOnlyHint=true), 0 stdout pollution`;
    });

    if (ENABLE_LIVE) {
      await runCheck('7.MCP-E2E', 'Turn 1 (--live): codex_run creates calc.js + snapshot created + state_5.sqlite archived=0', async () => {
        const { data } = await mcp.callTool(
          'codex_run',
          {
            cwd: SCRATCH_DIR,
            sandbox: 'workspace-write',
            title: 'verify-e2e-test',
            agyConversationId: TEST_CONV_ID,
            prompt:
              'Create a file named calc.js exporting `add(a, b)` returning `a + b`. Reply with only DONE.',
          },
          300000,
        );

        assert.equal(data.ok, true, `Turn 1 codex_run failed: ${JSON.stringify(data)}`);
        assert.match(data.sessionId, /^[0-9a-fA-F-]{8,64}$/);
        createdSessionId = data.sessionId;
        metrics.sessionId = createdSessionId;

        const calcPath = path.join(SCRATCH_DIR, 'calc.js');
        assert.ok(fs.existsSync(calcPath), 'calc.js was not created on disk');
        assert.match(fs.readFileSync(calcPath, 'utf8'), /\badd\b/);

        const changedCalc = (data.filesChanged || []).find((f) => f.path === 'calc.js');
        assert.ok(changedCalc && changedCalc.action === 'created');

        const row = queryThreadRow(createdSessionId);
        assert.ok(row && Number(row.archived) === 0);

        metrics.turn1 = { durationMs: data.durationMs, finalMessage: data.finalMessage, usage: data.usage };
        return `sessionId=${createdSessionId}, action=created, archived=0, in=${data.usage?.inputTokens}, cached=${data.usage?.cachedInputTokens} (${data.usage?.cacheHitRate}%), ${data.durationMs}ms`;
      });

      await runCheck('7.MCP-E2E', 'Turn 2 (--live): codex_resume (no overrides) updates calc.js + Prompt Cache measurement', async () => {
        assert.ok(createdSessionId);
        const { data } = await mcp.callTool(
          'codex_resume',
          {
            sessionId: createdSessionId,
            prompt:
              'Update calc.js to also export `mul(a, b)` returning `a * b`. Reply with only DONE2.',
          },
          300000,
        );

        assert.equal(data.ok, true, `Turn 2 codex_resume failed: ${JSON.stringify(data)}`);
        const calcSrc = fs.readFileSync(path.join(SCRATCH_DIR, 'calc.js'), 'utf8');
        assert.ok(/\badd\b/.test(calcSrc) && /\bmul\b/.test(calcSrc));

        const changedCalc = (data.filesChanged || []).find((f) => f.path === 'calc.js');
        assert.ok(changedCalc && changedCalc.action === 'modified');

        const usage = data.usage || {};
        assert.ok(Number(usage.inputTokens) > 0);
        metrics.turn2 = { durationMs: data.durationMs, finalMessage: data.finalMessage, usage };
        return `action=modified, in=${usage.inputTokens}, cached=${usage.cachedInputTokens}, hitRate=${usage.cacheHitRate}%, out=${usage.outputTokens}, ${data.durationMs}ms`;
      });
    } else {
      await runCheck('7.MCP-Offline', 'Seed isolated 2-turn fixture (0 Codex tokens; pass --live for real model E2E)', () => {
        createdSessionId = crypto.randomUUID();
        metrics.sessionId = createdSessionId;
        fs.writeFileSync(
          path.join(SCRATCH_DIR, 'calc.js'),
          'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n',
          'utf8',
        );
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const db = new DatabaseSync(STATE_DB_PATH);
        db.prepare(
          'INSERT INTO threads (id, created_at, created_at_ms, updated_at, updated_at_ms, title, cwd, sandbox_policy, tokens_used, archived, model, reasoning_effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
        ).run(
          createdSessionId,
          Math.floor(nowMs / 1000),
          nowMs,
          Math.floor(nowMs / 1000),
          nowMs,
          'offline-fixture-session',
          SCRATCH_DIR,
          'workspace-write',
          1500,
          'gpt-mock',
          'medium',
        );
        db.close();
        lib.saveBindingAtomic({
          sessionId: createdSessionId,
          title: 'offline-fixture-session',
          cwd: SCRATCH_DIR,
          sandbox: 'workspace-write',
          model: 'gpt-mock',
          effort: 'medium',
          agyConversationId: TEST_CONV_ID,
          agyRootConversationId: TEST_CONV_ID,
          agyConversationTitle: 'Offline Test Conversation',
          agyCallerKind: 'main',
          agyCallerRole: '',
          state: 'idle',
          running: false,
          archived: false,
          deleted: false,
          revision: 2,
          createdAt: nowIso,
          updatedAt: nowIso,
          turns: [
            {
              turnIndex: 1,
              mode: 'run',
              prompt: 'Create calc.js',
              finalMessage: 'DONE',
              exitCode: 0,
              durationMs: 120,
              startedAt: nowIso,
              completedAt: nowIso,
              usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 50, cacheHitRate: 0 },
              filesChanged: [{ path: 'calc.js', action: 'created' }],
            },
            {
              turnIndex: 2,
              mode: 'resume',
              prompt: 'Add mul',
              finalMessage: 'DONE2',
              exitCode: 0,
              durationMs: 90,
              startedAt: nowIso,
              completedAt: nowIso,
              usage: { inputTokens: 500, cachedInputTokens: 450, outputTokens: 40, cacheHitRate: 90 },
              filesChanged: [{ path: 'calc.js', action: 'modified' }],
            },
          ],
          filesTouched: [
            { path: 'calc.js', lastAction: 'modified', turns: [1, 2] },
          ],
        });
        return `offline isolated 2-turn fixture seeded (${createdSessionId.slice(0, 8)}), 0 Codex tokens consumed`;
      });
    }

    // Write an untouched file inside SCRATCH_DIR for P1-6 filesTouched authorization test
    fs.writeFileSync(path.join(SCRATCH_DIR, 'secret-untouched.txt'), 'TOP_SECRET\n', 'utf8');

    // =========================================================================
    // 8. P1-2 Standalone Lockdown + Host-Authenticated Dashboard API & Security E2E
    // =========================================================================
    dashboardSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: '' });
    const baseUrl = dashboardSrv.origin;
    const authHeaders = { 'X-Sidecar-Token': dashboardSrv.token };

    const hostApiSecret = `host-api-secret-${crypto.randomBytes(12).toString('hex')}`;
    hostGatedSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: hostApiSecret });
    const authedBaseUrl = hostGatedSrv.origin;
    const authedHeaders = { 'X-Sidecar-Token': hostGatedSrv.token };

    await runCheck('8.Dashboard', 'P1-2 Standalone lockdown (diagnostics only, 403 on session/file/mutations) + Host/Origin/CSRF checks', async () => {
      assert.equal(dashboardSrv.hostAuthMode, 'standalone');
      assert.equal(dashboardSrv.standaloneLocked, true);

      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.equal((await healthRes.json()).plugin, 'codex-hub');

      // Proxied loopback Host/Origin -> 200 on GET / and diagnostic /api/state
      const proxiedPort = dashboardSrv.port === 54321 ? 54322 : 54321;
      const proxiedRoot = await rawHttpRequest({
        port: dashboardSrv.port,
        reqPath: `/?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
        headers: { Host: `localhost:${proxiedPort}` },
      });
      assert.equal(proxiedRoot.status, 200, `Proxied GET / expected 200, got ${proxiedRoot.status}: ${proxiedRoot.text}`);
      assert.ok(proxiedRoot.text.includes('window.__SIDECAR_BOOT__') && proxiedRoot.text.includes('当前对话'));
      assert.ok(!proxiedRoot.text.includes('/preload.js?token='));

      const proxiedApi = await rawHttpRequest({
        port: dashboardSrv.port,
        reqPath: `/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
        headers: {
          Host: `localhost:${proxiedPort}`,
          Origin: `http://localhost:${proxiedPort}`,
          'X-Sidecar-Token': dashboardSrv.token,
        },
      });
      assert.equal(proxiedApi.status, 200, `Proxied loopback /api/state expected 200, got ${proxiedApi.status}`);
      assert.equal(proxiedApi.json?.standaloneLocked, true);
      assert.equal(proxiedApi.json?.canAccessSessions, false);
      assert.deepEqual(proxiedApi.json?.currentSessions, [], 'Standalone /api/state MUST NOT expose sessions');
      assert.deepEqual(proxiedApi.json?.agyGroups, [], 'Standalone /api/state MUST NOT expose agyGroups');

      // P1-2: Even WITH instance token, unauthenticated standalone MUST reject session detail, file-diff, archive, delete, reveal-file with 403 ERR_HOST_AUTH_REQUIRED!
      const stSess = await fetch(`${baseUrl}/api/session?id=${encodeURIComponent(createdSessionId)}`, { headers: authHeaders });
      assert.equal(stSess.status, 403);
      assert.equal((await stSess.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

      const stDiff = await fetch(`${baseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=calc.js`, { headers: authHeaders });
      assert.equal(stDiff.status, 403);
      assert.equal((await stDiff.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

      for (const blockedAction of [
        { action: 'archive', sessionId: createdSessionId },
        { action: 'delete', sessionId: createdSessionId },
        { action: 'reveal-file', sessionId: createdSessionId, path: 'calc.js' },
      ]) {
        const actRes = await fetch(`${baseUrl}/api/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(blockedAction),
        });
        assert.equal(actRes.status, 403, `Standalone ${blockedAction.action} expected 403, got ${actRes.status}`);
        assert.equal((await actRes.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');
      }

      // Non-loopback Host (DNS rebinding), External Origin, Unauth /api/* -> 403!
      // SafeContentFrame Origin: null WITH valid token -> 200 (still 403 without token!)
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: 'evil.example.com', 'X-Sidecar-Token': dashboardSrv.token } })).status, 403);
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: `127.0.0.1:${dashboardSrv.port}`, Origin: 'https://evil.example', 'X-Sidecar-Token': dashboardSrv.token } })).status, 403);
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: `127.0.0.1:${dashboardSrv.port}`, Origin: 'null' } })).status, 403);
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: `127.0.0.1:${dashboardSrv.port}`, Origin: 'null', 'X-Sidecar-Token': dashboardSrv.token } })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/state`)).status, 403);

      // /preload.js contains origFetch + event.source validation + redirect = 'error'
      const preloadJs = await (await fetch(`${baseUrl}/preload.js`)).text();
      assert.ok(preloadJs.includes('event.source') && preloadJs.includes('origFetch'));
      assert.ok(preloadJs.includes("redirect = 'error'"), "preload.js missing init.redirect = 'error' guard");

      return `standalone locked (sessions hidden, detail/diff/archive/delete/reveal -> 403 ERR_HOST_AUTH_REQUIRED); evil Host/Origin -> 403; Origin:null requires token`;
    });

    await runCheck('8.Dashboard-Onboarding', 'Turn-4 P0 & P1-5: standalone blocks credential writes (403 ERR_HOST_AUTH_REQUIRED), hostAuth/allowStandalone allows mocked 200/409, OAuth reload barrier & close cancel', async () => {
      // Live check-env on standalone server (unauth -> 403, authed -> 200 ready)
      assert.equal(
        (
          await fetch(`${baseUrl}/api/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'check-env' }),
          })
        ).status,
        403,
      );
      const checkEnvRes = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ action: 'check-env', conversationId: TEST_CONV_ID }),
      });
      assert.equal(checkEnvRes.status, 200);
      const checkEnvJson = await checkEnvRes.json();
      assert.equal(checkEnvJson.ok, true);
      assert.equal(checkEnvJson.setupStatus?.ready, true);
      assert.equal(checkEnvJson.state?.hostAuthMode, 'standalone');
      assert.equal(checkEnvJson.state?.canMutateCredentials, false);

      // P0: Standalone server (hostAuthMode === 'standalone' without allowStandaloneOnboarding) MUST reject start-oauth-login & setup-api-key with 403 ERR_HOST_AUTH_REQUIRED!
      const standaloneOauth = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ action: 'start-oauth-login' }),
      });
      assert.equal(standaloneOauth.status, 403, `Standalone start-oauth-login expected 403, got ${standaloneOauth.status}`);
      assert.equal((await standaloneOauth.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

      const standaloneApiKey = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ action: 'setup-api-key', apiKey: 'sk-blocked-standalone' }),
      });
      assert.equal(standaloneApiKey.status, 403, `Standalone setup-api-key expected 403, got ${standaloneApiKey.status}`);
      const standaloneApiKeyText = await standaloneApiKey.text();
      assert.equal(JSON.parse(standaloneApiKeyText).errorCode, 'ERR_HOST_AUTH_REQUIRED');
      assert.ok(!standaloneApiKeyText.includes('sk-blocked-standalone'));

      // P0 + P1-5: hostAuthMode === 'enabled' (with hostEnvToken) + mocked OAuth lifecycle & onboarding APIs
      const mockSecret = 'sk-dashboard-mock-secret-334455';
      let oauthActive = false;
      let cancelCalledWith = null;
      onboardingMockSrv = await dashMod.createDashboardServer({
        port: 0,
        hostEnvToken: 'test-host-onboarding-gate-token',
        api: {
          inspectCodexEnvironment: () => ({ ready: true, reasonCode: null, authMethod: 'codex-login' }),
          getActiveDashboardState: () => ({
            currentConversationId: TEST_CONV_ID,
            currentSessions: [],
            agyGroups: [],
            stats: { totalAlive: 0, runningCount: 0, currentCount: 0, agyGroupCount: 0, totalFilesTouched: 0 },
            setupStatus: { ready: true, reasonCode: null, authMethod: 'codex-login' },
          }),
          isOAuthLoginRunning: () => oauthActive,
          cancelOAuthLoginAsync: async (ms) => {
            cancelCalledWith = ms;
            oauthActive = false;
          },
          startCodexOAuthLogin: async () => {
            oauthActive = true;
            return {
              ok: true,
              status: 'started',
              authUrl: 'https://auth.openai.com/mock-oauth',
            };
          },
          configureCodexApiKey: async ({ overwriteConfig }) => {
            if (!overwriteConfig) {
              return {
                ok: false,
                status: 409,
                errorCode: 'ERR_CONFIG_EXISTS',
                error: 'config.toml already exists; confirm overwrite or edit manually.',
              };
            }
            return {
              ok: true,
              credentialsUpdated: true,
              configUpdated: true,
              setupStatus: { ready: true, reasonCode: null, authMethod: 'codex-login' },
            };
          },
        },
      });
      assert.equal(onboardingMockSrv.hostAuthMode, 'enabled');
      assert.equal(onboardingMockSrv.canRestartForDiskUpdate(), true, 'Idle server must allow disk restart');

      const mockHeaders = {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': onboardingMockSrv.token,
      };

      const oauthRes = await fetch(`${onboardingMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({ action: 'start-oauth-login' }),
      });
      assert.equal(oauthRes.status, 200);
      const oauthJson = await oauthRes.json();
      assert.equal(oauthJson.ok, true);
      assert.equal(oauthJson.status, 'started');
      assert.equal(oauthJson.authUrl, 'https://auth.openai.com/mock-oauth');

      // P1-5: While OAuth login is running, canRestartForDiskUpdate() MUST return false!
      assert.equal(
        onboardingMockSrv.canRestartForDiskUpdate(),
        false,
        'P1-5: canRestartForDiskUpdate() MUST return false while isOAuthLoginRunning() is true!',
      );

      const key409Res = await fetch(`${onboardingMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({
          action: 'setup-api-key',
          apiKey: mockSecret,
          baseUrl: 'https://api.example.invalid/v1',
          overwriteConfig: false,
        }),
      });
      assert.equal(key409Res.status, 409);
      const key409Text = await key409Res.text();
      assert.ok(!key409Text.includes(mockSecret), '409 setup-api-key MUST NOT echo apiKey');
      assert.equal(JSON.parse(key409Text).errorCode, 'ERR_CONFIG_EXISTS');

      const key200Res = await fetch(`${onboardingMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({
          action: 'setup-api-key',
          apiKey: mockSecret,
          baseUrl: 'https://api.example.invalid/v1',
          overwriteConfig: true,
        }),
      });
      assert.equal(key200Res.status, 200);
      const key200Text = await key200Res.text();
      assert.ok(!key200Text.includes(mockSecret), '200 setup-api-key MUST NOT echo apiKey');
      const key200Json = JSON.parse(key200Text);
      assert.equal(key200Json.ok, true);
      assert.equal(key200Json.setupStatus?.ready, true);

      // P1-5: close() MUST invoke cancelOAuthLoginAsync!
      await onboardingMockSrv.close();
      onboardingMockSrv = null;
      assert.equal(cancelCalledWith, 2000, `P1-5: close() must call cancelOAuthLoginAsync(2000), got ${cancelCalledWith}`);

      return `standalone blocked 403 ERR_HOST_AUTH_REQUIRED; hostAuth enabled -> 200/409 (0 secret echo); OAuth reload barrier=false & close()->cancelOAuthLoginAsync(2000)`;
    });

    await runCheck('8.Dashboard', 'Host Contract & Gateway Proxy: 401-enforcing Antigravity gateway (/ + /preload.js + /api/state) & trustedLocal opt-in', async () => {
      assert.equal(hostGatedSrv.hostAuthMode, 'enabled');
      assert.equal(hostGatedSrv.standaloneLocked, false);

      // Anonymous GET / must still be rejected with 403 (never leaks hostEnvToken)
      assert.equal((await fetch(`${hostGatedSrv.origin}/`)).status, 403);
      assert.equal((await fetch(`${hostGatedSrv.origin}/?token=wrong`)).status, 403);

      // Simulate Antigravity Desktop's real reverse-proxy gateway in front of the sidecar:
      // the gateway enforces ?token=<hostEnvToken> OR X-Sidecar-Token: <hostEnvToken> on EVERY
      // request (/ , /preload.js , /api/*) and returns HTTP 401 Unauthorized otherwise!
      const gatewaySrv = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const qTok = (u.searchParams.get('token') || '').trim();
        const hTok = String(req.headers['x-sidecar-token'] || '').trim();
        if (qTok !== hostApiSecret && hTok !== hostApiSecret) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        const upstream = http.request(
          {
            hostname: '127.0.0.1',
            port: hostGatedSrv.port,
            method: req.method,
            path: req.url,
            headers: { ...req.headers, host: `127.0.0.1:${hostGatedSrv.port}` },
          },
          (upRes) => {
            res.writeHead(upRes.statusCode || 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstream.on('error', (err) => {
          res.writeHead(502);
          res.end(String(err));
        });
        req.pipe(upstream);
      });
      await new Promise((r) => gatewaySrv.listen(0, '127.0.0.1', r));
      const gwPort = gatewaySrv.address().port;
      const gwOrigin = `http://127.0.0.1:${gwPort}`;

      try {
        const authed = await fetch(`${gwOrigin}/?token=${encodeURIComponent(hostApiSecret)}`);
        assert.equal(authed.status, 200);
        const html = await authed.text();
        // After passing host auth on GET /, boot token & /preload.js query token must carry hostApiSecret
        // so browser sub-requests pass Antigravity's 401-enforcing reverse-proxy gateway!
        const bootMatch = html.match(/window\.__SIDECAR_BOOT__=(\{.*?\});/);
        assert.ok(bootMatch, 'GET / must inject window.__SIDECAR_BOOT__');
        const bootObj = JSON.parse(bootMatch[1]);
        assert.equal(bootObj.token, hostApiSecret, 'Authenticated boot.token must match hostEnvToken for gateway proxy');
        assert.ok(
          html.includes(`/preload.js?token=${encodeURIComponent(hostApiSecret)}`),
          'GET / must append hostEnvToken to /preload.js src so gateway proxy does not 401 preload.js',
        );

        // /preload.js through gateway using the exact rewritten src URL -> 200
        const preloadRes = await fetch(`${gwOrigin}/preload.js?token=${encodeURIComponent(hostApiSecret)}`);
        assert.equal(preloadRes.status, 200);

        // /api/state through 401-enforcing gateway using bootObj.token + Origin: null -> 200!
        const gwApiRes = await rawHttpRequest({
          port: gwPort,
          reqPath: `/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
          headers: {
            Host: `127.0.0.1:${gwPort}`,
            Origin: 'null',
            'X-Sidecar-Token': bootObj.token,
          },
        });
        assert.equal(gwApiRes.status, 200, `Gateway /api/state expected 200, got ${gwApiRes.status}`);
        assert.equal(gwApiRes.json?.standaloneLocked, false);
        assert.ok(Array.isArray(gwApiRes.json?.currentSessions) && gwApiRes.json.currentSessions.length >= 1, 'Gateway /api/state must return active sessions');
      } finally {
        await new Promise((r) => gatewaySrv.close(r));
      }

      // Direct upstream checks: wrong token or external origin MUST still be rejected with 403
      assert.equal(
        (await rawHttpRequest({
          port: hostGatedSrv.port,
          reqPath: '/api/state',
          headers: { Host: `127.0.0.1:${hostGatedSrv.port}`, Origin: 'null', 'X-Sidecar-Token': 'wrong-token' },
        })).status,
        403,
      );
      assert.equal(
        (await rawHttpRequest({
          port: hostGatedSrv.port,
          reqPath: '/api/state',
          headers: { Host: `127.0.0.1:${hostGatedSrv.port}`, Origin: 'https://evil.example', 'X-Sidecar-Token': hostApiSecret },
        })).status,
        403,
      );
      assert.equal(
        (await fetch(`${hostGatedSrv.origin}/api/state`, { headers: { 'X-Sidecar-Token': hostGatedSrv.token } })).status,
        200,
      );

      const trustedSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: '', trustedLocal: true });
      try {
        assert.equal(trustedSrv.hostAuthMode, 'standalone');
        assert.equal(trustedSrv.standaloneLocked, false);
        const trState = await (await fetch(`${trustedSrv.origin}/api/state`, { headers: { 'X-Sidecar-Token': trustedSrv.token } })).json();
        assert.equal(trState.standaloneLocked, false);
        assert.equal(trState.canAccessSessions, true);
      } finally {
        await trustedSrv.close();
      }
      return `401-enforcing gateway (/ + /preload.js + /api/state with Origin:null) -> 200; anon/wrong/evil -> 403; trustedLocal OK`;
    });

    let hadOtherSessionsInTestConv = false;
    let stateSessionUsage = null;

    await runCheck('8.Dashboard', 'Host-authed GET /api/state & GET /api/session (2 turns, filesTouched, token accounting)', async () => {
      const stateRes = await fetch(
        `${authedBaseUrl}/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
        { headers: authedHeaders },
      );
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.stale, false);
      assert.equal(state.standaloneLocked, false);
      const sessionInCurrent = (state.currentSessions || []).find((s) => s.sessionId === createdSessionId);
      assert.ok(sessionInCurrent);
      assert.equal(sessionInCurrent.agyCallerKind, 'main');
      stateSessionUsage = sessionInCurrent.usage;

      const group = (state.agyGroups || []).find((g) => g.agyConversationId === TEST_CONV_ID);
      assert.ok(group && group.sessions.some((s) => s.sessionId === createdSessionId));
      hadOtherSessionsInTestConv = group.sessions.some((s) => s.sessionId !== createdSessionId);

      const sessRes = await fetch(`${authedBaseUrl}/api/session?id=${encodeURIComponent(createdSessionId)}`, {
        headers: authedHeaders,
      });
      assert.equal(sessRes.status, 200);
      const detail = await sessRes.json();
      assert.equal(detail.turns?.length, 2);
      assert.ok((detail.filesTouched || []).some((f) => f.path === 'calc.js' && f.lastAction === 'modified'));

      const sumIn = (detail.turns[0]?.usage?.inputTokens || 0) + (detail.turns[1]?.usage?.inputTokens || 0);
      const sumCached =
        (detail.turns[0]?.usage?.cachedInputTokens || 0) +
        (detail.turns[1]?.usage?.cachedInputTokens || 0);
      if (ENABLE_LIVE) {
        assert.equal(sumIn, detail.rolloutUsage?.inputTokens);
        assert.equal(sumCached, detail.rolloutUsage?.cachedInputTokens);
        assert.equal(stateSessionUsage?.inputTokens, detail.rolloutUsage?.inputTokens);
        assert.equal(stateSessionUsage?.cachedInputTokens, detail.rolloutUsage?.cachedInputTokens);
      } else {
        assert.equal(sumIn, 1500);
        assert.equal(sumCached, 450);
      }

      metrics.sessionDetailUsage = {
        effective: detail.usage,
        rollout: detail.rolloutUsage,
        stateSummary: stateSessionUsage,
        turns: detail.turns.map((t) => ({ turnIndex: t.turnIndex, usage: t.usage })),
      };
      return `turns=2, callerKind=main, sum=${sumCached}/${sumIn} (session=${detail.usage?.cacheHitRate}%, turn2=${detail.turns[1]?.usage?.cacheHitRate}%)`;
    });

    await runCheck('8.Dashboard', 'P1-6 & #28: /api/file-diff authorization, traversal 403 & reveal-file final root containment', async () => {
      const okRes = await fetch(
        `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=calc.js`,
        { headers: authedHeaders },
      );
      assert.equal(okRes.status, 200);
      assert.ok((await okRes.json()).text.includes('mul'));

      assert.equal(
        (
          await fetch(
            `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=secret-untouched.txt`,
            { headers: authedHeaders },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(
            `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=${encodeURIComponent('../../secret')}`,
            { headers: authedHeaders },
          )
        ).status,
        403,
      );

      // Verify trusted explorer.exe AND #28 final root containment (escaping absPath -> 403 with 0 spawns!)
      const spawnedCalls = [];
      let injectEscapedPath = false;
      revealMockSrv = await dashMod.createDashboardServer({
        port: 0,
        hostEnvToken: 'reveal-host-token',
        getFilePreviewOrDiff: (sid, rel) => {
          if (injectEscapedPath) {
            return {
              ok: true,
              mode: 'content',
              absPath: path.join(REPO_ROOT, 'plugin.json'), // outside SCRATCH_DIR!
              rootDir: SCRATCH_DIR,
            };
          }
          return lib.getFilePreviewOrDiff(sid, rel);
        },
        spawnImpl: (exe, args, opts) => {
          spawnedCalls.push({ exe, args, opts });
          const fakeChild = new EventEmitter();
          fakeChild.unref = () => {};
          process.nextTick(() => fakeChild.emit('spawn'));
          return fakeChild;
        },
      });

      const rOk = await fetch(`${revealMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': revealMockSrv.token },
        body: JSON.stringify({ action: 'reveal-file', sessionId: createdSessionId, path: 'calc.js' }),
      });
      assert.equal(rOk.status, 200);
      assert.equal(spawnedCalls.length, 1);
      if (process.platform === 'win32') {
        assert.match(spawnedCalls[0].exe, /^[a-zA-Z]:\\.+\\explorer\.exe$/i);
      }

      // Post-check root escape -> 403 ERR_PATH_ESCAPE with 0 extra spawns!
      injectEscapedPath = true;
      const rEscape = await fetch(`${revealMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': revealMockSrv.token },
        body: JSON.stringify({ action: 'reveal-file', sessionId: createdSessionId, path: 'calc.js' }),
      });
      assert.equal(rEscape.status, 403, `Expected 403 on post-check root escape, got ${rEscape.status}`);
      assert.equal(spawnedCalls.length, 1, 'Escaped path MUST NOT spawn file manager');

      await revealMockSrv.close();
      revealMockSrv = null;
      return `calc.js=200, untouched=403, traversal=403, reveal=${spawnedCalls[0].exe}, post-check escape=403 (0 spawns)`;
    });

    await runCheck('8.Dashboard', 'POST /api/action CSRF rejection (403) & archive hide + sqlite archived=1', async () => {
      assert.equal(
        (
          await fetch(`${authedBaseUrl}/api/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'archive', sessionId: createdSessionId }),
          })
        ).status,
        403,
      );

      const archRes = await fetch(`${authedBaseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authedHeaders },
        body: JSON.stringify({
          action: 'archive',
          sessionId: createdSessionId,
          conversationId: TEST_CONV_ID,
        }),
      });
      assert.equal(archRes.status, 200);
      assert.equal((await archRes.json()).ok, true);

      const state = await (
        await fetch(`${authedBaseUrl}/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`, {
          headers: authedHeaders,
        })
      ).json();
      assert.equal((state.currentSessions || []).some((s) => s.sessionId === createdSessionId), false);
      for (const g of state.agyGroups || []) {
        assert.ok(g.sessions.length > 0);
        assert.equal(g.sessions.some((s) => s.sessionId === createdSessionId), false);
      }
      if (!hadOtherSessionsInTestConv) {
        assert.equal((state.agyGroups || []).some((g) => g.agyConversationId === TEST_CONV_ID), false);
      }

      const row = queryThreadRow(createdSessionId);
      assert.ok(row && Number(row.archived) === 1);
      return `CSRF 403, archive hidden immediately, sqlite archived=1`;
    });

    // =========================================================================
    // 9. Cleanup + Blocker #5 Tombstone Anti-Resurrection + Live Sync
    // =========================================================================
    await runCheck('9.Cleanup/B5', 'MCP codex_delete + Blocker #5 tombstone anti-resurrection + scratch removal', async () => {
      assert.ok(createdSessionId);
      const { data } = await mcp.callTool('codex_delete', { sessionId: createdSessionId }, 30000);
      assert.equal(data.ok, true, `codex_delete failed: ${JSON.stringify(data)}`);
      assert.equal(data.status, 'completed');
      assert.equal(data.nativeDeleted, true);
      sessionDeleted = true;
      tempTombstonesToClean.push(createdSessionId);

      const bindingPath = path.join(BINDINGS_DIR, `${createdSessionId}.json`);
      assert.equal(fs.existsSync(bindingPath), false);
      assert.equal(queryThreadRow(createdSessionId), undefined);

      // Blocker #5: Tombstone MUST exist after delete, MUST reject resume, and MUST hide even if a stale binding reappears!
      const tomb = lib.hasSessionTombstone(createdSessionId);
      assert.ok(tomb && tomb.state === 'deleted', `Tombstone missing/invalid after deleteCodexSession: ${JSON.stringify(tomb)}`);

      await assert.rejects(
        () => lib.dispatchCodexResume({ sessionId: createdSessionId, prompt: 'should not resurrect' }),
        /deleted|tombstone|not found/i,
        'dispatchCodexResume MUST refuse tombstoned session',
      );

      // Simulate a stale/rogue binding file reappearing on disk while tombstoned
      lib.saveBindingAtomic({
        sessionId: createdSessionId,
        title: 'stale-late-resurrection-attempt',
        cwd: SCRATCH_DIR,
        sandbox: 'workspace-write',
        agyConversationId: TEST_CONV_ID,
        agyRootConversationId: TEST_CONV_ID,
        running: true,
        runningPid: process.pid,
        leaseExpiresAtMs: Date.now() + 60000,
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        turns: [],
        filesTouched: [],
      });
      try {
        const stAfterStale = lib.getActiveDashboardState(TEST_CONV_ID);
        assert.equal(
          (stAfterStale.currentSessions || []).some((s) => s.sessionId === createdSessionId),
          false,
          'Tombstoned session MUST NEVER resurrect into getActiveDashboardState!',
        );
      } finally {
        lib.deleteBindingFile(createdSessionId);
        lib.clearSessionTombstone(createdSessionId);
      }

      assert.equal(mcp.stdoutPollution.length, 0);
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
      assert.equal(fs.existsSync(SCRATCH_DIR), false);
      return `deleted + tombstone verified (resume blocked, late resurrection blocked), scratch removed, 0 stdout pollution`;
    });

    await runCheck('9.Sync', `sync-to-agy.mjs deploys complete plugin (${ENABLE_SYNC ? 'real AGY dir' : 'isolated temp dir'}) + LICENSE + SHA-256 manifest`, () => {
      const syncArgs = [path.join(REPO_ROOT, 'scripts', 'sync-to-agy.mjs'), '--json'];
      if (!ENABLE_SYNC) {
        syncArgs.push('--dest', SYNC_DEST_DIR);
      }
      const syncOut = execFileSync(process.execPath, syncArgs, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      });
      const syncData = JSON.parse(syncOut);
      assert.equal(syncData.ok, true);
      assert.equal(syncData.cleanupPending, false);
      assert.equal(path.resolve(syncData.destRoot), path.resolve(SYNC_DEST_DIR));
      assert.ok(syncData.copiedFiles >= 14);

      const requiredSynced = [
        'plugin.json',
        'mcp_config.json',
        'LICENSE',
        'README.md',
        '.codex-hub-manifest.json',
        'assets/logo.svg',
        'rules/AGENTS.md',
        'skills/codex-hub/SKILL.md',
        'scripts/lib-codex-native.mjs',
        'scripts/mcp-server.mjs',
        'scripts/codex-ctl.mjs',
        'scripts/sync-to-agy.mjs',
        'sidecars/dashboard/sidecar.json',
        'sidecars/dashboard/main.mjs',
        'sidecars/dashboard/index.html',
      ];
      for (const rel of requiredSynced) {
        assert.ok(fs.existsSync(path.join(SYNC_DEST_DIR, rel)), `Synced file missing: ${rel}`);
      }
      assert.equal(fs.existsSync(path.join(SYNC_DEST_DIR, 'tests')), false);

      // Verify Sidecar's own #15 SHA-256 manifest readiness check passes on the live deployed plugin dir!
      const liveBundleReady = dashMod.verifyManifestBundleReady(SYNC_DEST_DIR);
      assert.equal(liveBundleReady.ok, true, `Live deployed bundle failed SHA-256 check: ${JSON.stringify(liveBundleReady)}`);

      const syncedSkill = fs.readFileSync(path.join(SYNC_DEST_DIR, 'skills', 'codex-hub', 'SKILL.md'), 'utf8');
      assert.ok(syncedSkill.trimEnd().split(/\r?\n/).length <= 100);
      assert.ok(!syncedSkill.includes('sidecar://'));
      assert.ok(syncedSkill.includes('state_<N>.sqlite') && !syncedSkill.includes('state_5.sqlite'));

      for (const mjs of [
        ...listMjsFiles(path.join(SYNC_DEST_DIR, 'scripts')),
        ...listMjsFiles(path.join(SYNC_DEST_DIR, 'sidecars', 'dashboard')),
      ]) {
        execFileSync(process.execPath, ['--check', mjs], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }

      metrics.syncCopiedFiles = syncData.copiedFiles;
      return `${syncData.copiedFiles} files + SHA-256 manifest synced to ${SYNC_DEST_DIR}, verifyManifestBundleReady=OK`;
    });
  } finally {
    for (const srv of [dashboardSrv, hostGatedSrv, revealMockSrv, onboardingMockSrv]) {
      if (srv) {
        try {
          await srv.close();
        } catch {
          // ignore
        }
      }
    }
    if (createdSessionId && !sessionDeleted) {
      try {
        await lib.deleteCodexSession(createdSessionId);
        lib.clearSessionTombstone(createdSessionId);
      } catch {
        // ignore
      }
    }
    for (const tid of tempTombstonesToClean) {
      try {
        lib.clearSessionTombstone(tid);
      } catch {
        // ignore
      }
    }
    for (const client of [mcp, mcpFraming]) {
      if (client) {
        try {
          await client.stop();
        } catch {
          // ignore
        }
      }
    }
    if (fs.existsSync(SCRATCH_DIR)) {
      try {
        fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    for (const dir of [...tempDirsToClean, RUN_TMP_ROOT]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;

  console.log('\n=== Option A Final Verification Summary ===');
  console.log(`Passed: ${passed}/${results.length}, Failed: ${failed}`);
  console.log('Measured Metrics:', JSON.stringify(metrics, null, 2));

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal verifier error:', err?.stack || err);
  process.exit(1);
});

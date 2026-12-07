#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_SRC_DIR = path.resolve(__dirname, '..');
const DEFAULT_DEST_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-hub');

export const MANIFEST_FILENAME = '.codex-hub-manifest.json';

export const REQUIRED_SOURCE_FILES = [
  'plugin.json',
  'mcp_config.json',
  'LICENSE',
  'assets/logo.svg',
  'rules/AGENTS.md',
  'skills/codex-hub/SKILL.md',
  'scripts/lib-codex-native.mjs',
  'scripts/mcp-server.mjs',
  'scripts/codex-ctl.mjs',
  'sidecars/dashboard/sidecar.json',
  'sidecars/dashboard/main.mjs',
  'sidecars/dashboard/index.html',
];

const SYNC_FILES = ['plugin.json', 'mcp_config.json', 'LICENSE', 'README.md'];
const SYNC_DIRS = ['assets', 'rules', 'skills', 'scripts', 'sidecars'];
const JSON_VERIFY_PATHS = new Set([
  'plugin.json',
  'mcp_config.json',
  'sidecars/dashboard/sidecar.json',
]);
// Written last among code files so Sidecar's watcher only sees updated main.mjs once deps are ready
const COMMIT_LAST_PATHS = new Set(['sidecars/dashboard/main.mjs']);

const SKIP_NAMES = new Set([
  '.git',
  'tests',
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  MANIFEST_FILENAME,
]);

function shouldSkipName(name) {
  if (SKIP_NAMES.has(name)) return true;
  if (/\.tmp($|-|\.)/i.test(name)) return true;
  if (/\.bak$/i.test(name)) return true;
  if (name.endsWith('~')) return true;
  return false;
}

function normForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrSubPath(parentDir, candidate) {
  const normParent = normForCompare(parentDir);
  const normCandidate = normForCompare(candidate);
  if (normParent === normCandidate) return true;
  const rel = path.relative(normParent, normCandidate);
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function isStrictSubPath(parentDir, candidate) {
  const normParent = normForCompare(parentDir);
  const normCandidate = normForCompare(candidate);
  if (normParent === normCandidate) return false;
  const rel = path.relative(normParent, normCandidate);
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function sleepSyncMs(ms) {
  const until = Date.now() + Math.max(1, ms);
  while (Date.now() < until) {
    // brief bounded retry spin for Windows file rename contention
  }
}

function atomicWriteFile(destPath, contentBuf) {
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, contentBuf);
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore
  }
  throw lastErr;
}

function assertNotSymlinkOrJunction(targetPath, label) {
  const lst = safeLstat(targetPath);
  if (!lst) return null;
  if (lst.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symlink/junction (${label}): ${targetPath}`);
  }
  return lst;
}

function isValidSafeRelPosix(rel) {
  if (
    typeof rel !== 'string' ||
    !rel ||
    rel.includes('\0') ||
    rel.startsWith('/') ||
    rel.includes('\\') ||
    /^[a-zA-Z]:/.test(rel)
  ) {
    return false;
  }
  const segs = rel.split('/');
  return !segs.some((s) => !s || s === '.' || s === '..');
}

function assertNoSymlinkChainUnderRoot(
  rootDir,
  realRootDir,
  relPosixPath,
  { expectDirLeaf = false } = {},
) {
  const segments = relPosixPath.split('/').filter(Boolean);
  let cur = rootDir;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '.' || seg === '..' || seg.includes('\0')) {
      throw new Error(`Unsafe relative path segment in "${relPosixPath}"`);
    }
    cur = path.join(cur, seg);
    const lst = safeLstat(cur);
    if (!lst) continue;
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlink/junction in destination path: ${cur}`);
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !lst.isDirectory()) {
      throw new Error(`Expected directory in destination path, found non-directory: ${cur}`);
    }
    if (isLast && expectDirLeaf && !lst.isDirectory()) {
      throw new Error(`Expected directory at destination path: ${cur}`);
    }
    if (isLast && !expectDirLeaf && lst.isDirectory()) {
      throw new Error(`Expected file at destination path, found directory: ${cur}`);
    }
    const realCur = fs.realpathSync(cur);
    if (!isStrictSubPath(realRootDir, realCur)) {
      throw new Error(`Destination path escapes root via reparse/link: ${cur} -> ${realCur}`);
    }
  }
}

function collectSourcePlan(srcRoot, realSrcRoot) {
  const plan = [];
  const missingEntries = [];

  for (const fileName of SYNC_FILES) {
    const srcPath = path.join(srcRoot, fileName);
    const lst = safeLstat(srcPath);
    if (!lst) {
      missingEntries.push(fileName);
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Source file must be a regular non-symlink file: ${srcPath}`);
    }
    const realSrc = fs.realpathSync(srcPath);
    if (!isStrictSubPath(realSrcRoot, realSrc)) {
      throw new Error(`Source file escapes source root: ${srcPath}`);
    }
    plan.push({ relPath: fileName, srcPath: realSrc });
  }

  const walkSrc = (dirAbs, relPrefix) => {
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    for (const ent of entries) {
      if (shouldSkipName(ent.name)) continue;
      const fullPath = path.join(dirAbs, ent.name);
      const lst = safeLstat(fullPath);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing symlink inside source tree: ${fullPath}`);
      }
      const relPosix = `${relPrefix}/${ent.name}`;
      const realFull = fs.realpathSync(fullPath);
      if (!isStrictSubPath(realSrcRoot, realFull)) {
        throw new Error(`Source entry escapes source root: ${fullPath}`);
      }
      if (lst.isDirectory()) {
        walkSrc(realFull, relPosix);
      } else if (lst.isFile()) {
        plan.push({ relPath: relPosix, srcPath: realFull });
      }
    }
  };

  for (const dirName of SYNC_DIRS) {
    const dirAbs = path.join(srcRoot, dirName);
    const lst = safeLstat(dirAbs);
    if (!lst) {
      missingEntries.push(`${dirName}/`);
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`Source directory must be a real non-symlink directory: ${dirAbs}`);
    }
    const realDir = fs.realpathSync(dirAbs);
    if (!isStrictSubPath(realSrcRoot, realDir)) {
      throw new Error(`Source directory escapes source root: ${dirAbs}`);
    }
    walkSrc(realDir, dirName);
  }

  // Deterministic ordering, placing hot-reload sentinel files last
  plan.sort((a, b) => {
    const aLast = COMMIT_LAST_PATHS.has(a.relPath) ? 1 : 0;
    const bLast = COMMIT_LAST_PATHS.has(b.relPath) ? 1 : 0;
    if (aLast !== bLast) return aLast - bLast;
    return a.relPath.localeCompare(b.relPath);
  });

  return { plan, missingEntries };
}

function readPriorManifest(destRoot, realDestRoot) {
  const manifestPath = path.join(destRoot, MANIFEST_FILENAME);
  const lst = safeLstat(manifestPath);
  if (!lst) {
    return { hasManifest: false, ownedFiles: new Set(), pendingDeletes: new Set() };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Destination manifest is a symlink or non-file: ${manifestPath}`);
  }
  const realManifest = fs.realpathSync(manifestPath);
  if (!isStrictSubPath(realDestRoot, realManifest)) {
    throw new Error(`Destination manifest escapes root: ${manifestPath}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(realManifest, 'utf8'));
  } catch (err) {
    throw new Error(`Corrupt prior manifest ${manifestPath}: ${err.message}`);
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.plugin !== 'codex-hub' ||
    !parsed.files ||
    typeof parsed.files !== 'object' ||
    Array.isArray(parsed.files)
  ) {
    throw new Error(`Refusing unrecognized manifest format at ${manifestPath}`);
  }

  const ownedFiles = new Set();
  for (const rel of Object.keys(parsed.files)) {
    if (isValidSafeRelPosix(rel)) ownedFiles.add(rel);
  }

  const pendingDeletes = new Set();
  if (Array.isArray(parsed.pendingDeletes)) {
    for (const rel of parsed.pendingDeletes) {
      if (isValidSafeRelPosix(rel)) pendingDeletes.add(rel);
    }
  }

  return { hasManifest: true, ownedFiles, pendingDeletes };
}

function pruneEmptyOwnedParents(destRoot, realDestRoot, relPosixPath) {
  let dir = path.dirname(path.join(destRoot, ...relPosixPath.split('/')));
  while (isStrictSubPath(destRoot, dir)) {
    const lst = safeLstat(dir);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) break;
    const realDir = fs.realpathSync(dir);
    if (!isStrictSubPath(realDestRoot, realDir)) break;
    try {
      const remaining = fs.readdirSync(realDir);
      if (remaining.length > 0) break;
      fs.rmdirSync(realDir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

// Best-effort cleanup for legacy sibling `.codex-hub-stage-*` directories that older
// sync versions created inside `~/.gemini/config/plugins/`. Because Antigravity scans
// `plugins/` alphabetically, a leftover `.codex-hub-stage-*` directory containing
// `plugin.json` sorts BEFORE `codex-hub` and shadows the real plugin (breaking its icon
// and MCP server). Never follow symlinks/junctions.
const LEGACY_STAGE_DIR_RE = /^\.codex-hub-stage-\d+-\d+-[0-9a-f]{6,}$/i;

function cleanupLegacySiblingStageDirs(destParent) {
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(destParent, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const ent of entries) {
    if (!LEGACY_STAGE_DIR_RE.test(ent.name)) continue;
    const candidate = path.join(destParent, ent.name);
    const lst = safeLstat(candidate);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    try {
      fs.rmSync(candidate, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      removed++;
    } catch {
      // If a child directory handle (e.g. sidecars/dashboard) is temporarily locked on Windows,
      // remove plugin manifest files so Antigravity can NEVER discover it as a shadow plugin.
      for (const rel of ['plugin.json', 'mcp_config.json', 'skills', 'rules', 'README.md']) {
        try {
          fs.rmSync(path.join(candidate, rel), { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }
  return removed;
}

export function syncPluginToAntigravity(
  srcRoot = DEFAULT_SRC_DIR,
  destRoot = DEFAULT_DEST_DIR,
  options = {},
) {
  const force = Boolean(options?.force);
  const resolvedSrc = path.resolve(srcRoot);
  const resolvedDest = path.resolve(destRoot);

  // 1. Validate source root
  const srcLst = assertNotSymlinkOrJunction(resolvedSrc, 'srcRoot');
  if (!srcLst || !srcLst.isDirectory()) {
    throw new Error(`Source directory does not exist or is not a directory: ${resolvedSrc}`);
  }
  const realSrcRoot = fs.realpathSync(resolvedSrc);

  // 2. Reject equal or overlapping source & destination BEFORE touching filesystem
  if (
    isSameOrSubPath(resolvedSrc, resolvedDest) ||
    isSameOrSubPath(resolvedDest, resolvedSrc)
  ) {
    throw new Error(
      `Refusing overlapping source and destination paths: src=${resolvedSrc}, dest=${resolvedDest}`,
    );
  }

  // 3. Collect source plan & enforce REQUIRED source-closure BEFORE touching destRoot!
  const { plan, missingEntries } = collectSourcePlan(resolvedSrc, realSrcRoot);
  const plannedRelSet = new Set(plan.map((item) => item.relPath));
  const missingRequired = REQUIRED_SOURCE_FILES.filter((req) => !plannedRelSet.has(req));
  if (missingRequired.length > 0) {
    throw new Error(
      `Incomplete source plugin bundle (refusing partial sync): missing required file(s): ${missingRequired.join(', ')}`,
    );
  }

  // 4. Validate destination root & existing ancestors against symlinks/junctions
  const existingDestLst = assertNotSymlinkOrJunction(resolvedDest, 'destRoot');
  if (existingDestLst && !existingDestLst.isDirectory()) {
    throw new Error(`Destination path exists and is not a directory: ${resolvedDest}`);
  }

  const missingDestChain = [];
  let checkAncestor = resolvedDest;
  while (true) {
    const lst = safeLstat(checkAncestor);
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing symlink/junction in destination ancestor: ${checkAncestor}`);
      }
      if (!lst.isDirectory()) {
        throw new Error(`Destination ancestor is not a directory: ${checkAncestor}`);
      }
      const realAnc = fs.realpathSync(checkAncestor);
      if (isSameOrSubPath(realSrcRoot, realAnc) && missingDestChain.length === 0) {
        throw new Error(`Destination resolves inside source tree: ${resolvedDest} -> ${realAnc}`);
      }
      break;
    }
    missingDestChain.unshift(checkAncestor);
    const parent = path.dirname(checkAncestor);
    if (!parent || parent === checkAncestor) break;
    checkAncestor = parent;
  }

  // 5. Stage & verify every file in os.tmpdir() (NEVER inside destParent / plugins/!)
  // Creating a temporary staging directory containing plugin.json inside Antigravity's
  // watched plugins/ folder risks antivirus/watcher locks leaving a `.codex-hub-stage-*`
  // shadow plugin that sorts alphabetically before `codex-hub`.
  const destParent = path.dirname(resolvedDest);
  fs.mkdirSync(destParent, { recursive: true });
  cleanupLegacySiblingStageDirs(destParent);
  const stageDir = path.join(
    os.tmpdir(),
    `codex-hub-stage-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  );

  const stagedEntries = [];
  const manifestFiles = {};

  try {
    fs.mkdirSync(stageDir, { recursive: true });

    for (const item of plan) {
      const stageTarget = path.join(stageDir, ...item.relPath.split('/'));
      fs.mkdirSync(path.dirname(stageTarget), { recursive: true });
      const buf = fs.readFileSync(item.srcPath);
      if (JSON_VERIFY_PATHS.has(item.relPath)) {
        try {
          JSON.parse(buf.toString('utf8'));
        } catch (err) {
          throw new Error(`Refusing to sync invalid JSON in ${item.relPath}: ${err.message}`);
        }
      }
      fs.writeFileSync(stageTarget, buf);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      manifestFiles[item.relPath] = { sha256, size: buf.length };
      stagedEntries.push({
        relPath: item.relPath,
        stagePath: stageTarget,
        buf,
        sha256,
        size: buf.length,
      });
    }

    // Create destination root if absent, then re-verify non-overlap on canonical realpaths
    if (!existingDestLst) {
      for (const dirToCreate of missingDestChain) {
        assertNotSymlinkOrJunction(dirToCreate, 'destAncestor');
        fs.mkdirSync(dirToCreate);
      }
    }
    const postDestLst = assertNotSymlinkOrJunction(resolvedDest, 'destRoot');
    if (!postDestLst || !postDestLst.isDirectory()) {
      throw new Error(`Destination root verification failed: ${resolvedDest}`);
    }
    const realDestRoot = fs.realpathSync(resolvedDest);
    if (
      isSameOrSubPath(realSrcRoot, realDestRoot) ||
      isSameOrSubPath(realDestRoot, realSrcRoot)
    ) {
      throw new Error(
        `Refusing overlapping canonical paths: src=${realSrcRoot}, dest=${realDestRoot}`,
      );
    }

    // Read prior manifest BEFORE writing anything
    const prior = readPriorManifest(resolvedDest, realDestRoot);

    // Pre-commit audit: reject ANY symlink/junction anywhere along every planned target path
    for (const entry of stagedEntries) {
      assertNoSymlinkChainUnderRoot(resolvedDest, realDestRoot, entry.relPath, {
        expectDirLeaf: false,
      });
    }
    for (const dirName of SYNC_DIRS) {
      const dirPath = path.join(resolvedDest, dirName);
      if (safeLstat(dirPath)) {
        assertNoSymlinkChainUnderRoot(resolvedDest, realDestRoot, dirName, {
          expectDirLeaf: true,
        });
      }
    }

    // Unowned overwrite guard (first deploy AND manifest-tracked upgrades):
    // Refuse to overwrite ANY pre-existing file on disk that was NOT owned by the prior manifest
    // unless --force / { force: true } is explicitly passed!
    if (!force) {
      const colliding = [];
      for (const entry of stagedEntries) {
        if (prior.hasManifest && prior.ownedFiles.has(entry.relPath)) continue;
        const destFile = path.join(resolvedDest, ...entry.relPath.split('/'));
        if (safeLstat(destFile)) {
          colliding.push(entry.relPath);
        }
      }
      if (colliding.length > 0) {
        throw new Error(
          `Refusing to overwrite pre-existing unowned colliding file(s) in destination${prior.hasManifest ? '' : ` without ${MANIFEST_FILENAME}`} (pass --force to adopt): ${colliding.slice(0, 8).join(', ')}${colliding.length > 8 ? ` (+${colliding.length - 8} more)` : ''}`,
        );
      }
    }

    // Audit stale owned files + prior pendingDeletes before touching anything
    const newOwned = new Set(stagedEntries.map((e) => e.relPath));
    const staleCandidates = new Set();
    for (const oldRel of prior.ownedFiles) {
      if (!newOwned.has(oldRel)) staleCandidates.add(oldRel);
    }
    for (const pendingRel of prior.pendingDeletes) {
      if (!newOwned.has(pendingRel)) staleCandidates.add(pendingRel);
    }

    const staleToDelete = [];
    for (const oldRel of staleCandidates) {
      const oldAbs = path.join(resolvedDest, ...oldRel.split('/'));
      const lst = safeLstat(oldAbs);
      if (!lst) continue;
      assertNoSymlinkChainUnderRoot(resolvedDest, realDestRoot, oldRel, {
        expectDirLeaf: false,
      });
      staleToDelete.push({ relPath: oldRel, absPath: oldAbs });
    }

    // Commit staged files atomically (hot-reload sentinel `main.mjs` ordered last)
    const copiedList = [];
    for (const entry of stagedEntries) {
      const destFile = path.join(resolvedDest, ...entry.relPath.split('/'));
      const destParentDir = path.dirname(destFile);
      if (!safeLstat(destParentDir)) {
        fs.mkdirSync(destParentDir, { recursive: true });
      }
      assertNoSymlinkChainUnderRoot(resolvedDest, realDestRoot, entry.relPath, {
        expectDirLeaf: false,
      });
      atomicWriteFile(destFile, entry.buf);
      copiedList.push(entry.relPath);
    }

    // Delete ONLY stale files explicitly owned by prior manifest / pendingDeletes;
    // persist any failed deletes into `pendingDeletes` so next sync retries cleanly!
    let removedStale = 0;
    const remainingPendingDeletes = [];
    const failedDeletes = [];

    for (const stale of staleToDelete) {
      assertNoSymlinkChainUnderRoot(resolvedDest, realDestRoot, stale.relPath, {
        expectDirLeaf: false,
      });
      try {
        fs.unlinkSync(stale.absPath);
        removedStale++;
        pruneEmptyOwnedParents(resolvedDest, realDestRoot, stale.relPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          continue;
        }
        remainingPendingDeletes.push(stale.relPath);
        failedDeletes.push({ path: stale.relPath, error: err?.message || String(err) });
      }
    }

    // Write ownership manifest LAST (with per-file SHA-256 + pendingDeletes) so Sidecar
    // manifest-hash readiness check only sees a 100% consistent bundle!
    const manifestObj = {
      schemaVersion: 1,
      plugin: 'codex-hub',
      syncedAt: new Date().toISOString(),
      files: manifestFiles,
      pendingDeletes: remainingPendingDeletes,
    };
    const manifestPath = path.join(resolvedDest, MANIFEST_FILENAME);
    assertNotSymlinkOrJunction(manifestPath, 'manifest');
    atomicWriteFile(manifestPath, Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8'));

    const cleanupPending = remainingPendingDeletes.length > 0;
    return {
      ok: !cleanupPending,
      cleanupPending,
      pendingDeletes: remainingPendingDeletes,
      failedDeletes,
      srcRoot: resolvedSrc,
      destRoot: resolvedDest,
      copiedFiles: copiedList.length,
      removedStale,
      manifestPath,
      missingEntries,
      files: copiedList,
    };
  } finally {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
}

function parseCliArgs(argv) {
  let srcRoot = DEFAULT_SRC_DIR;
  let destRoot = DEFAULT_DEST_DIR;
  let asJson = false;
  let force = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      asJson = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--src') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) {
        throw new Error('Flag --src requires a directory path');
      }
      srcRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith('--src=')) {
      const v = arg.slice(6);
      if (!v) throw new Error('Flag --src requires a non-empty path');
      srcRoot = path.resolve(v);
    } else if (arg === '--dest') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) {
        throw new Error('Flag --dest requires a directory path');
      }
      destRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith('--dest=')) {
      const v = arg.slice(7);
      if (!v) throw new Error('Flag --dest requires a non-empty path');
      destRoot = path.resolve(v);
    } else {
      throw new Error(`Unknown argument for sync-to-agy.mjs: ${arg}`);
    }
  }
  return { srcRoot, destRoot, asJson, force };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  try {
    const { srcRoot, destRoot, asJson, force } = parseCliArgs(process.argv.slice(2));
    const result = syncPluginToAntigravity(srcRoot, destRoot, { force });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Synced ${result.copiedFiles} file(s) from ${result.srcRoot} -> ${result.destRoot}` +
          (result.removedStale > 0 ? ` (removed ${result.removedStale} owned stale)` : '') +
          (result.cleanupPending
            ? ` [WARNING: ${result.pendingDeletes.length} pending stale delete(s) deferred]`
            : ''),
      );
      if (result.missingEntries.length > 0) {
        console.log(`Skipped missing optional entries: ${result.missingEntries.join(', ')}`);
      }
    }
    if (!result.ok) {
      process.exit(1);
    }
  } catch (err) {
    console.error(`Sync failed: ${err?.message || String(err)}`);
    process.exit(1);
  }
}

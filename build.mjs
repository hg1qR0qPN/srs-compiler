// srs-compiler：按 categories.json 拉取多来源文本 / 现成 .srs，合并并编译为 sing-box .srs。
// 依赖：PATH 中有 sing-box（>=1.14，提供 rule-set decompile/merge/compile），Node >= 18（内置 fetch）。
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { convertBm7 } from './lib/bm7-to-source.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SB = process.env.SINGBOX_BIN || 'sing-box';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SOURCE_KEYS = new Set(['singGeosite', 'blackmatrix7', 'local']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function parseJson(buffer, label) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function assertSafeName(value, label) {
  if (typeof value !== 'string' || !SAFE_NAME.test(value)) {
    throw new Error(`${label} must be a safe single path component`);
  }
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function resolveAuditedFile(root, relativePath, allowedDir, label) {
  if (
    typeof relativePath !== 'string'
    || !relativePath
    || path.isAbsolute(relativePath)
    || relativePath.includes('\\')
    || relativePath.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`${label} must be a normalized relative path`);
  }

  const allowedRoot = path.resolve(root, allowedDir);
  const requested = path.resolve(root, relativePath);
  if (!isWithin(allowedRoot, requested)) {
    throw new Error(`${label} must stay within ${allowedDir}/`);
  }
  if (path.extname(requested) !== '.json') {
    throw new Error(`${label} must name a .json file`);
  }

  let realRoot;
  let realAllowedRoot;
  let realFile;
  try {
    realRoot = realpathSync(root);
    realAllowedRoot = realpathSync(allowedRoot);
    realFile = realpathSync(requested);
  } catch (error) {
    throw new Error(`${label} cannot be resolved: ${error.message}`);
  }
  if (!isWithin(realRoot, realAllowedRoot)) {
    throw new Error(`${label} directory resolves outside the repository`);
  }
  if (!isWithin(realAllowedRoot, realFile)) {
    throw new Error(`${label} resolves outside ${allowedDir}/`);
  }
  return realFile;
}

function collectRuleMembers(doc, field, label) {
  if (!isRecord(doc) || !Array.isArray(doc.rules) || !doc.rules.length) {
    throw new Error(`${label} has no rules`);
  }

  const values = [];
  for (const rule of doc.rules) {
    if (!isRecord(rule)) throw new Error(`${label} contains a non-object rule`);
    const keys = Object.keys(rule);
    if (keys.length !== 1 || keys[0] !== field) {
      throw new Error(`${label} rules must contain exactly one ${field} field`);
    }
    const value = rule[field];
    const members = typeof value === 'string' ? [value] : value;
    if (
      !Array.isArray(members)
      || !members.length
      || members.some((item) => typeof item !== 'string' || !item.trim())
    ) {
      throw new Error(`${label}.${field} must be a non-empty string or string array`);
    }
    values.push(...members);
  }

  if (new Set(values).size !== values.length) {
    throw new Error(`${label}.${field} contains duplicate members`);
  }
  return values;
}

function assertMembers(doc, expected, label) {
  const field = expected?.type;
  const inventory = expected?.values;
  if (typeof field !== 'string' || !SAFE_NAME.test(field)) {
    throw new Error('provenance inventory.type is invalid');
  }
  if (
    !Array.isArray(inventory)
    || inventory.some((item) => typeof item !== 'string' || !item.trim())
  ) {
    throw new Error('provenance inventory.values is invalid');
  }
  if (new Set(inventory).size !== inventory.length) {
    throw new Error('provenance inventory.values contains duplicates');
  }
  if (!Number.isInteger(expected.count) || expected.count < 1) {
    throw new Error('provenance inventory.count must be a positive integer');
  }
  if (expected.count !== inventory.length) {
    throw new Error(
      `provenance inventory.count ${expected.count} does not match ${inventory.length} values`,
    );
  }

  const actual = collectRuleMembers(doc, field, label);
  const left = [...actual].sort();
  const right = [...inventory].sort();
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    const added = left.filter((item) => !right.includes(item));
    const removed = right.filter((item) => !left.includes(item));
    throw new Error(
      `${label} members differ from provenance`
      + (added.length ? `; added ${JSON.stringify(added)}` : '')
      + (removed.length ? `; removed ${JSON.stringify(removed)}` : ''),
    );
  }
  return actual.length;
}

export function classifySource(source) {
  if (!isRecord(source)) throw new Error('source must be an object');
  const kinds = [...SOURCE_KEYS].filter((key) => Object.hasOwn(source, key));
  if (kinds.length !== 1) {
    throw new Error(`source must contain exactly one of ${[...SOURCE_KEYS].join(', ')}`);
  }

  const kind = kinds[0];
  if (kind === 'local') {
    if (typeof source.local !== 'string' || !source.local) {
      throw new Error('source.local must be a non-empty string');
    }
    if (typeof source.provenance !== 'string' || !source.provenance) {
      throw new Error('local source requires provenance');
    }
    return { kind, value: source[kind], provenance: source.provenance };
  }
  assertSafeName(source[kind], `source.${kind}`);
  if (Object.hasOwn(source, 'provenance')) {
    throw new Error(`source.${kind} cannot declare provenance`);
  }
  return { kind, value: source[kind] };
}

export function loadConfig(root = ROOT) {
  const configPath = path.join(root, 'categories.json');
  const cfg = parseJson(readFileSync(configPath), configPath);
  if (!isRecord(cfg) || !isRecord(cfg.categories)) {
    throw new Error('categories.json must contain a categories object');
  }
  if (typeof cfg.base !== 'string' || !cfg.base) {
    throw new Error('categories.json base must be a non-empty string');
  }
  return cfg;
}

export function selectCategoryNames(cfg, only = []) {
  const known = Object.keys(cfg.categories);
  if (!only.length) return known;

  const unknown = only.filter((key) => !Object.hasOwn(cfg.categories, key));
  if (unknown.length) throw new Error(`unknown category: ${unknown.join(', ')}`);
  return known.filter((key) => only.includes(key));
}

async function download(url, dest, fetchImpl) {
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  return dest;
}

function singbox(bin, args) {
  execFileSync(bin, args, { stdio: 'inherit' });
}

function readAuditedLocal(source, { root, workDir }) {
  const sourcePath = resolveAuditedFile(root, source.value, 'rules', 'local source');
  const provenancePath = resolveAuditedFile(
    root,
    source.provenance,
    'provenance',
    'local source provenance',
  );

  // Read each input exactly once. Everything downstream consumes these buffers/snapshots.
  const sourceBuffer = readFileSync(sourcePath);
  const provenanceBuffer = readFileSync(provenancePath);
  const provenance = parseJson(provenanceBuffer, source.provenance);
  const expectedHash = provenance?.validation?.source_sha256;
  if (typeof expectedHash !== 'string' || !SHA256.test(expectedHash)) {
    throw new Error('provenance validation.source_sha256 is missing or invalid');
  }
  const actualHash = sha256(sourceBuffer);
  if (actualHash !== expectedHash) {
    throw new Error(
      `local source sha256 ${actualHash} does not match reviewed ${expectedHash}`,
    );
  }

  const sourceDoc = parseJson(sourceBuffer, source.value);
  const inventory = provenance?.inventory;
  assertMembers(sourceDoc, inventory, source.value);

  const snapshot = path.join(workDir, 'local-source.json');
  writeFileSync(snapshot, sourceBuffer);
  return {
    path: snapshot,
    inventory: {
      type: inventory.type,
      values: inventory.values,
      count: inventory.count,
    },
  };
}

async function fromSingGeosite(category, { base, workDir, fetchImpl }) {
  const srs = path.join(workDir, `geosite-${category}.srs`);
  const json = path.join(workDir, `sing-${category}.json`);
  await download(`${base}/SagerNet/sing-geosite@rule-set/geosite-${category}.srs`, srs, fetchImpl);
  return { path: srs, decompile: json };
}

async function fromBlackmatrix7(name, { base, workDir, fetchImpl }) {
  const yml = path.join(workDir, `${name}.yaml`);
  const json = path.join(workDir, `bm7-${name}.json`);
  await download(
    `${base}/blackmatrix7/ios_rule_script@master/rule/Clash/${name}/${name}.yaml`,
    yml,
    fetchImpl,
  );
  writeFileSync(json, JSON.stringify(convertBm7(readFileSync(yml, 'utf8')), null, 2) + '\n');
  return { path: json };
}

async function resolveSource(source, options) {
  const classified = classifySource(source);
  if (classified.kind === 'local') {
    return {
      ...readAuditedLocal(classified, options),
      kind: classified.kind,
    };
  }
  if (classified.kind === 'singGeosite') {
    const resolved = await fromSingGeosite(classified.value, options);
    singbox(options.singBoxBin, ['rule-set', 'decompile', resolved.path, '-o', resolved.decompile]);
    return { path: resolved.decompile, kind: classified.kind };
  }
  return {
    ...(await fromBlackmatrix7(classified.value, options)),
    kind: classified.kind,
  };
}

// 从合并后的 source JSON 中剔除指定精确域名（去掉与分类无关的第三方共用服务）
function applyExcludes(jsonPath, exclude) {
  if (!exclude || !exclude.length) return 0;
  if (exclude.some((item) => typeof item !== 'string')) {
    throw new Error('exclude values must be strings');
  }
  const set = new Set(exclude);
  const doc = JSON.parse(readFileSync(jsonPath, 'utf8'));
  let removed = 0;
  for (const rule of doc.rules) {
    for (const k of Object.keys(rule)) {
      const v = rule[k];
      if (Array.isArray(v)) {
        const kept = v.filter((x) => !set.has(x));
        removed += v.length - kept.length;
        if (kept.length) rule[k] = kept;
        else delete rule[k];
      } else if (typeof v === 'string' && set.has(v)) {
        delete rule[k];
        removed += 1;
      }
    }
  }
  doc.rules = doc.rules.filter((r) => Object.keys(r).length);
  writeFileSync(jsonPath, JSON.stringify(doc, null, 2) + '\n');
  return removed;
}

export async function buildCategory(key, sources, exclusion = [], options = {}) {
  assertSafeName(key, 'category');
  if (!Array.isArray(sources) || !sources.length) {
    throw new Error(`${key} must define at least one source`);
  }

  const root = path.resolve(options.root ?? ROOT);
  const outDir = path.resolve(options.outDir ?? path.join(root, 'out'));
  const cacheDir = path.resolve(options.cacheDir ?? path.join(root, '.cache'));
  const singBoxBin = options.singBoxBin ?? SB;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const log = options.log ?? console.log;
  const cfg = options.config ?? loadConfig(root);

  mkdirSync(outDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  const cacheWorkDir = mkdtempSync(path.join(cacheDir, `${key}-`));
  const outputWorkDir = mkdtempSync(path.join(outDir, `.${key}-`));
  const finalOut = path.join(outDir, `${key}.srs`);

  try {
    const parts = [];
    let auditedInventory = null;
    for (const source of sources) {
      const resolved = await resolveSource(source, {
        root,
        base: cfg.base,
        workDir: cacheWorkDir,
        fetchImpl,
        singBoxBin,
      });
      parts.push(resolved);
      if (resolved.inventory) {
        if (auditedInventory) throw new Error(`${key} has more than one audited local source`);
        auditedInventory = resolved.inventory;
      }
    }

    const merged = path.join(cacheWorkDir, `${key}.merged.json`);
    singbox(singBoxBin, [
      'rule-set',
      'merge',
      merged,
      ...parts.flatMap((part) => ['-c', part.path]),
    ]);
    const excluded = applyExcludes(merged, exclusion);
    const stagedOut = path.join(outputWorkDir, `${key}.srs`);
    singbox(singBoxBin, ['rule-set', 'compile', merged, '-o', stagedOut]);

    if (auditedInventory) {
      const roundtrip = path.join(cacheWorkDir, `${key}.roundtrip.json`);
      singbox(singBoxBin, ['rule-set', 'decompile', stagedOut, '-o', roundtrip]);
      const roundtripDoc = JSON.parse(readFileSync(roundtrip, 'utf8'));
      const mergedDoc = JSON.parse(readFileSync(merged, 'utf8'));
      assertMembers(roundtripDoc, auditedInventory, `${key} compiled output`);
      assertMembers(mergedDoc, auditedInventory, `${key} merged source`);
    }

    renameSync(stagedOut, finalOut);
    log(`✓ ${path.relative(root, finalOut)}${excluded ? `  (excluded ${excluded})` : ''}`);
    return finalOut;
  } finally {
    rmSync(outputWorkDir, { recursive: true, force: true });
    rmSync(cacheWorkDir, { recursive: true, force: true });
  }
}

export async function buildCategories(only = [], options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const cfg = options.config ?? loadConfig(root);
  const selected = selectCategoryNames(cfg, only);
  for (const key of selected) {
    await buildCategory(key, cfg.categories[key], cfg.exclude?.[key], {
      ...options,
      root,
      config: cfg,
    });
  }
}

export async function main(argv = process.argv.slice(2), options = {}) {
  return buildCategories(argv, options);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
}

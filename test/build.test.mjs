import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  buildCategory,
  classifySource,
  loadConfig,
  main,
  selectCategoryNames,
} from '../build.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');
const CORE = process.env.SINGBOX_BIN || 'sing-box';
const ORACLE = {
  local: 'rules/oracle.json',
  provenance: 'provenance/oracle-20261202.json',
};

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'srs-compiler-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function digest(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function writeBrokenRoundtripCore(dir) {
  const core = path.join(dir, 'fake-sing-box.mjs');
  writeFileSync(core, `#!/usr/bin/env node
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';

const [, , group, action, ...args] = process.argv;
if (group !== 'rule-set') process.exit(2);
if (action === 'merge') {
  const output = args[0];
  const connectArgs = args.slice(1);
  const docs = [];
  for (let i = 0; i < connectArgs.length; i += 2) {
    if (connectArgs[i] !== '-c') process.exit(3);
    docs.push(JSON.parse(readFileSync(connectArgs[i + 1], 'utf8')));
  }
  writeFileSync(output, JSON.stringify({
    version: 3,
    rules: docs.flatMap((doc) => doc.rules),
  }));
} else if (action === 'compile') {
  if (args[1] !== '-o') process.exit(2);
  copyFileSync(args[0], args[2]);
} else if (action === 'decompile') {
  if (args[1] !== '-o') process.exit(2);
  const doc = JSON.parse(readFileSync(args[0], 'utf8'));
  const rule = doc.rules[0];
  const members = Array.isArray(rule.domain_suffix)
    ? rule.domain_suffix
    : [rule.domain_suffix];
  members[0] = 'unreviewed.example';
  rule.domain_suffix = members;
  writeFileSync(args[2], JSON.stringify(doc));
} else {
  process.exit(4);
}
`);
  chmodSync(core, 0o755);
  return core;
}

function writeFailingCompileCore(dir) {
  const core = path.join(dir, 'failing-sing-box.mjs');
  writeFileSync(core, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const [, , group, action, output] = process.argv;
if (group !== 'rule-set') process.exit(2);
if (action === 'merge') writeFileSync(output, '{"version":3,"rules":[]}');
else if (action === 'compile') process.exit(9);
else process.exit(3);
`);
  chmodSync(core, 0o755);
  return core;
}

test('classifies supported source descriptors and rejects ambiguous sources', () => {
  assert.equal(classifySource({ local: ORACLE.local, provenance: ORACLE.provenance }).kind, 'local');
  assert.equal(classifySource({ singGeosite: 'oracle' }).kind, 'singGeosite');
  assert.equal(classifySource({ blackmatrix7: 'Oracle' }).kind, 'blackmatrix7');
  assert.throws(() => classifySource({ url: 'https://example.invalid' }), /exactly one/);
  assert.throws(
    () => classifySource({ singGeosite: 'oracle', blackmatrix7: 'Oracle' }),
    /exactly one/,
  );
  assert.throws(() => classifySource({ local: ORACLE.local }), /requires provenance/);
});

test('Oracle builds from the audited local snapshot without network or cross-version hash checks', async (t) => {
  const dir = tempDir(t);
  const cfg = loadConfig(ROOT);
  const recipe = cfg.categories.oracle;
  assert.deepEqual(recipe, [{
    local: 'rules/oracle.json',
    provenance: 'provenance/oracle-20261202.json',
  }]);
  const license = path.join(ROOT, 'licenses/v2fly-MIT.txt');
  const notice = path.join(ROOT, 'ORACLE-NOTICE.txt');
  const licenseBefore = digest(license);
  const noticeBefore = digest(notice);
  let fetchCalls = 0;
  const out = await buildCategory('oracle', recipe, cfg.exclude?.oracle, {
    root: ROOT,
    outDir: path.join(dir, 'out'),
    cacheDir: path.join(dir, 'cache'),
    singBoxBin: CORE,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('network must not be used by local sources');
    },
    log: () => {},
  });

  assert.equal(fetchCalls, 0);
  assert.ok(existsSync(out));
  assert.equal(digest(license), licenseBefore);
  assert.equal(digest(notice), noticeBefore);

  const check = spawnSync(CORE, ['rule-set', 'decompile', out, '-o', path.join(dir, 'actual.json')], {
    encoding: 'utf8',
  });
  assert.equal(check.status, 0, check.stderr);

  const provenance = JSON.parse(
    readFileSync(path.join(ROOT, recipe[0].provenance), 'utf8'),
  );
  const actual = JSON.parse(readFileSync(path.join(dir, 'actual.json'), 'utf8'));
  const members = actual.rules.flatMap((rule) => rule[provenance.inventory.type]);
  assert.deepEqual([...members].sort(), [...provenance.inventory.values].sort());
});

test('existing singGeosite categories keep their download, decompile and compile path', async (t) => {
  const dir = tempDir(t);
  const previous = readFileSync(path.join(ROOT, 'out/weibo.srs'));
  let fetchCalls = 0;
  const out = await buildCategory('weibo', [{ singGeosite: 'sina' }], [], {
    root: ROOT,
    outDir: path.join(dir, 'out'),
    cacheDir: path.join(dir, 'cache'),
    singBoxBin: CORE,
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        arrayBuffer: async () => previous.buffer.slice(
          previous.byteOffset,
          previous.byteOffset + previous.byteLength,
        ),
      };
    },
    log: () => {},
  });

  assert.equal(fetchCalls, 1);
  assert.equal(digest(out), digest(path.join(ROOT, 'out/weibo.srs')));
});

test('existing blackmatrix7 categories still convert Clash YAML before compiling', async (t) => {
  const dir = tempDir(t);
  const yaml = Buffer.from('DOMAIN-SUFFIX,example.com\nDOMAIN,www.example.net\n');
  const out = await buildCategory('mock-blackmatrix7', [{ blackmatrix7: 'Example' }], [], {
    root: ROOT,
    outDir: path.join(dir, 'out'),
    cacheDir: path.join(dir, 'cache'),
    singBoxBin: CORE,
    fetchImpl: async () => ({
      ok: true,
      arrayBuffer: async () => yaml.buffer.slice(
        yaml.byteOffset,
        yaml.byteOffset + yaml.byteLength,
      ),
    }),
    log: () => {},
  });
  const decompiled = path.join(dir, 'decompiled.json');
  const check = spawnSync(CORE, ['rule-set', 'decompile', out, '-o', decompiled], {
    encoding: 'utf8',
  });
  assert.equal(check.status, 0, check.stderr);
  const doc = JSON.parse(readFileSync(decompiled, 'utf8'));
  const members = (value) => (Array.isArray(value) ? value : [value]);
  assert.deepEqual(members(doc.rules[0].domain_suffix), ['example.com']);
  assert.deepEqual(members(doc.rules[0].domain), ['www.example.net']);
});

test('member validation failure leaves the previous Oracle artifact untouched', async (t) => {
  const dir = tempDir(t);
  const rulesDir = path.join(dir, 'rules');
  const provenanceDir = path.join(dir, 'provenance');
  const outDir = path.join(dir, 'out');
  mkdirSync(rulesDir);
  mkdirSync(provenanceDir);
  mkdirSync(outDir);

  const source = Buffer.from(JSON.stringify({
    version: 3,
    rules: [{ domain_suffix: 'reviewed.example' }],
  }));
  writeFileSync(path.join(rulesDir, 'oracle.json'), source);
  writeFileSync(path.join(provenanceDir, 'oracle.json'), JSON.stringify({
    validation: {
      source_sha256: createHash('sha256').update(source).digest('hex'),
    },
    inventory: {
      type: 'domain_suffix',
      count: 1,
      values: ['reviewed.example'],
    },
  }));
  const previous = Buffer.from('previous-reviewed-artifact');
  writeFileSync(path.join(outDir, 'oracle.srs'), previous);

  await assert.rejects(
    buildCategory(
      'oracle',
      [{ local: 'rules/oracle.json', provenance: 'provenance/oracle.json' }],
      [],
      {
        root: dir,
        outDir,
        cacheDir: path.join(dir, 'cache'),
        config: { base: 'https://example.invalid' },
        singBoxBin: writeBrokenRoundtripCore(dir),
        fetchImpl: async () => assert.fail('network must not be used'),
        log: () => {},
      },
    ),
    /members differ from provenance/,
  );
  assert.deepEqual(readFileSync(path.join(outDir, 'oracle.srs')), previous);
});

test('compile failure leaves the previous Oracle artifact untouched', async (t) => {
  const dir = tempDir(t);
  const rulesDir = path.join(dir, 'rules');
  const provenanceDir = path.join(dir, 'provenance');
  const outDir = path.join(dir, 'out');
  mkdirSync(rulesDir);
  mkdirSync(provenanceDir);
  mkdirSync(outDir);

  const source = Buffer.from(JSON.stringify({
    version: 3,
    rules: [{ domain_suffix: ['reviewed.example'] }],
  }));
  writeFileSync(path.join(rulesDir, 'oracle.json'), source);
  writeFileSync(path.join(provenanceDir, 'oracle.json'), JSON.stringify({
    validation: {
      source_sha256: createHash('sha256').update(source).digest('hex'),
    },
    inventory: {
      type: 'domain_suffix',
      count: 1,
      values: ['reviewed.example'],
    },
  }));
  const previous = Buffer.from('previous-reviewed-artifact');
  writeFileSync(path.join(outDir, 'oracle.srs'), previous);

  await assert.rejects(
    buildCategory(
      'oracle',
      [{ local: 'rules/oracle.json', provenance: 'provenance/oracle.json' }],
      [],
      {
        root: dir,
        outDir,
        cacheDir: path.join(dir, 'cache'),
        config: { base: 'https://example.invalid' },
        singBoxBin: writeFailingCompileCore(dir),
        fetchImpl: async () => assert.fail('network must not be used'),
        log: () => {},
      },
    ),
  );
  assert.deepEqual(readFileSync(path.join(outDir, 'oracle.srs')), previous);
});

test('unreviewed local source changes fail before replacing the previous artifact', async (t) => {
  const dir = tempDir(t);
  const rulesDir = path.join(dir, 'rules');
  const provenanceDir = path.join(dir, 'provenance');
  const outDir = path.join(dir, 'out');
  mkdirSync(rulesDir);
  mkdirSync(provenanceDir);
  mkdirSync(outDir);

  const source = Buffer.from(JSON.stringify({
    version: 3,
    rules: [{ domain_suffix: ['changed.example'] }],
  }));
  writeFileSync(path.join(rulesDir, 'oracle.json'), source);
  writeFileSync(path.join(provenanceDir, 'oracle.json'), JSON.stringify({
    validation: { source_sha256: '0'.repeat(64) },
    inventory: {
      type: 'domain_suffix',
      count: 1,
      values: ['reviewed.example'],
    },
  }));
  const previous = Buffer.from('previous-reviewed-artifact');
  writeFileSync(path.join(outDir, 'oracle.srs'), previous);

  await assert.rejects(
    buildCategory(
      'oracle',
      [{ local: 'rules/oracle.json', provenance: 'provenance/oracle.json' }],
      [],
      {
        root: dir,
        outDir,
        cacheDir: path.join(dir, 'cache'),
        config: { base: 'https://example.invalid' },
        singBoxBin: path.join(dir, 'must-not-run'),
        fetchImpl: async () => assert.fail('network must not be used'),
        log: () => {},
      },
    ),
    /does not match reviewed/,
  );
  assert.deepEqual(readFileSync(path.join(outDir, 'oracle.srs')), previous);
});

test('empty headless rules are rejected before replacing the previous artifact', async (t) => {
  const dir = tempDir(t);
  const rulesDir = path.join(dir, 'rules');
  const provenanceDir = path.join(dir, 'provenance');
  const outDir = path.join(dir, 'out');
  mkdirSync(rulesDir);
  mkdirSync(provenanceDir);
  mkdirSync(outDir);

  const source = Buffer.from(JSON.stringify({
    version: 3,
    rules: [{ domain_suffix: ['reviewed.example'] }, {}],
  }));
  writeFileSync(path.join(rulesDir, 'oracle.json'), source);
  writeFileSync(path.join(provenanceDir, 'oracle.json'), JSON.stringify({
    validation: {
      source_sha256: createHash('sha256').update(source).digest('hex'),
    },
    inventory: {
      type: 'domain_suffix',
      count: 1,
      values: ['reviewed.example'],
    },
  }));
  const previous = Buffer.from('previous-reviewed-artifact');
  writeFileSync(path.join(outDir, 'oracle.srs'), previous);

  await assert.rejects(
    buildCategory(
      'oracle',
      [{ local: 'rules/oracle.json', provenance: 'provenance/oracle.json' }],
      [],
      {
        root: dir,
        outDir,
        cacheDir: path.join(dir, 'cache'),
        config: { base: 'https://example.invalid' },
        singBoxBin: path.join(dir, 'must-not-run'),
        fetchImpl: async () => assert.fail('network must not be used'),
        log: () => {},
      },
    ),
    /rules must contain exactly one domain_suffix field/,
  );
  assert.deepEqual(readFileSync(path.join(outDir, 'oracle.srs')), previous);
});

test('local source paths stay inside the reviewed rules directory', async (t) => {
  const dir = tempDir(t);
  const outDir = path.join(dir, 'out');
  mkdirSync(outDir);
  const previous = Buffer.from('keep-me');
  writeFileSync(path.join(outDir, 'oracle.srs'), previous);

  await assert.rejects(
    buildCategory(
      'oracle',
      [{ local: 'rules/../../outside.json', provenance: 'provenance/oracle.json' }],
      [],
      {
        root: dir,
        outDir,
        cacheDir: path.join(dir, 'cache'),
        config: { base: 'https://example.invalid' },
        singBoxBin: path.join(dir, 'must-not-run'),
        fetchImpl: async () => assert.fail('network must not be used'),
        log: () => {},
      },
    ),
    /normalized relative path/,
  );
  assert.deepEqual(readFileSync(path.join(outDir, 'oracle.srs')), previous);
});

test('reviewed directories cannot symlink outside the repository', async (t) => {
  const root = path.join(tempDir(t), 'repo');
  const external = tempDir(t);
  const outDir = path.join(root, 'out');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(path.join(external, 'rules'));
  writeFileSync(path.join(external, 'rules/oracle.json'), '{}');
  symlinkSync(path.join(external, 'rules'), path.join(root, 'rules'));
  const previous = Buffer.from('keep-me');
  writeFileSync(path.join(outDir, 'oracle.srs'), previous);

  await assert.rejects(
    buildCategory(
      'oracle',
      [{ local: 'rules/oracle.json', provenance: 'provenance/oracle.json' }],
      [],
      {
        root,
        outDir,
        cacheDir: path.join(root, 'cache'),
        config: { base: 'https://example.invalid' },
        singBoxBin: path.join(root, 'must-not-run'),
        fetchImpl: async () => assert.fail('network must not be used'),
        log: () => {},
      },
    ),
    /directory resolves outside the repository/,
  );
  assert.deepEqual(readFileSync(path.join(outDir, 'oracle.srs')), previous);
});

test('unknown categories fail before resolving any source', async () => {
  const cfg = loadConfig(ROOT);
  assert.deepEqual(selectCategoryNames(cfg, ['oracle']), ['oracle']);
  assert.throws(() => selectCategoryNames(cfg, ['not-a-category']), /unknown category/);
  await assert.rejects(
    main(['not-a-category'], {
      root: ROOT,
      singBoxBin: path.join(tmpdir(), 'must-not-run'),
      fetchImpl: async () => assert.fail('network must not be used'),
    }),
    /unknown category: not-a-category/,
  );
});

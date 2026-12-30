import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
const root = new URL('../', import.meta.url);
test('portal locks patched dependencies without hiding advisories', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  assert.equal(pkg.overrides.tinypool, '2.2.0');
  assert.equal(pkg.overrides['serialize-javascript'], '7.1.4');
  assert.equal(pkg.overrides['websocket-driver'], '0.8.3');
  for (const [name, version] of Object.entries(pkg.overrides)) {
    const matches = Object.entries(lock.packages).filter(([key]) => key.endsWith('/' + name));
    assert.ok(matches.length > 0, name);
    for (const [, value] of matches) assert.equal(value.version, version);
  }
});
test('CI explicitly audits and builds the independently locked public/private portal', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', root), 'utf8');
  // The portal audit keeps the high level: it runs through the gate, which
  // fails on any advisory not named in the reviewed exception list.
  assert.match(workflow, /node scripts\/audit-gate\.mjs --prefix portal --level high --allowlist security\/audit-exceptions\.portal\.json/);
  assert.match(workflow, /npm ci --prefix portal --ignore-scripts/);
  assert.match(workflow, /node --test portal\/scripts\/dependency-policy.test.mjs/);
  assert.match(workflow, /node portal\/scripts\/check-build-isolation.mjs/);
});

test('patched serializer and worker retain the portal call shapes', async () => {
  const { default: serialize } = await import('serialize-javascript');
  const { default: Tinypool } = await import('tinypool');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'portal-worker-'));
  let pool;
  try {
    const worker = join(dir, 'worker.mjs');
    writeFileSync(worker, 'export default (task) => ({ rendered: task.pathnames.length });\n');
    pool = new Tinypool({ filename: worker, minThreads: 1, maxThreads: 1, runtime: 'worker_threads', isolateWorkers: false });
    assert.deepEqual(await pool.run({ pathnames: ['/docs/one', '/docs/two'] }), { rendered: 2 });
    assert.equal(serialize({ test: 'value' }), '{"test":"value"}');
    assert.ok(!serialize({ test: '</script>' }).includes('</script>'));
  } finally {
    await pool?.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('patched parser and adapters preserve portal search text and links', async () => {
  const { load } = await import('cheerio');
  const html = '<main><section><h2 id="anchor">Funding &amp; reporting</h2><a href="/docs/guide">Read the guide</a></section></main>';
  const $ = load(html);
  assert.equal($('main h2').text(), 'Funding & reporting');
  assert.equal($('main h2').attr('id'), 'anchor');
  assert.equal($('main a').attr('href'), '/docs/guide');
});

test('portal audit exceptions are dated, limited to build tooling and expiring', () => {
  const exceptions = JSON.parse(readFileSync(new URL('../security/audit-exceptions.portal.json', root), 'utf8'));
  assert.ok(Date.parse(exceptions.review_by) > Date.now(), 'the exception list must carry a future review_by');
  assert.match(exceptions.reason, /build/i);
  const buildOnly = new Set(['domutils', 'html-minifier-terser']);
  for (const [id, entry] of Object.entries(exceptions.advisories)) {
    assert.match(id, /^GHSA-[a-z0-9-]+$/);
    assert.ok(buildOnly.has(entry.package), entry.package);
  }
});

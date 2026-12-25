// Called only inside the freshly built Linux runtime image. No external I/O or services.
// Exact filesystem/trace/native dependency admission, NOT a vulnerability scanner.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const ROOT = fs.realpathSync(process.cwd());
const STORE = path.join(ROOT, 'node_modules/.pnpm');
const fail = code => { throw new Error(code); };
const need = (condition, code) => { if (!condition) fail(code); };
function inside(p, root = ROOT) {
  const relative = path.relative(root, p);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function real(p, root = ROOT) {
  need(inside(path.resolve(p), root), 'RUNTIME_PATH_OUTSIDE_SANDBOX');
  const resolved = fs.realpathSync(p);
  need(inside(resolved, root), 'RUNTIME_LINK_OUTSIDE_SANDBOX');
  return resolved;
}
function json(p) {
  const f = real(p);
  const st = fs.statSync(f);
  need(st.isFile() && st.size > 0 && st.size <= 8 * 1024 * 1024, 'RUNTIME_JSON_BOUND');
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
function version(manifest, name, expected) {
  const obj = json(manifest);
  need(obj.name === name && obj.version === expected, 'RUNTIME_PACKAGE_IDENTITY');
  return obj;
}
function sha(p) {
  const file = real(p);
  need(fs.statSync(file).isFile() && fs.statSync(file).size <= 8 * 1024 * 1024, 'RUNTIME_HASH_BOUND');
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function main() {
  need(ROOT === '/app' && process.platform === 'linux' && process.arch === 'x64'
    && process.getuid() === 1000 && process.versions.node === '22.24.0' && process.execPath === '/usr/local/bin/node', 'RUNTIME_PLATFORM_OR_USER');
  // lstat, not existsSync: a dangling manager symlink is still a failure.
  for (const managerPath of [
    '/usr/local/bin/npm', '/usr/local/bin/npx', '/usr/local/bin/corepack', '/usr/local/bin/yarn', '/usr/local/bin/yarnpkg',
    '/usr/local/bin/pnpm', '/usr/local/bin/pnpx', '/usr/local/lib/node_modules/npm', '/usr/local/lib/node_modules/corepack', '/opt/yarn-v1.22.22'
  ]) {
    let absent = false;
    try { fs.lstatSync(managerPath); }
    catch (error) { absent = error?.code === 'ENOENT'; }
    need(absent, 'RUNTIME_GLOBAL_MANAGER_PRESENT');
  }
  need(fs.statSync(real(STORE)).isDirectory(), 'RUNTIME_PNPM_STORE');
  const entries = fs.readdirSync(STORE, { withFileTypes: true })
    .filter(x => x.isDirectory()).map(x => x.name);
  need(entries.length > 0 && entries.length <= 2048, 'RUNTIME_STORE_COUNT_BOUND');

  // Do not mistake absent root links for absent shipped packages. The clean
  // production install must also not retain these dev-only graph identities.
  const excludedRoots = ['vite@','vinext@','wrangler@','miniflare@','eslint@','@cloudflare+vite-plugin@'];
  const excludedAffected = ['sharp@0.35.4','undici@7.24.8','ws@8.18.0','image-size@2.0.2',
    'brace-expansion@1.1.14','brace-expansion@5.0.6','cross-spawn@7.0.6','js-yaml@4.1.1','fflate@0.7.4'];
  need(!entries.some(n => excludedRoots.some(x => n.startsWith(x))
    || excludedAffected.some(x => n === x || n.startsWith(x + '_') || n.startsWith(x + '('))),
    'RUNTIME_EXCLUDED_DEV_PACKAGE_PRESENT');
  for (const n of ['vite','vinext','wrangler','miniflare','eslint','@cloudflare/vite-plugin']) {
    need(!fs.existsSync(path.join(ROOT, 'node_modules', n)), 'RUNTIME_EXCLUDED_DEV_ROOT_PRESENT');
  }
  for (const [n,v] of [['next','16.5.2'],['drizzle-kit','0.31.10'],['typescript','5.9.3'],
    ['bullmq','5.81.5'],['pg','8.23.0'],['react','19.2.9'],['ioredis','5.11.1']]) {
    version(path.join(ROOT, 'node_modules', n, 'package.json'), n, v);
  }

  function edge(parent, parentVersion, dependency, expected, required = true) {
    const prefix = parent.replace('/', '+') + '@' + parentVersion;
    const matches = entries.filter(n => n === prefix || n.startsWith(prefix + '_') || n.startsWith(prefix + '('));
    need(!required || matches.length > 0, 'RUNTIME_PARENT_PRESENT');
    for (const entry of matches) {
      version(path.join(STORE, entry, 'node_modules', dependency, 'package.json'), dependency, expected);
    }
    return matches;
  }
  edge('recharts', '3.8.0', 'es-toolkit', '1.53.1');
  edge('@babel/core', '7.29.6', 'semver', '6.3.2', false);
  edge('@babel/helper-compilation-targets', '7.28.6', 'semver', '6.3.2', false);
  // BullMQ's exact semver/cron-parser pins deliberately remain unchanged.
  edge('bullmq', '5.81.5', 'cron-parser', '4.9.0');
  edge('bullmq', '5.81.5', 'semver', '7.8.5');
  const nextStores = edge('next', '16.5.2', 'sharp', '0.35.6');
  for (const entry of nextStores) {
    const req = createRequire(real(path.join(STORE, entry, 'node_modules/next/package.json')));
    const sharp = req('sharp');
    const rsvg = sharp.versions && sharp.versions.rsvg;
    need(sharp.versions && sharp.versions.sharp === '0.35.6' && typeof rsvg === 'string'
      && /^\d+\.\d+\.\d+$/.test(rsvg), 'RUNTIME_SHARP_NATIVE_IDENTITY');
    const v = rsvg.split('.').map(Number);
    need(v[0] > 2 || (v[0] === 2 && (v[1] > 63 || (v[1] === 63 && v[2] >= 2))), 'RUNTIME_SHARP_LIBRSVG_FLOOR');
  }

  const nextRoot = path.join(ROOT, '.next');
  const configSource = real(path.join(ROOT, 'next.config.ts'));
  need(fs.statSync(configSource).isFile()
    && /images:\s*\{\s*unoptimized:\s*true\s*\}/.test(fs.readFileSync(configSource,'utf8')),
    'RUNTIME_IMAGE_OPTIMIZER_CONFIG_MISSING');
  const requiredServerFiles = json(path.join(nextRoot, 'required-server-files.json'));
  need(requiredServerFiles.config?.images?.unoptimized === true, 'RUNTIME_COMPILED_OPTIMIZER_CONFIG_MISSING');

  const traces = [];
  let walked = 0;
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      need(++walked <= 20000, 'RUNTIME_TRACE_WALK_BOUND');
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && entry.name.endsWith('.nft.json')) traces.push(p);
    }
  }
  walk(nextRoot);
  need(traces.length > 0 && traces.length <= 1000, 'RUNTIME_TRACE_COUNT');
  const targets = new Set();
  const packageLinks = new Set();
  for (const t of traces) {
    const j = json(t);
    need(j.version === 1 && Array.isArray(j.files) && j.files.length <= 20000, 'RUNTIME_TRACE_FORMAT');
    for (const rel of j.files) {
      need(typeof rel === 'string' && rel.length > 0 && rel.length <= 4096
        && !rel.includes('\0') && !rel.includes('\\') && !path.isAbsolute(rel), 'RUNTIME_TRACE_PATH_SHAPE');
      const file = path.resolve(path.dirname(t), rel);
      const rp = real(file);
      const stat = fs.statSync(rp);
      if (stat.isDirectory()) {
        // Next NFT explicitly traces package aliases (directories reached by
        // symlink). Verify the target is exactly an installed package root,
        // never accept arbitrary directories or a link outside /app.
        need(fs.lstatSync(file).isSymbolicLink() && inside(rp, STORE)
          && fs.statSync(real(path.join(rp, 'package.json'))).isFile(), 'RUNTIME_TRACE_PACKAGE_LINK');
        packageLinks.add(file);
      } else need(stat.isFile(), 'RUNTIME_TRACE_TARGET_TYPE');
      targets.add(file);
      need(targets.size <= 30000, 'RUNTIME_TRACE_TARGET_BOUND');
    }
  }
  need(targets.size > 0, 'RUNTIME_TRACE_EMPTY');
  const aliases = fs.readdirSync(path.join(nextRoot, 'node_modules')).filter(n => /^pg-[a-zA-Z0-9]+$/.test(n));
  need(aliases.length === 1, 'RUNTIME_PG_ALIAS_COUNT');
  const alias = path.join(nextRoot, 'node_modules', aliases[0]);
  need(fs.lstatSync(alias).isSymbolicLink() && real(alias) === path.join(STORE, 'pg@8.23.0/node_modules/pg'),
    'RUNTIME_PG_ALIAS_BINDING');
  version(path.join(alias, 'package.json'), 'pg', '8.23.0');

  // The upstream vendored component is still present. Verify identity, never
  // infer absence of a vulnerability from excluding the standalone package.
  const vendor = path.join(ROOT, 'node_modules/next/dist/compiled/image-size/index.js');
  const vendorHash = sha(vendor);
  need(vendorHash === '1d4f421eb59637a19ffe1acda0b34c670b9ceece24777b09433f48110795052d',
    'RUNTIME_VENDOR_IMAGE_SIZE_IDENTITY_UNKNOWN');
  process.stdout.write(JSON.stringify({
    status: 'RUNTIME_FILES_AND_NATIVE_DEPS_VERIFIED_NOT_ADVISORY_CLEAR',
    storeDirectories: entries.length, traceFiles: traces.length, traceTargets: targets.size, tracePackageLinks: packageLinks.size,
    exactPgAlias: true, exactNativeSharp: true, mergedGlobalPackageManagersAbsent: true, vendorImageSizePresent: true, vendorImageSizeSha256: vendorHash
  }) + '\n');
}
try { main(); }
catch (error) {
  // Native module and filesystem exceptions can contain paths. Only our finite
  // categorical errors leave this offline verification.
  const reason = error instanceof Error && /^RUNTIME_[A-Z0-9_]{1,80}$/.test(error.message)
    ? error.message : 'RUNTIME_VERIFICATION_UNEXPECTED';
  process.stderr.write(reason + '\n');
  process.exitCode = 1;
}

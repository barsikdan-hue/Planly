import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const checker=fileURLToPath(new URL('../scripts/verify-analytics-build.mjs',import.meta.url));
const analyticsCss='.analytics-controls{display:flex}.analytics-controls button{padding:9px 14px}.analytics-results td,.analytics-results th{padding:14px 10px}';
const phase9Css='.scheduling-plan{display:grid;gap:18px}.scheduling-settings,.scheduling-discovery{display:flex;flex-wrap:wrap;gap:16px}.scheduling-review{display:grid;gap:12px}.scheduling-full-text{white-space:pre-wrap;overflow-wrap:anywhere}.scheduling-media img,.scheduling-media video{width:100%;object-fit:contain}.scheduling-selection button{white-space:normal;overflow-wrap:anywhere}@media(max-width:600px){.scheduling-plan .page-heading{flex-direction:column}.scheduling-settings>label{width:100%}}';
const validCss=analyticsCss+phase9Css;
async function fixture(t,css,href='/_next/static/chunks/entry.css',nestedRoot){
  const root=nestedRoot??await mkdtemp(path.join(tmpdir(),'planly-analytics-build-'));
  if(!nestedRoot)t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'.next/server/app'),{recursive:true});
  await mkdir(path.join(root,'.next/static/chunks'),{recursive:true});
  await mkdir(path.join(root,'app'),{recursive:true});
  await writeFile(path.join(root,'app/globals.css'),validCss);
  await writeFile(path.join(root,'.next/server/app/index.html'),`<html><head><link rel="stylesheet" href="${href}"></head><body></body></html>`);
  await writeFile(path.join(root,'.next/static/chunks/entry.css'),css);
  return root;
}
const run=root=>spawnSync(process.execPath,[checker],{cwd:root,encoding:'utf8',timeout:10000});

test('release build rejects missing analytics styles even when source CSS contains them',async t=>{
  const root=await fixture(t,'.library-heading{display:flex}');const result=run(root);
  assert.equal(result.status,1);const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.code,'ANALYTICS_CSS_MISSING');
  assert.equal(diagnostic.checks.controlsLayout,false);
  assert.ok(!result.stdout.includes(root));
});
test('release build accepts connected controls and table styles from the emitted route stylesheet',async t=>{
  const root=await fixture(t,validCss);const result=run(root);
  assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_OK');
});
test('an orphan CSS file or commented selectors cannot hide missing route styles',async t=>{
  const root=await fixture(t,'/* '+validCss+' */');
  await writeFile(path.join(root,'.next/static/chunks/orphan.css'),validCss);
  const result=run(root);assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_MISSING');
});
test('stylesheet links inside HTML comments do not connect orphan CSS to the route',async t=>{
  const root=await fixture(t,validCss);
  await writeFile(path.join(root,'.next/server/app/index.html'),'<html><head><!--\n<link rel="stylesheet" href="/_next/static/chunks/entry.css">\n--><!--<link rel="stylesheet" href="/_next/static/chunks/entry.css">--></head><body></body></html>');
  const result=run(root);assert.equal(result.status,1);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.code,'ANALYTICS_CSS_ASSET_INVALID');
  assert.equal(diagnostic.stylesheetCount,0);
  assert.equal(Object.values(diagnostic.checks).every(value=>value===false),true);
  assert.equal(Object.keys(diagnostic.checks).length,13);
});
test('a stylesheet outside emitted static assets is rejected without fetching it',async t=>{
  const root=await fixture(t,validCss,'https://evil.test/secret.css');
  const result=run(root);assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
});

test('dynamic owner route styles are verified through the emitted root route manifest',async t=>{
  const root=await fixture(t,validCss);
  await rm(path.join(root,'.next/server/app/index.html'));
  const manifest={entryCSSFiles:{'[project]/app/layout':[{path:'static/chunks/entry.css',inlined:false}]}};
  await writeFile(path.join(root,'.next/server/app/page_client-reference-manifest.js'),`globalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};\nglobalThis.__RSC_MANIFEST["/page"] = ${JSON.stringify(manifest)};\n`);
  const result=run(root);assert.equal(result.status,0,result.stdout);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_OK');
});

test('release build rejects emitted analytics-only CSS although source contains Phase 9',async t=>{
  const root=await fixture(t,analyticsCss);
  await writeFile(path.join(root,'app/globals.css'),validCss);
  const result=run(root);
  assert.equal(result.status,1,'stale analytics-only output must fail release verification');
  assert.equal(JSON.parse(result.stdout).checks.schedulingLayout,false);
});

for(const [before,after,key] of [
  ['display:grid;gap:18px','display:block;gap:18px','schedulingLayout'],
  ['display:flex;flex-wrap:wrap','display:flex;flex-wrap:nowrap','schedulingSettings'],
  ['white-space:pre-wrap','white-space:nowrap','schedulingText'],
  ['object-fit:contain','object-fit:cover','schedulingImage'],
  ['white-space:normal','white-space:nowrap','schedulingButtons'],
  ['max-width:600px','min-width:600px','schedulingMobileHeading'],
  ['flex-direction:column','flex-direction:row','schedulingMobileHeading'],
])test(`release rejects incorrect emitted Phase 9 declaration: ${key} / ${after}`,async t=>{
  const root=await fixture(t,analyticsCss+phase9Css.replace(before,after));
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).checks[key],false);
});
test('commented Phase 9 CSS and a disconnected current CSS asset cannot rescue the served route',async t=>{
  const root=await fixture(t,analyticsCss+'/*'+phase9Css+'*/');
  await writeFile(path.join(root,'.next/static/chunks/orphan.css'),validCss);
  const result=run(root);assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).checks.schedulingLayout,false);
});
test('build diagnostics identify emitted public assets by SHA256 without local paths',async t=>{
  const root=await fixture(t,validCss);const result=run(root);
  assert.equal(result.status,0,result.stdout);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.assets[0].path,'/_next/static/chunks/entry.css');
  assert.equal(diagnostic.assets[0].bytes,Buffer.byteLength(validCss));
  assert.match(diagnostic.assets[0].sha256,/^[a-f0-9]{64}$/);
  assert.ok(!result.stdout.includes(root));
});

test('absolute native workspace root styles are verified through the emitted root route manifest',async t=>{
  const root=await fixture(t,validCss);
  await rm(path.join(root,'.next/server/app/index.html'));
  const manifest={entryCSSFiles:{[path.join(root,'app','layout')]:[{path:'static/chunks/entry.css',inlined:false}]}};
  await writeFile(path.join(root,'.next/server/app/page_client-reference-manifest.js'),`globalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};\nglobalThis.__RSC_MANIFEST["/page"] = ${JSON.stringify(manifest)};\n`);
  const result=run(root);assert.equal(result.status,0,result.stdout);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_OK');
});

// Synthetic grammar from the official v16.5.2 Turbopack serializer, not a
// claimed build artifact: shared prefixes, strings, CSS lists, run lists,
// module factories, manifest m and exact root route assignment.
function compactManifest(){
  return [
    '(() => {',
    'const p0 = "static/chunks/";',
    'const s = [p0+"entry.css",p0+"other.css",p0+"a.js",p0+"b.js",p0+"c.js",p0+"d.js",p0+"e.js",p0+"f.js",p0+"g.js",p0+"h.js",p0+"i.js"];',
    'const r = (...a) => { const parts = []; for (let i = 0; i < a.length; i += 2) parts.push(s.slice(a[i], a[i] + a[i + 1])); return parts.length === 1 ? parts[0] : [].concat(...parts); };',
    'const l = [[{"path":s[0],"inlined":false}],r(2,9),[[s[2],r(3,8),[100,200,300,400,500,600,700,800]]]];',
    'const e = (id, chunks, async = false) => ({ id, name: "*", chunks, async }), n = (id, chunks, async) => ({ "*": e(id, chunks, async) });',
    'const m = {"moduleLoading":{"prefix":""},"clientModules":{"[project]/components/planner/app.tsx":e(1,l[1],!0),"merged":e(2,l[2])},"ssrModuleMapping":{"1":n(3,[])},"edgeSSRModuleMapping":{},"rscModuleMapping":{},"edgeRscModuleMapping":{},"entryCSSFiles":{"[project]/app/layout":l[0],"[project]/app/page":l[0],"[project]/node_modules/next/global-error":[{"path":s[1],"inlined":false}]},"entryJSFiles":{"[project]/app/layout":r(2,9)}};',
    '(globalThis.__RSC_MANIFEST ??= {})["/page"] = m;',
    '})();'
  ].join('\n');
}
async function compactFixture(t,css=validCss,manifest=compactManifest()){
  const root=await fixture(t,css);
  await rm(path.join(root,'.next/server/app/index.html'));
  await writeFile(path.join(root,'.next/server/app/page_client-reference-manifest.js'),manifest);
  return root;
}

test('official v16.5.2 compact Turbopack dynamic root manifest connects the same emitted CSS checks',async t=>{
  const root=await compactFixture(t);
  const result=run(root);assert.equal(result.status,0,result.stdout);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.code,'ANALYTICS_CSS_OK');
  assert.equal(diagnostic.stylesheetCount,1);
  assert.deepEqual(diagnostic.assets.map(x=>x.path),['/_next/static/chunks/entry.css']);
  assert.equal(Object.keys(diagnostic.checks).length,13);
  assert.ok(Object.values(diagnostic.checks).every(Boolean));
});

test('compact unshared CSS resource lists remain accepted',async t=>{
  const m=compactManifest()
    .replace('[project]/app/layout":l[0]','[project]/app/layout":[{"path":s[0],"inlined":false}]')
    .replace('[project]/app/page":l[0]','[project]/app/page":[{"path":s[0],"inlined":false}]');
  const root=await compactFixture(t,validCss,m);
  const result=run(root);assert.equal(result.status,0,result.stdout);
});

test('compact manifest still fails emitted stale CSS and never rescues with an orphan file',async t=>{
  const root=await compactFixture(t,analyticsCss);
  await writeFile(path.join(root,'.next/static/chunks/other.css'),validCss);
  await writeFile(path.join(root,'.next/static/chunks/orphan.css'),validCss);
  const result=run(root);assert.equal(result.status,1);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.code,'ANALYTICS_CSS_MISSING');
  assert.equal(diagnostic.stylesheetCount,1);
  assert.equal(diagnostic.checks.schedulingLayout,false);
  assert.equal(diagnostic.assets[0].path,'/_next/static/chunks/entry.css');
});

for(const [label,mutate] of [
  ['arbitrary statement',m=>m.replace('const m =','globalThis.sideEffect = true;\nconst m =')],
  ['unknown declaration',m=>m.replace('const m =','const unknown = "entry.css";\nconst m =')],
  ['factory modified',m=>m.replace('name: "*"','name: "other"')],
  ['dynamic expression',m=>m.replace('"entry.css"','String("entry.css")')],
  ['out-of-range string index',m=>m.replace('"path":s[0]','"path":s[9999]')],
  ['out-of-range list index',m=>m.replace('[project]/app/layout":l[0]','[project]/app/layout":l[99]')],
  ['inline content instead of external CSS',m=>m.replace('"inlined":false','"inlined":true,"content":s[0]')],
  ['wrong route target',m=>m.replace('["/page"] = m','["/other/page"] = m')],
  ['no active root stylesheet',m=>m.replaceAll('[project]/app/layout','[project]/unrelated/app/layout').replaceAll('[project]/app/page','[project]/unrelated/app/page')],
  ['duplicate active root property',m=>m.replace('[project]/app/layout":l[0]','[project]/app/layout":[], "[project]/app/layout":l[0]')],
  ['injected legacy suffix',m=>m+'\nglobalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};globalThis.__RSC_MANIFEST["/page"] = {"entryCSSFiles":{"[project]/app/layout":[{"path":"static/chunks/entry.css","inlined":false}]}};'],
])test('compact manifest rejects '+label,async t=>{
  const root=await compactFixture(t,validCss,mutate(compactManifest()));
  const result=run(root);assert.equal(result.status,1,result.stdout);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.code,'ANALYTICS_CSS_ASSET_INVALID');
  assert.equal(diagnostic.stylesheetCount,0);
  assert.equal(diagnostic.reason,'COMPACT_ROOT_MANIFEST_UNSUPPORTED');
  assert.ok(!result.stdout.includes(root));
  assert.ok(Object.values(diagnostic.checks).every(value=>value===false));
});

test('compact root path must still identify a real local static CSS asset',async t=>{
  const root=await compactFixture(t,validCss,compactManifest().replace('p0+"entry.css"','"../app/globals.css"'));
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
});

test('compact missing served file cannot be covered by an unrelated valid CSS asset',async t=>{
  const root=await compactFixture(t,validCss,compactManifest().replace('p0+"entry.css"','p0+"missing.css"'));
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
  assert.ok(Object.values(JSON.parse(result.stdout).checks).every(value=>value===false));
});

test('compact minimal manifest with no prefixes, run factory or shared list table works',async t=>{
  const m=[
    '(() => {',
    'const s = ["static/chunks/entry.css"];',
    'const e = (id, chunks, async = false) => ({ id, name: "*", chunks, async }), n = (id, chunks, async) => ({ "*": e(id, chunks, async) });',
    'const m = {"moduleLoading":{"prefix":""},"clientModules":{},"ssrModuleMapping":{},"edgeSSRModuleMapping":{},"rscModuleMapping":{},"edgeRscModuleMapping":{},"entryCSSFiles":{"[project]/app/layout":[{"path":s[0],"inlined":false}]},"entryJSFiles":{}};',
    '(globalThis.__RSC_MANIFEST ??= {})["/page"] = m;',
    '})();'
  ].join('\n');
  const root=await compactFixture(t,validCss,m);
  const result=run(root);assert.equal(result.status,0,result.stdout);
  assert.equal(JSON.parse(result.stdout).stylesheetCount,1);
});

async function legacyFixture(t,css,entries,webpack=false){
  const root=await fixture(t,css);
  await rm(path.join(root,'.next/server/app/index.html'));
  const manifest={entryCSSFiles:typeof entries==='function'?entries(root):entries};
  const initializer=webpack?'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});':'globalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};\n';
  await writeFile(path.join(root,'.next/server/app/page_client-reference-manifest.js'),initializer+'globalThis.__RSC_MANIFEST["/page"] = '+JSON.stringify(manifest)+';\n');
  return root;
}
const externalResource={path:'static/chunks/entry.css',inlined:false};

test('legacy unrelated app suffix cannot serve as root route CSS evidence',async t=>{
  const root=await legacyFixture(t,validCss,{'[project]/archive/app/layout':[externalResource]});
  const result=run(root);assert.equal(result.status,1,result.stdout);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.code,'ANALYTICS_CSS_ASSET_INVALID');assert.equal(diagnostic.stylesheetCount,0);
});
test('legacy valid unrelated CSS cannot rescue the actual stale root asset',async t=>{
  const root=await legacyFixture(t,analyticsCss,{
    '[project]/app/layout':[externalResource],
    '[project]/archive/app/layout':[{path:'static/chunks/unrelated.css',inlined:false}]
  });
  await writeFile(path.join(root,'.next/static/chunks/unrelated.css'),validCss);
  const result=run(root);assert.equal(result.status,1,result.stdout);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.code,'ANALYTICS_CSS_MISSING');assert.equal(diagnostic.stylesheetCount,1);
  assert.deepEqual(diagnostic.assets.map(x=>x.path),['/_next/static/chunks/entry.css']);
});
test('legacy inline stylesheet cannot use misleading passing external bytes',async t=>{
  const root=await legacyFixture(t,validCss,{'[project]/app/layout':[{path:'static/chunks/entry.css',inlined:true,content:analyticsCss}]});
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
});
test('legacy actual absolute Webpack root still resolves external stylesheet',async t=>{
  const root=await legacyFixture(t,validCss,r=>({[path.join(r,'app','layout')]:[externalResource],[path.join(r,'app','page')]:[externalResource]}),true);
  const result=run(root);assert.equal(result.status,0,result.stdout);
  assert.equal(JSON.parse(result.stdout).stylesheetCount,1);
});
test('legacy unrelated absolute workspace cannot pretend to serve this route',async t=>{
  const root=await legacyFixture(t,validCss,{'C:\\project\\app\\layout':[externalResource]});
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
});

test('legacy resource without explicit external non-inlined marker is rejected',async t=>{
  const root=await legacyFixture(t,validCss,{'[project]/app/layout':[{path:'static/chunks/entry.css'}]});
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
});
test('legacy extension-bearing key is not the compiler runtime root key',async t=>{
  const root=await legacyFixture(t,validCss,{'[project]/app/layout.tsx':[externalResource]});
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
});
test('legacy duplicate aliases for one logical root entry cannot certify assets',async t=>{
  const root=await legacyFixture(t,validCss,r=>({'[project]/app/layout':[externalResource],[path.join(r,'app','layout')]:[externalResource]}));
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
});
test('compact extension-bearing keys are not the compiler runtime root keys',async t=>{
  const root=await compactFixture(t,validCss,compactManifest().replaceAll('[project]/app/layout','[project]/app/layout.tsx').replaceAll('[project]/app/page','[project]/app/page.tsx'));
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
});
test('compact duplicate aliases for one logical root entry cannot certify assets',async t=>{
  const root=await compactFixture(t);
  const m=compactManifest().replace('"[project]/app/layout":l[0],','"[project]/app/layout":l[0],'+JSON.stringify(path.join(root,'app','layout'))+':l[0],');
  await writeFile(path.join(root,'.next/server/app/page_client-reference-manifest.js'),m);
  const result=run(root);assert.equal(result.status,1,result.stdout);
  assert.equal(JSON.parse(result.stdout).stylesheetCount,0);
});

// The actual isolated diagnostic shares dependencies via the repository
// compiler root, but builds the app in its nested scratch project. These are
// synthetic manifests from the pinned legacy/compact grammar, not build output.
async function nestedDiagnosticFixture(t,format,css,entries){
  const compilerRoot=await mkdtemp(path.join(tmpdir(),'planly-css-compiler-root-'));
  t.after(()=>rm(compilerRoot,{recursive:true,force:true}));
  const root=path.join(compilerRoot,'.superpowers','css-cache-fixture','project');
  await fixture(t,css,undefined,root);
  await rm(path.join(root,'.next/server/app/index.html'));
  const prefix='[project]/'+path.relative(compilerRoot,root).replaceAll('\\','/');
  const entryCSSFiles=entries?entries(prefix,root):{[prefix+'/app/layout']:[externalResource],[prefix+'/app/page']:[externalResource]};
  const manifest=format==='legacy'
    ? 'globalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};\nglobalThis.__RSC_MANIFEST["/page"] = '+JSON.stringify({entryCSSFiles})+';\n'
    : compactManifest().replace(/"entryCSSFiles":\{.*?\},"entryJSFiles":/,'\"entryCSSFiles\":'+JSON.stringify(entryCSSFiles)+',\"entryJSFiles\":');
  await writeFile(path.join(root,'.next/server/app/page_client-reference-manifest.js'),manifest);
  return {root,compilerRoot,prefix};
}
const runDiagnostic=(root,compilerRoot,marker='isolated-ci')=>spawnSync(process.execPath,[checker,'--diagnostic-compiler-root',compilerRoot],{
  cwd:root,encoding:'utf8',timeout:10000,env:{...process.env,PLANLY_CSS_CACHE_DIAGNOSTIC:marker}
});
for(const format of ['legacy','compact']){
  test(format+' nested compiler root admits exact baseline and current assets only with explicit diagnostic scope',async t=>{
    const {root,compilerRoot}=await nestedDiagnosticFixture(t,format,analyticsCss);
    const ordinary=run(root);assert.equal(ordinary.status,1,ordinary.stdout);
    assert.equal(JSON.parse(ordinary.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
    await writeFile(path.join(root,'app/globals.css'),analyticsCss);
    const baseline=runDiagnostic(root,compilerRoot);assert.equal(baseline.status,1,baseline.stdout);
    const old=JSON.parse(baseline.stdout);
    assert.equal(old.code,'ANALYTICS_CSS_MISSING');
    assert.equal(old.stylesheetCount,1);assert.equal(old.checks.controlsLayout,true);assert.equal(old.checks.schedulingLayout,false);
    await writeFile(path.join(root,'app/globals.css'),validCss);
    const stale=runDiagnostic(root,compilerRoot);
    assert.equal(stale.status,1,stale.stdout);
    assert.equal(JSON.parse(stale.stdout).checks.schedulingLayout,false);
    await writeFile(path.join(root,'.next/static/chunks/entry.css'),validCss);
    const restored=runDiagnostic(root,compilerRoot),fresh=runDiagnostic(root,compilerRoot);
    assert.equal(restored.status,0,restored.stdout);assert.equal(fresh.status,0,fresh.stdout);
    const current=JSON.parse(restored.stdout),control=JSON.parse(fresh.stdout);
    assert.equal(current.code,'ANALYTICS_CSS_OK');
    assert.equal(Object.keys(current.checks).length,13);
    assert.ok(Object.values(current.checks).every(Boolean));
    assert.deepEqual(current.assets,control.assets);
    assert.ok(!restored.stdout.includes(compilerRoot));
  });
  test(format+' diagnostic rejects current CSS on an unrelated nested suffix rescuing the exact stale root',async t=>{
    const {root,compilerRoot}=await nestedDiagnosticFixture(t,format,analyticsCss,prefix=>({
      [prefix+'/app/layout']:[externalResource],
      '[project]/.superpowers/css-cache-unrelated/project/app/layout':[{path:'static/chunks/other.css',inlined:false}],
    }));
    await writeFile(path.join(root,'.next/static/chunks/other.css'),validCss);
    const result=runDiagnostic(root,compilerRoot),diagnostic=JSON.parse(result.stdout);
    assert.equal(result.status,1,result.stdout);
    assert.equal(diagnostic.code,'ANALYTICS_CSS_MISSING');
    assert.deepEqual(diagnostic.assets.map(asset=>asset.path),['/_next/static/chunks/entry.css']);
    assert.equal(diagnostic.checks.schedulingLayout,false);
  });
  test(format+' diagnostic does not admit a compiler-root app key instead of its actual nested app',async t=>{
    const {root,compilerRoot}=await nestedDiagnosticFixture(t,format,validCss,()=>({'[project]/app/layout':[externalResource]}));
    const result=runDiagnostic(root,compilerRoot);
    assert.equal(result.status,1,result.stdout);assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
  });
  test(format+' diagnostic rejects duplicate exact nested and absolute logical root aliases',async t=>{
    const {root,compilerRoot}=await nestedDiagnosticFixture(t,format,validCss,(prefix,projectRoot)=>({
      [prefix+'/app/layout']:[externalResource],
      [path.join(projectRoot,'app','layout')]:[externalResource],
    }));
    const result=runDiagnostic(root,compilerRoot);
    assert.equal(result.status,1,result.stdout);assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
  });
  test(format+' diagnostic rejects inlined exact nested root and unsafe asset path',async t=>{
    for(const resource of [{path:'static/chunks/entry.css',inlined:true,content:analyticsCss},{path:'../private.css',inlined:false}]){
      const {root,compilerRoot}=await nestedDiagnosticFixture(t,format,validCss,prefix=>({[prefix+'/app/layout']:[resource]}));
      const result=runDiagnostic(root,compilerRoot);
      assert.equal(result.status,1,result.stdout);
      assert.equal(JSON.parse(result.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
    }
  });
}
test('diagnostic compiler root requires explicit isolated invocation and canonical scratch containment, never an ambient override',async t=>{
  const {root,compilerRoot}=await nestedDiagnosticFixture(t,'legacy',validCss,()=>({'[project]/app/layout':[externalResource]}));
  for(const result of [
    runDiagnostic(root,compilerRoot,'not-isolated'),
    runDiagnostic(root,path.dirname(compilerRoot)),
    runDiagnostic(root,path.join(compilerRoot,'.superpowers')),
    spawnSync(process.execPath,[checker,'--diagnostic-compiler-root','.'],{cwd:root,encoding:'utf8',timeout:10000,env:{...process.env,PLANLY_CSS_CACHE_DIAGNOSTIC:'isolated-ci'}}),
  ]){
    assert.equal(result.status,1,result.stdout);
    assert.equal(JSON.parse(result.stdout).reason,'DIAGNOSTIC_COMPILER_ROOT_INVALID');
    assert.ok(!result.stdout.includes(compilerRoot));
  }
  const actualNested=await nestedDiagnosticFixture(t,'compact',validCss);
  const markerOnly=spawnSync(process.execPath,[checker],{cwd:actualNested.root,encoding:'utf8',timeout:10000,env:{...process.env,PLANLY_CSS_CACHE_DIAGNOSTIC:'isolated-ci'}});
  assert.equal(markerOnly.status,1,markerOnly.stdout);
  assert.equal(JSON.parse(markerOnly.stdout).code,'ANALYTICS_CSS_ASSET_INVALID');
});

test('diagnostic canonical containment rejects a scratch project link escaping its compiler root',async t=>{
  const outside=await fixture(t,validCss);
  const compilerRoot=await mkdtemp(path.join(tmpdir(),'planly-css-compiler-escape-'));
  t.after(()=>rm(compilerRoot,{recursive:true,force:true}));
  const scratch=path.join(compilerRoot,'.superpowers','css-cache-escape');
  await mkdir(scratch,{recursive:true});
  const linkedProject=path.join(scratch,'project');
  await symlink(outside,linkedProject,process.platform==='win32'?'junction':'dir');
  const result=runDiagnostic(linkedProject,compilerRoot);
  assert.equal(result.status,1,result.stdout);
  const diagnostic=JSON.parse(result.stdout);
  assert.equal(diagnostic.reason,'DIAGNOSTIC_COMPILER_ROOT_INVALID');
  assert.equal(diagnostic.stylesheetCount,0);
  assert.ok(!result.stdout.includes(compilerRoot)&&!result.stdout.includes(outside));
});

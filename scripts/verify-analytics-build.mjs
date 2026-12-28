import {readFile,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import path from 'node:path';
import {collectReleaseCssChecks} from './release-css-contract.mjs';
import {admittedRootCssUrls,decodeCompactRootCss} from './decode-compact-root-css.mjs';

const require=createRequire(import.meta.url);
const postcss=createRequire(require.resolve('@tailwindcss/postcss'))('postcss');
let checks=collectReleaseCssChecks([]);
const assets=[];const cssRoots=[];
let sourceCssSha256=null;let stylesheetCount=0;
class BuildCheckError extends Error{constructor(code,reason){super(code);this.code=code;this.reason=reason;}}
async function diagnosticRootAlias(root,args){
  if(!args.length)return '[project]';
  const invalid=()=>new BuildCheckError('ANALYTICS_CSS_ASSET_INVALID','DIAGNOSTIC_COMPILER_ROOT_INVALID');
  if(args.length!==2||args[0]!=='--diagnostic-compiler-root'||process.env.PLANLY_CSS_CACHE_DIAGNOSTIC!=='isolated-ci'||!path.isAbsolute(args[1]))throw invalid();
  try{
    // Turbopack v16.5.2 names the filesystem "project" at turbopack.root,
    // then joins the app project path relative to it. Only our canonical
    // isolated scratch layout may select a nested exact alias.
    const relative=path.relative(await realpath(args[1]),await realpath(root)).replaceAll('\\','/');
    if(!/^\.superpowers\/css-cache-[a-zA-Z0-9_-]+\/project$/.test(relative))throw invalid();
    return '[project]/'+relative;
  }catch{throw invalid();}
}
try{
  const root=process.cwd();
  const rootAlias=await diagnosticRootAlias(root,process.argv.slice(2));
  const source=await readFile(path.join(root,'app/globals.css'));
  sourceCssSha256=createHash('sha256').update(source).digest('hex');
  let urls;
  try{
    const html=(await readFile(path.join(root,'.next/server/app/index.html'),'utf8')).replace(/<!--[\s\S]*?-->/g,'');
    urls=[...new Set([...html.matchAll(/<link\b[^>]*>/g)].filter(m=>/\brel="stylesheet"/.test(m[0])).map(m=>/\bhref="([^"]+)"/.exec(m[0])?.[1]))];
  }catch(error){
    if(error.code!=='ENOENT')throw error;
    const text=await readFile(path.join(root,'.next/server/app/page_client-reference-manifest.js'),'utf8');
    // Legacy Next JSON assignment: accept only the known initializer (optionally
    // parenthesized) and assignment, never an arbitrary script prefix.
    const match=/^\s*globalThis\.__RSC_MANIFEST\s*=\s*(?:\(globalThis\.__RSC_MANIFEST\s*\|\|\s*{}\)|globalThis\.__RSC_MANIFEST\s*\|\|\s*{})\s*;\s*globalThis\.__RSC_MANIFEST\["\/page"\]\s*=\s*({[\s\S]*})\s*;\s*$/.exec(text);
    if(match){
      try{urls=admittedRootCssUrls(JSON.parse(match[1]).entryCSSFiles,root,rootAlias);}
      catch{throw new BuildCheckError('ANALYTICS_CSS_ASSET_INVALID','LEGACY_ROOT_MANIFEST_UNSUPPORTED');}
    }else{
      try{urls=decodeCompactRootCss(text,root,rootAlias);}
      catch{throw new BuildCheckError('ANALYTICS_CSS_ASSET_INVALID','COMPACT_ROOT_MANIFEST_UNSUPPORTED');}
    }
  }
  if(!urls.length||urls.some(u=>!u||!/^\/_next\/static\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.css$/.test(u)))throw new BuildCheckError('ANALYTICS_CSS_ASSET_INVALID');
  const staticRoot=await realpath(path.join(root,'.next/static'));
  for(const url of urls){
    const asset=await realpath(path.join(root,'.next',url.slice('/_next/'.length)));
    if(!asset.startsWith(staticRoot+path.sep))throw new BuildCheckError('ANALYTICS_CSS_ASSET_INVALID');
    const css=await readFile(asset,'utf8');stylesheetCount++;
    assets.push({path:url,bytes:Buffer.byteLength(css),sha256:createHash('sha256').update(css).digest('hex')});
    cssRoots.push(postcss.parse(css));
  }
  checks=collectReleaseCssChecks(cssRoots);
  const ok=Object.values(checks).every(Boolean);
  console.log(JSON.stringify({code:ok?'ANALYTICS_CSS_OK':'ANALYTICS_CSS_MISSING',sourceCssSha256,stylesheetCount,assets,checks}));
  if(!ok)process.exitCode=1;
}catch(error){
  console.log(JSON.stringify({code:error instanceof BuildCheckError?error.code:'ANALYTICS_CSS_BUILD_INVALID',...(error instanceof BuildCheckError&&error.reason?{reason:error.reason}:{}),sourceCssSha256,stylesheetCount,assets,checks}));
  process.exitCode=1;
}

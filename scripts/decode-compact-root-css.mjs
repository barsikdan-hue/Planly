/*
 * Static decoder for Next.js v16.5.2 Turbopack compact client reference
 * manifests. The compiler source is pinned in the accompanying receipt.
 * It never evaluates the emitted JavaScript or invokes any emitted function.
 * Unsupported syntax fails closed; only root route CSS paths are returned.
 */
import ts from 'typescript';

const FACTORIES='const e = (id, chunks, async = false) => ({ id, name: "*", chunks, async }), n = (id, chunks, async) => ({ "*": e(id, chunks, async) });';
const RUNS='const r = (...a) => { const parts = []; for (let i = 0; i < a.length; i += 2) parts.push(s.slice(a[i], a[i] + a[i + 1])); return parts.length === 1 ? parts[0] : [].concat(...parts); };';
const ROOT_ASSIGN='(globalThis.__RSC_MANIFEST ??= {})["/page"] = m;';
const FIELDS=['moduleLoading','clientModules','ssrModuleMapping','edgeSSRModuleMapping','rscModuleMapping','edgeRscModuleMapping','entryCSSFiles','entryJSFiles'];
const PATH_LIST=Symbol('validated inert chunk-list run');
const MODULE=Symbol('validated inert manifest module');
const fail=()=>{throw new Error('Unsupported compact root CSS manifest');};
const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(x,k)=>Object.hasOwn(x,k);
export function decodeCompactRootCss(text,projectRoot,rootAlias){
  const source=ts.createSourceFile('page_client-reference-manifest.js',text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const unwrap=node=>{while(node&&ts.isParenthesizedExpression(node))node=node.expression;return node;};
  const only=source.statements[0];
  if(source.parseDiagnostics.length||source.statements.length!==1||!ts.isExpressionStatement(only))fail();
  const call=unwrap(only.expression);
  if(!ts.isCallExpression(call)||call.arguments.length||call.questionDotToken)fail();
  const fn=unwrap(call.expression);
  if(!ts.isArrowFunction(fn)||fn.parameters.length||fn.modifiers?.length||!ts.isBlock(fn.body))fail();
  const statements=fn.body.statements;
  if(statements.length<3||statements.at(-1).getText(source)!==ROOT_ASSIGN)fail();
  const env=new Map();let hasRuns=false,hasFactories=false,manifest;
  const number=node=>{
    if(!ts.isNumericLiteral(node)||!/^\d+$/.test(node.getText(source)))fail();
    const n=Number(node.text);if(!Number.isSafeInteger(n)||n<0)fail();return n;
  };
  function value(node,depth=0){
    if(depth>32||!node)fail();
    node=unwrap(node);
    const child=n=>value(n,depth+1);
    if(ts.isStringLiteral(node))return node.text;
    if(ts.isNumericLiteral(node))return number(node);
    if(node.kind===ts.SyntaxKind.TrueKeyword)return true;
    if(node.kind===ts.SyntaxKind.FalseKeyword)return false;
    if(node.kind===ts.SyntaxKind.NullKeyword)return null;
    if(ts.isPrefixUnaryExpression(node)&&node.operator===ts.SyntaxKind.ExclamationToken&&number(node.operand)===0)return true;
    if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.PlusToken&&ts.isIdentifier(node.left)&&/^p\d+$/.test(node.left.text)&&typeof env.get(node.left.text)==='string'&&ts.isStringLiteral(node.right))return env.get(node.left.text)+node.right.text;
    if(ts.isArrayLiteralExpression(node))return node.elements.map(child);
    if(ts.isObjectLiteralExpression(node)){
      const obj=Object.create(null);
      for(const field of node.properties){
        if(!ts.isPropertyAssignment(field)||!ts.isStringLiteral(field.name)||field.name.text==='__proto__'||own(obj,field.name.text))fail();
        obj[field.name.text]=child(field.initializer);
      }
      return obj;
    }
    if(ts.isElementAccessExpression(node)&&!node.questionDotToken&&ts.isIdentifier(node.expression)&&['s','l'].includes(node.expression.text)){
      const table=env.get(node.expression.text),i=number(node.argumentExpression);
      if(!Array.isArray(table)||i>=table.length)fail();return table[i];
    }
    if(ts.isCallExpression(node)&&!node.questionDotToken&&ts.isIdentifier(node.expression)){
      const name=node.expression.text;
      if(name==='r'&&hasRuns){
        const s=env.get('s'),args=node.arguments.map(number);
        if(!Array.isArray(s)||!args.length||args.length%2)fail();
        for(let i=0;i<args.length;i+=2)if(!args[i+1]||args[i]+args[i+1]>s.length)fail();
        // These are path lists, never CSS resource objects. Validation is
        // enough; do not allocate the run or execute the emitted factory.
        return PATH_LIST;
      }
      if(['e','n'].includes(name)&&hasFactories){
        if(node.arguments.length<2||node.arguments.length>3)fail();
        const [id,chunks,async=false]=node.arguments.map(child);
        if(!['number','string'].includes(typeof id)||!(Array.isArray(chunks)||chunks===PATH_LIST)||typeof async!=='boolean')fail();
        return MODULE;
      }
    }
    fail();
  }
  for(const statement of statements.slice(0,-1)){
    if(manifest)fail();
    const raw=statement.getText(source);
    if(raw===RUNS){if(hasRuns||hasFactories||!env.has('s')||env.has('l'))fail();hasRuns=true;continue;}
    if(raw===FACTORIES){if(hasFactories)fail();hasFactories=true;continue;}
    if(!ts.isVariableStatement(statement)||statement.modifiers?.length||!(statement.declarationList.flags&ts.NodeFlags.Const))fail();
    for(const declaration of statement.declarationList.declarations){
      if(!ts.isIdentifier(declaration.name)||!declaration.initializer||declaration.type)fail();
      const name=declaration.name.text;
      if(env.has(name))fail();
      if(/^p\d+$/.test(name)){
        if(hasFactories||env.has('s')||!ts.isStringLiteral(declaration.initializer))fail();
        env.set(name,declaration.initializer.text);
      }else if(name==='s'){
        if(hasFactories||!ts.isArrayLiteralExpression(declaration.initializer))fail();
        const s=value(declaration.initializer);if(s.some(x=>typeof x!=='string'))fail();env.set('s',s);
      }else if(name==='l'){
        if(hasFactories||!ts.isArrayLiteralExpression(declaration.initializer))fail();
        const l=value(declaration.initializer);if(l.some(x=>!(Array.isArray(x)||x===PATH_LIST)))fail();env.set('l',l);
      }else if(name==='m'){
        if(!hasFactories||statement.declarationList.declarations.length!==1||!ts.isObjectLiteralExpression(declaration.initializer))fail();
        manifest=value(declaration.initializer);
      }else fail();
    }
  }
  if(!isRecord(manifest)||Object.keys(manifest).length!==FIELDS.length||FIELDS.some(k=>!own(manifest,k))||!isRecord(manifest.entryCSSFiles))fail();
  return admittedRootCssUrls(manifest.entryCSSFiles,projectRoot,rootAlias);
}

// Both legacy and compact manifests must prove the same active external
// stylesheet. The verified compiler keys omit the source extension.
export function admittedRootCssUrls(entryCSSFiles,projectRoot,rootAlias="[project]"){
  if(!isRecord(entryCSSFiles))fail();
  const urls=[],seen=new Set();
  const root=projectRoot.replaceAll('\\','/').replace(/\/$/,'');
  // The verifier may pass the exact canonical nested compiler alias only for
  // its isolated cache experiment. Ordinary builds keep the original alias.
  if(rootAlias!=='[project]'&&!/^\[project\]\/\.superpowers\/css-cache-[a-zA-Z0-9_-]+\/project$/.test(rootAlias))fail();
  const rootEntries=new Map([
    [rootAlias+'/app/layout','layout'],[rootAlias+'/app/page','page'],
    [root+'/app/layout','layout'],[root+'/app/page','page'],
  ]);
  for(const [entry,resources] of Object.entries(entryCSSFiles)){
    const logicalEntry=rootEntries.get(entry.replaceAll('\\','/'));
    if(!logicalEntry)continue;
    // Do not merge two aliases for the same source: only one is served.
    if(seen.has(logicalEntry)||!Array.isArray(resources))fail();
    seen.add(logicalEntry);
    for(const res of resources){
      // Current app uses external CSS (no inlineCss config). Inline content
      // cannot be certified by a different file on disk.
      if(!isRecord(res)||Object.keys(res).length!==2||!own(res,'path')||!own(res,'inlined')||typeof res.path!=='string'||res.inlined!==false)fail();
      urls.push('/_next/'+res.path);
    }
  }
  if(!urls.length)fail();
  return [...new Set(urls)];
}

// Exact native test-only process. Reads only own namespace metadata; internal
// synthetic peer names only. No HTTP, real provider, host network, DB or Redis.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import dns from 'node:dns/promises';
const cap=65536;
function read(path){
  const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{const b=Buffer.alloc(cap+1);let n=0;while(n<b.length){const got=fs.readSync(fd,b,n,b.length-n,null);if(!got)break;n+=got;}assert.ok(n<=cap);return b.subarray(0,n).toString('utf8');}
  finally{fs.closeSync(fd);}
}
function v4(s){assert.match(s??'',/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/);const a=s.split('.').map(Number);assert.ok(a.every(x=>x<=255));return a.reduce((n,x)=>(n*256+x)>>>0,0);}
function privateIp(n){return (n>>>24)===10||(n>>>20)===0xac1||(n>>>16)===0xc0a8;}
function le(hex){assert.match(hex,/^[0-9A-Fa-f]{8}$/);return Buffer.from(hex,'hex').readUInt32LE(0);}
function status(path){
  const s=read(path);
  const field=k=>{const a=s.split('\n').filter(l=>l.startsWith(k+':'));assert.equal(a.length,1);return a[0].split(':')[1].trim().split(/\s+/);};
  assert.deepEqual(field('Uid'),['1000','1000','1000','1000']);
  assert.deepEqual(field('Gid'),['1000','1000','1000','1000']);
  assert.deepEqual(field('NoNewPrivs'),['1']);
  for(const k of ['CapInh','CapPrm','CapEff','CapBnd','CapAmb'])assert.match(field(k).join(''),/^0+$/);
}
let stage='INPUT';
try{
  const parts=[];let total=0;
  for await(const b of process.stdin){total+=b.length;assert.ok(total<=1024);parts.push(b);}
  const x=JSON.parse(Buffer.concat(parts).toString('utf8'));
  assert.deepEqual(Object.keys(x).sort(),['peers','self','subnet']);
  assert.deepEqual(Object.keys(x.peers).sort(),['postgres','redis','storage']);
  const [addr,prefix,...extra]=x.subnet.split('/');assert.equal(extra.length,0);assert.match(prefix,/^[0-9]{1,2}$/);
  const n=Number(prefix),mask=(0xffffffff<<(32-n))>>>0,network=v4(addr);
  assert.ok(n>=8&&n<=30&&privateIp(network)&&(network&mask)>>>0===network);
  const ifaces=os.networkInterfaces(),names=Object.keys(ifaces).filter(k=>k!=='lo');
  assert.equal(names.length,1);const iface=names[0],items=ifaces[iface];
  assert.ok(items&&items.length===1&&items[0].family==='IPv4');
  const self=v4(items[0].address);if(x.self!==null)assert.equal(v4(x.self),self);const peers=Object.values(x.peers).map(v4);
  assert.ok([self,...peers].every(ip=>privateIp(ip)&&((ip&mask)>>>0)===network&&ip!==network&&ip!==((network|(~mask))>>>0)));
  assert.equal(new Set([self,...peers]).size,4);
  stage='CAPS';
  assert.equal(process.getuid(),1000);assert.equal(process.getgid(),1000);
  status('/proc/self/status');status('/proc/1/status');
  assert.equal(process.env.LANG,'C.UTF-8');assert.equal(process.env.LC_ALL,'C.UTF-8');
  assert.ok(!Object.entries(process.env).some(([k,v])=>v&&/^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|LOCALDOMAIN|HOSTALIASES|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH)$/i.test(k)));
  stage='INTERFACES_ROUTES';
  assert.equal(v4(items[0].netmask),mask);
  const routes=read('/proc/net/route').trim().split('\n').slice(1).map(l=>l.trim().split(/\s+/));
  const nonlocal=routes.filter(r=>r[0]!=='lo');assert.equal(nonlocal.length,1);
  const r=nonlocal[0];assert.equal(r[0],iface);assert.equal(le(r[1]),network);assert.equal(le(r[2]),0);assert.equal(le(r[7]),mask);assert.equal(parseInt(r[3],16)&2,0);
  for(const line of read('/proc/net/ipv6_route').trim().split('\n').filter(Boolean))assert.equal(line.trim().split(/\s+/).at(-1),'lo');
  stage='DNS';
  const conf=read('/etc/resolv.conf').split('\n');
  const servers=conf.filter(l=>/^nameserver\s+/.test(l)).map(l=>l.trim().split(/\s+/)[1]);
  assert.deepEqual(servers,['127.0.0.11']);
  const search=conf.filter(l=>/^search\s+/.test(l));assert.ok(search.length===0||search.length===1&&search[0].trim()==='search .');
  assert.ok(!conf.some(l=>/^domain\s+/.test(l)||/^options\s+.*\bno-aaaa\b/.test(l)));
  // Moby's generated resolver provenance must not advertise a host resolver
  // or other external DNS server. Native daemon HostConfig.Dns is checked too.
  const ext=conf.filter(l=>/^# ExtServers:/.test(l));
  assert.ok(ext.length===1&&['# ExtServers: []','# ExtServers: [127.0.0.1]'].includes(ext[0].trim()));
  for(const alias of ['postgres','redis','storage']){
    const hits=await dns.lookup(alias,{family:4,all:true});
    assert.deepEqual(hits.map(a=>a.address),[x.peers[alias]]);
    assert.deepEqual(await dns.resolve4(alias),[x.peers[alias]]);
  }
  stage='MOUNTS';
  const mounts=read('/proc/self/mountinfo').trim().split('\n').map(l=>{const parts=l.split(' - ');assert.equal(parts.length,2);const f=parts[0].split(' '),g=parts[1].split(' ');return {point:f[4],opts:f[5].split(','),type:g[0]};});
  const root=mounts.filter(m=>m.point==='/');assert.equal(root.length,1);assert.ok(root[0].opts.includes('ro')&&!root[0].opts.includes('rw'));
  for(const p of ['/tmp','/app/.next/cache']){const a=mounts.filter(m=>m.point===p);assert.equal(a.length,1);assert.equal(a[0].type,'tmpfs');assert.ok(['rw','nosuid','nodev'].every(k=>a[0].opts.includes(k)));}
  for(const p of ['/var/run/docker.sock','/run/docker.sock','/run/systemd/private','/run/dbus/system_bus_socket','/host']){let missing=false;try{fs.lstatSync(p);}catch(e){missing=e?.code==='ENOENT'||e?.code==='ENOTDIR';}assert.equal(missing,true);}
  assert.ok(mounts.every(m=>!/^\/(?:host|run\/docker\.sock|var\/run\/docker\.sock|root\/\.ssh)(?:\/|$)/.test(m.point)));
  console.log(JSON.stringify({status:'SYNTHETIC_ISOLATED_APP_NETWORK_PASS',uid_gid1000:true,nnp_cap0:true,fixed_locale:true,internal_ipv4_only:true,no_default_route:true,internal_dns_only:true,root_readonly_tmpfs:true,no_sensitive_mounts:true,no_external_probe:true}));
}catch{console.error('E222_ISOLATION_HOLD:'+stage);process.exitCode=2;}

"""Offline-only checks plus the pre-start and post-start identity guards. No Docker or network."""
import hashlib,io,json,os,stat,sys,tarfile,tempfile
from pathlib import Path
D=Path(__file__).resolve().parent
TAG='localhost/lentaro-sentinel:e136-045a26c5'
NAME='lentaro-sentinel-e136-045a26c5'
LABEL='io.lentaro.run'
POLICY='sha256:14c642d4c3c6d94133bb9bd87ca460c616d985cb9aea3d82702a14c309cccccb'
SCANNER='sha256:92788ace0201ee8b52ddb06025a0a37f356fbd7af7bf71e1cbfa916b09c601b4'
class Hold(Exception):pass
def need(test,reason):
    if not test:raise Hold(reason)
def h(b):return 'sha256:'+hashlib.sha256(b).hexdigest()
def get(p,cap):
    need(not p.is_symlink() and p.is_file() and p.stat().st_size<=cap,'file_admission')
    with p.open('rb') as f:b=f.read(cap+1)
    need(len(b)<=cap,'file_bound');return b
def unpack(raw,limit):
    found={}
    with tarfile.open(fileobj=io.BytesIO(raw),mode='r:') as t:
        for m in t:
            need(m.type==tarfile.REGTYPE and m.name not in found and len(found)<limit and not m.pax_headers,'tar_entries')
            need(0<=m.size<=len(raw) and not m.linkname,'tar_size');found[m.name]=(t.extractfile(m).read(),m.mode)
    return found
def des_eq(actual,expected,field):
    need(isinstance(actual,dict) and all(actual.get(k)==expected[k] for k in ('mediaType','digest','size')) and type(actual.get('size')) is int and not actual.get('urls'),field)
def validate():
    reviewed=get(D/'reviewed.json',2048);need(h(reviewed)==SCANNER,'scanner_manifest_pin')
    pins=json.loads(reviewed);rd=D/'reviewed';need(not rd.is_symlink() and {x.name for x in rd.iterdir()}==set(pins),'scanner_set')
    for n,hh in pins.items():need(h(get(rd/n,100*1024))=='sha256:'+hh,'scanner_blob_pin')
    sys.path.insert(0,str(rd))
    import oci, identity
    ph=get(D/'fixture.json',4096);need(h(ph)==POLICY,'policy_pin');p=json.loads(ph)
    b=get(D/'fixture.oci.tar',4*1024**2);need(h(b)==p['archive_sha'] and len(b)==p['archive_size'],'archive_pin')
    verify_bytes(b,p)
    with tempfile.TemporaryDirectory(prefix='e136-verify-') as td:
        private=Path(td)/'f';private.write_bytes(b)
        g,c,count=oci.inspect_graph(private,p['tag'])
    need(g['root_digest']==g['selected_manifest_digest']==p['manifest']['digest'] and
         g['config_digest']==p['config']['digest'] and g['config_bytes']==p['config']['size'] and
         g['layer_descriptors']==[{k:p['layer'][k] for k in ('digest','size')}] and
         c['rootfs']['diff_ids']==p['diff_ids'] and count==1,'reviewed_scanner')
    return b,p
def verify_bytes(b,p):
    import identity
    m=unpack(b,32);names={'index.json','oci-layout',*('blobs/sha256/'+p[k]['digest'][7:] for k in ('manifest','config','layer'))}
    need(set(m)==names and 'manifest.json' not in m,'oci_member_allowlist')
    need(json.loads(m['oci-layout'][0])=={'imageLayoutVersion':'1.0.0'},'layout')
    ix=json.loads(m['index.json'][0]);need(ix.get('schemaVersion')==2 and len(ix['manifests'])==1 and p['tag']==TAG,'one_tag')
    d=identity.tagged(ix,TAG);des_eq(d,p['manifest'],'index_descriptor')
    need(d.get('platform')==p['platform'] and d.get('annotations')=={'io.containerd.image.name':TAG,'org.opencontainers.image.ref.name':TAG},'tag_alias')
    def blob(k):
        x=p[k];raw=m['blobs/sha256/'+x['digest'][7:]][0];need(len(raw)==x['size'] and h(raw)==x['digest'],'blob_pin');return raw
    mf=json.loads(blob('manifest'))
    need(mf=={'schemaVersion':2,'mediaType':p['manifest']['mediaType'],'config':p['config'],'layers':[p['layer']]},'typed_graph')
    cc={'User':'65534:65534','Entrypoint':['/hello'],'WorkingDir':'/','Labels':{'io.lentaro.fixture':'e136-045a26c5'}}
    need(json.loads(blob('config'))=={'os':'linux','architecture':'amd64','config':cc,'rootfs':{'type':'layers','diff_ids':p['diff_ids']}},'scratch_config')
    raw=blob('layer');need(len(raw)<=8*1024**2 and p['layer']['mediaType']=='application/vnd.oci.image.layer.v1.tar' and [h(raw)]==p['diff_ids'],'raw_layer_only')
    files=unpack(raw,8);need(set(files)=={'hello'} and files['hello'][1]==0o555 and len(files['hello'][0])==p['elf_size'] and h(files['hello'][0])==p['elf_sha'],'fixture_elf')
def image_ok(v,p):
    d,root,os_,arch,c=v
    des_eq(d,p['manifest'],'loaded_manifest');need(root.get('Type')=='layers' and root.get('Layers')==p['diff_ids'] and (os_,arch)==('linux','amd64'),'loaded_diff_ids')
    need(c.get('User')=='65534:65534' and c.get('WorkingDir')=='/' and c.get('Entrypoint')==['/hello'] and not any(c.get(k) for k in ('Cmd','Env','Volumes','OnBuild','Healthcheck','ExposedPorts','Shell')) and c.get('Labels')=={'io.lentaro.fixture':'e136-045a26c5'},'loaded_config')
def owner(vals,cid,nonce):
    got,name,label,img=vals
    need(got==cid and name=='/'+NAME and label==nonce and img==TAG,'container_ownership')
def container_ok(v,p,cid,nonce,post=False):
    own,md,host,conf,mounts,state,restarts=v
    owner(own,cid,nonce);des_eq(md,p['manifest'],'container_selected_manifest')
    plat=md.get('platform') or {};need(plat.get('os')=='linux' and plat.get('architecture')=='amd64' and plat.get('variant') in (None,'','v1'),'container_descriptor_platform')
    need(host['ReadonlyRootfs'] is True and host['NetworkMode']=='none' and host['Privileged'] is False
         and set(host['CapDrop'] or [])=={'ALL'} and set(host['SecurityOpt'] or []) in ({'no-new-privileges'},{'no-new-privileges:true'},{'no-new-privileges=true'})
         and not any(host.get(k) for k in ('CapAdd','Binds','Devices','DeviceRequests','VolumesFrom','PortBindings','PublishAllPorts','PidMode','UTSMode','ExtraHosts')) and not mounts,'container_isolation')
    need(host['PidsLimit']==16 and host['Memory']==64*1024**2 and host['MemorySwap']==64*1024**2 and host['NanoCpus']==250000000 and host['RestartPolicy']['Name']=='no' and host['IpcMode']=='none' and host['CgroupnsMode']=='private','container_limits')
    need(conf['User']=='65534:65534' and conf['Entrypoint']==['/hello'] and not conf.get('Cmd') and conf['WorkingDir']=='/' and not any(conf.get(k) for k in ('Volumes','Healthcheck','ExposedPorts','Tty','OpenStdin')),'container_command')
    env=conf.get('Env') or [];need(env in ([],['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin']),'unexpected_runtime_environment')
    need(state['Status']==('exited' if post else 'created') and state['Running'] is False and state['OOMKilled'] is False and state['ExitCode']==0 and not state.get('Error') and restarts==0,'container_state')
def guarded(v,p,cid,nonce,start):
    container_ok(v,p,cid,nonce);return start(cid)

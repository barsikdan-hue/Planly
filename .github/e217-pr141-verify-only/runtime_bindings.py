import json
import verify as v
GIB=1<<30
need=v.need
def label_expr(name):return '(index .Config.Labels "'+name+'")'
OWN='io.lentaro.e217.owner'
def container_own(eng,cid,name,tag,nonce):
    got=eng.vals(['container','inspect'],['.ID','.Name',label_expr(OWN),'.Config.Image'],cid)
    need(got==[cid,'/'+name,nonce,tag],'container_ownership')
def expected_env_expr(env):
    # Only boolean in engine output, not raw runtime environment.
    # Docker preserves image env order when no override exists; require exact semantic set outside too.
    return '(eq (json .Config.Env) '+json.dumps(json.dumps(env,separators=(',',':')))+')'
def image_binding(eng,tag,rec,c):
    fields=['.Descriptor','.RootFS','.Os','.Architecture','.Config.User','.Config.WorkingDir','.Config.Entrypoint','.Config.Cmd','.Config.Labels',expected_env_expr(c['Env']),'.RepoTags']
    ds,rf,system,arch,user,wd,entry,cmd,labels,envok,tags=eng.vals(['image','inspect'],fields,tag)
    v.des_eq(ds,rec['root_descriptor'],'loaded_root_descriptor')
    need(rf['Type']=='layers' and rf['Layers']==rec['diff_ids'] and (system,arch)==('linux','amd64') and user==c['User'] and wd==c['WorkingDir'] and entry==c.get('Entrypoint') and cmd==c.get('Cmd') and labels==c.get('Labels') and envok is True and tags==[tag],'loaded_image_binding')
def runtime_view(eng,cid,name,tag,nonce,rec,c,post=False):
    container_own(eng,cid,name,tag,nonce)
    keys=('ReadonlyRootfs','NetworkMode','Privileged','CapDrop','SecurityOpt','CapAdd','Binds','Devices','DeviceRequests','VolumesFrom','PortBindings','PublishAllPorts','PidMode','UTSMode','ExtraHosts','PidsLimit','Memory','MemorySwap','NanoCPUs','RestartPolicy','IpcMode','CgroupnsMode','Tmpfs')
    conf=('User','Entrypoint','Cmd','WorkingDir','OpenStdin','AttachStdin','AttachStdout','AttachStderr','Tty','Volumes','Healthcheck','ExposedPorts')
    co=['.ImageManifestDescriptor','.Mounts','.RestartCount','.ID',expected_env_expr(c['Env']),'(not .State.Error)','.Path','.Args']
    s=('Status','Running','OOMKilled','ExitCode')
    vals=iter(eng.vals(['container','inspect'],co+['.HostConfig.'+x for x in keys]+['.Config.'+x for x in conf]+['.State.'+x for x in s],cid))
    ds,mounts,restarts,got,envok,noerr,entry,args=[next(vals) for _ in co]
    v.des_eq(ds,rec['selected'],'container_selected_manifest')
    need(identity_platform(ds) and got==cid and envok is True and noerr is True and entry=='node' and args==['-'] and restarts==0,'runtime_identity')
    host={x:next(vals) for x in keys};cfg={x:next(vals) for x in conf};state={x:next(vals) for x in s}
    need(host['ReadonlyRootfs'] is True and host['NetworkMode']=='none' and host['Privileged'] is False
         and set(host['CapDrop'] or [])=={'ALL'} and set(host['SecurityOpt'] or []) in ({'no-new-privileges'},{'no-new-privileges:true'},{'no-new-privileges=true'})
         and not any(host.get(k) for k in ('CapAdd','Binds','Devices','DeviceRequests','VolumesFrom','PortBindings','PublishAllPorts','PidMode','UTSMode','ExtraHosts')),'runtime_isolation')
    expected_tmp={'/tmp':{'rw','nosuid','nodev','size=67108864'},'/app/.next/cache':{'rw','nosuid','nodev','size=33554432','uid=1000','gid=1000'}}
    tmp=host['Tmpfs'];need(isinstance(tmp,dict) and set(tmp)==set(expected_tmp) and all(set(tmp[k].split(','))==expected_tmp[k] for k in tmp),'runtime_tmpfs')
    # Docker may omit tmpfs from .Mounts; accept only no mounts or the exact two declared tmpfs, no binds/volumes.
    need(not mounts or len(mounts)==2 and {m['Destination'] for m in mounts}==set(expected_tmp) and all(m['Type']=='tmpfs' and not m.get('Source') and m['RW'] is True for m in mounts),'runtime_mounts')
    need(host['PidsLimit']==180 and host['Memory']==GIB and host['MemorySwap']==GIB and host['NanoCPUs']==1000000000 and host['RestartPolicy']['Name']=='no' and host['IpcMode']=='none' and host['CgroupnsMode']=='private','runtime_limits')
    need(cfg['User']=='node' and cfg['Entrypoint']==['node'] and cfg['Cmd']==['-'] and cfg['WorkingDir']=='/app' and cfg['OpenStdin'] is True and cfg['AttachStdin'] is True and cfg['AttachStdout'] is True and cfg['AttachStderr'] is True and cfg['Tty'] is False and not cfg.get('Volumes') and not cfg.get('Healthcheck') and cfg['ExposedPorts']=={'3000/tcp':{}},'runtime_command')
    need(state=={'Status':'exited' if post else 'created','Running':False,'OOMKilled':False,'ExitCode':0},'runtime_state')
def identity_platform(ds):
    p=ds.get('platform') or {};return p.get('os')=='linux' and p.get('architecture')=='amd64' and p.get('variant') in (None,'','v1')

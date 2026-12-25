import json,os,re,shutil,signal,subprocess,time
import verify as v
import diagnostics
class Engine:
    def __init__(self,tmp,end,host,cli):
        self.tmp=tmp;self.end=end;self.deadline=end-24
        self.cli=cli;self.host=host;v.need(self.cli,'docker_cli_absent')
    def call(self,args,*,fd=None,allowed=(0,),cap=8192,seconds=8,diagnostic_kind=None):
        import selectors
        remaining=min(self.deadline-time.monotonic(),seconds);v.need(remaining>0,'deadline')
        start=time.monotonic();p=subprocess.Popen([self.cli,'--config',self.tmp,'--host',self.host,*args],
            stdin=fd if fd is not None else subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
            env={'PATH':'/usr/bin:/bin','HOME':self.tmp,'LANG':'C','LC_ALL':'C','DOCKER_API_VERSION':'1.56'},start_new_session=True)
        outs=[bytearray(),bytearray()]
        try:
            with selectors.DefaultSelector() as sel:
                for i,s in enumerate((p.stdout,p.stderr)):sel.register(s,selectors.EVENT_READ,i)
                while sel.get_map():
                    t=remaining-(time.monotonic()-start);v.need(t>0,'command_timeout')
                    for key,_ in sel.select(t):
                        b=os.read(key.fileobj.fileno(),min(4096,cap+1));buf=outs[key.data]
                        if b:buf.extend(b);v.need(len(buf)<=cap,'command_output_bound')
                        else:sel.unregister(key.fileobj)
            t=remaining-(time.monotonic()-start);v.need(t>0,'command_timeout');p.wait(t)
        except BaseException:
            try:os.killpg(p.pid,signal.SIGKILL)
            except ProcessLookupError:pass
            try:p.wait(1)
            except subprocess.TimeoutExpired:pass
            raise
        finally:p.stdout.close();p.stderr.close()
        if p.returncode not in allowed and diagnostic_kind in diagnostics.BUILD_KINDS and args[:2]==['buildx','build']:
            raise diagnostics.BuildCommandHold(diagnostic_kind,p.returncode,bytes(outs[0]),bytes(outs[1]))
        v.need(p.returncode in allowed,'docker_'+args[0]+'_failed')
        return p.returncode,bytes(outs[0]),bytes(outs[1])
    def vals(self,prefix,exprs,obj=None):
        fmt='['+','.join('{{json '+x+'}}' for x in exprs)+']'
        _,o,e=self.call([*prefix,'--format',fmt]+([obj] if obj else []),cap=16384)
        v.need(not e,'inspect_diagnostics')
        def reject_constant(_):raise v.Hold('inspect_json_array')
        try:row=json.loads(o.decode('utf-8'),parse_constant=reject_constant)
        except (ValueError,RecursionError):raise v.Hold('inspect_json_array') from None
        v.need(isinstance(row,list) and len(row)==len(exprs),'inspect_field_count')
        return row
    def absent(self,kind,obj):
        rc,o,e=self.call([kind,'inspect','--format','{{.Id}}',obj],allowed=(0,1))
        if rc==0:return False
        msg=e.decode('ascii','strict').strip()
        v.need(o in (b'',b'\n') and re.fullmatch(r'(?:Error(?: response from daemon)?: )?No such (?:image|container|object): '+re.escape(obj),msg,re.I),'absence_unverified')
        return True
    def own(self,cid):
        return self.vals(['container','inspect'],['.ID','.Name','(index .Config.Labels "'+v.LABEL+'")','.Config.Image'],cid)
    def image(self):
        ds,rf,system,arch=self.vals(['image','inspect'],['.Descriptor','.RootFS','.Os','.Architecture'],v.TAG)
        names=('User','WorkingDir','Entrypoint','Cmd','Env','Volumes','OnBuild','Healthcheck','ExposedPorts','Shell','Labels')
        # Never return a raw environment value. For the image, the only allowed environment is empty.
        expr=['(not .Config.Env)' if x=='Env' else '.Config.'+x for x in names]
        cv=dict(zip(names,self.vals(['image','inspect'],expr,v.TAG)));cv['Env']=[] if cv['Env'] else ['UNEXPECTED']
        return [ds,rf,system,arch,cv]
    def shared(self,cid,nonce):
        own=self.own(cid);v.owner(own,cid,nonce)
        host=('ReadonlyRootfs','NetworkMode','Privileged','CapDrop','SecurityOpt','CapAdd','Binds','Devices','DeviceRequests','VolumesFrom','PortBindings','PublishAllPorts','PidMode','UTSMode','ExtraHosts','PidsLimit','Memory','MemorySwap','NanoCpus','RestartPolicy','IpcMode','CgroupnsMode')
        conf=('User','Entrypoint','Cmd','WorkingDir','Volumes','Healthcheck','ExposedPorts','Tty','OpenStdin')
        states=('Status','Running','OOMKilled','ExitCode')
        allowed_path='PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
        envcheck='(or (not .Config.Env) (eq (json .Config.Env) '+json.dumps(json.dumps([allowed_path],separators=(',',':')))+'))'
        expr=['.ImageManifestDescriptor','.Mounts','.RestartCount','.ID',envcheck,'(not .State.Error)']+['.HostConfig.'+('NanoCPUs' if x=='NanoCpus' else x) for x in host]+['.Config.'+x for x in conf]+['.State.'+x for x in states]
        vals=iter(self.vals(['container','inspect'],expr,cid));a,mounts,restarts,got,envok,noerr=[next(vals) for _ in range(6)]
        v.need(got==cid and envok is True,'unexpected_container_or_environment')
        hostinfo=dict((x,next(vals)) for x in host);config=dict((x,next(vals)) for x in conf);state=dict((x,next(vals)) for x in states);state['Error']='' if noerr else 'UNEXPECTED'
        return [own,a,hostinfo,config,mounts,state,restarts]

"""Read-only exact OCI graph verification; only original inspect_graph."""
import json,tarfile
from identity import ok,resolve,hash_,platform as amd64
from layers import layer,sensitive,need
def blobpath(d):return 'blobs/sha256/'+d[7:]
def inspect_graph(path,tag):
    with tarfile.open(path,'r:') as t:
        allfiles={}
        for m in t:
            n=m.name.removeprefix('./').rstrip('/')
            need(not n.startswith('/') and '..' not in n.split('/') and '\\' not in n and (m.isfile() or m.isdir()),'unsafe OCI archive member')
            if m.isfile():
                need(n not in allfiles,'duplicate OCI member');allfiles[n]=m
        def bytefile(n,limit):
            ok(n in allfiles and 0<allfiles[n].size<=limit,tag,'archive.member.size_or_absence');return t.extractfile(allfiles[n]).read()
        consumed=set()
        def descriptor(d):
            n=blobpath(d['digest']);b=bytefile(n,8*1024**2);ok(len(b)==d['size'] and hash_(b)==d['digest'],tag,'oci.descriptor.bytes',d['digest'],hash_(b));ok(not sensitive(b),tag,'oci.descriptor.sensitive_content');consumed.add(n);return b
        ok(json.loads(bytefile('oci-layout',4096)).get('imageLayoutVersion')=='1.0.0',tag,'oci.layout_version')
        rootb=bytefile('index.json',2**20);ok(not sensitive(rootb),tag,'oci.index.sensitive_content');root=json.loads(rootb);ok(root.get('schemaVersion')==2 and len(root.get('manifests',[]))==1,tag,'oci.single_top_descriptor')
        graph=resolve(root['manifests'][0],tag,descriptor)
        cfgbytes=descriptor({'digest':graph['config_digest'],'size':graph['config_bytes']});ok(not sensitive(cfgbytes),tag,'oci.config.secret_signature')
        cfg=json.loads(cfgbytes);cc=cfg['config'];ok(amd64(cfg) and cfg['rootfs']['type']=='layers',tag,'oci.config.platform')
        dl=cfg['rootfs']['diff_ids'];ok(len(dl)==len(graph['layer_descriptors']),tag,'oci.layer_count')
        count=0
        for index,(d,diff) in enumerate(zip(graph['layer_descriptors'],dl)):
            n=blobpath(d['digest']);ok(n in allfiles and allfiles[n].size==d['size'],tag,'oci.layer.size');consumed.add(n)
            packed,plain,num=layer(t,allfiles[n],(index,d['digest'],diff));ok('sha256:'+packed==d['digest'],tag,'oci.layer.packed',d['digest'],'sha256:'+packed);ok('sha256:'+plain==diff,tag,'oci.layer.unpacked',diff,'sha256:'+plain);count+=num
        ok(not(set(allfiles)-consumed-{'oci-layout','index.json','manifest.json'}),tag,'oci.unknown_or_unscanned_payload')
    return graph,cfg,count

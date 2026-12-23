"""Bind a tag to its actual OCI graph. Safe diagnostics carry only stage, tag and validated digests."""
import hashlib,json,re
I={'application/vnd.oci.image.index.v1+json','application/vnd.docker.distribution.manifest.list.v2+json'}
M={'application/vnd.oci.image.manifest.v1+json','application/vnd.docker.distribution.manifest.v2+json'}
C={'application/vnd.oci.image.config.v1+json','application/vnd.docker.container.image.v1+json'}
D=re.compile('sha256:[0-9a-f]{64}$')
def hash_(b):return 'sha256:'+hashlib.sha256(b).hexdigest()
def valid(v):return isinstance(v,str) and bool(D.fullmatch(v))
def ok(cond,tag,field,expected=None,actual=None):
    if not cond:
        def safe(x):return x if valid(x) else 'absent-or-not-a-digest'
        detail='' if expected is None and actual is None else ' expected='+safe(expected)+' actual='+safe(actual)
        raise SystemExit('HOLD: image proof; tag='+tag.rsplit(':',1)[-1]+' field='+field+detail)
def typed(d,tag,field,allow):
    ok(isinstance(d,dict) and d.get('mediaType') in allow and valid(d.get('digest')) and type(d.get('size')) is int and d['size']>0 and not d.get('urls'),tag,field)
def platform(d):
    return isinstance(d,dict) and d.get('os')=='linux' and d.get('architecture')=='amd64' and d.get('variant') in (None,'','v1')
def tagged(index,tag):
    ok(index.get('schemaVersion')==2 and isinstance(index.get('manifests'),list),tag,'archive.index')
    candidates=[];short=tag.rsplit(':',1)[-1]
    for d in index['manifests']:
        a=d.get('annotations') or {};full=a.get('io.containerd.image.name');ref=a.get('org.opencontainers.image.ref.name')
        if full==tag or ref in (tag,short):
            ok(full in (None,tag) and ref in (None,tag,short),tag,'archive.tag_annotations')
            candidates.append(d)
    ok(len(candidates)==1,tag,'archive.unique_tag_descriptor')
    return candidates[0]
def resolve(root,tag,read):
    d=root;selected=None
    for level in range(2):
        typed(d,tag,'manifest.descriptor',I|M);p=d.get('platform')
        if p:ok(platform(p),tag,'manifest.descriptor.platform')
        b=read(d);hd=hash_(b);ok(d['digest']==hd,tag,'manifest.bytes.digest',d['digest'],hd)
        ok(len(b)==d['size'],tag,'manifest.bytes.size')
        val=json.loads(b);ok(val.get('schemaVersion')==2 and val.get('mediaType')==d['mediaType'],tag,'manifest.type')
        if d['mediaType'] in M:
            selected=d;break
        alt=val.get('manifests');ok(isinstance(alt,list),tag,'index.children')
        matches=[v for v in alt if (v.get('platform') or {}).get('os')=='linux' and (v.get('platform') or {}).get('architecture')=='amd64']
        ok(len(alt)==len(matches)==1 and platform(matches[0]['platform']),tag,'index.one_scanned_linux_amd64_child_only')
        d=matches[0]
    ok(bool(selected),tag,'index.depth');typed(val.get('config'),tag,'manifest.config.descriptor',C)
    ls=val.get('layers');ok(isinstance(ls,list) and len(ls)>0,tag,'manifest.layers')
    ok(all(isinstance(x,dict) and x.get('mediaType') in {'application/vnd.oci.image.layer.v1.tar','application/vnd.oci.image.layer.v1.tar+gzip','application/vnd.docker.image.rootfs.diff.tar','application/vnd.docker.image.rootfs.diff.tar.gzip'} and valid(x.get('digest')) and type(x.get('size')) is int and x['size']>0 and not x.get('urls') for x in ls),tag,'manifest.layer_descriptors')
    return {'root_digest':root['digest'],'selected_manifest_digest':selected['digest'],'config_digest':val['config']['digest'],'config_bytes':val['config']['size'],'layer_descriptors':[{k:x[k] for k in ('digest','size')} for x in ls]}
def local(tag,record,link,cfgbytes):
    cd=hash_(cfgbytes);ok(cd==record['build_config_digest'],tag,'build_metadata.config_vs_bytes',record['build_config_digest'],cd)
    ok(cd==link['config_digest'],tag,'manifest.config_vs_bytes',link['config_digest'],cd);ok(len(cfgbytes)==link['config_bytes'],tag,'manifest.config.size')
    target=record['build_target_digest'];ok(target in {link['root_digest'],link['selected_manifest_digest']},tag,'build_metadata.target_vs_graph',target,link['root_digest'])
    engine=record['engine_id'];ed=record['engine_descriptor_digest'];allowed={link['root_digest'],link['selected_manifest_digest']}
    ok(ed is None or ed in allowed,tag,'engine.descriptor_vs_tag_graph',link['root_digest'],ed)
    if engine==cd:kind='config'
    elif engine==link['root_digest']:kind='tag-target'
    elif engine==link['selected_manifest_digest'] and ed==engine:kind='selected-platform-manifest'
    else:ok(False,tag,'engine.id_vs_graph',link['root_digest'],engine)
    cfg=json.loads(cfgbytes);ok(platform(cfg),tag,'config.platform');ok(cfg.get('rootfs',{}).get('type')=='layers' and cfg['rootfs']['diff_ids']==record['layer_diff_ids'],tag,'config.rootfs')
    ok(cfg['config'].get('Labels')==record['expected_labels'],tag,'config.labels')
    return {'engine_id_kind':kind,**link}

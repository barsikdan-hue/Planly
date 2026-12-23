"""Registry mutation is isolated to this last step after both local receipts exist.
Do not log auth responses, auth URLs with credentials, raw registry errors, or command output."""
import base64,hashlib,json,os,re,subprocess as sp,tempfile,urllib.error,urllib.parse,urllib.request
from pathlib import Path
from common import CANDIDATES,PKG,need,digest
from oci import check_ref
from identity import I,M,resolve,ok,hash_
OWNER='barsikdan-hue'; NAME='lentaro-accept-e130'; PATH=OWNER+'/'+NAME
API='https://api.github.com/users/'+OWNER+'/packages/container/'+NAME
V2='https://ghcr.io/v2/'+PATH;ACCEPT='application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
status=[]
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a):return None
def get(u,authorization='',media='application/json'):
    url=urllib.parse.urlparse(u);need(url.scheme=='https' and url.netloc in {'ghcr.io','api.github.com'} and url.username is None,'unapproved HTTP endpoint')
    h={'Accept':media,'User-Agent':'lentaro-e130'};h.update({'Authorization':authorization} if authorization else {})
    q=urllib.request.Request(u,headers=h)
    try: resp=urllib.request.build_opener(NoRedirect).open(q,timeout=25)
    except urllib.error.HTTPError as e:resp=e
    with resp:
        data=resp.read(2*1024**2+1);need(len(data)<=2*1024**2,'oversized registry response')
        return resp.status,data,resp.headers
def token(auth='',anon=False):
    query=urllib.parse.urlencode({'service':'ghcr.io','scope':'repository:'+PATH+':'+('pull' if anon else 'pull,push')})
    s,b,_=get('https://ghcr.io/token?'+query,auth)
    if anon and s in {401,403,404}:return None
    need(s==200,'registry authorization unavailable')
    t=json.loads(b).get('token');need(isinstance(t,str) and t and '\n' not in t and '\r' not in t,'invalid registry auth response')
    return 'Bearer '+t
def absence(endpoint,auth):
    media='application/json' if endpoint.endswith('/tags/list') else ACCEPT+', application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, */*'
    s,b,_=get(endpoint,auth,media)
    need(s==404,'target exists or its absence is unverified; no intentional overwrite')
    codes={e.get('code') for e in json.loads(b).get('errors',[])}
    need(bool(codes) and codes<={'NAME_UNKNOWN','MANIFEST_UNKNOWN'},'non-authoritative absence')
def check_remote(tag,r,digest,auth,anon=False):
    accept=', '.join(sorted(I|M)); graph=r['verified_graph']
    def fetch_ref(ref):
        return get(V2+'/manifests/'+ref,auth,accept)
    for ref in (tag.split(':')[-1],digest):
        s,b,h=fetch_ref(ref)
        if anon and s in {401,403,404}:return False
        ok(s==200,tag,'registry.manifest.status');ok(h.get('Docker-Content-Digest')==digest and hash_(b)==digest,tag,'registry.manifest.digest',digest,hash_(b))
        top={'digest':digest,'size':len(b),'mediaType':json.loads(b).get('mediaType')}
        def read_desc(d):
            if d['digest']==digest:return b
            sc,p,hc=fetch_ref(d['digest'])
            ok(sc==200 and hc.get('Docker-Content-Digest')==d['digest'],tag,'registry.selected_manifest.digest',d['digest'],hc.get('Docker-Content-Digest'))
            return p
        linked=resolve(top,tag,read_desc)
        ok(linked['config_digest']==graph['config_digest'],tag,'registry.config_digest',graph['config_digest'],linked['config_digest'])
        ok(linked['config_bytes']==graph['config_bytes'] and linked['layer_descriptors']==graph['layer_descriptors'],tag,'registry.layer_descriptors_or_config_size')
    return True
def emit(msg):
    print(msg,flush=True)
    with Path(os.environ['GITHUB_STEP_SUMMARY']).open('a') as f:f.write(msg+'\n\n')
def main():
    key=os.environ.pop('E134_KEY','');need(bool(key),'missing ephemeral repository token')
    repo=os.environ['GITHUB_REPOSITORY'];actor=os.environ['GITHUB_ACTOR']
    need(repo=='barsikdan-hue/Planly' and os.environ['GITHUB_REF']=='refs/heads/dot/ghcr-e134' and os.environ['GITHUB_EVENT_NAME']=='push' and os.environ['GITHUB_RUN_ATTEMPT']=='1' and re.fullmatch(r'[A-Za-z0-9_.\[\]-]+',actor),'wrong event or owner')
    work=Path(os.environ['RUNNER_TEMP'])/'e134-build';rc=json.loads((work/'validated.json').read_bytes());r=rc['images']
    expected={PKG+':'+h:(n,h,t) for n,h,t,old in CANDIDATES}
    need(rc['workflow_commit']==os.environ['GITHUB_SHA'] and rc['run_id']==os.environ['GITHUB_RUN_ID'] and set(r)==set(expected) and re.fullmatch('sha256:[a-f0-9]{64}',rc['sentinel_root']),'unverified local build receipt')
    for tag,(num,h,t) in expected.items():
        v=r[tag];arc=work/('pr'+num+'.oci.tar')
        need(v['archive']==arc.name and v['archive_bytes']==arc.stat().st_size and digest(arc)==v['archive_sha256'] and v['platform']=='linux/amd64' and v['offline_css_http_200_and_bytes_match'] and v['scanned_files']>0 and v['source_sha']==h and v['tree']==t and v['pr']==num,'immutable archive changed or smoke missing')
        check_ref('oci-archive:'+str(arc),v['verified_graph'],tag)
    basic='Basic '+base64.b64encode((actor+':'+key).encode()).decode();github='Bearer '+key
    with tempfile.TemporaryDirectory(prefix='e134-ghcr-',dir=work) as dc:
        authfile=str(Path(dc)/'auth.json');env=dict(os.environ,REGISTRY_AUTH_FILE=authfile)
        try:
            result=sp.run(['skopeo','login','--authfile',authfile,'--username',actor,'--password-stdin','ghcr.io'],input=(key+'\n').encode(),stdout=sp.DEVNULL,stderr=sp.DEVNULL,env=env)
            need(result.returncode==0,'repository token login refused')
            # GitHub REST plus registry absence reads; never mutate a known existing package.
            s,_,_=get(API,github,'application/vnd.github+json');need(s==404,'package exists or access unknown; refusing write')
            a=token(basic);absence(V2+'/tags/list',a)
            for tag in expected:absence(V2+'/manifests/'+tag.split(':')[-1],a)
            for tag in expected:
                a=token(basic);absence(V2+'/manifests/'+tag.split(':')[-1],a)
                emit('Starting authorized push for '+tag+'; partial publication is possible if interrupted.')
                digestfile=Path(dc)/('digest-'+r[tag]['pr']);arc=work/r[tag]['archive']
                cp=sp.run(['skopeo','copy','--all','--preserve-digests','--dest-authfile',authfile,'--digestfile',str(digestfile),'oci-archive:'+str(arc),'docker://'+tag],stdout=sp.DEVNULL,stderr=sp.DEVNULL,env=env)
                need(cp.returncode==0 and digestfile.is_file(),'registry copy incomplete; do not retry/overwrite')
                d=digestfile.read_text('ascii').strip();ok(d==r[tag]['verified_graph']['root_digest'],tag,'registry.copy_preserved_digest',r[tag]['verified_graph']['root_digest'],d)
                need(check_remote(tag,r[tag],d,token(basic)),'registry proof failed');status.append((tag,d))
                emit('Registry-verified '+tag+' = '+PKG+'@'+d+'; linux/amd64; image config '+r[tag]['verified_graph']['config_digest']+'; BUILD_ID '+r[tag]['build_id']+'.')
            a=token(basic)
            for tag,d in status:check_remote(tag,r[tag],d,a)
            try:
                public=token(anon=True)
                visible=bool(public) and all(check_remote(tag,r[tag],d,public,True) for tag,d in status)
            except (OSError,ValueError,SystemExit): visible=False
            emit('BOTH_DIGESTS_VERIFIED; '+('ANONYMOUS_PULL_MANIFESTS_VERIFIED' if visible else 'PUBLIC_VISIBILITY_NOT_VERIFIED; no visibility change attempted.')+' No deployment.')
        finally:
            sp.run(['skopeo','logout','--authfile',authfile,'ghcr.io'],env=env,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
            # TemporaryDirectory erases only this locally owned auth directory.
if __name__=='__main__':main()

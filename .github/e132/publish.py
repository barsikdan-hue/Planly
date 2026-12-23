"""Registry mutation is isolated to this last step after both local receipts exist.
Do not log auth responses, auth URLs with credentials, raw registry errors, or command output."""
import base64,hashlib,json,os,re,subprocess as sp,tempfile,urllib.error,urllib.parse,urllib.request
from pathlib import Path
from build import BASE,CANDIDATES,PKG,inspect,need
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
    key=os.environ.pop('E132_KEY','');need(bool(key),'missing ephemeral repository token')
    repo=os.environ['GITHUB_REPOSITORY'];actor=os.environ['GITHUB_ACTOR']
    need(repo=='barsikdan-hue/Planly' and os.environ['GITHUB_REF']=='refs/heads/dot/ghcr-e132' and os.environ['GITHUB_EVENT_NAME']=='push' and os.environ['GITHUB_RUN_ATTEMPT']=='1' and re.fullmatch(r'[A-Za-z0-9_.\[\]-]+',actor),'wrong event or owner')
    work=Path(os.environ['RUNNER_TEMP'])/'e132-build';rc=json.loads((work/'validated.json').read_bytes());r=rc['images'];scan=rc['scan']
    expected={PKG+':'+h:(n,h,t) for n,h,t,old in CANDIDATES}
    need(rc['workflow_commit']==os.environ['GITHUB_SHA'] and rc['run_id']==os.environ['GITHUB_RUN_ID'] and set(r)==set(expected) and scan['verified_two_configs'] and scan['sensitive_name_or_signature_hits']==0 and scan['scanned_unique_layers']>0,'unverified local build receipt')
    for tag,(num,h,t) in expected.items():
        local=inspect(tag);v=r[tag]
        need(local['Id']==v['engine_id'] and v.get('verified_graph',{}).get('config_digest')==v['build_config_digest'] and ((local.get('Descriptor') or {}).get('digest')==v['engine_descriptor_digest']) and local['Os']=='linux' and local['Architecture']=='amd64' and v['platform']=='linux/amd64' and v['offline_css_http_200_and_bytes_match'] and local['RootFS']['Layers']==v['layer_diff_ids'] and v['source_sha']==h and v['tree']==t and v['pr']==num,'local tag changed or smoke missing')
    basic='Basic '+base64.b64encode((actor+':'+key).encode()).decode();github='Bearer '+key
    with tempfile.TemporaryDirectory(prefix='e130-ghcr-',dir=work) as dc:
        env=dict(os.environ,DOCKER_CONFIG=dc)
        try:
            result=sp.run(['docker','login','ghcr.io','--username',actor,'--password-stdin'],input=(key+'\n').encode(),stdout=sp.DEVNULL,stderr=sp.DEVNULL,env=env)
            need(result.returncode==0,'repository token login refused')
            # GitHub REST plus registry absence reads; never mutate a known existing package.
            s,_,_=get(API,github,'application/vnd.github+json');need(s==404,'package exists or access unknown; refusing write')
            a=token(basic);absence(V2+'/tags/list',a)
            for tag in expected:absence(V2+'/manifests/'+tag.split(':')[-1],a)
            for tag in expected:
                a=token(basic);absence(V2+'/manifests/'+tag.split(':')[-1],a)
                emit('Starting authorized push for '+tag+'; partial publication is possible if interrupted.')
                cp=sp.run(['docker','push',tag],stdout=sp.PIPE,stderr=sp.STDOUT,env=env)
                dig=re.findall(rb'\bdigest:\s*(sha256:[a-f0-9]{64})\b',cp.stdout)
                need(cp.returncode==0 and len(set(dig))==1,'registry push incomplete or returned no digest; do not retry/overwrite')
                d=dig[0].decode();need(check_remote(tag,r[tag],d,token(basic)),'registry proof failed');status.append((tag,d))
                emit('Registry-verified '+tag+' = '+PKG+'@'+d+'; linux/amd64; image config '+r[tag]['verified_graph']['config_digest']+'; BUILD_ID '+r[tag]['build_id']+'.')
            a=token(basic)
            for tag,d in status:check_remote(tag,r[tag],d,a)
            try:
                public=token(anon=True)
                visible=bool(public) and all(check_remote(tag,r[tag],d,public,True) for tag,d in status)
            except (OSError,ValueError,SystemExit): visible=False
            emit('BOTH_DIGESTS_VERIFIED; '+('ANONYMOUS_PULL_MANIFESTS_VERIFIED' if visible else 'PUBLIC_VISIBILITY_NOT_VERIFIED; no visibility change attempted.')+' No deployment.')
        finally:
            sp.run(['docker','logout','ghcr.io'],env=env,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
            # TemporaryDirectory erases only this locally owned auth directory.
if __name__=='__main__':main()

"""Verification-only review admission; never grants release or upload permission."""
from pathlib import Path
import hashlib,json,os,sys,subprocess
D=Path(__file__).resolve().parent
PIN='e28fd2e2f80dcdc91be2fe57cdf16ee833a53d2181b577114d195639f2074315'
STATUS='VERIFICATION_ONLY_RELEASE_ADMISSION_HOLD_NO_UPLOAD'
HEAD='dd497f61858324c0f3f77d4c9c1554e6275c9951'
TREE='9d85cab59f3e5467703b42aba088b7168532bff0'
BRANCH='refs/heads/dot/e219-pr141-public-css-verify'
REPO='barsikdan-hue/Planly'
def need(ok,reason):
    if not ok:raise ValueError(reason)
def verify_evidence():
    p=D/'verification-admission.json';need(p.is_file() and not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest()==PIN,'verification_purpose_pin');q=json.loads(p.read_bytes())
    need(q['status']==STATUS and q['head']==HEAD and q['tree']==TREE and q['branch']==BRANCH and q['repository']==REPO and all(q[x] is True for x in ('no_upload','no_deploy','no_cache_publish','owner_push_authorization_required')),'verification_only_purpose')
    for key,name in [('matrix_sha256','PR141-final-per-id-security-admission-matrix.json'),('source_receipt_sha256','source-verification.json'),('native_ci_receipt_sha256','selfhost-native-receipt.json'),('base_inventory_sha256','base-package-inventory.json'),('terminal_block_sha256','exact-terminal-removal-block.txt')]:
        p=D/name;need(p.is_file() and not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest()==q[key],'verification_evidence_pin')
    w=D.parent/'workflows'/'e217-pr141-verification-only.yml';need(w.is_file() and not w.is_symlink(),'verification_workflow_missing')
    wb=w.read_bytes().replace(b'\r\n',b'\n');need(hashlib.sha256(wb).hexdigest()==q['workflow_sha256'] and b'upload-artifact' not in wb and b'retention-days' not in wb,'verification_no_upload_workflow_pin')
    source=json.loads((D/'source-verification.json').read_bytes());need(source['head']==HEAD and source['tree']==TREE and source['zip_sha256']==q['artifact_sha256'] and source['zip_size']==q['artifact_bytes'] and q['artifact_id']==17849900516,'exact_source_artifact_purpose')
    m=json.loads((D/'PR141-final-per-id-security-admission-matrix.json').read_bytes());need(m['status']==q['matrix_status']=='READ_ONLY_REVIEW_NO_EXECUTABLE_ADMISSION_RELEASE_HOLD' and m['head']==HEAD and m['tree']==TREE and len(m['debian_source_rows'])==109 and len(m['npm_base_app_vendor_rows'])==66,'release_hold_matrix')
    need(q['diagnostics_only_after_failed_run']==51793286196 and q['diagnostics_prior_job']==160119385275,'diagnostic_predecessor_pin')
    need(q['previous_native_signature_hold_run']==51794970682 and q['previous_native_signature_hold_job']==160124760991,'public_worker_predecessor_pin')
    for key,name in [('worker_public_source_sha256','next-public-css-source-proof-v2.json'),('worker_platform_sha256','platform-reachability.json'),('public_rule_manifest_sha256','new-lock-public-package-proof.json')]:
        p=D/name;need(p.is_file() and not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest()==q[key],'public_worker_evidence_pin')
    return q
def runner_preflight():
    q=verify_evidence();need(sys.platform=='linux' and os.geteuid()!=0,'host_linux_nonroot')
    need(os.environ.get('GITHUB_ACTIONS')=='true' and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted' and os.environ.get('GITHUB_REPOSITORY')==REPO and os.environ.get('GITHUB_EVENT_NAME')=='push' and os.environ.get('GITHUB_REF')==BRANCH and os.environ.get('GITHUB_RUN_ATTEMPT')=='1','first_public_runner_identity')
    e=json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes());need(e['created'] is True and e['deleted'] is False and e['before']=='0'*40 and e['after']==os.environ['GITHUB_SHA'] and e['repository']['full_name']==REPO and e['repository']['private'] is False,'first_public_branch_creation')
    need(not os.environ.get('GH_TOKEN') and not os.environ.get('GITHUB_TOKEN'),'no_git_token_in_execution')
    repo=Path(os.environ['GITHUB_WORKSPACE']).resolve()
    def git(*args):return subprocess.check_output(['git','-C',str(repo),*args],stderr=subprocess.DEVNULL,timeout=10).decode('ascii').strip()
    need(git('rev-list','--parents','-n1','HEAD').split()==[os.environ['GITHUB_SHA'],HEAD] and git('rev-parse',HEAD+'^{tree}')==TREE,'exact_sole_parent')
    return q
if __name__=='__main__':
    try:
        need(sys.argv[1:] in (['--verify-only'],['--runner-preflight']),'exact_preflight_cli')
        q=runner_preflight() if sys.argv[1:] == ['--runner-preflight'] else verify_evidence()
        print(json.dumps({'status':q['status'],'no_upload':True,'no_deploy':True,'release_clearance':False},sort_keys=True,separators=(',',':')))
    except BaseException:print('{"status":"HOLD_VERIFICATION_PURPOSE_UNVERIFIED","no_upload":true,"no_deploy":true}');raise SystemExit(2)

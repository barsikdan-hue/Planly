from runtime_bindings import *
import os,re,time
from pathlib import Path
from artifact_checks import sha as h
D=Path(__file__).resolve().parent
def one(eng,prefix,field,obj=None):return eng.vals(prefix,[field],obj)[0]
def smoke_expected(pr):
    return {'build_id':pr['build_id'],'node_version':'22.24.0','next_version':'16.5.2','offline_css_http_200_and_bytes_match':True,'compiled_routes':10,'migration_file_only':True,'app_tree_secret_name_scan':True,'admin_dashboard_no_cookie_401':True,'admin_audit_no_cookie_401':True,'malformed_mode_blocked_zero':True,'health_missing_db_503':True,'tick_no_auth_401':True,'tick_bad_auth_401':True,'tick_blocked_zero':True,'tick_live_negative_control':True,'worker_guard_before_db_redis':True,'optimizer404':True,'public_media_exact_bytes':True,'private_media_no_cookie401':True,'vendor_identity':True,'merged_global_package_managers_absent':True,'isolated_kernel_nnp_cap0':True,'isolated_locale_fixed':True,'isolated_no_external_interfaces':True,'isolated_sensitive_host_mounts_absent':True,'isolated_no_pam_namespace_config':True,'isolated_no_systemd_journal_login_services_or_sockets':True,'isolated_perl_modules_absent':True,'accept_dns_privilege_conditions_not_tested':True}
def guarded_exercise(eng,arc,tag,pr,rec,c,proof,cleanup_end):
    need(rec.get('terminal_overlay',{}).get('status')=='RAW_BASE_RETAINED_EXACT_OCI_WHITEOUTS_PROVEN_ACTUAL_MERGED_RUNTIME_REQUIRED' and rec['terminal_overlay']['raw_inherited_manager_bytes_present'] is True and rec['terminal_overlay']['no_non_app_resurrection'] is True and len(rec['terminal_overlay']['whiteouts'])==8,'runtime_terminal_overlay_unproven')
    name='lentaro-e217-pr141-runtime';nonce=os.urandom(16).hex();cid=None;loaded=False;bound=False;load_uncertain=False;creation_uncertain=False
    need(eng.absent('image',tag) and eng.absent('container',name) and all(eng.absent('image',digest) for digest in dict.fromkeys((rec['config']['digest'],rec['root_descriptor']['digest'],rec['selected']['digest']))),'preexisting_runtime')
    scope_env=['LANG=C.UTF-8','LC_ALL=C.UTF-8'];need(not any(x.split('=',1)[0] in ('LANG','LC_ALL') for x in c['Env']),'fixture_locale_override_conflict')
    # Moby docker-v29.9.3 daemon/commit.go merge lines 40-59 appends image env to explicit user env.
    container_config={**c,'Env':scope_env+c['Env']}
    proof['runtime_cleanup']='UNVERIFIED';proof['runtime_objects']={'name':name,'tag':tag,'owner_label':nonce}
    try:
        # Exact archive path in private spool, rehash before passing content and after; no registry.
        need(h(arc)==rec['archive_sha256'],'archive_load_pin')
        load_uncertain=True
        with arc.open('rb') as fd:eng.call(['image','load','--input','/dev/stdin'],fd=fd,seconds=120,cap=16384);loaded=True
        load_uncertain=False
        image_binding(eng,tag,rec,c);bound=True
        args=['container','create','--pull=never','--platform=linux/amd64','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=180','--memory=1g','--memory-swap=1g','--cpus=1','--ipc=none','--cgroupns=private','--user=node','--env','LANG=C.UTF-8','--env','LC_ALL=C.UTF-8','--restart=no','--stop-timeout=2','--tmpfs','/tmp:rw,nosuid,nodev,size=67108864','--tmpfs','/app/.next/cache:rw,nosuid,nodev,size=33554432,uid=1000,gid=1000','--interactive','--attach','stdin','--attach','stdout','--attach','stderr','--entrypoint','node','--label='+OWN+'='+nonce,'--name='+name,tag,'-']
        creation_uncertain=True
        _,o,e=eng.call(args,seconds=12);need(not e and re.fullmatch(rb'[0-9a-f]{64}\n?',o),'unknown_create_outcome');cid=o.strip().decode();creation_uncertain=False
        proof['runtime_objects']['cid']=cid
        runtime_view(eng,cid,name,tag,nonce,rec,container_config)
        bad={**rec,'selected':{**rec['selected'],'digest':'sha256:'+'0'*64}}
        try:runtime_view(eng,cid,name,tag,nonce,bad,container_config)
        except v.Hold as ex:need(str(ex)=='container_selected_manifest','negative_control_failed')
        else:raise v.Hold('negative_control_failed')
        runtime_view(eng,cid,name,tag,nonce,rec,container_config)
        with (D/'guarded-smoke.cjs').open('rb') as fd:
            rc,o,e=eng.call(['container','start','--attach','--interactive',cid],fd=fd,seconds=120,cap=8192,allowed=(0,1))
        if rc==1:
            # Accept a finite diagnostic checkpoint only from the typed owned exited container.
            container_own(eng,cid,name,tag,nonce)
            need(eng.vals(['container','inspect'],['.State.Status','.State.ExitCode','.State.OOMKilled','(not .State.Error)'],cid)==['exited',1,False,True] and not o,'smoke_failure_unverified')
            hit=re.fullmatch(rb'ISOLATED_CHECK_HOLD:(compiled_identity|merged_managers|kernel_isolation|sensitive_mounts|fixture_locale|pam_namespace_config|local_services_sockets|perl_module_absence|app_tree_signatures|worker_guard|compiled_blocked_http_media|malformed_mode_guard|live_negative_control)\r?\n',e)
            need(hit is not None,'smoke_failure_unverified');raise v.Hold('isolated_'+hit[1].decode('ascii'))
        need(not e,'smoke_stderr');s=json.loads(o)
        need(s==smoke_expected(pr),'runtime_smoke')
        runtime_view(eng,cid,name,tag,nonce,rec,container_config,post=True)
        need(h(arc)==rec['archive_sha256'],'archive_changed');return s
    finally:
        # Reserve time for exact owned cleanup even if work deadline passed. Never infer safe cleanup from absence alone after uncertain mutation.
        previous_deadline=eng.deadline;eng.deadline=min(cleanup_end,time.monotonic()+35)
        if cid is not None:
            container_own(eng,cid,name,tag,nonce)
            if one(eng,['container','inspect'],'.State.Running',cid):eng.call(['container','stop','--time=2',cid],seconds=5)
            container_own(eng,cid,name,tag,nonce)
            need(one(eng,['container','inspect'],'.State.Running',cid) is False,'cleanup_running')
            eng.call(['container','rm',cid],seconds=5)
            need(eng.absent('container',cid) and eng.absent('container',name),'cleanup_container')
        else:need(eng.absent('container',name),'ambiguous_create')
        if loaded and bound:
            image_binding(eng,tag,rec,c);eng.call(['image','rm','--no-prune',tag],seconds=10)
        need(eng.absent('image',tag),'cleanup_image_or_ambiguous_load')
        need(not load_uncertain and not creation_uncertain and (bound or not loaded),'ambiguous_runtime_mutation')
        proof['runtime_cleanup']='OWNED_OBJECTS_ABSENT';eng.deadline=previous_deadline

# Exact E228 native-proven namespace commands/parsers, reused unchanged.
import re
from contract import need
PG_NS_SCRIPT="set -eu; printf 'ID '; stat -Lc '%d:%i' /proc/self/ns/net; printf 'FLAGS '; cat /sys/class/net/lo/flags; printf 'INTERFACES\\n'; ls -1 /sys/class/net; printf 'V4\\n'; cat /proc/net/route; printf 'V6\\n'; cat /proc/net/ipv6_route; printf 'END\\n'"
APP_NS_SCRIPT="""const fs=require('node:fs'),os=require('node:os');
const s=fs.statSync('/proc/self/ns/net',{bigint:true});
const addrs=Object.values(os.networkInterfaces()).flat();
if(!addrs.some(a=>a.address==='127.0.0.1'&&a.internal===true)||!addrs.every(a=>a.internal===true&&['127.0.0.1','::1'].includes(a.address)))process.exit(2);
const read=p=>fs.readFileSync(p,'ascii');
process.stdout.write('ID '+s.dev+':'+s.ino+'\\nFLAGS '+read('/sys/class/net/lo/flags')+'INTERFACES\\n'+fs.readdirSync('/sys/class/net').sort().join('\\n')+'\\nV4\\n'+read('/proc/net/route')+'V6\\n'+read('/proc/net/ipv6_route')+'END\\n');"""

def parse_namespace(raw):
    need(type(raw) is bytes and 0<len(raw)<=16384,'NS_OUTPUT_BOUND');lines=raw.decode('ascii','strict').splitlines()
    need(len(lines)>=7 and re.fullmatch(r'ID [0-9]{1,20}:[0-9]{1,20}',lines[0]) and re.fullmatch(r'FLAGS 0x[0-9a-fA-F]{1,8}',lines[1]) and int(lines[1].split()[1],16)&9==9,'LOOPBACK_IDENTITY')
    need(lines[2:5]==['INTERFACES','lo','V4'] and lines.count('V6')==1 and lines[-1]=='END','LOOPBACK_ONLY_INTERFACES')
    idx=lines.index('V6');v4=lines[5:idx];v6=lines[idx+1:-1]
    need(v4 and v4[0].split()==['Iface','Destination','Gateway','Flags','RefCnt','Use','Metric','Mask','MTU','Window','IRTT'],'IPV4_ROUTE_SHAPE')
    for row in v4[1:]:
        a=row.split();need(len(a)==11 and a[0]=='lo' and all(re.fullmatch(r'[0-9a-fA-F]{8}',a[i]) for i in (1,2,7)) and re.fullmatch(r'[0-9a-fA-F]{4}',a[3]) and all(x.isdigit() for x in (a[4],a[5],a[6],a[8],a[9],a[10])),'IPV4_LOOPBACK_ROUTE')
        need(a[1]!='00000000' or a[7]!='00000000','IPV4_DEFAULT_ROUTE')
    for row in v6:
        a=row.split();need(len(a)==10 and a[-1]=='lo' and all(re.fullmatch(r'[0-9a-fA-F]{32}',a[i]) for i in (0,2,4)) and all(re.fullmatch(r'[0-9a-fA-F]{2}',a[i]) for i in (1,3)) and all(re.fullmatch(r'[0-9a-fA-F]{8}',a[i]) for i in (5,6,7,8)),'IPV6_LOOPBACK_ROUTE')
        # Linux may list the unreachable ::/0 reject sentinel on lo. It is not a usable default.
        if a[0]=='0'*32 and a[1]=='00':need(a[4]=='0'*32 and int(a[8],16)&0x200 and not(int(a[8],16)&2),'IPV6_USABLE_DEFAULT')
    dev,inode=map(int,lines[0].split()[1].split(':'));need(dev>0 and inode>0,'NAMESPACE_ID_SHAPE');return dev,inode

def same_namespace(pg,app):
    p=parse_namespace(pg);a=parse_namespace(app);need(p==a,'NATIVE_SHARED_ISOLATED_NETNS');return p


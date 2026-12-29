type ProbeConnection={connect():Promise<unknown>;ping():Promise<string>;disconnect(reconnect?:boolean):void};
export type AdminRedisProbe={redis:'REACHABLE'|'UNAVAILABLE'|'UNKNOWN';redisObservedAt:string|null;redisLatencyMs:number|null};

// A finite, one-use socket and one PING only. No BullMQ initialization (which
// can create queue keys), no key access, no implicit replay, no long retries.
// Time includes connection establishment and PING, not just Redis execution.
export async function probeAdminRedis(make:()=>ProbeConnection,budgetMs=1500):Promise<AdminRedisProbe> {
  let connection:ProbeConnection;
  try {connection=make();} catch {return {redis:'UNKNOWN',redisObservedAt:null,redisLatencyMs:null};}
  const began=performance.now();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('REDIS_PROBE_TIMEOUT')),budgetMs);});
  let retired=false;
  try {
    const work=(async()=>{
      await connection.connect();
      if(retired)throw new Error('REDIS_PROBE_RETIRED');
      const pong=await connection.ping();
      if(retired||pong!=='PONG'||performance.now()-began>budgetMs)throw new Error('REDIS_PROBE_NOT_CONFIRMED');
    })();
    await Promise.race([work,timeout]);
    return {redis:'REACHABLE',redisObservedAt:new Date().toISOString(),redisLatencyMs:Math.round((performance.now()-began)*10)/10};
  } catch {
    return {redis:'UNAVAILABLE',redisObservedAt:new Date().toISOString(),redisLatencyMs:null};
  } finally {
    retired=true;
    clearTimeout(timer);
    try {connection.disconnect(false);} catch { /* do not expose connection details */ }
  }
}

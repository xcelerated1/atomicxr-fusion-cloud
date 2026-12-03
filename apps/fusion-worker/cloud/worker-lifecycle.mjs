// Opt-in telemetry/control for the SAME worker and queue. Default/Desktop execution is unchanged.
export function cloudLifecycle({mode,runId,workerId,idleSeconds=120,report=async()=>{},now=Date.now}={}){
 const enabled=mode==='on-demand';if(enabled&&(!/^[a-zA-Z0-9_-]{1,160}$/.test(runId??'')||!/^[a-zA-Z0-9_-]{1,120}$/.test(workerId??'')))throw Error('On-demand worker requires an allocation run ID and worker identity');
 let idleAt=now(),job=null,lastJob=null,lastError=null;
 const emit=async phase=>{if(!enabled)return;try{await report({version:1,runId,workerId,phase,at:now(),jobId:job?.id??null,attempt:job?.attempt??null,lastJobId:lastJob?.id??null,lastAttempt:lastJob?.attempt??null})}catch{lastError='Lifecycle report unavailable; provider controller must use its startup/time budget'};};
 return{enabled,async started(){await emit('idle')},async idle(){await emit('idle');return enabled&&now()-idleAt>=Math.max(1,Number(idleSeconds)||120)*1000},async claimed(value){job={id:value.id,attempt:value.attempt};await emit('busy')},async settled(){lastJob=job;job=null;idleAt=now();await emit('idle')},async exiting(){await emit('exiting')},reportError(){return lastError}};
}

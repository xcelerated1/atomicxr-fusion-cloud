// Shared strict body validation. Existing authenticated worker route must call this AFTER its token check.
export function lifecycleReport(body,allocation,now=Date.now()){
 if(!allocation||allocation.version!==1||!['launching','running'].includes(allocation.phase))throw Error('No active Cloud allocation accepts this report');
 if(body?.version!==1||body.workerId!==allocation.workerId||body.runId!==allocation.runId)throw Error('Worker identity or allocation run has been replaced');
 if(!['idle','busy','exiting'].includes(body.phase))throw Error('Invalid Cloud lifecycle phase');
 const pair=(id,attempt)=>id==null&&attempt==null?{id:null,attempt:null}:typeof id==='string'&&/^[a-zA-Z0-9_-]{1,120}$/.test(id)&&Number.isSafeInteger(attempt)&&attempt>0?{id,attempt}:(()=>{throw Error('Invalid Cloud lifecycle job attempt')})();
 const job=pair(body.jobId,body.attempt),last=pair(body.lastJobId,body.lastAttempt);if(body.phase==='busy'&&!job.id)throw Error('Busy Cloud report requires an actual assigned job attempt');if(body.phase!=='busy'&&job.id)throw Error('Idle Cloud report cannot claim a running job');
 return{version:1,runId:allocation.runId,workerId:allocation.workerId,phase:body.phase,at:now,jobId:job.id,attempt:job.attempt,lastJobId:last.id,lastAttempt:last.attempt};
}
export function lifecycleJobMatches(report,job,{last=false}={}){
 const id=last?report.lastJobId:report.jobId,attempt=last?report.lastAttempt:report.attempt;
 return Boolean(id&&job?.id===id&&job.attempts===attempt&&job.workerId===report.workerId&&(last?['RUNNING','SUCCEEDED','FAILED','CANCELED'].includes(job.status):job.status==='RUNNING'));
}

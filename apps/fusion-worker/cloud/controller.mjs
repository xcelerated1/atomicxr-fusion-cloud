// Provider-neutral lifecycle around the existing queue. `readQueue` must read authoritative staff/server state.
// The controller NEVER claims, enqueues, copies, approves or publishes a processing job.
export async function reconcileCloud({provider,store,plan,bootstrap,readQueue,approved=false,execute=false,now=Date.now(),idleMs=120_000,startupMs=15*60_000}){
 if(typeof readQueue!=='function')throw Error('Authoritative existing-queue reader is required');
 return store.exclusive(async tx=>{
  let state=await tx.read();if(state&&(state.version!==1||state.scope!==plan.scope||state.provider!==provider.name))throw Error('Cloud lifecycle state does not match this provider allocation');
  const queueState=async()=>{const snapshot=await readQueue(state);if(!snapshot||typeof snapshot.eligibleWork!=='boolean')throw Error('Queue availability is unknown; no provider mutation permitted');return snapshot;};
  const owned=await provider.inventory(plan.scope);if(owned.length>1)throw Error('Multiple owned workers require reconciliation; no further launch or termination performed');
  if(!state&&owned.length)throw Error('Owned resource has no durable launch receipt; reconcile ownership before adoption');
  if(state?.phase==='launching'&&!state.instanceId){
   if(!owned.length)return{phase:'launch-unconfirmed',reason:'Prior provider create result is unknown; will recheck inventory without another create request'};
   state={...state,phase:'running',instanceId:owned[0].id};await tx.write(state);
  }
  if(state?.instanceId){
   const instance=owned.find(i=>i.id===state.instanceId)??await provider.status(state.instanceId);
   if(!instance){await tx.write({...state,phase:'stopped',stoppedAt:now,stopReason:'Provider instance no longer exists'});return{phase:'stopped',reason:'Existing queue recovery retains the same job ID/attempt protections'};}
   if(state.phase==='stopped')throw Error('Stopped allocation still owns a live resource; manual reconciliation required');
   // The already approved runtime deadline does not depend on website/database availability.
   if(now>=state.deadlineAt){const reason='Approved compute/time envelope expired; existing queue heartbeat recovery retains the same job';if(!execute)return{phase:'would-stop',instanceId:state.instanceId,reason};state={...state,phase:'stopping',stopReason:reason};await tx.write(state);await provider.reap(state.instanceId,plan.scope,{confirmed:true});await tx.write({...state,phase:'stopped',stoppedAt:now});return{phase:'stopped',reason};}
   const queue=await queueState();
   const report=queue.worker;
   const fresh=report?.workerId===plan.workerId&&report.runId===state.runId&&Number.isFinite(report.at)&&now-report.at>=0&&now-report.at<=90_000;
   const observedJob=report?.jobId??report?.lastJobId,observedAttempt=report?.attempt??report?.lastAttempt;
   if(fresh&&observedJob&&Number.isSafeInteger(observedAttempt)&&observedAttempt>0){state={...state,jobId:observedJob,attempt:observedAttempt};await tx.write(state);}
   const terminal=state.jobId&&queue.job?.id===state.jobId&&queue.job?.attempts===state.attempt&&((queue.job.workerId===plan.workerId&&['SUCCEEDED','FAILED','CANCELED'].includes(queue.job.status))||(!queue.job.workerId&&queue.job.status==='QUEUED'&&fresh&&report.lastJobId===state.jobId&&report.lastAttempt===state.attempt));
   const idle=fresh&&!report.jobId&&['idle','exiting'].includes(report.phase);
   let reason=null;
   if(terminal&&idle)reason='Existing job reached '+queue.job.status+' and worker is idle';
   else if(!state.jobId&&idle&&now-(state.idleSince??now)>=idleMs)reason='No eligible job was claimed before idle deadline';
   else if(!fresh&&!state.jobId&&now-state.createdAt>=startupMs)reason='Worker did not register within startup deadline';
   if(idle&&!state.idleSince){state={...state,idleSince:now};await tx.write(state)}else if(!idle&&state.idleSince){state={...state,idleSince:null};await tx.write(state)}
   if(!reason)return{phase:'running',instanceId:state.instanceId,jobId:state.jobId??null,attempt:state.attempt??null,reason:fresh?'Worker registered on existing queue':'Waiting for authenticated worker registration'};
   if(!execute)return{phase:'would-stop',instanceId:state.instanceId,reason};
   state={...state,phase:'stopping',stopReason:reason};await tx.write(state);await provider.reap(state.instanceId,plan.scope,{confirmed:true});await tx.write({...state,phase:'stopped',stoppedAt:now});return{phase:'stopped',reason};
  }
  if(state?.phase==='stopped')return{phase:'stopped',reason:'Allocation completed; a new explicit allocation identity is required before reuse'};
  const queue=await queueState();
  if(!queue.eligibleWork)return{phase:'idle',reason:'Existing queue has no eligible work; no compute launched'};
  if(!execute||!approved)return{phase:'prepared',plan,reason:'Provider provisioning requires the reviewed resource/cost authorization'};
  state={version:1,provider:provider.name,scope:plan.scope,phase:'launching',runId:plan.workerId+'-'+now,createdAt:now,deadlineAt:now+plan.maximumHours*3600_000,workerId:plan.workerId,approvedPlan:plan};
  const userData=await bootstrap(state); // Known local validation must succeed before an uncertain-create intent is persisted.
  await tx.write(state);
  let instance;try{instance=await provider.launch(plan,{approved:true,userData})}catch(error){if(error?.noCreate===true)await tx.write({...state,phase:'preflight-failed',lastError:'No compute instance was created; provider/configuration validation failed.'});throw error;}
  state={...state,phase:'running',instanceId:instance.id};await tx.write(state);return{phase:'running',instanceId:instance.id,workerId:plan.workerId};
 });
}

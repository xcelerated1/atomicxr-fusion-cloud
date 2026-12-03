// Existing FUSION queue/worker, disposable compute only. Never creates processing jobs or storage buckets.
import { createHash } from 'node:crypto';
const origin='https://api.digitalocean.com';
export const ownershipTag=scope=>'fusion-'+createHash('sha256').update(String(scope)).digest('hex').slice(0,24);
const safe=value=>typeof value==='string'&&/^[a-z0-9-]{1,100}$/.test(value);
export class DigitalOceanProvider {
 constructor({token,fetchImpl=fetch,timeoutMs=30_000}={}){this.token=token;this.fetch=fetchImpl;this.timeoutMs=timeoutMs;this.name='digitalocean';}
 async request(method,route,body){
  if(!this.token)throw Error('DigitalOcean management credential is unavailable; no compute was provisioned');
  const response=await this.fetch(origin+route,{method,redirect:'error',signal:AbortSignal.timeout(this.timeoutMs),headers:{authorization:'Bearer '+this.token,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  if(!response.ok)throw Object.assign(Error('DigitalOcean '+method+' failed with HTTP '+response.status+'; credentials and provider response withheld'),{status:response.status});
  return response.status===204?{}:response.json();
 }
 async sizes(){let all=[];for(let page=1;page<=20;page++){const r=await this.request('GET','/v2/sizes?per_page=200&page='+page);all.push(...r.sizes);if(r.sizes.length<200)return all;}throw Error('Provider size inventory exceeded bounded pagination');}
 async inventory(scope){const tag=ownershipTag(scope),found=[];for(let page=1;page<=20;page++){const r=await this.request('GET','/v2/droplets?tag_name='+tag+'&per_page=200&page='+page);found.push(...r.droplets.filter(d=>d.tags?.includes(tag)));if(r.droplets.length<200)return found.map(d=>this.metadata(d));}throw Error('Provider inventory exceeded bounded pagination');}
 metadata(d){return{id:String(d.id),name:d.name,status:d.status,tags:d.tags??[],memoryMiB:d.memory,cpuCores:d.vcpus,diskGB:d.disk,size:d.size_slug,region:d.region?.slug,createdAt:d.created_at};}
 async status(id){if(!/^\d+$/.test(String(id)))throw Error('Invalid compute instance identity');try{return this.metadata((await this.request('GET','/v2/droplets/'+id)).droplet)}catch(e){if(e.status===404)return null;throw e}}
 plan({scope,region,size,workerImage,workerId,maximumHours=8,maximumComputeUsd=4,maximumHourlyUsd=0.5},sizeInfo){
  if(!safe(region)||!safe(size)||!safe(workerId)||typeof scope!=='string'||!scope)throw Error('Invalid on-demand scope, region, size or worker identity');
  if(!/^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(workerImage??''))throw Error('Select the reviewed FUSION worker image by immutable sha256 digest');
  if(!sizeInfo?.available||sizeInfo.slug!==size||!sizeInfo.regions?.includes(region))throw Error('Requested compute size is unavailable in the selected region');
  const hourly=Number(sizeInfo.price_hourly),hours=Number(maximumHours),ceiling=Number(maximumComputeUsd);
  if(!Number.isFinite(hourly)||hourly<=0||hourly>maximumHourlyUsd||!Number.isFinite(hours)||hours<=0||hours>24||!Number.isFinite(ceiling)||ceiling<=0||hourly*hours>ceiling+1e-9)throw Error('Live provider quote exceeds the approved compute/time envelope');
  if(sizeInfo.memory<65536||sizeInfo.disk<200||sizeInfo.vcpus<8)throw Error('Selected independent Cloud worker requires at least64GiB RAM,8vCPU and200GB workspace');
  return{provider:this.name,scope,region,size,workerImage,workerId,ownershipTag:ownershipTag(scope),maximumHours:hours,maximumComputeUsd:ceiling,quotedHourlyUsd:hourly,quotedMaximumComputeUsd:hourly*hours,memoryMiB:sizeInfo.memory,cpuCores:sizeInfo.vcpus,diskGB:sizeInfo.disk,additionalCosts:'Provider traffic/taxes and any retained volumes are outside compute quote; none provisioned by this adapter',requiresResourceAuthorization:true,spendCapGuaranteed:false,terminationRequirement:'Existing always-on control host must reconcile and DELETE owned Droplet. VM power-off does not stop billing; provider/control-host outages can exceed the compute budget target.'};
 }
 async launch(plan,{approved=false,userData}={}){
  let createRequested=false;try{
  if(!approved)throw Error('Resource/cost authorization is required before provisioning');
  if(typeof userData!=='string'||!userData.startsWith('#cloud-config\n'))throw Error('Reviewed worker bootstrap is required');
  const existing=await this.inventory(plan.scope);if(existing.length>1)throw Error('Multiple owned workers require reconciliation; no new worker launched');if(existing.length)return existing[0];
  const size=(await this.sizes()).find(s=>s.slug===plan.size),live=this.plan({...plan,maximumHourlyUsd:plan.quotedHourlyUsd},size);
  if(live.memoryMiB!==plan.memoryMiB||live.cpuCores!==plan.cpuCores||live.diskGB!==plan.diskGB)throw Error('Provider resource shape changed after approval; request a fresh quote before provisioning');
  createRequested=true;const result=await this.request('POST','/v2/droplets',{name:plan.workerId,region:plan.region,size:plan.size,image:'ubuntu-24-04-x64',backups:false,ipv6:false,monitoring:true,tags:['atomicxr-fusion',plan.ownershipTag],user_data:userData});return this.metadata(result.droplet);
  }catch(error){if(!createRequested&&error&&typeof error==='object')error.noCreate=true;throw error;}
 }
 async reap(id,scope,{confirmed=false}={}){if(!confirmed)throw Error('A verified lifecycle decision is required before terminating owned compute');const instance=await this.status(id);if(!instance)return{deleted:true,alreadyAbsent:true};if(!instance.tags.includes(ownershipTag(scope)))throw Error('Refusing to terminate compute outside this FUSION allocation');await this.request('DELETE','/v2/droplets/'+id);return{deleted:true,id:String(id)};}
}

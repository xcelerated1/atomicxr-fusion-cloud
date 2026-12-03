import type {CloudPlan,DigitalOceanProvider} from './providers/digitalocean.mjs';
import type {AllocationState,FileState} from './state.mjs';
export interface CloudReport {version:1;runId:string;workerId:string;phase:'idle'|'busy'|'exiting';at:number;jobId:string|null;attempt:number|null;lastJobId:string|null;lastAttempt:number|null}
export interface QueueSnapshot {eligibleWork:boolean;worker?:CloudReport|null;job?:{id:string;workerId:string|null;attempts:number;status:string}|null}
export interface Reconciliation {phase:string;instanceId?:string;jobId?:string|null;attempt?:number|null;workerId?:string;reason?:string;plan?:CloudPlan}
export function reconcileCloud(options:{provider:DigitalOceanProvider;store:FileState;plan:CloudPlan;bootstrap:(state:AllocationState)=>string|Promise<string>;readQueue:(state:AllocationState|null)=>Promise<QueueSnapshot>;approved?:boolean;execute?:boolean;now?:number;idleMs?:number;startupMs?:number}):Promise<Reconciliation>;

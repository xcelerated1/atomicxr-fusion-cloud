import type {CloudPlan} from './providers/digitalocean.mjs';
export interface AllocationState {version:1;provider:string;scope:string;workerId:string;phase:string;runId:string;createdAt:number;deadlineAt:number;approvedPlan?:CloudPlan;instanceId?:string;jobId?:string;attempt?:number;idleSince?:number|null;lastError?:string;stopReason?:string;stoppedAt?:number}
export interface StateTransaction {read():Promise<AllocationState|null>;write(state:AllocationState):Promise<void>}
export class FileState {constructor(file:string);file:string;lock:string;exclusive<T>(work:(transaction:StateTransaction)=>Promise<T>):Promise<T>}

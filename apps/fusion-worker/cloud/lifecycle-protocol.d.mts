import type {CloudReport} from './controller.mjs';
import type {AllocationState} from './state.mjs';
export function lifecycleReport(body:unknown,allocation:AllocationState|null,now?:number):CloudReport;
export function lifecycleJobMatches(report:CloudReport,job:{id:string;attempts:number;workerId:string|null;status:string}|null,options?:{last?:boolean}):boolean;

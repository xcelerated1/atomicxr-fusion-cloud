import type {CloudPlan} from './providers/digitalocean.mjs';
export function cloudBootstrap(plan:CloudPlan,options?:{runId?:string;workerToken?:string;server?:string}):string;

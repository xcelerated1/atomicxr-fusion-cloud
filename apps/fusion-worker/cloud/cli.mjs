#!/usr/bin/env node
// Private operator CLI. No default mutation, secrets never appear in plan/status output.
import {readFile} from'node:fs/promises';import path from'node:path';import{pathToFileURL,fileURLToPath}from'node:url';
import{DigitalOceanProvider}from'./providers/digitalocean.mjs';import{FileState}from'./state.mjs';import{cloudBootstrap}from'./bootstrap.mjs';import{reconcileCloud}from'./controller.mjs';
export async function cloudCommand(args,env=process.env,runtime={}){
 const [action,...flags]=args;if(!['inventory','plan','reconcile'].includes(action))throw Error('Use inventory, plan or reconcile with --config <private.json>');
 const options={};for(let n=0;n<flags.length;n++){const f=flags[n];if(f==='--execute-approved')options.execute=true;else if(['--config','--queue-reader'].includes(f)&&flags[n+1]&&!flags[n+1].startsWith('--'))options[f.slice(2)]=flags[++n];else throw Error('Unknown/incomplete Cloud control argument')}
 if(!options.config)throw Error('Private Cloud configuration is required');const cfg=JSON.parse(await readFile(path.resolve(options.config),'utf8'));if(cfg.provider!=='digitalocean')throw Error('Select the implemented DigitalOcean adapter; other providers have not been validated');
 if(options.execute&&(runtime.platform??process.platform)!=='linux')throw Error('Actual compute lifecycle must run on the existing always-on Linux control host; office is optional');
 const provider=runtime.provider??new DigitalOceanProvider({token:env.DIGITALOCEAN_ACCESS_TOKEN??env.DIGITALOCEAN_TOKEN??env.DO_API_TOKEN});
 if(action==='inventory')return{provider:provider.name,instances:await provider.inventory(cfg.scope),providerMutations:false};
 const freshPlan=async()=>{const sizes=await provider.sizes();return provider.plan(cfg,sizes.find(s=>s.slug===cfg.size))};
 if(action==='plan')return{phase:'prepared',plan:await freshPlan(),providerMutations:false,credentialAvailable:true};
 if(!cfg.stateFile)throw Error('Durable private allocation state path is required');
 const store=runtime.store??new FileState(cfg.stateFile),saved=await store.exclusive(tx=>tx.read());
 const plan=saved?saved.approvedPlan:await freshPlan();
 if(!plan||saved&&(plan.scope!==saved.scope||plan.workerId!==saved.workerId||plan.provider!==saved.provider))throw Error('Existing allocation requires its original durable approved plan; no fresh catalog is needed or substituted for cleanup');
 const readQueue=async state=>{if(runtime.readQueue)return runtime.readQueue({state,plan});if(!options['queue-reader'])throw Error('An authoritative existing FUSION queue reader is required; a static snapshot cannot trigger paid compute');const connector=await import(pathToFileURL(path.resolve(options['queue-reader'])));if(typeof connector.readQueue!=='function')throw Error('Queue reader must export readQueue and use existing server ownership checks');return connector.readQueue({state,plan})};
 return reconcileCloud({provider,store,plan,readQueue,execute:options.execute===true,approved:options.execute===true,now:runtime.now??Date.now(),bootstrap:state=>cloudBootstrap(plan,{runId:state.runId,workerToken:env.FUSION_WORKER_TOKEN,server:cfg.server})});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){cloudCommand(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{console.error(error.message);process.exitCode=1})}

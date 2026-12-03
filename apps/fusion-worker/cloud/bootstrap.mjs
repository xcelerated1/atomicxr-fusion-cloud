// The VM receives ONLY the existing FUSION worker credential, never the provider management key.
const quote=s=>"'"+String(s).replaceAll("'","'\\''")+"'";
export function cloudBootstrap(plan,{runId,workerToken,server='https://atomicxr.com'}={}){
 if(!workerToken||/[\r\n]/.test(workerToken))throw Error('A private existing worker credential is required');
 const url=new URL(server);if(url.protocol!=='https:'||url.username||url.password)throw Error('Worker server must be a credential-free HTTPS origin');
 if(!/^[a-zA-Z0-9_-]{1,160}$/.test(runId??''))throw Error('Invalid allocation run ID');
 const workerConfig={mode:'cloud',server:url.origin,nodeodm:'http://127.0.0.1:3000',workDir:'/var/fusion/jobs',engineDataDir:'/var/www/data',workerId:plan.workerId,workDiskLimitGB:Math.floor(plan.diskGB*0.8),pollSeconds:15};
 const env=['FUSION_WORKER_TOKEN='+workerToken,'FUSION_WORKER_CONFIG=/etc/fusion/config.json','FUSION_LIFECYCLE_MODE=on-demand','FUSION_WORKER_RUN_ID='+runId,'FUSION_WORKER_IDLE_SECONDS=120','FUSION_WORK_DIR=/var/fusion/jobs','FUSION_MAX_PHOTOS=0','FUSION_MAX_GB=0'];
 const config64=Buffer.from(JSON.stringify(workerConfig)).toString('base64'),env64=Buffer.from(env.join('\n')+'\n').toString('base64');
 const run=['docker','run','--rm','--name','fusion-on-demand','--network','host','--cpus',String(plan.cpuCores),'--memory',String(plan.memoryMiB)+'m','--memory-swap',String(plan.memoryMiB)+'m','--env-file','/etc/fusion/worker.env','-v','/etc/fusion/config.json:/etc/fusion/config.json:ro','-v','/var/lib/fusion/jobs:/var/fusion/jobs','-v','/var/lib/fusion/nodeodm:/var/www/data',plan.workerImage].map(quote).join(' ');
 const script=['#!/bin/bash','set -euo pipefail',"trap 'shutdown -h now' EXIT","install -d -m700 /etc/fusion /var/lib/fusion/jobs /var/lib/fusion/nodeodm",`printf %s ${quote(config64)} | base64 -d > /etc/fusion/config.json`,`printf %s ${quote(env64)} | base64 -d > /etc/fusion/worker.env`,'chmod 600 /etc/fusion/config.json /etc/fusion/worker.env','apt-get update','DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends docker.io','systemctl enable --now docker',run,'# Controller must DELETE its owned allocation: powered-off Droplets are still billable.'].join('\n');
 // cloud-init runs the bounded worker in its own systemd unit; Docker/worker exit is not claimed to stop billing.
 return '#cloud-config\nwrite_files:\n  - path: /usr/local/sbin/fusion-cloud-worker\n    permissions: "0700"\n    encoding: b64\n    content: '+Buffer.from(script).toString('base64')+'\nruncmd:\n  - [systemd-run, --unit=fusion-on-demand, /usr/local/sbin/fusion-cloud-worker]\n';
}

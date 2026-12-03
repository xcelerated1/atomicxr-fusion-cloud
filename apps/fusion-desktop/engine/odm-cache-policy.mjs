// Native ODM image-cache compatibility. No cache payload is removed or rewritten.
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
const stages=['dataset','split','merge','opensfm','openmvs','odm_filterpoints','odm_meshing','mvs_texturing','odm_georeferencing','odm_dem','odm_orthophoto','odm_report','odm_postprocess'];
// Image resolution affects undistortion even when native ODM maps ortho resolution later.
const defaults={'orthophoto-resolution':5,'pc-quality':'medium','ignore-gsd':false,'feature-quality':'high','feature-type':'dspsift','min-num-features':10000,'matcher-type':'flann','matcher-neighbors':0,'matcher-order':0,'sfm-algorithm':'incremental','force-gps':false,'use-fixed-camera-params':false,'rolling-shutter':false,'rolling-shutter-readout':0};
const stageIndex=value=>stages.indexOf(Array.isArray(value)?value[0]:value);
const flag=value=>value===true||value==='true';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function profile(options,native=false){
 const result={};
 for(const[key,fallback]of Object.entries(defaults)){
  const name=native?key.replaceAll('-','_'):key;
  if(native&&!Object.hasOwn(options,name))throw Error('Incomplete native image-profile history');
  const value=options[name]??fallback;
  result[key]=typeof fallback==='number'?Number(value):typeof fallback==='boolean'?flag(value):String(value);
  if(typeof result[key]==='number'&&!Number.isFinite(result[key]))throw Error('Invalid image-profile history');
 }
 return result;
}
function load(file){try{return JSON.parse(readFileSync(file,'utf8'))}catch{return null}}
function fingerprint(dataset){
 const config=path.join(dataset,'opensfm/config.yaml'),done=path.join(dataset,'opensfm/undistorted/nominal_done.txt');
 if(!existsSync(config)||!existsSync(done))return null;
 const s=statSync(done);return{configSha256:createHash('sha256').update(readFileSync(config)).digest('hex'),doneBytes:s.size,doneMtimeMs:s.mtimeMs};
}
const error=detail=>Error(`ODM image cache cannot be reused safely: ${detail}. Existing originals and outputs were retained. For changed settings, resume with matching previous settings, or choose Start over to regenerate from originals. Staff diagnostic: --rerun-from opensfm (or an earlier native stage) regenerates dependent images. No automatic rerun was started.`);
export function inspectOdmImageCache({dataset,options={},rerunAll=false}){
 const root=path.resolve(dataset),receipt=path.join(root,'.fusion-odm-image-cache.json'),next=profile(options),requested=options['rerun-from']??options.rerun;
 const explicit=stages.indexOf(String(requested)),early=rerunAll||flag(options['rerun-all'])||(explicit>=0&&explicit<=stageIndex('opensfm'));
 const imageCache=existsSync(path.join(root,'opensfm/updated_config.txt'))||existsSync(path.join(root,'opensfm/undistorted'));
 const cache=imageCache||existsSync(path.join(root,'opensfm/reconstruction.json'));
 if(!cache)return{dataset:root,receipt,profile:next,source:'fresh',fresh:true,before:null};
 if(early)return{dataset:root,receipt,profile:next,source:'explicit-native-regeneration',fresh:false,before:fingerprint(root)};
 const saved=load(receipt);
 if(existsSync(receipt)&&(!saved||saved.version!==1||!saved.profile))throw error('the engine image-generation receipt is unreadable or unsupported');
 if(saved?.version===1&&saved.profile){
  if(!same(saved.profile,next))throw error('the requested image profile differs from the cache generation profile');
  // Ordinary native re-entry can finish its own partial work; this does not certify it.
  if(saved.state==='fresh-start'&&explicit<0&&!existsSync(path.join(root,'opensfm/undistorted/nominal_done.txt')))return{dataset:root,receipt,profile:next,source:'ordinary-unconfirmed-resume',fresh:false,before:null};
  const current=fingerprint(root);
  if(saved.state==='confirmed'&&current&&saved.fingerprint&&same(saved.fingerprint,current))return{dataset:root,receipt,profile:next,source:'engine-receipt',fresh:false,before:current};
  throw error('the cache configuration/completion marker changed or is incomplete');
 }
 const previous=load(path.join(root,'options.json'));let before;
 try{if(!previous||typeof previous!=='object'||Array.isArray(previous))throw Error();before=profile(previous,true)}catch{throw error('image-profile history is missing or malformed')}
 if(!same(before,next))throw error('the requested image profile differs from the previous native run');
 // A successful forced late native run can save NEW options while retaining OLD images.
 const control=previous.rerun_from??previous.rerun;
 if(!Object.hasOwn(previous,'rerun_from')&&!Object.hasOwn(previous,'rerun')||control!=null&&stageIndex(control)<0)throw error('native rerun history is missing or malformed');
 const prior=stageIndex(control);
 if(prior>stageIndex('opensfm'))throw error('a prior late native rerun has no trusted image-generation receipt');
 if(!imageCache)return{dataset:root,receipt,profile:next,source:'native-history-before-images',fresh:false,before:null};
 const mark=fingerprint(root);if(!mark)throw error('the native cache configuration/completion witness is incomplete');
 return{dataset:root,receipt,profile:next,source:'matching-native-history',fresh:false,before:mark};
}
function save(plan,state,mark){
 const temp=plan.receipt+'.'+randomUUID()+'.partial';
 try{writeFileSync(temp,JSON.stringify({version:1,profile:plan.profile,state,...mark},null,2));renameSync(temp,plan.receipt)}finally{rmSync(temp,{force:true})}
}
export function recordOdmImageCacheStart(plan){if(plan.fresh&&existsSync(plan.dataset))save(plan,'fresh-start',{})}
export function confirmOdmImageCache(plan){
 const mark=fingerprint(plan.dataset);if(!mark)throw Error('OpenSfM finished without a confirmed undistortion configuration/marker');
 if(plan.source==='explicit-native-regeneration'&&plan.before&&mark.doneBytes===plan.before.doneBytes&&mark.doneMtimeMs===plan.before.doneMtimeMs)throw Error('OpenSfM completion marker did not change; old images cannot be certified for the requested regeneration');
 save(plan,'confirmed',{fingerprint:mark});
}

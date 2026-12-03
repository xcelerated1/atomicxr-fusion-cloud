/** Shared path-free recipe persistence, with host-bound source generations. */
import {open,readFile,mkdir,rename,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {validateProject} from './timeline.mjs';
export function normalizeRecipe(input,sources){
 if(input?.schema!=='fusion-video-project/v1'||!Array.isArray(input.clips))throw Error('Unsupported editing project.');
 const data=input.clips.length?validateProject(input,sources):{schema:input.schema,name:String(input.name||'Property video').slice(0,120),width:1280,height:720,fps:30,branding:input.branding!==false,clips:[]};
 return {...data,sources:sources.filter(s=>data.clips.some(c=>c.sourceId===s.id)).map(s=>({id:s.id,name:s.name,duration:s.duration,...(s.sha256?{sha256:s.sha256,bytes:s.bytes}:{})}))};
}
export function sourceRefs(project,sources){return sources.filter(s=>project.clips.some(c=>c.sourceId===s.id)).map(s=>({id:s.id,generation:s.generation,...(s.sha256?{sha256:s.sha256,bytes:s.bytes}:{})}));}
export function fileProjectStore(file){
 return {
  async load(){try{return JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return {revision:0,project:null,sourceRefs:[]};throw e;}},
  async save(project,expectedRevision,refs){
   if(!Number.isInteger(expectedRevision)||expectedRevision<0)throw Error('Reload the project before saving.');
   await mkdir(path.dirname(file),{recursive:true});
   const lock=file+'.lock',temp=file+'.'+randomUUID()+'.tmp';let handle;
   try{handle=await open(lock,'wx');}catch(e){if(e.code==='EEXIST')throw Error('This project is being saved in another window. Retry shortly.');throw e;}
   try{
    const previous=await this.load();if(previous.revision!==expectedRevision)throw Error('This project changed in another window. Reload before saving; edits were not overwritten.');
    const record={revision:expectedRevision+1,project,sourceRefs:refs,updatedAt:new Date().toISOString()};
    const output=await open(temp,'wx');try{await output.writeFile(JSON.stringify(record,null,2));await output.sync();}finally{await output.close();}
    await rename(temp,file);return record;
   }finally{await handle.close();await rm(lock,{force:true});await rm(temp,{force:true});}
  }
 };
}


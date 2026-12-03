import {readdir} from "node:fs/promises";
import path from "node:path";
import {calibrate} from "../core/plan.mjs";
export async function estimateOdmWorkspace(dataset,{preset='complete-3d',history,options={}}={}){
 const files=(await readdir(path.join(dataset,'images'),{withFileTypes:true})).filter(f=>/\.(jpe?g|png|tiff?)$/i.test(f.name)&&!f.isDirectory());
 if(!files.length)throw Error('No reconstruction images are available to estimate working storage. Originals remain unchanged.');
 const model=calibrate(history,preset),factor=options.split?1.3:1;
 return{bytes:Math.ceil((model.diskMbPerPhoto*files.length*1.4+3000)*1e6*factor),basis:`Existing Desktop ${preset} planner, ${files.length} already-local images; ${model.source.disk}. Originals are not counted as new copies.`};
}

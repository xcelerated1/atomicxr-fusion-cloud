/** Planning estimates, not measured guarantees. Disk probes always target the actual output workspace. */
import {stat}from'node:fs/promises';import path from'node:path';

const MiB=1024**2;
const valid=n=>Number.isSafeInteger(n)&&n>0;
export function estimateVideoWorkspace({duration,width=1920,height=1080,copiedInputBytes=0,bitrateMbps}={}){
 if(!Number.isFinite(duration)||duration<=0||!Number.isFinite(width)||width<=0||!Number.isFinite(height)||height<=0||!Number.isSafeInteger(copiedInputBytes)||copiedInputBytes<0)throw Error('Video duration, dimensions and copied-input bytes are required for storage planning.');
 const rate=bitrateMbps??Math.max(10,40*width*height/(1920*1080));
 if(!Number.isFinite(rate)||rate<=0)throw Error('Invalid video output bitrate estimate.');
 const bytes=Math.ceil(copiedInputBytes+duration*rate*1e6/8*2+64*MiB);if(!valid(bytes))throw Error('Video storage estimate is not representable.');
 return{bytes,basis:`Estimate: ${rate.toFixed(1)} Mbps output with two output extents for container finalization; ${copiedInputBytes} bytes of new downloaded input copies. Existing originals excluded.`};
}
export async function estimateBlenderWorkspace({input,video,stills=2,views=[]}){
 const source=await stat(input);if(!source.isFile())throw Error('Captured model is unavailable for storage planning.');
 const width=video?.width??1920,height=video?.height??1080,frames=video?Math.ceil((video.seconds??12)*(video.fps??30)):Math.max(stills,views.length,1);
 if(![width,height,frames].every(valid))throw Error('Blender frame dimensions and count are required for storage planning.');
 const bytes=Math.ceil(source.size*6+width*height*4*frames+256*MiB);if(!valid(bytes))throw Error('Blender workspace estimate is not representable.');
 return{bytes,basis:`Conservative estimate: ${frames} RGBA frame extents, six model-size extents and256MiB scratch. Existing captured input retained.`};
}

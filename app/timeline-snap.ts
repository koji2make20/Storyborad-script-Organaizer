import {FPS,type ImageClip,type MediaCut} from './media-model';
import {getClipTransform} from './movie-render';
export function snapTimelineEdge(value:number,targets:number[],threshold:number):{value:number;snapped:number|null}{
 let result=value,distance=threshold,snapped:number|null=null;for(const target of targets){const d=Math.abs(target-value);if(d<=distance){distance=d;result=target;snapped=target;}}return{value:Math.round(result),snapped};
}
function timedClip(clip:ImageClip,start:number,end:number,layerId=clip.layerId,move=false):ImageClip{
 const offset=move?0:start-clip.start,duration=Math.max(1,end-start);
 const keyframes=clip.keyframes.filter(key=>key.frame>=offset&&key.frame<offset+duration).map(key=>({...key,frame:key.frame-offset}));
 if(clip.keyframes.length&&!keyframes.some(key=>key.frame===duration-1))keyframes.push({id:crypto.randomUUID(),frame:duration-1,transform:getClipTransform(clip,offset+duration-1)});
 return{...clip,start,duration,layerId,transform:getClipTransform(clip,offset),keyframes,...(clip.sourceStart!==undefined?{sourceStart:Math.max(0,clip.sourceStart+offset/FPS)}:{}),auto:false};
}
/** Roll neighboring exposures in this cut only. Other tracks and cut timing stay fixed. */
export function editTimelineExposure(clips:ImageClip[],cuts:MediaCut[],original:ImageClip,kind:'move'|'start'|'end',requested:number,layerId:string,threshold:number,snap=true):{clips:ImageClip[];snapped:number|null}{
 const total=Math.max(1,...cuts.map(c=>c.globalStart+c.frames)),cut=cuts.find(c=>original.start>=c.globalStart&&original.start<c.globalStart+c.frames);
 const cutStart=cut?.globalStart??0,cutEnd=cut?cut.globalStart+cut.frames:total;
 const peers=clips.filter(c=>c.id!==original.id&&c.layerId===layerId),targets=[0,total,...cuts.flatMap(c=>[c.globalStart,c.globalStart+c.frames]),...peers.flatMap(c=>[c.start,c.start+c.duration])];
 let start=original.start,end=original.start+original.duration,snapped:number|null=null;
 const edge=(value:number)=>{const match=snap?snapTimelineEdge(value,targets,threshold):{value:Math.round(value),snapped:null};snapped=match.snapped;return match.value;};
 if(kind==='move'){start=Math.max(0,Math.min(total-original.duration,Math.round(requested)));if(snap){const a=snapTimelineEdge(start,targets,threshold),b=snapTimelineEdge(start+original.duration,targets,threshold);if(a.snapped!==null&&(b.snapped===null||Math.abs(a.value-start)<=Math.abs(b.value-start-original.duration))){start=a.value;snapped=a.snapped;}else if(b.snapped!==null){start=b.value-original.duration;snapped=b.snapped;}}end=start+original.duration;}
 else if(kind==='start')start=Math.max(0,Math.min(end-1,edge(requested)));
 else end=Math.max(start+1,Math.min(total,edge(requested)));
 if(kind==='start'&&original.sourceStart!==undefined)start=Math.max(start,original.start-Math.floor(original.sourceStart*FPS));
 start=Math.max(0,Math.min(total-1,start));end=Math.max(start+1,Math.min(total,end));
 const sameTrack=layerId===original.layerId,previous=sameTrack?peers.find(c=>c.start+c.duration===original.start&&c.start>=cutStart):undefined,next=sameTrack?peers.find(c=>c.start===original.start+original.duration&&c.start+c.duration<=cutEnd):undefined;
 const within=start>=cutStart&&end<=cutEnd,fillToCutEnd=kind==='end'&&within&&end===cutEnd;
 if(within&&previous&&(kind==='start'||kind==='move'))start=Math.max(previous.start+1,start);
 if(within&&next&&!fillToCutEnd&&(kind==='end'||kind==='move'))end=Math.min(next.start+next.duration-1,end);
 if(kind==='move'){if(end-start!==original.duration){if(previous&&start===previous.start+1)end=start+original.duration;else start=end-original.duration;}}
 if(snapped!==start&&snapped!==end)snapped=null;
 const result:ImageClip[]=[];
 for(const clip of clips){
  if(clip.id===original.id){result.push(timedClip(clip,start,end,layerId,kind==='move'));continue;}
  if(fillToCutEnd&&clip.layerId===original.layerId&&clip.start>=original.start+original.duration&&clip.start<cutEnd){if(clip.start+clip.duration>cutEnd)result.push(timedClip(clip,cutEnd,clip.start+clip.duration));continue;}
  if(within&&clip.id===previous?.id&&(kind==='start'||kind==='move')){result.push(timedClip(clip,clip.start,start));continue;}
  if(within&&clip.id===next?.id&&(kind==='end'||kind==='move')){result.push(timedClip(clip,end,next.start+next.duration));continue;}
  result.push(clip);
 }
 return{snapped,clips:result};
}

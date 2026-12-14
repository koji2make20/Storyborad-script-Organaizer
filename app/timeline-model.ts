import { DEFAULT_TRANSFORM, type DesktopMediaState, type MediaAsset, type ImageClip, type CameraTrack, type MediaCut } from './media-model';

export function roundToSix(frames: number): number { return Math.ceil(Math.max(0, frames) / 6) * 6; }
export function cutsWithDurations(cuts: MediaCut[], durations: Record<string, number>): MediaCut[] {
  let cursor = 0;
  return cuts.map(cut => { const frames = durations[cut.id] ?? cut.frames; const result = {...cut,frames,globalStart:cursor}; cursor += frames; return result; });
}
/** Reorder cuts and pictures while keeping dialogue at its absolute timeline positions. */
export function reorderCutMedia(media:DesktopMediaState,before:MediaCut[],orderedIds:string[],idMap:Record<string,string>={},rowMap:Record<number,number>={}):DesktopMediaState {
  const oldById=new Map(before.map(cut=>[cut.id,cut]));
  if(!before.length||orderedIds.length!==before.length||new Set(orderedIds).size!==before.length||orderedIds.some(id=>!oldById.has(id)))return media;
  const rename=(id:string)=>idMap[id]??id;
  if(new Set(orderedIds.map(rename)).size!==before.length)return media;
  let cursor=0;
  const after=new Map(orderedIds.map(id=>{const cut=oldById.get(id)!,result={...cut,id:rename(id),globalStart:cursor};cursor+=cut.frames;return[id,result] as const;}));
  const delta=(id:string)=>after.get(id)!.globalStart-oldById.get(id)!.globalStart;
  const ownerAt=(frame:number)=>before.find(cut=>frame>=cut.globalStart&&frame<cut.globalStart+cut.frames)??(frame>=cursor?before.at(-1):before[0]);
  const mapFrame=(frame:number,owner?:MediaCut)=>{const cut=owner??ownerAt(frame);return Math.max(0,Math.round(frame+(cut?delta(cut.id):0)));};
  const cutImageStarts=Object.fromEntries(Object.entries(media.cutImageStarts??{}).filter(([id])=>oldById.has(id)).map(([id,start])=>[rename(id),Math.max(0,start+delta(id))]));
  const clips=media.clips.flatMap(clip=>{
    const group=clip.cutGroupId?oldById.get(clip.cutGroupId):undefined;
    if(group){
      const oldAnchor=media.cutImageStarts?.[group.id]??group.globalStart,newAnchor=cutImageStarts[rename(group.id)]??after.get(group.id)!.globalStart;
      return [{...clip,start:clip.start+newAnchor-oldAnchor,cutId:rename(group.id),cutGroupId:rename(group.id),auto:false}];
    }
    const end=clip.start+clip.duration,pieces:ImageClip[]=[];
    const segments=before.filter(cut=>cut.frames>0).map(cut=>({cut,start:Math.max(clip.start,cut.globalStart),end:Math.min(end,cut.globalStart+cut.frames)})).filter(piece=>piece.end>piece.start);
    // Older projects can contain an exposure past their final divider; retain that tail.
    const first=before[0],last=before.at(-1);
    if(first&&clip.start<first.globalStart)segments.unshift({cut:first,start:clip.start,end:Math.min(end,first.globalStart)});
    if(last&&end>cursor)segments.push({cut:last,start:Math.max(clip.start,cursor),end});
    for(const segment of segments){
      if(segment.end<=segment.start)continue;
      const unchanged=segment.start===clip.start&&segment.end===end;
      const piece=unchanged?clip:sliceClip(clip,segment.start,segment.end,pieces.length?crypto.randomUUID():clip.id);
      pieces.push({...piece,start:mapFrame(segment.start,segment.cut),cutId:rename(segment.cut.id),auto:false});
    }
    return segments.length?pieces:[clip];
  });
  const remapDialogue = <T>(values: Record<string, T>) => Object.fromEntries(Object.entries(values).map(([key,value])=>{
    const match=key.match(/^row-(\d+)$/),row=match?Number(match[1]):undefined;
    const keyOwner=before.find(cut=>key.startsWith(cut.id+':'));
    const newKey=row!==undefined?`row-${rowMap[row]??row}`:keyOwner?rename(keyOwner.id)+key.slice(keyOwner.id.length):key;
    // Script rows and implicit cut IDs change, but speech stays at the same frame.
    return [newKey,value];
  }));
  const groups=new Map<string,typeof media.panels>();let pending:typeof media.panels=[];
  for(const panel of media.panels){if(!panel.cutId)pending.push(panel);else if(oldById.has(panel.cutId)){groups.set(panel.cutId,[...pending,panel]);pending=[];}}
  const panels=orderedIds.flatMap(id=>(groups.get(id)??[]).map(panel=>panel.cutId?{...panel,cutId:rename(panel.cutId)}:panel)).concat(pending);
  const cutDurations=Object.fromEntries(orderedIds.map(id=>[rename(id),oldById.get(id)!.frames]));
  const cutCameras=Object.fromEntries(Object.entries(media.cutCameras??{}).filter(([id])=>oldById.has(id)).map(([id,track])=>[rename(id),track]));
  const layerCameras=Object.fromEntries(Object.entries(media.layerCameras??{}).flatMap(([key,track])=>{const split=key.indexOf('|'),id=key.slice(0,split);return split>=0&&oldById.has(id)?[[rename(id)+key.slice(split),track]]:[];}));
  return {...media,version:3,clips,panels,cutDurations,dialogueStarts:remapDialogue(media.dialogueStarts),dialogueDurations:remapDialogue(media.dialogueDurations ?? {}),dialogueBoardPositions:remapDialogue(media.dialogueBoardPositions ?? {}),cutImageStarts,cutCameras,layerCameras,previewFrame:Math.min(Math.max(0,cursor-1),mapFrame(media.previewFrame))};
}
/** Remap the same images when a script duration changes, including clips spanning a divider. */
export function retimeMedia(media: DesktopMediaState, before: MediaCut[], after: MediaCut[]): DesktopMediaState {
  if (!before.length || !after.length) return media;
  const afterById = new Map(after.map(c=>[c.id,c]));
  const mapFrame = (frame: number) => {
    const old = [...before].reverse().find(c=>frame>=c.globalStart) ?? before[0];
    const next = afterById.get(old.id);
    if (!next) return Math.max(0,Math.min(after.at(-1)!.globalStart+after.at(-1)!.frames,frame));
    return Math.round(next.globalStart + (frame-old.globalStart)*next.frames/Math.max(1,old.frames));
  };
  const cutImageStarts=Object.fromEntries(Object.entries(media.cutImageStarts??{}).map(([id,start])=>{
    const old=before.find(cut=>cut.id===id),next=afterById.get(id);
    // A moved image group still follows its own cut, even when its anchor lies in another cut.
    return [id,old&&next?Math.max(0,Math.round(next.globalStart+(start-old.globalStart)*next.frames/Math.max(1,old.frames))):mapFrame(start)];
  }));
  const clips = media.clips.map(clip=>{
    const oldGroup=clip.cutGroupId?before.find(cut=>cut.id===clip.cutGroupId):undefined,newGroup=clip.cutGroupId?afterById.get(clip.cutGroupId):undefined;
    const oldAnchor=oldGroup?(media.cutImageStarts?.[oldGroup.id]??oldGroup.globalStart):0,newAnchor=newGroup?(cutImageStarts[newGroup.id]??newGroup.globalStart):0;
    const remap=(frame:number)=>oldGroup&&newGroup?Math.round(newAnchor+(frame-oldAnchor)*newGroup.frames/Math.max(1,oldGroup.frames)):mapFrame(frame);
    const start=remap(clip.start),end=remap(clip.start+clip.duration),duration=Math.max(1,end-start);
    return {...clip,start,duration,keyframes:clip.keyframes.map(key=>({...key,frame:Math.min(duration-1,Math.round(key.frame*duration/Math.max(1,clip.duration)))}))};
  });
  const dialogueStarts=Object.fromEntries(Object.entries(media.dialogueStarts).map(([key,frame])=>[key,mapFrame(frame)]));
  const remapTrack=(track:CameraTrack,id:string)=>{const old=before.find(c=>c.id===id),next=afterById.get(id);if(!old||!next)return track;return{...track,keyframes:track.keyframes.map(key=>({...key,frame:Math.max(0,Math.min(next.frames-1,Math.round(key.frame*Math.max(0,next.frames-1)/Math.max(1,old.frames-1))))}))};};
  const cutCameras=Object.fromEntries(Object.entries(media.cutCameras??{}).filter(([id])=>afterById.has(id)).map(([id,track])=>[id,remapTrack(track,id)]));
  const layerCameras=Object.fromEntries(Object.entries(media.layerCameras??{}).filter(([id])=>afterById.has(id.split('|')[0])).map(([id,track])=>[id,remapTrack(track,id.split('|')[0])]));
  return {...media,clips,dialogueStarts,cutImageStarts,cutCameras,layerCameras,previewFrame:mapFrame(media.previewFrame)};
}
/** Keep the original camera pose when only a portion of an existing exposure remains. */
function sampleTransform(clip: Pick<ImageClip,'transform'|'keyframes'>, localFrame: number) {
  const keys=[{frame:0,transform:clip.transform},...clip.keyframes].sort((a,b)=>a.frame-b.frame);
  const before=[...keys].reverse().find(key=>key.frame<=localFrame)??keys[0];
  const after=keys.find(key=>key.frame>localFrame);
  if(!after)return {...before.transform};
  const amount=Math.max(0,Math.min(1,(localFrame-before.frame)/Math.max(1,after.frame-before.frame)));
  return Object.fromEntries(Object.keys(DEFAULT_TRANSFORM).map(property=>{
    const key=property as keyof typeof DEFAULT_TRANSFORM;
    return [key,before.transform[key]+(after.transform[key]-before.transform[key])*amount];
  })) as typeof DEFAULT_TRANSFORM;
}
function sliceClip(clip: ImageClip, start: number, end: number, id=clip.id): ImageClip {
  const offset=start-clip.start,duration=end-start;
  const keyframes=clip.keyframes.filter(key=>key.frame>=offset&&key.frame<offset+duration).map(key=>({...key,frame:key.frame-offset,transform:{...key.transform}}));
  // Add the sampled last pose so a future key that was removed cannot change the kept motion.
  if(clip.keyframes.length&&!keyframes.some(key=>key.frame===duration-1))keyframes.push({id:crypto.randomUUID(),frame:duration-1,transform:sampleTransform(clip,offset+duration-1)});
  return {...clip,id,start,duration,...(clip.sourceStart!==undefined?{sourceStart:Math.max(0,clip.sourceStart+offset/24)}:{}),auto:false,transform:sampleTransform(clip,offset),keyframes};
}

export function frameEditError(media: DesktopMediaState, cuts: MediaCut[], frame: number, delta: 1 | -1) {
  const cut = cuts.find(item => frame >= item.globalStart && frame < item.globalStart + item.frames);
  if (!cut) return '編集するカットの中に再生位置を移動してください。';
  if (delta < 0 && cut.frames <= 1) return 'カットには最低1フレーム必要です。';
  const locked = new Set(media.layers.filter(layer => layer.locked).map(layer => layer.id));
  if (media.clips.some(clip => locked.has(clip.layerId) && clip.start + clip.duration > frame))
    return '編集位置以降にロック中の画像があります。レイヤーのロックを解除してください。';
  return '';
}

/** Keep original poses at both sides of the splice, including interpolated motion. */
function spliceCameraTrack(track: CameraTrack, local: number, delta: 1 | -1, length: number): CameraTrack {
  if (!track.keyframes.length || local < 0 || local >= length) return track;
  const keys = new Map<number, CameraTrack['keyframes'][number]>();
  for (const key of track.keyframes) {
    if (delta < 0 && key.frame === local) continue;
    const frame = key.frame > local ? key.frame + delta : key.frame;
    keys.set(frame, { ...key, frame });
  }
  const sample = (from: number, to: number) => {
    if (!keys.has(to)) keys.set(to, { id: crypto.randomUUID(), frame: to, transform: sampleTransform(track, from) });
  };
  if (delta > 0) {
    sample(local, local);
    sample(local, local + 1);
  } else {
    if (local > 0) sample(local - 1, local - 1);
    if (local + 1 < length) sample(local + 1, local);
  }
  const transform = delta < 0 && local === 0 && length > 1 ? sampleTransform(track, 1) : track.transform;
  return { transform, keyframes: [...keys.values()].sort((a, b) => a.frame - b.frame) };
}

export function spliceTimelineFrame(
  media: DesktopMediaState, cuts: MediaCut[], frame: number, delta: 1 | -1, includeDialogue: boolean,
  cues: { key: string; startFrame: number; endFrame: number }[],
): DesktopMediaState {
  if (frameEditError(media, cuts, frame, delta)) return media;
  const cut = cuts.find(item => frame >= item.globalStart && frame < item.globalStart + item.frames)!;
  const shift = (position: number) => position > frame ? position + delta : position;
  const videoIds = new Set(media.assets.filter(asset => asset.kind === 'video').map(asset => asset.id));
  const clips = media.clips.flatMap(clip => {
    const end = clip.start + clip.duration;
    if (end <= frame) return [clip];
    if (clip.start > frame) return [{ ...clip, start: shift(clip.start), auto: false }];
    if (clip.duration + delta <= 0) return [];
    if (!videoIds.has(clip.assetId)) {
      const camera = spliceCameraTrack(clip, frame - clip.start, delta, clip.duration);
      return [{ ...clip, ...camera, duration: clip.duration + delta, auto: false }];
    }
    const video = { ...clip, sourceStart: clip.sourceStart ?? 0 };
    const pieces: ImageClip[] = [];
    const firstEnd = delta > 0 ? frame + 1 : frame;
    if (firstEnd > clip.start) pieces.push(sliceClip(video, clip.start, firstEnd));
    if (delta > 0) pieces.push({ ...sliceClip(video, frame, frame + 1, crypto.randomUUID()), start: frame + 1 });
    if (frame + 1 < end) {
      const rest = sliceClip(video, frame + 1, end, pieces.length ? crypto.randomUUID() : clip.id);
      pieces.push({ ...rest, start: frame + 1 + delta });
    }
    return pieces;
  });
  const cutImageStarts = Object.fromEntries(Object.entries(media.cutImageStarts).map(([id, start]) => [id, shift(start)]));
  const mapTrack = (track: CameraTrack, owner: MediaCut | undefined) => {
    if (!owner) return track;
    const origin = media.cutImageStarts[owner.id] ?? owner.globalStart;
    return spliceCameraTrack(track, frame - origin, delta, owner.frames);
  };
  const cutCameras = Object.fromEntries(Object.entries(media.cutCameras).map(([id, track]) =>
    [id, mapTrack(track, cuts.find(item => item.id === id))]));
  const layerCameras = Object.fromEntries(Object.entries(media.layerCameras).map(([key, track]) =>
    [key, mapTrack(track, cuts.find(item => key.startsWith(item.id + '|')))]));
  const dialogueStarts = { ...media.dialogueStarts };
  const dialogueDurations = { ...media.dialogueDurations };
  for (const cue of cues) {
    dialogueStarts[cue.key] = includeDialogue ? shift(cue.startFrame) : cue.startFrame;
    if (includeDialogue && cue.startFrame <= frame && frame < cue.endFrame) {
      dialogueDurations[cue.key] = Math.max(1, cue.endFrame - cue.startFrame + delta);
    }
  }
  const total = cuts.at(-1)!.globalStart + cuts.at(-1)!.frames + delta;
  return {
    ...media, clips, cutImageStarts, cutCameras, layerCameras, dialogueStarts, dialogueDurations,
    cutDurations: { ...media.cutDurations, [cut.id]: cut.frames + delta },
    previewFrame: Math.min(frame, total - 1),
  };
}
/** Replace exposures on one layer through the current cut's end. Other tracks and timing stay fixed. */
export function insertTimelineImages(media: DesktopMediaState, cuts: MediaCut[], assets: MediaAsset[], layerId: string, at: number, sourceClip?: ImageClip): DesktopMediaState {
  const layer=media.layers.find(item=>item.id===layerId);
  const timedCuts=cuts.filter(cut=>cut.frames>0).slice().sort((a,b)=>a.globalStart-b.globalStart);
  if(!assets.length||!timedCuts.length||!layer||layer.locked)return media;
  const total=timedCuts.at(-1)!.globalStart+timedCuts.at(-1)!.frames;
  const frame=Math.max(timedCuts[0].globalStart,Math.min(Math.round(Number.isFinite(at)?at:0),total-1));
  const cut=timedCuts.find(item=>frame>=item.globalStart&&frame<item.globalStart+item.frames);
  if(!cut)return media;
  const end=cut.globalStart+cut.frames,remaining=end-frame;
  if(assets.length>remaining)throw new Error('画像数がカットの残りコマ数を超えています。画像1枚につき1コマ以上必要です。');
  const clips:ImageClip[]=[];
  for(const clip of media.clips) {
    const clipEnd=clip.start+clip.duration;
    if(clip.layerId!==layerId||clipEnd<=frame||clip.start>=end){clips.push(clip);continue;}
    const keepLeft=clip.start<frame;
    if(keepLeft)clips.push(sliceClip(clip,clip.start,frame));
    // An exposure spanning another cut keeps that later cut's portion at its original time.
    if(clipEnd>end)clips.push(sliceClip(clip,end,clipEnd,keepLeft?crypto.randomUUID():clip.id));
  }
  assets.forEach((asset,index)=>{
    const start=frame+Math.floor(index*remaining/assets.length),stop=frame+Math.floor((index+1)*remaining/assets.length),allocated=stop-start,sourceStart=sourceClip?.sourceStart??0,duration=asset.kind==='video'?Math.min(allocated,Math.max(1,Math.round(((asset.durationSeconds??allocated/24)-sourceStart)*24))):allocated;
    const keyframes=(sourceClip?.keyframes??[]).map(key=>({...key,id:crypto.randomUUID(),frame:Math.min(duration-1,Math.round(key.frame*(duration-1)/Math.max(1,(sourceClip?.duration??1)-1))),transform:{...key.transform}}));
    // Short destination exposures can map several source keys to the same frame.
    const uniqueKeys=[...new Map(keyframes.map(key=>[key.frame,key])).values()].sort((a,b)=>a.frame-b.frame);
    clips.push({id:crypto.randomUUID(),assetId:asset.id,layerId,start,duration,...(asset.kind==='video'?{sourceStart}:{}),cutId:cut.id,auto:false,transform:{...(sourceClip?.transform??DEFAULT_TRANSFORM)},keyframes:uniqueKeys});
  });
  const assetMap=new Map(media.assets.map(asset=>[asset.id,asset]));assets.forEach(asset=>assetMap.set(asset.id,asset));
  return {...media,version:3,assets:[...assetMap.values()],clips,previewFrame:frame};
}
/** Move the entire image cut without changing script cuts, speech or other image groups. */
export function moveCutImages(media: DesktopMediaState, cuts: MediaCut[], cutId: string, requestedStart: number): DesktopMediaState {
  const cut=cuts.find(item=>item.id===cutId);if(!cut||cut.frames<=0)return media;
  const total=Math.max(0,...cuts.map(item=>item.globalStart+item.frames));
  const start=Math.max(0,Math.min(Math.round(Number.isFinite(requestedStart)?requestedStart:cut.globalStart),Math.max(0,total-cut.frames)));
  const previousStart=media.cutImageStarts?.[cutId]??cut.globalStart,delta=start-previousStart;
  if(!delta)return media;
  const tagged=media.clips.filter(clip=>clip.cutGroupId===cutId);
  const candidates=tagged.length?tagged:media.clips.filter(clip=>!clip.cutGroupId&&clip.start<cut.globalStart+cut.frames&&clip.start+clip.duration>cut.globalStart);
  if(!candidates.length||candidates.some(clip=>media.layers.find(layer=>layer.id===clip.layerId)?.locked))return media;
  const selectedIds=new Set(candidates.map(clip=>clip.id)),outside:ImageClip[]=[],group:ImageClip[]=[];
  for(const clip of media.clips) {
    if(!selectedIds.has(clip.id)){outside.push(clip);continue;}
    if(tagged.length){group.push({...clip,start:clip.start+delta,auto:false});continue;}
    const end=clip.start+clip.duration,from=Math.max(cut.globalStart,clip.start),to=Math.min(cut.globalStart+cut.frames,end);
    const left=clip.start<from,right=end>to;
    if(left)outside.push(sliceClip(clip,clip.start,from));
    if(right)outside.push(sliceClip(clip,to,end,left?crypto.randomUUID():clip.id));
    const piece=from===clip.start&&to===end?clip:sliceClip(clip,from,to,(left||right)?crypto.randomUUID():clip.id);
    group.push({...piece,cutGroupId:cutId,cutId,start:piece.start+delta,auto:false});
  }
  return {...media,clips:[...outside,...group],cutImageStarts:{...media.cutImageStarts,[cutId]:start},previewFrame:start};
}

function sliceCameraTrack(track:CameraTrack,offset:number,length:number):CameraTrack{
 const piece=sliceClip({id:'camera',assetId:'',layerId:'',start:0,duration:offset+length,transform:track.transform,keyframes:track.keyframes},Math.max(0,offset),Math.max(0,offset)+Math.max(1,length));return{transform:piece.transform,keyframes:piece.keyframes};
}
/** A script split keeps the first portion and clears every image layer in the new cut. */
export function splitMediaAtCut(media:DesktopMediaState,cuts:MediaCut[],frame:number,newCutId:string):DesktopMediaState{
 const cut=cuts.find(c=>frame>c.globalStart&&frame<c.globalStart+c.frames);if(!cut)return media;
 const cutEnd=cut.globalStart+cut.frames,clips:ImageClip[]=[];
 for(const clip of media.clips){
  const end=clip.start+clip.duration;
  if(end<=frame||clip.start>=cutEnd){clips.push(clip);continue;}
  const keepLeft=clip.start<frame;
  if(keepLeft)clips.push(sliceClip(clip,clip.start,frame));
  // Images extending into an existing later cut keep that portion and its source time.
  if(end>cutEnd){
    if(clip.cutGroupId!==cut.id)clips.push(sliceClip(clip,cutEnd,end,keepLeft?crypto.randomUUID():clip.id));
    else {
      // A moved group's surviving tail belongs to each later cut it now occupies.
      // Otherwise resizing the shortened original cut can pull that tail back into the blank cut.
      let from=cutEnd,usedId=keepLeft;
      const append=(start:number,stop:number,owner?:MediaCut)=>{
        if(stop<=start)return;
        const piece=sliceClip(clip,start,stop,usedId?crypto.randomUUID():clip.id);usedId=true;
        clips.push({...piece,cutId:owner?.id,cutGroupId:owner?.id});
      };
      for(const owner of cuts.slice().sort((a,b)=>a.globalStart-b.globalStart)){
        if(owner.globalStart+owner.frames<=from||owner.globalStart>=end)continue;
        if(owner.globalStart>from)append(from,Math.min(owner.globalStart,end));
        const start=Math.max(from,owner.globalStart),stop=Math.min(end,owner.globalStart+owner.frames);append(start,stop,owner);from=stop;
      }
      if(from<end)append(from,end);
    }
  }
 }
 const anchor=media.cutImageStarts?.[cut.id]??cut.globalStart,offset=Math.max(0,frame-anchor);
 const cutCameras={...media.cutCameras},layerCameras={...media.layerCameras};
 const divide=(track:CameraTrack)=>[sliceCameraTrack(track,0,Math.max(1,offset)),sliceCameraTrack(track,offset,Math.max(1,cut.frames-offset))];
 if(cutCameras[cut.id]){const [left,right]=divide(cutCameras[cut.id]);cutCameras[cut.id]=left;cutCameras[newCutId]=right;}
 for(const layer of media.layers){const key=cut.id+'|'+layer.id;if(layerCameras[key]){const [left,right]=divide(layerCameras[key]);layerCameras[key]=left;layerCameras[newCutId+'|'+layer.id]=right;}}
 const panels=[...media.panels.filter(panel=>panel.cutId!==newCutId),{id:`panel-${newCutId}`,cutId:newCutId,assetIds:[]}];
 return{...media,version:3,clips,panels,cutCameras,layerCameras};
}

/** Split one selected image/video exposure without changing script or shared camera timing. */
export function splitImageClip(media:DesktopMediaState,clipId:string,requestedFrame:number):DesktopMediaState{
 const clip=media.clips.find(item=>item.id===clipId),frame=Math.round(requestedFrame);
 if(!clip||!Number.isFinite(requestedFrame)||frame<=clip.start||frame>=clip.start+clip.duration||media.layers.find(layer=>layer.id===clip.layerId)?.locked)return media;
 const source=media.assets.find(asset=>asset.id===clip.assetId);if(!source)return media;
 const copy=structuredClone(source);copy.id=crypto.randomUUID();
 const left=sliceClip(clip,clip.start,frame),right={...sliceClip(clip,frame,clip.start+clip.duration,crypto.randomUUID()),assetId:copy.id};
 return{...media,version:3,assets:[...media.assets,copy],clips:media.clips.flatMap(item=>item.id===clip.id?[left,right]:[item])};
}

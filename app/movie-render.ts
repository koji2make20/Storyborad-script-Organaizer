import {
  cachedAssetImage,
  isVideoAsset,
  resolveVideoFile,
  createVideoElement,
  pruneAssetImageCache,
  DEFAULT_TRANSFORM,
  loadAssetImage,
  type CameraTransform,
  type DesktopMediaState,
  type ImageClip,
  type CameraTrack,
  type MediaAsset,
  type MediaCut,
} from './media-model';

export type MovieSubtitle = { startFrame: number; endFrame: number; body: string; speaker: string; key?: string };

/** Image decoding is shared by the live canvas and both movie export paths. */
export async function prepareMediaImages(media: DesktopMediaState): Promise<void> {
  pruneAssetImageCache(media.assets.map(asset=>asset.src));
  const used = new Set(media.clips.map(clip => clip.assetId));
  await Promise.all(media.assets.filter(asset => used.has(asset.id)).map(asset => isVideoAsset(asset)?Promise.resolve():loadAssetImage(asset.src)));
}

type VideoFrameState={signature:string;video:HTMLVideoElement;canvas:HTMLCanvasElement;queue:Promise<void>;generation:number;frames:Map<number,HTMLCanvasElement>;jobs:Map<number,{generation:number;exact:boolean;promise:Promise<void>}>;error?:string};
const videoFrames=new Map<string,{signature:string;promise:Promise<VideoFrameState>;exactWaiters:number}>();
let interactiveVideoIds=new Set<string>(),loadingVideoDecoders=0;
const videoDecoderQueue:Array<()=>void>=[],supersededVideoRequest=new Error('superseded video request');
function decoderSlot():Promise<()=>void>{return new Promise(resolve=>{const start=()=>{loadingVideoDecoders++;resolve(()=>{loadingVideoDecoders--;videoDecoderQueue.shift()?.();});};if(loadingVideoDecoders<4)start();else videoDecoderQueue.push(start);});}
const videoFrameReady=new Map<string,VideoFrameState>();
let latestVideoPreparation=0;
function videoSignature(asset:MediaAsset){return asset.id+'|'+asset.src+'|'+asset.linkPath;}
async function videoDecoder(asset:MediaAsset,clip:ImageClip,exact:boolean):Promise<VideoFrameState>{
 const signature=videoSignature(asset),old=videoFrameReady.get(clip.id);let entry=videoFrames.get(clip.id);
 if(entry&&entry.signature!==signature){if(old){old.video.removeAttribute('src');old.video.load();}videoFrames.delete(clip.id);videoFrameReady.delete(clip.id);entry=undefined;}
 if(!entry){const promise=(async()=>{const link=await resolveVideoFile(asset),release=await decoderSlot();try{if(!(videoFrames.get(clip.id)?.exactWaiters)&&!interactiveVideoIds.has(clip.id))throw supersededVideoRequest;const video=await createVideoElement(link.url),canvas=document.createElement('canvas');canvas.width=video.videoWidth;canvas.height=video.videoHeight;const result:VideoFrameState={signature,video,canvas,queue:Promise.resolve(),generation:0,frames:new Map(),jobs:new Map()};if(videoFrames.get(clip.id)?.signature===signature)videoFrameReady.set(clip.id,result);return result;}finally{release();}})().catch(error=>{if(videoFrames.get(clip.id)?.signature===signature)videoFrames.delete(clip.id);throw error;});entry={signature,promise,exactWaiters:exact?1:0};videoFrames.set(clip.id,entry);}else if(exact)entry.exactWaiters++;return entry.promise;
}

async function seekVideo(video:HTMLVideoElement,time:number):Promise<void>{
 if(video.readyState>=2&&Math.abs(video.currentTime-time)<.00001)return;
 await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>finish(new Error('動画のコマを読み込めませんでした。')),12000);const finish=(error?:Error)=>{clearTimeout(timer);video.removeEventListener('seeked',ready);video.removeEventListener('error',failed);if(error)reject(error);else resolve();};const ready=()=>finish();const failed=()=>finish(new Error('動画リンクを読み込めません。元ファイルを確認してください。'));video.addEventListener('seeked',ready,{once:true});video.addEventListener('error',failed,{once:true});try{video.currentTime=time;}catch(error){finish(error instanceof Error?error:new Error('動画をシークできません。'));}});
}
/** Await before drawing an export/storyboard frame. Each clip has its own decoder and trim origin. */
export async function prepareMovieFrame(media:DesktopMediaState,frame:number,options:{interactive?:boolean}={}):Promise<void>{
 const preparation=++latestVideoPreparation;
 const visible=new Set(media.layers.filter(layer=>layer.visible).map(layer=>layer.id)),assets=new Map(media.assets.map(asset=>[asset.id,asset]));
 const activeClips=media.clips.filter(clip=>visible.has(clip.layerId)&&frame>=clip.start&&frame<clip.start+clip.duration);if(options.interactive)interactiveVideoIds=new Set(activeClips.map(clip=>clip.id));
 const jobs=activeClips.map(async clip=>{const asset=assets.get(clip.assetId);if(!isVideoAsset(asset))return;try{const state=await videoDecoder(asset,clip,!options.interactive),time=Math.max(0,Math.min(state.video.duration-.0001,(clip.sourceStart??0)+(frame-clip.start)/24)),key=Math.round(time*1000000);
  if(state.frames.has(key)){if(options.interactive)state.generation++;return;}const pending=state.jobs.get(key);if(pending){if(!options.interactive)pending.exact=true;else pending.generation=++state.generation;await pending.promise;return;}
  const job={generation:options.interactive?++state.generation:0,exact:!options.interactive,promise:Promise.resolve()};
  const work=state.queue.catch(()=>{}).then(async()=>{if(!job.exact&&job.generation!==state.generation)return;try{await seekVideo(state.video,time);if(!job.exact&&job.generation!==state.generation)return;const oldest=state.frames.keys().next().value;let canvas:HTMLCanvasElement;if(state.frames.size>=3&&oldest!==undefined){canvas=state.frames.get(oldest)!;state.frames.delete(oldest);}else canvas=document.createElement('canvas');canvas.width=state.video.videoWidth;canvas.height=state.video.videoHeight;canvas.getContext('2d')!.drawImage(state.video,0,0,canvas.width,canvas.height);state.frames.set(key,canvas);state.canvas=canvas;state.error=undefined;}catch(error){state.error=error instanceof Error?error.message:'動画を表示できません。';throw error;}}).finally(()=>{if(state.jobs.get(key)===job)state.jobs.delete(key);});job.promise=work;state.jobs.set(key,job);state.queue=work;await work;}catch(error){if(error!==supersededVideoRequest||!options.interactive)throw error;}finally{if(!options.interactive){const entry=videoFrames.get(clip.id);if(entry?.signature===videoSignature(asset))entry.exactWaiters=Math.max(0,entry.exactWaiters-1);}}});
 await Promise.all(jobs);
 const retained=new Set(media.clips.filter(clip=>visible.has(clip.layerId)&&frame>=clip.start&&frame<clip.start+clip.duration).map(clip=>clip.id));for(const [id,state]of videoFrameReady)if(preparation===latestVideoPreparation&&!retained.has(id)&&!state.jobs.size){state.video.removeAttribute('src');state.video.load();videoFrameReady.delete(id);videoFrames.delete(id);}
}
export function cachedVideoFrame(clip:ImageClip,asset:MediaAsset,frame?:number):HTMLCanvasElement|undefined{const state=videoFrameReady.get(clip.id);if(!state||state.signature!==videoSignature(asset)||state.error)return;const time=Math.max(0,Math.min(state.video.duration-.0001,(clip.sourceStart??0)+((frame??clip.start)-clip.start)/24));return state.frames.get(Math.round(time*1000000))??state.canvas;}

export function getClipTransform(clip: Pick<ImageClip,'transform'|'keyframes'>, localFrame: number): CameraTransform {
  const keys = clip.keyframes.filter(key => Number.isFinite(key.frame)).slice().sort((a, b) => a.frame - b.frame);
  if (!keys.length) return { ...DEFAULT_TRANSFORM, ...clip.transform };
  const first = keys[0];
  const start = first.frame > 0 ? { frame: 0, transform: clip.transform } : first;
  let before = start;
  let after = start;
  for (const key of keys) {
    if (key.frame <= localFrame) before = key;
    if (key.frame >= localFrame) { after = key; break; }
    after = key;
  }
  if (localFrame <= start.frame) return { ...DEFAULT_TRANSFORM, ...start.transform };
  if (after.frame <= before.frame) return { ...DEFAULT_TRANSFORM, ...before.transform };
  const amount = Math.max(0, Math.min(1, (localFrame - before.frame) / (after.frame - before.frame)));
  const result = { ...DEFAULT_TRANSFORM };
  for (const property of Object.keys(DEFAULT_TRANSFORM) as (keyof CameraTransform)[]) {
    const left = Number(before.transform[property] ?? DEFAULT_TRANSFORM[property]);
    const right = Number(after.transform[property] ?? DEFAULT_TRANSFORM[property]);
    result[property] = left + (right - left) * amount;
  }
  return result;
}

export const layerCameraKey=(cutId:string,layerId:string)=>cutId+'|'+layerId;
export function getCameraTrackTransform(track:CameraTrack|undefined,localFrame:number):CameraTransform{return track?getClipTransform(track,localFrame):{...DEFAULT_TRANSFORM};}
function cameraContext(media:DesktopMediaState,cuts:MediaCut[],frame:number,cutId?:string){
 const cut=(cutId?cuts.find(c=>c.id===cutId):undefined)??cuts.find(c=>frame>=c.globalStart&&frame<c.globalStart+c.frames)??cuts.at(-1);
 const id=cutId??cut?.id??'',origin=media.cutImageStarts?.[id]??cut?.globalStart??0;return{id,localFrame:Math.max(0,frame-origin)};
}
export function getCutCameraTransform(media:DesktopMediaState,cuts:MediaCut[],frame:number,cutId?:string):CameraTransform{const c=cameraContext(media,cuts,frame,cutId);return getCameraTrackTransform(media.cutCameras?.[c.id],c.localFrame);}
export function getLayerCameraTransform(media:DesktopMediaState,cuts:MediaCut[],layerId:string,frame:number,cutId?:string):CameraTransform{const c=cameraContext(media,cuts,frame,cutId);return getCameraTrackTransform(media.layerCameras?.[layerCameraKey(c.id,layerId)],c.localFrame);}
function cameraMatrix(t:CameraTransform):DOMMatrix{return new DOMMatrix().translate(960+t.x,540+t.y).rotate(t.rotation).skewX(Math.max(-85,Math.min(85,t.skewX))).skewY(Math.max(-85,Math.min(85,t.skewY))).scale(t.scaleX,t.scaleY).translate(-960,-540);}
export const getCutCameraMatrix=(media:DesktopMediaState,cuts:MediaCut[],frame:number,cutId?:string)=>cameraMatrix(getCutCameraTransform(media,cuts,frame,cutId));
export const getLayerCameraMatrix=(media:DesktopMediaState,cuts:MediaCut[],layerId:string,frame:number,cutId?:string)=>cameraMatrix(getLayerCameraTransform(media,cuts,layerId,frame,cutId));
export function getComposedClipMatrix(media:DesktopMediaState,cuts:MediaCut[],clip:ImageClip,frame:number,asset:MediaAsset):DOMMatrix{
 return getCutCameraMatrix(media,cuts,frame,clip.cutGroupId).multiply(getLayerCameraMatrix(media,cuts,clip.layerId,frame,clip.cutGroupId)).multiply(getClipMatrix(clip,frame-clip.start,asset.width,asset.height,asset.frame));
}
export function getClipCameraOpacity(media:DesktopMediaState,cuts:MediaCut[],clip:ImageClip,frame:number){return getClipTransform(clip,frame-clip.start).opacity*getLayerCameraTransform(media,cuts,clip.layerId,frame,clip.cutGroupId).opacity*getCutCameraTransform(media,cuts,frame,clip.cutGroupId).opacity;}

/** Coordinates use the 1920 × 1080 composition, independent of preview size. */
export function getClipMatrix(clip: ImageClip, localFrame: number, assetWidth: number, assetHeight: number, frameRect?: {x:number;y:number;width:number;height:number}): DOMMatrix {
  const transform = getClipTransform(clip, localFrame);
  const bounds=frameRect??{x:0,y:0,width:assetWidth,height:assetHeight};
  const fit = Math.min(1920 / Math.max(1, bounds.width), 1080 / Math.max(1, bounds.height));
  return new DOMMatrix()
    .translate(960 + transform.x, 540 + transform.y)
    .rotate(transform.rotation)
    .skewX(Math.max(-85, Math.min(85, transform.skewX)))
    .skewY(Math.max(-85, Math.min(85, transform.skewY)))
    .scale(fit * transform.scaleX, fit * transform.scaleY)
    .translate(-bounds.x - bounds.width / 2, -bounds.y - bounds.height / 2);
}

export function drawMediaLayers(ctx: CanvasRenderingContext2D, media: DesktopMediaState, globalFrame: number, width = 1920, height = 1080, cuts:MediaCut[]=[]): void {
  const assets = new Map(media.assets.map(asset => [asset.id, asset]));
  ctx.save();
  ctx.scale(width / 1920, height / 1080);
  for (const layer of media.layers) {
    if (!layer.visible) continue;
    for (const clip of media.clips) {
      if (clip.layerId !== layer.id || globalFrame < clip.start || globalFrame >= clip.start + clip.duration) continue;
      const asset = assets.get(clip.assetId);
      const image = asset && (isVideoAsset(asset)?cachedVideoFrame(clip,asset,globalFrame):cachedAssetImage(asset.src));
      if(!asset)continue;
      if(!image){if(isVideoAsset(asset)){ctx.save();const missing=getComposedClipMatrix(media,cuts,clip,globalFrame,asset);ctx.transform(missing.a,missing.b,missing.c,missing.d,missing.e,missing.f);ctx.fillStyle='#f3f3f3';ctx.fillRect(0,0,asset.width,asset.height);ctx.fillStyle='#555';ctx.font=Math.max(18,asset.width/60)+'px sans-serif';ctx.textAlign='center';ctx.fillText('動画リンクを読み込み中 / ファイルを確認してください',asset.width/2,asset.height/2,asset.width*.9);ctx.restore();}continue;}
      const matrix = getComposedClipMatrix(media,cuts,clip,globalFrame,asset);
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, getClipCameraOpacity(media,cuts,clip,globalFrame)));
      ctx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
      ctx.drawImage(image, 0, 0, asset.width, asset.height);
      ctx.restore();
    }
  }
  ctx.restore();
}

const COLORS = ['#e75e4c', '#4b9fb2', '#8d78bc', '#be9d39', '#66a58a'];
export function dialogueBoardColor(speaker:string,speakerColors:Record<string,string>,speakers:string[]):string {
  return speakerColors[speaker]??COLORS[Math.max(0,speakers.indexOf(speaker))%COLORS.length];
}
function wrapSubtitle(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const character of paragraph) {
      if (line && ctx.measureText(line + character).width > maxWidth) { lines.push(line); line = ''; }
      line += character;
    }
    lines.push(line);
  }
  return lines;
}

export type MoviePreviewOptions = {
  media: DesktopMediaState;
  frame: number;
  cuts: MediaCut[];
  speakerColors: Record<string, string>;
  subtitleSections?: MovieSubtitle[][];
  showCutNumber?: boolean;
  showTimecode?: boolean;
  dialogueBold?: boolean;
  showDialogueBoard?:boolean;
  showSubtitles?:boolean;
};

export function activeMovieCue(options: Pick<MoviePreviewOptions, 'cuts' | 'frame' | 'subtitleSections'>) {
  const cutIndex = options.cuts.findIndex(cut => options.frame >= cut.globalStart && options.frame < cut.globalStart + cut.frames);
  if (cutIndex < 0) return null;
  const cut = options.cuts[cutIndex];
  const local = options.frame - cut.globalStart;
  const cues = options.subtitleSections?.[cutIndex] ?? [];
  const index = cues.findIndex(cue => local >= cue.startFrame && local < cue.endFrame);
  const cue = cues[index];
  return cue ? { cue, key: cue.key ?? cut.id + ':' + index } : null;
}

export function dialogueBoardPosition(media: DesktopMediaState, key: string) {
  return (Object.hasOwn(media.dialogueBoardPositions ?? {}, key) ? media.dialogueBoardPositions[key] : undefined)
    ?? media.dialogueBoardPosition ?? media.subtitlePosition ?? { x: 0, y: 0 };
}

/** The draggable board and rendered board share the same measured rectangle. */
export function dialogueBoardBounds(options: MoviePreviewOptions, ctx?: CanvasRenderingContext2D | null): { x: number; y: number; width: number; height: number } | null {
  if (!(options.showDialogueBoard ?? options.dialogueBold ?? true)) return null;
  const active = activeMovieCue(options);
  if (!active?.cue.speaker) return null;
  const { cue, key } = active;
  let width = cue.speaker.length * 52;
  if (ctx) { ctx.save(); ctx.font = 'bold 52px "Yu Gothic UI", sans-serif'; width = ctx.measureText(cue.speaker).width; ctx.restore(); }
  const position = dialogueBoardPosition(options.media, key);
  return { x: 520 + position.x, y: 802 + position.y, width: Math.ceil(width) + 64, height: 92 };
}

/** Overlay-only drawing is shared by the drawing workspace and exported movie. */
export function drawMovieOverlays(ctx: CanvasRenderingContext2D, options: MoviePreviewOptions): void {
  const { frame, cuts, speakerColors, subtitleSections, showCutNumber = true, showTimecode = true, dialogueBold = true } = options;
  ctx.save();
  ctx.setTransform(ctx.canvas.width / 1920, 0, 0, ctx.canvas.height / 1080, 0, 0);
  const cutIndex = cuts.findIndex(cut => frame >= cut.globalStart && frame < cut.globalStart + cut.frames);
  const cut = cuts[cutIndex], local = cut ? frame - cut.globalStart : 0;
  if (showCutNumber && cut) {
    const number = cut.name.replace(/^(\d+)(.*)$/, (_, digits: string, suffix: string) => digits.padStart(3, '0') + suffix);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#ef3f35';
    ctx.font = '700 64px "Yu Gothic UI", sans-serif'; ctx.fillText(number, 160, 80, 240);
  }
  if (showTimecode && cut) {
    const value = local + 1;
    const code = [Math.floor(value / 1440), Math.floor(value / 24) % 60, value % 24].map(n => String(n).padStart(2, '0')).join(':');
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff';
    ctx.font = '600 54px "Consolas", "Courier New", monospace'; ctx.lineWidth = 5; ctx.strokeStyle = '#000';
    ctx.strokeText(code, 1880, 1020); ctx.fillText(code, 1880, 1020);
  }
  const showCue=(options.showDialogueBoard??dialogueBold)||(options.showSubtitles??dialogueBold);
  const cue = showCue ? activeMovieCue(options)?.cue : undefined;
  if (cue) {
    ctx.lineJoin='round';ctx.textBaseline='middle';ctx.strokeStyle='#000';
    if(cue.speaker&&(options.showDialogueBoard??dialogueBold)) {
      const board=dialogueBoardBounds(options,ctx)!;ctx.save();ctx.translate(board.x-520,board.y-802);
      const speakers=[...new Set(subtitleSections?.flat().map(item=>item.speaker).filter(Boolean))];
      ctx.font='bold 52px "Yu Gothic UI", sans-serif';const boardWidth=board.width;
      ctx.fillStyle=dialogueBoardColor(cue.speaker,speakerColors,speakers);ctx.beginPath();ctx.roundRect(520,802,boardWidth,92,12);ctx.fill();
      ctx.textAlign='center';ctx.fillStyle='#fff';ctx.fillText(cue.speaker,520+boardWidth/2,848);ctx.restore();
    }
    if(options.showSubtitles??dialogueBold){ctx.font='700 44px "Yu Gothic UI", sans-serif';const lines=wrapSubtitle(ctx,cue.body,1360).slice(0,2);
      ctx.textAlign='center';ctx.textBaseline='top';ctx.lineWidth=5;ctx.fillStyle='#fff';
      lines.forEach((line,index)=>{ctx.strokeText(line,960,912+index*56,1330);ctx.fillText(line,960,912+index*56,1330);});}

  }
  ctx.restore();
}
/** Full-frame export draws only the video rectangle; off-frame artwork stays in the editable source. */
export function drawMoviePreview(ctx: CanvasRenderingContext2D, options: MoviePreviewOptions): void {
  ctx.save();ctx.setTransform(ctx.canvas.width/1920,0,0,ctx.canvas.height/1080,0,0);
  ctx.fillStyle='#fff';ctx.fillRect(0,0,1920,1080);drawMediaLayers(ctx,options.media,options.frame,1920,1080,options.cuts);ctx.restore();
  drawMovieOverlays(ctx,options);
}

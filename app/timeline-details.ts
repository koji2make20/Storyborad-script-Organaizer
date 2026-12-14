import type { ImageClip, MediaCut } from './media-model';

const FPS=24;
const DETAIL_SCALE=12;
const MINOR_COLOR='#869ba513';
const MAJOR_COLOR='#869ba539';

/** A drawing's first exposure is frame one of its cut. */
export function formatCutFrame(frame:number):string {
  const ordinal=Math.max(1,Math.round(Number.isFinite(frame)?frame:1));
  return `${Math.floor(ordinal/FPS)}+${ordinal%FPS}`;
}

/** Explicitly moved image groups keep their own origin; other clips use the cut containing their start. */
export function clipStartTiming(clip:Pick<ImageClip,'start'|'cutId'|'cutGroupId'>,cuts:MediaCut[],cutImageStarts:Record<string,number>={}) {
  const start=Math.round(Number.isFinite(clip.start)?clip.start:0);
  const group=clip.cutGroupId?cuts.find(cut=>cut.id===clip.cutGroupId):undefined;
  const cut=group??cuts.find(cut=>cut.frames>0&&start>=cut.globalStart&&start<cut.globalStart+cut.frames)
    ??(clip.cutId?cuts.find(cut=>cut.id===clip.cutId):undefined)
    ??[...cuts].reverse().find(cut=>start>=cut.globalStart)??cuts[0];
  const movedOrigin=group?cutImageStarts[group.id]:undefined;
  const origin=typeof movedOrigin==='number'&&Number.isFinite(movedOrigin)?movedOrigin:cut?.globalStart??0;
  const frame=Math.max(0,Math.round(start-origin))+1;
  return {cutId:cut?.id??null,cutName:cut?.name??'',frame,label:formatCutFrame(frame)};
}

/** A single repeating period avoids darkening six-frame lines twice where grids would overlap. */
export function timelineGridStyle(pixelsPerFrame:number) {
  const detailed=Number.isFinite(pixelsPerFrame)&&pixelsPerFrame>=DETAIL_SCALE-1e-6;
  const scale=detailed?pixelsPerFrame:DETAIL_SCALE;
  const stops=[`${MAJOR_COLOR} 1px`,'transparent 1px'];
  if(detailed){
    for(let frame=1;frame<6;frame++)stops.push(`transparent ${frame*scale}px`,`${MINOR_COLOR} ${frame*scale}px`,`${MINOR_COLOR} ${frame*scale+1}px`,`transparent ${frame*scale+1}px`);
  }
  const image=detailed?`linear-gradient(90deg, ${stops.join(', ')})`:`linear-gradient(90deg, ${MINOR_COLOR} 1px, transparent 1px)`;
  return {
    '--timeline-grid-minor-step':`${detailed?scale:72}px`,
    '--timeline-grid-major-step':`${detailed?scale*6:72}px`,
    '--timeline-grid-minor-color':MINOR_COLOR,
    '--timeline-grid-major-color':detailed?MAJOR_COLOR:'transparent',
    '--timeline-grid-image':image,
  };
}

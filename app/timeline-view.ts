export const TIMELINE_LABEL_WIDTH=168;
export const TIMELINE_MIN_SCALE=.25;
export const TIMELINE_MAX_SCALE=12;
export const TIMELINE_DEFAULT_HEIGHT=280;
export const TIMELINE_MIN_VERTICAL_SCALE=.5;
export const TIMELINE_MAX_VERTICAL_SCALE=1.25;
export function clampTimelineVerticalScale(value:number){return Math.max(TIMELINE_MIN_VERTICAL_SCALE,Math.min(TIMELINE_MAX_VERTICAL_SCALE,Number.isFinite(value)?value:1));}
export function timelineMinimumHeight(verticalScale=1){return Math.round(60+160*clampTimelineVerticalScale(verticalScale));}
export function timelineGeometry(verticalScale=1){
  const scale=clampTimelineVerticalScale(verticalScale),scaled=(value:number,min:number)=>Math.max(min,Math.round(value*scale));
  const ruler=scaled(29,24),camera=scaled(26,22),cut=scaled(38,28),dialogue=scaled(54,34),image=scaled(76,48);
  const imageKey=scaled(21,18),imageClipTop=scaled(5,3),imageClip=Math.min(scaled(44,24),image-imageKey-imageClipTop-2);
  return {scale,ruler,camera,cut,dialogue,image,imageKey,imageClip,imageClipTop,dialogueClip:scaled(38,30),dialogueClipTop:scaled(4,2),cutClip:scaled(30,24),cutClipTop:scaled(3,2),keyHeight:20,keyTop:scaled(2,1),labelPadding:scaled(5,3),labelFont:scaled(12,10),font:scaled(10,9),smallFont:scaled(9,8),layerFont:scaled(11,10),lineHeight:scaled(14,12),dialoguePadding:scaled(3,1),placeholderPadding:scaled(17,8),cutBottom:camera,dialogueBottom:camera+cut,stickyHeight:camera+cut+dialogue,minHeight:timelineMinimumHeight(scale)};
}
export function timelineHeightLimits(editorHeight:number,fixedHeight:number,verticalScale=1){const min=timelineMinimumHeight(verticalScale);return{min,max:Math.max(min,Math.floor(editorHeight-fixedHeight-175))};}
export function clampTimelineHeight(height:number,limits:{min:number;max:number}){return Math.max(limits.min,Math.min(limits.max,Math.round(Number.isFinite(height)?height:TIMELINE_DEFAULT_HEIGHT)));}
export function timelineZoom(scale:number,scrollLeft:number,anchorOffset:number,nextScale:number){const value=Math.max(TIMELINE_MIN_SCALE,Math.min(TIMELINE_MAX_SCALE,nextScale));return{scale:value,scrollLeft:Math.max(0,(scrollLeft+anchorOffset)/scale*value-anchorOffset)};}
export function timelineDragZoom(scale:number,scrollLeft:number,anchorOffset:number,deltaX:number){return timelineZoom(scale,scrollLeft,anchorOffset,scale*Math.exp(deltaX*.008));}
export function timelineViewPreference(value:unknown){const raw=value&&typeof value==='object'?value as {height?:unknown;scale?:unknown;verticalScale?:unknown}:{};const verticalScale=typeof raw.verticalScale==='number'?clampTimelineVerticalScale(raw.verticalScale):1;return{height:typeof raw.height==='number'&&Number.isFinite(raw.height)?Math.max(timelineMinimumHeight(verticalScale),Math.min(1200,raw.height)):TIMELINE_DEFAULT_HEIGHT,scale:typeof raw.scale==='number'&&Number.isFinite(raw.scale)?Math.max(TIMELINE_MIN_SCALE,Math.min(TIMELINE_MAX_SCALE,raw.scale)):3,verticalScale};}

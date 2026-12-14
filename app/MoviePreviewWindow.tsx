'use client';

import { useLayoutEffect, useRef, type RefObject } from 'react';
import ExternalWindowPortal from './ExternalWindowPortal';
import { frameTimecode } from './media-model';
import './movie-preview-window.css';

const RENDER_EVENT='sso:movie-preview-rendered';
type PreviewUpdate={canvas:HTMLCanvasElement;frame:number;ready:boolean};
/** Reuse the finished main preview instead of rendering the composition a second time. */
export function notifyMoviePreview(canvas:HTMLCanvasElement,frame:number,ready:boolean){
  canvas.dataset.previewRenderedFrame=String(frame);
  canvas.dataset.previewReady=String(ready);
  window.dispatchEvent(new CustomEvent<PreviewUpdate>(RENDER_EVENT,{detail:{canvas,frame,ready}}));
}
function PreviewSurface({source,frame,onClose}:{source:RefObject<HTMLCanvasElement|null>;frame:number;onClose:()=>void}) {
  const canvasRef=useRef<HTMLCanvasElement>(null);
  useLayoutEffect(()=>{
    const paint=({canvas,frame,ready}:PreviewUpdate)=>{
      const target=canvasRef.current,context=target?.getContext('2d');if(!target||!context)return;
      if(target.width!==canvas.width||target.height!==canvas.height){target.width=canvas.width;target.height=canvas.height;}
      context.resetTransform();context.clearRect(0,0,target.width,target.height);context.drawImage(canvas,0,0);
      target.dataset.previewFrame=String(frame);if(ready)target.dataset.renderedFrame=String(frame);
    };
    if(source.current)paint({canvas:source.current,frame:Number(source.current.dataset.previewRenderedFrame??frame),ready:source.current.dataset.previewReady==='true'});
    const update=(event:Event)=>{const detail=(event as CustomEvent<PreviewUpdate>).detail;if(detail?.canvas===source.current)paint(detail);};
    window.addEventListener(RENDER_EVENT,update);return()=>window.removeEventListener(RENDER_EVENT,update);
    // The source canvas remains mounted while either preview view is displayed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[source]);
  return <section className="external-movie-preview" aria-label="別ウィンドウのプレビュー" onKeyDown={event=>event.stopPropagation()}>
    <header><strong>プレビュー</strong><span>{frameTimecode(frame)} · {frame} F</span><button type="button" onClick={onClose}>閉じる</button></header>
    <div><canvas ref={canvasRef} width={1920} height={1080} aria-label="別ウィンドウのプレビュー映像"/></div>
  </section>;
}
export default function MoviePreviewWindow({open,onClose,onError,locked,source,frame,floating}:{floating:boolean;open:boolean;onClose:()=>void;onError:(message:string)=>void;locked:boolean;source:RefObject<HTMLCanvasElement|null>;frame:number}){
  const drag = useRef<{id:number;x:number;y:number}|null>(null);
  if (floating) return open && <div className="web-preview"
    onPointerDown={event=>{
      if(locked || !(event.target as HTMLElement).closest('header') || (event.target as HTMLElement).closest('button')) return;
      const rect=event.currentTarget.getBoundingClientRect();
      drag.current={id:event.pointerId,x:event.clientX-rect.left,y:event.clientY-rect.top};
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event=>{
      const start=drag.current, node=event.currentTarget;
      if(!start||start.id!==event.pointerId)return;
      node.style.left=Math.max(0,Math.min(innerWidth-node.offsetWidth,event.clientX-start.x))+'px';
      node.style.top=Math.max(0,Math.min(innerHeight-node.offsetHeight,event.clientY-start.y))+'px';
    }}
    onLostPointerCapture={()=>{drag.current=null;}}>
    <PreviewSurface source={source} frame={frame} onClose={onClose}/>
  </div>;
  return <ExternalWindowPortal id="preview" title="プレビュー" open={open} onClose={onClose} onError={onError} locked={locked} context="movie" width={960} height={620}>{open&&<PreviewSurface source={source} frame={frame} onClose={onClose}/>}</ExternalWindowPortal>;
}

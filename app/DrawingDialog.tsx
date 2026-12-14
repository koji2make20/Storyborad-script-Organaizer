"use client";

import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode, RefObject, PointerEvent as ReactPointerEvent } from 'react';
import { imageFileToAsset, loadAssetImage, readClipboardAsset } from './media-model';
import type { DrawingLayer, DrawingObject, MediaAsset } from './media-model';
import { DEFAULT_AIRBRUSH_SPREAD, airbrushSpread, drawingPasses, drawingSvg, isDrawingStream, renderVectorObjects, svgDataUrl, vectorBounds, type DrawingBounds } from './vector-model';
import { DRAWING_COMPOSITION_SIZE, drawingCursorMatrix, drawingMatrixScale, drawingPointInSource, drawingRasterRatio, type DrawingMatrix } from './drawing-space';
import WorkspacePanel from './WorkspacePanel';
import {eventElement,focusedElement,isExternalWorkspaceEvent} from './dom-context';
import './drawing.css';

export type DrawingCompositionTargets = { reference: HTMLCanvasElement; foreground: HTMLCanvasElement; overlay: HTMLCanvasElement; onion: HTMLCanvasElement };

type Props = {
  asset?: MediaAsset;
  onSave: (asset: MediaAsset) => void;
  onClose: () => void;
  embedded?: boolean;
  onChange?: (asset: MediaAsset) => void;
  referenceSrc?: string;
  foregroundSrc?: string;
  onionSkins?: Array<{ id: string; src: string; tint?: string; opacity: number }>;
  readOnly?: boolean;
  persistent?: boolean;
  revisionKey?: string | number;
  onNavigate?: (direction: -1 | 1) => void;
  overlaySrc?: string;
  liveComposition?: boolean;
  compositionTargets?: RefObject<DrawingCompositionTargets | null>;
  onImportImages?: (files:File[])=>void|Promise<void>;
  onProjectHistory?:(direction:-1|1)=>void;
  sceneMatrix?: DrawingMatrix;
  sceneOpacity?: number;
  overlayControls?: ReactNode;
  cameraActive?:boolean; cameraOnly?:boolean; onCameraActiveChange?:(active:boolean)=>void; cameraSurface?:ReactNode; cameraOverlay?:ReactNode; frameMaskOpacity?:number; onTogglePlayback?:()=>void;
};
type View = { x: number; y: number; scale: number; rotation: number };
type Point = { x: number; y: number; pressure: number };
type Color = { r: number; g: number; b: number; h: number; l: number; s: number };
type Ink = 'main' | 'sub' | 'transparent';
type XY = { x: number; y: number };
type Corners = DrawingLayer['transform']['corners'];
type RuntimeLayer = { data: DrawingLayer; canvas: HTMLCanvasElement; dirty: boolean };
type LayerSnapshot = { layers: DrawingLayer[]; activeId: string };
type Tool = 'brush' | 'lasso' | 'airbrush' | 'scale' | 'free';
// The rotated triangle's first vertex is the cursor hotspot.
const LASSO_CURSOR_TIP = 12 - 9 / Math.SQRT2;
type Gesture = {
  kind: Tool | 'pan' | 'zoom' | 'rotate' | 'move';
  pointerId: number;
  startX: number;
  startY: number;
  view: View;
  points: Point[];
  color: string;
  erase: boolean;
  size: number;
  spread?: number;
  softness?: number;
  stabilization?: number;
  lastSample?: { point: Point; time: number };
  opacity: number;
  base?: HTMLCanvasElement;
  stroke?: HTMLCanvasElement;
  layerId?: string;
  corners?: Corners;
  handle?: number;
  origin?: Point;
  objectId?: string;
  previousLayerId?: string;
  createdLayer?: boolean;
  channel?: 'main' | 'sub';
  frozenBounds?: DrawingBounds;
  companions?:Array<{id:string;corners:Corners}>;
};
type DrawingPassCache = { objects: DrawingObject[] | undefined; source: HTMLCanvasElement; transform: string; canvas: HTMLCanvasElement };
const BLEND_MODES: { value: GlobalCompositeOperation; label: string }[] = [
  { value: 'source-over', label: '通常' }, { value: 'multiply', label: '乗算' }, { value: 'screen', label: 'スクリーン' },
  { value: 'overlay', label: 'オーバーレイ' }, { value: 'darken', label: '比較（暗）' }, { value: 'lighten', label: '比較（明）' },
  { value: 'lighter', label: '加算' }, { value: 'color-dodge', label: '覆い焼きカラー' }, { value: 'color-burn', label: '焼き込みカラー' },
  { value: 'soft-light', label: 'ソフトライト' }, { value: 'hard-light', label: 'ハードライト' }, { value: 'difference', label: '差分' },
  { value: 'exclusion', label: '除外' }, { value: 'hue', label: '色相' }, { value: 'saturation', label: '彩度' },
  { value: 'color', label: 'カラー' }, { value: 'luminosity', label: '輝度' },
];
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const colorHex = (color: Color) => '#' + [color.r, color.g, color.b].map(n => Math.round(n).toString(16).padStart(2, '0')).join('');

function fromRgb(r: number, g: number, b: number): Color {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn), delta = max - min;
  const lightness = (max + min) / 2;
  let hue = 0;
  if (delta) {
    hue = max === rn ? ((gn - bn) / delta) % 6 : max === gn ? (bn - rn) / delta + 2 : (rn - gn) / delta + 4;
    hue = (hue * 60 + 360) % 360;
  }
  return { r, g, b, h: hue, l: lightness * 100, s: delta ? delta / (1 - Math.abs(2 * lightness - 1)) * 100 : 0 };
}
function fromHls(h: number, l: number, s: number): Color {
  const saturation = s / 100, lightness = l / 100;
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const section = ((h % 360) + 360) % 360 / 60;
  const secondary = chroma * (1 - Math.abs(section % 2 - 1));
  const values = section < 1 ? [chroma, secondary, 0] : section < 2 ? [secondary, chroma, 0] : section < 3 ? [0, chroma, secondary] : section < 4 ? [0, secondary, chroma] : section < 5 ? [secondary, 0, chroma] : [chroma, 0, secondary];
  const offset = lightness - chroma / 2;
  return { r: Math.round((values[0] + offset) * 255), g: Math.round((values[1] + offset) * 255), b: Math.round((values[2] + offset) * 255), h, l, s };
}
function fromHex(hex: string): Color {
  return fromRgb(parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16));
}
function editableTarget(target: EventTarget | null) {
  return !!eventElement({target})?.closest('input, textarea, select, [contenteditable="true"]');
}
function makeCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; return canvas;
}
function copyCorners(corners: Corners): Corners { return corners.map(point => ({ ...point })) as Corners; }
function fitCorners(width: number, height: number, stageWidth: number, stageHeight: number): Corners {
  const ratio = Math.min(1, stageWidth / width, stageHeight / height), w = width * ratio, h = height * ratio;
  const x = (stageWidth - w) / 2, y = (stageHeight - h) / 2;
  return [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
}
function mapPoint(corners: Corners, u: number, v: number): XY {
  const [a, b, c, d] = corners;
  return { x: a.x * (1-u) * (1-v) + b.x * u * (1-v) + c.x * u * v + d.x * (1-u) * v, y: a.y * (1-u) * (1-v) + b.y * u * (1-v) + c.y * u * v + d.y * (1-u) * v };
}
function localPoint(layer: RuntimeLayer, world: Point): Point {
  const [a,b,c,d] = layer.data.transform.corners;
  let u = .5, v = .5;
  // Invert the bilinear quad so painting follows an already transformed layer.
  for (let n=0; n<15; n++) {
    const actual = mapPoint(layer.data.transform.corners,u,v), ex = actual.x-world.x, ey = actual.y-world.y;
    const ux = (b.x-a.x)*(1-v)+(c.x-d.x)*v, uy = (b.y-a.y)*(1-v)+(c.y-d.y)*v;
    const vx = (d.x-a.x)*(1-u)+(c.x-b.x)*u, vy = (d.y-a.y)*(1-u)+(c.y-b.y)*u;
    const determinant = ux*vy-uy*vx;
    if (Math.abs(determinant)<1e-8) break;
    const du = (ex*vy-ey*vx)/determinant, dv = (ey*ux-ex*uy)/determinant; u-=du; v-=dv;
    if(Math.abs(du)+Math.abs(dv)<1e-7) break;
  }
  return { x:u*layer.data.width, y:v*layer.data.height, pressure:world.pressure };
}
function validQuad(corners: Corners) {
  let sign = 0;
  for(let n=0;n<4;n++) {
    const a=corners[n],b=corners[(n+1)%4],c=corners[(n+2)%4];
    const cross=(b.x-a.x)*(c.y-b.y)-(b.y-a.y)*(c.x-b.x);
    if(!Number.isFinite(cross) || Math.abs(cross)<.1) return false;
    if(sign && Math.sign(cross)!==sign) return false; sign=Math.sign(cross);
  }
  return true;
}
function drawWarped(context: CanvasRenderingContext2D, layer: RuntimeLayer) {
  const corners=layer.data.transform.corners, [a,b,c,d]=corners, source=layer.canvas;
  if(Math.abs(c.x-(b.x+d.x-a.x))+Math.abs(c.y-(b.y+d.y-a.y))<.01) {
    context.save(); context.transform((b.x-a.x)/source.width,(b.y-a.y)/source.width,(d.x-a.x)/source.height,(d.y-a.y)/source.height,a.x,a.y); context.drawImage(source,0,0); context.restore(); return;
  }
  // Each triangle maps its source pixels to the independently movable four corners.
  // Overlapping triangles are composited on an opaque mask first, so layer opacity is applied once.
  const mesh=18;
  function triangle(s0:XY,s1:XY,s2:XY,t0:XY,t1:XY,t2:XY) {
    const determinant=(s1.x-s0.x)*(s2.y-s0.y)-(s2.x-s0.x)*(s1.y-s0.y);
    if(Math.abs(determinant)<1e-8) return;
    const aa=((t1.x-t0.x)*(s2.y-s0.y)-(t2.x-t0.x)*(s1.y-s0.y))/determinant;
    const bb=((t1.y-t0.y)*(s2.y-s0.y)-(t2.y-t0.y)*(s1.y-s0.y))/determinant;
    const cc=((t2.x-t0.x)*(s1.x-s0.x)-(t1.x-t0.x)*(s2.x-s0.x))/determinant;
    const dd=((t2.y-t0.y)*(s1.x-s0.x)-(t1.y-t0.y)*(s2.x-s0.x))/determinant;
    // Expand clipping by a fraction of a pixel to avoid visible seams between cells.
    const center={x:(t0.x+t1.x+t2.x)/3,y:(t0.y+t1.y+t2.y)/3};
    const expanded=[t0,t1,t2].map(p=>{const length=Math.hypot(p.x-center.x,p.y-center.y)||1;return{x:p.x+(p.x-center.x)/length*.5,y:p.y+(p.y-center.y)/length*.5};});
    context.save(); context.beginPath(); expanded.forEach((p,n)=>n?context.lineTo(p.x,p.y):context.moveTo(p.x,p.y)); context.closePath(); context.clip();
    context.transform(aa,bb,cc,dd,t0.x-aa*s0.x-cc*s0.y,t0.y-bb*s0.x-dd*s0.y); context.drawImage(source,0,0); context.restore();
  }
  for(let y=0;y<mesh;y++) for(let x=0;x<mesh;x++) {
    const u=x/mesh,v=y/mesh,un=(x+1)/mesh,vn=(y+1)/mesh;
    const s0={x:u*source.width,y:v*source.height},s1={x:un*source.width,y:v*source.height},s2={x:un*source.width,y:vn*source.height},s3={x:u*source.width,y:vn*source.height};
    const t0=mapPoint(corners,u,v),t1=mapPoint(corners,un,v),t2=mapPoint(corners,un,vn),t3=mapPoint(corners,u,vn);
    triangle(s0,s1,s2,t0,t1,t2); triangle(s0,s2,s3,t0,t2,t3);
  }
}

export default function DrawingDialog({ asset, onSave, onClose, embedded = false, onChange, referenceSrc, foregroundSrc, onionSkins, readOnly = false, persistent = false, revisionKey, onNavigate, overlaySrc, liveComposition = false, compositionTargets, onImportImages, onProjectHistory, sceneMatrix, sceneOpacity = 1, overlayControls, cameraActive=false,cameraOnly=false,onCameraActiveChange,cameraSurface,cameraOverlay,frameMaskOpacity=.5,onTogglePlayback }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const referenceRef = useRef<HTMLCanvasElement>(null);
  const onionRef = useRef<HTMLCanvasElement>(null);
  const foregroundRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const subtitleRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const layersRef = useRef<RuntimeLayer[]>([]);
  const activeIdRef = useRef('');
  const warpCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const passCacheRef = useRef(new Map<string,DrawingPassCache>());
  const cacheSignatureRef = useRef('');
  const strokeRenderRef = useRef(0);
  const renderStatsRef = useRef({count:0,totalMs:0,cacheHits:0});
  const [sampling, setSampling] = useState(false);
  const [pencilOnly, setPencilOnly] = useState(false);
  const fingers = useRef(new Map<number, {x:number;y:number}>());
  const pinch = useRef<{x:number;y:number;distance:number;angle:number;view:View} | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const spaceRef = useRef(false);
  const viewRef = useRef<View>({ x: 0, y: 0, scale: 1, rotation: 0 });
  const sceneMatrixRef = useRef(sceneMatrix);
  const historyRef = useRef<{ snapshots: LayerSnapshot[]; index: number }>({ snapshots: [], index: -1 });
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const documentReadyRef = useRef(false);
  const everInitializedRef = useRef(false);
  const documentMetaRef = useRef({ id: asset?.id || crypto.randomUUID(), name: asset?.name || '描画.png' });
  const autoFitRef = useRef(true);
  const changeRef = useRef(onChange);
  const frameSizeRef = useRef({ width: asset?.frame?.width || asset?.width || 1920, height: asset?.frame?.height || asset?.height || 1080 });
  const boundsRef = useRef<DrawingBounds>({ x: 0, y: 0, ...frameSizeRef.current });
  const [bounds, setBounds] = useState<DrawingBounds>(boundsRef.current);
  const importBusyRef = useRef(false);
  const [size, setSize] = useState(frameSizeRef.current);
  const [view, setViewState] = useState<View>(viewRef.current);
  const [tool, setTool] = useState<Tool>('brush');
  const [layers, setLayers] = useState<DrawingLayer[]>([]);
  const [activeId, setActiveId] = useState('');
  const [selectedObjectId, setSelectedObjectId] = useState('');
  const [mainColor, setMainColor] = useState(() => fromHex('#252b34'));
  const [subColor, setSubColor] = useState(() => fromHex('#ffffff'));
  const [ink, setInk] = useState<Ink>('main');
  const [editInk, setEditInk] = useState<'main' | 'sub'>('main');
  const [colorTab, setColorTab] = useState<'rgb' | 'hls'>('rgb');
  const [brushSize, setBrushSize] = useState(14);
  const [stabilization, setStabilization] = useState(1);
  const [airbrushSoftness, setAirbrushSoftness] = useState(1);
  const [opacities, setOpacities] = useState({ brush: 100, lasso: 100, airbrush: 35 });
  const [historyPosition, setHistoryPosition] = useState({ index: -1, length: 0 });
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState('キャンバスを準備しています…');
  const [dragging, setDragging] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const worldSize = sceneMatrix ? DRAWING_COMPOSITION_SIZE : size;
  const cursorMatrix = drawingCursorMatrix(view, sceneMatrix);
  const cursorDiameter = brushSize * (tool === 'airbrush' ? airbrushSpread({ spread: DEFAULT_AIRBRUSH_SPREAD, softness: airbrushSoftness }) : 1);
  const cursorScreenSize = cursorDiameter * view.scale * drawingMatrixScale(sceneMatrix);
  const selectedColor = editInk === 'main' ? mainColor : subColor;
  const currentColor = ink === 'sub' ? colorHex(subColor) : colorHex(mainColor);
  const activeLayer = layers.find(layer => layer.id === activeId);
  const activeObject=activeLayer?.objects?.find(object=>object.id===selectedObjectId)??activeLayer?.objects?.at(-1);
  const inkTool = tool === 'lasso' || tool === 'airbrush' ? tool : 'brush';
  const opacity = opacities[inkTool];

  useEffect(() => { changeRef.current = onChange; }, [onChange]);
  const drawingOwner=useId();
  useLayoutEffect(() => {
    const reference=referenceRef.current,foreground=foregroundRef.current,overlay=subtitleRef.current,onion=onionRef.current;
    if(!compositionTargets||!reference||!foreground||!overlay||!onion)return;
    const targets={reference,foreground,overlay,onion};compositionTargets.current=targets;
    return()=>{if(compositionTargets.current===targets)compositionTargets.current=null;};
  },[compositionTargets]);
  function viewportFocused() { return !!viewportRef.current?.contains(focusedElement(viewportRef.current)); }
  function ownsEvent(event:Event){return eventElement(event)?.closest('[data-drawing-owner]')?.getAttribute('data-drawing-owner')===drawingOwner;}
  function buildAsset(): MediaAsset | null {
    const canvas = canvasRef.current;
    if (!canvas || !documentReadyRef.current) return null;
    const drawingLayers = serializeLayers(), frame = frameSizeRef.current;
    const outputBounds = vectorBounds(drawingLayers, frame.width, frame.height);
    return { ...documentMetaRef.current, width: outputBounds.width, height: outputBounds.height, src: svgDataUrl(drawingSvg(drawingLayers, outputBounds)), drawingLayers, frame: { x: -outputBounds.x, y: -outputBounds.y, width: frame.width, height: frame.height } };
  }
  function notifyChange() {
    if (!embedded || !documentReadyRef.current || !changeRef.current) return;
    try { const next = buildAsset(); if (next) changeRef.current(next); }
    catch { setStatus('描画を自動保存できませんでした。「描画を終了」から再度お試しください。'); }
  }

  function syncLayers() { setLayers(layersRef.current.map(layer => ({ ...layer.data, transform: { corners: copyCorners(layer.data.transform.corners) } }))); }
  function selectLayer(id: string) { activeIdRef.current=id;setActiveId(id); }
  function renderComposite() {
    const canvas=canvasRef.current; if(!canvas)return;
    const started=performance.now();
    const pending=gestureRef.current;
    const writing=pending&&['brush','lasso','airbrush'].includes(pending.kind)?pending:null;
    const nextBounds=writing?.frozenBounds??vectorBounds(layersRef.current.map(layer=>layer.data),frameSizeRef.current.width,frameSizeRef.current.height);
    const ratio=drawingRasterRatio(nextBounds.width,nextBounds.height,viewRef.current.scale,sceneMatrixRef.current),pixelWidth=Math.max(1,Math.round(nextBounds.width*ratio)),pixelHeight=Math.max(1,Math.round(nextBounds.height*ratio));
    if(canvas.width!==pixelWidth||canvas.height!==pixelHeight){canvas.width=pixelWidth;canvas.height=pixelHeight;}
    if(JSON.stringify(boundsRef.current)!==JSON.stringify(nextBounds)){boundsRef.current=nextBounds;setBounds(nextBounds);}
    canvas.dataset.drawingBounds=JSON.stringify(nextBounds);
    canvas.dataset.drawingResolution=String(ratio);
    const signature=JSON.stringify([nextBounds,pixelWidth,pixelHeight]);
    if(cacheSignatureRef.current!==signature){passCacheRef.current.clear();cacheSignatureRef.current=signature;}
    const context=canvas.getContext('2d')!; context.resetTransform();context.clearRect(0,0,canvas.width,canvas.height);
    let scratch=warpCanvasRef.current;if(!scratch||scratch.width!==pixelWidth||scratch.height!==pixelHeight)scratch=warpCanvasRef.current=makeCanvas(pixelWidth,pixelHeight);
    for(const pass of drawingPasses(layersRef.current.map(layer=>layer.data))) {
      const layer=layersRef.current.find(item=>item.data.id===pass.layer.id)!;
      if(!layer.data.visible || layer.data.opacity<=0)continue;
      const temporary=scratch.getContext('2d')!;temporary.resetTransform();temporary.clearRect(0,0,pixelWidth,pixelHeight);temporary.globalCompositeOperation='source-over';temporary.globalAlpha=1;temporary.setTransform(ratio,0,0,ratio,-nextBounds.x*ratio,-nextBounds.y*ratio);
      const key=`${layer.data.id}:${pass.channel}`,transform=JSON.stringify(layer.data.transform.corners),cached=passCacheRef.current.get(key);
      if(cached&&cached.objects===layer.data.objects&&cached.source===layer.canvas&&cached.transform===transform){temporary.save();temporary.resetTransform();temporary.drawImage(cached.canvas,0,0);temporary.restore();renderStatsRef.current.cacheHits++;}
      else{
        if(layer.data.kind==='vector')renderVectorObjects(temporary,layer.data,pass.objects);else drawWarped(temporary,layer);
        if(pixelWidth*pixelHeight<=16_000_000){const copy=makeCanvas(pixelWidth,pixelHeight);copy.getContext('2d')!.drawImage(scratch,0,0);if(passCacheRef.current.size>=3)passCacheRef.current.delete(passCacheRef.current.keys().next().value!);passCacheRef.current.set(key,{objects:layer.data.objects,source:layer.canvas,transform,canvas:copy});}
      }
      if(writing?.layerId===layer.data.id&&(pass.channel==='all'||writing.erase||pass.channel===(writing.channel??'main')))renderVectorObjects(temporary,layer.data,[gestureObject(writing)]);
      context.save();context.globalAlpha=layer.data.opacity;context.globalCompositeOperation=layer.data.blendMode;
      context.drawImage(scratch,0,0);
      context.restore();
    }
    const stats=renderStatsRef.current;stats.count++;stats.totalMs+=performance.now()-started;canvas.dataset.drawingRenderStats=JSON.stringify(stats);
  }
  function requestStrokeRender() { if(!strokeRenderRef.current)strokeRenderRef.current=requestAnimationFrame(()=>{strokeRenderRef.current=0;renderComposite();}); }
  function serializeLayers(): DrawingLayer[] {
    return layersRef.current.map(layer=>{
      if(layer.dirty || !layer.data.src){
        if(layer.data.kind==='vector'){const preview={...layer.data,visible:true,opacity:1,blendMode:'source-over' as const};layer.data.src=svgDataUrl(drawingSvg([preview],vectorBounds([preview],frameSizeRef.current.width,frameSizeRef.current.height)));}
        else layer.data.src=layer.canvas.toDataURL('image/png');layer.dirty=false;
      }
      return {...layer.data,objects:layer.data.objects?.map(object=>({...object,points:object.points.map(point=>({...point}))})),transform:{corners:copyCorners(layer.data.transform.corners)}};
    });
  }
  function gestureObject(gesture: Gesture): DrawingObject { return { id: gesture.objectId || crypto.randomUUID(), type: gesture.kind==='lasso'?'lasso':gesture.kind==='airbrush'?'airbrush':'stroke', points: gesture.points, color: gesture.color, opacity: gesture.opacity, size: gesture.size, ...(gesture.kind==='airbrush'?{spread:gesture.spread??DEFAULT_AIRBRUSH_SPREAD,softness:gesture.softness}:{}), erase: gesture.erase, channel:gesture.channel??'main' }; }

  function setView(next: View) { const changed=viewRef.current.scale!==next.scale;viewRef.current = next; setViewState(next);if(changed&&documentReadyRef.current)renderComposite(); }
  function fitCanvas(width = frameSizeRef.current.width, height = frameSizeRef.current.height) {
    if (sceneMatrixRef.current) { width = DRAWING_COMPOSITION_SIZE.width; height = DRAWING_COMPOSITION_SIZE.height; }
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    autoFitRef.current = true;
    setView({ x: 0, y: 0, rotation: 0, scale: Math.max(0.01, Math.min((rect.width - 36) / width, (rect.height - 36) / height, 1)) });
  }
  useLayoutEffect(() => {
    const previous = sceneMatrixRef.current;
    sceneMatrixRef.current = sceneMatrix;
    if (documentReadyRef.current && drawingMatrixScale(previous) !== drawingMatrixScale(sceneMatrix)) renderComposite();
    if (!!previous !== !!sceneMatrix && autoFitRef.current && documentReadyRef.current) fitCanvas();
    // Native input and the resize observer read the latest camera from this ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneMatrix]);
  function recordSnapshot(notify = true) {
    if (!canvasRef.current || !documentReadyRef.current) return;
    const snapshot: LayerSnapshot = { layers: serializeLayers(), activeId: activeIdRef.current };
    const history = historyRef.current;
    const previous=history.snapshots[history.index];
    if(previous && JSON.stringify(previous.layers)===JSON.stringify(snapshot.layers))return;
    history.snapshots = [...history.snapshots.slice(0, history.index + 1), snapshot];
    const weight=(item:LayerSnapshot)=>item.layers.reduce((sum,layer)=>sum+layer.src.length,0);
    let total = history.snapshots.reduce((sum, item) => sum + weight(item), 0);
    while (history.snapshots.length > 2 && (history.snapshots.length > 25 || total > 96 * 1024 * 1024)) total -= weight(history.snapshots.shift()!);
    history.index = history.snapshots.length - 1;
    setHistoryPosition({ index: history.index, length: history.snapshots.length });
    syncLayers();
    if (notify) notifyChange();
  }
  async function restoreHistory(direction: number) {
    if (readOnly || busy || !documentReadyRef.current || gestureRef.current) return;
    const history = historyRef.current, index = history.index + direction;
    const snapshot = history.snapshots[index];
    if (!snapshot) return;
    const generation = generationRef.current;
    setBusy(true);
    try {
      const restored=await Promise.all(snapshot.layers.map(async data=>{
        if(data.kind==='vector')return{data:{...data,objects:data.objects?.map(object=>({...object,points:object.points.map(point=>({...point}))})),transform:{corners:copyCorners(data.transform.corners)}},canvas:makeCanvas(1,1),dirty:false};
        // History images are deliberately not retained in the shared asset cache.
        const image=await new Promise<HTMLImageElement>((resolve,reject)=>{const image=new Image();image.onload=()=>resolve(image);image.onerror=reject;image.src=data.src;});
        const canvas=makeCanvas(data.width,data.height);canvas.getContext('2d')!.drawImage(image,0,0,canvas.width,canvas.height);
        return {data:{...data,transform:{corners:copyCorners(data.transform.corners)}},canvas,dirty:false};
      }));
      if (!mountedRef.current || generation !== generationRef.current || !canvasRef.current) return;
      layersRef.current=restored;selectLayer(snapshot.activeId);syncLayers();renderComposite();
      history.index = index;
      setHistoryPosition({ index, length: history.snapshots.length });
      setStatus(direction < 0 ? 'ひとつ前に戻しました' : '操作をやり直しました');
      notifyChange();
    } catch { if (mountedRef.current && generation === generationRef.current) setStatus('履歴を復元できませんでした。'); }
    finally { if (mountedRef.current && generation === generationRef.current) setBusy(false); }
  }
  async function addImportedAssets(assets: MediaAsset[], generation = generationRef.current) {
    // Finish every read before changing the canvas, so a failed read cannot leave a half-imported image.
    const loaded = await Promise.all(assets.map(item => loadAssetImage(item.src)));
    if (!mountedRef.current || generation !== generationRef.current || !canvasRef.current) return;
    const {width:frameWidth,height:frameHeight} = frameSizeRef.current;
    for (const [index,image] of loaded.entries()) {
      const ratio=Math.min(1,8192/Math.max(image.naturalWidth,image.naturalHeight)),width=Math.max(1,Math.round(image.naturalWidth*ratio)),height=Math.max(1,Math.round(image.naturalHeight*ratio));
      const raster=makeCanvas(width,height);raster.getContext('2d')!.drawImage(image,0,0,width,height);
      const data:DrawingLayer={id:crypto.randomUUID(),name:assets[index].name||`画像 ${layersRef.current.length+1}`,src:'',width,height,visible:true,opacity:1,blendMode:'source-over',kind:'raster',transform:{corners:fitCorners(width,height,frameWidth,frameHeight)}};
      layersRef.current.push({data,canvas:raster,dirty:true});
    }
    ensureDrawingStream();syncLayers();renderComposite();recordSnapshot(); setStatus(`${assets.length}枚の画像を追加しました`);
  }
  function editVectorObject(update: Partial<DrawingObject>) {
    if(!activeLayer||!activeObject||readOnly||busy||gestureRef.current)return;
    const layer=layersRef.current.find(item=>item.data.id===activeIdRef.current);if(!layer)return;
    layer.data.objects=(layer.data.objects??[]).map(object=>object.id===activeObject.id?{...object,...update}:object);layer.dirty=true;renderComposite();recordSnapshot();
  }
  function ensureDrawingStream() {
    const existing=layersRef.current.find(layer=>isDrawingStream(layer.data)&&layer.data.visible);
    if(existing){selectLayer(existing.data.id);return existing;}
    const only=layersRef.current.length===1?layersRef.current[0]:null;
    if(only?.data.kind==='vector'&&only.data.visible&&only.data.opacity===1&&only.data.blendMode==='source-over'){only.data.id='drawing-stream-'+only.data.id;only.data.name='作画';only.dirty=true;selectLayer(only.data.id);return only;}
    const{width,height}=frameSizeRef.current;
    const data:DrawingLayer={id:'drawing-stream-'+crypto.randomUUID(),name:'作画',src:'',width,height,visible:true,opacity:1,blendMode:'source-over',kind:'vector',objects:[],transform:{corners:fitCorners(width,height,width,height)}};
    const layer={data,canvas:makeCanvas(1,1),dirty:true};layersRef.current.push(layer);selectLayer(data.id);return layer;
  }
  async function importFiles(files: File[]) {
    if(!files.length)return;
    if(onImportImages){await onImportImages(files);return;}
    if (readOnly || busy || !documentReadyRef.current || importBusyRef.current || gestureRef.current) return;
    const images = files.filter(file => file.type.startsWith('image/'));
    if (!images.length) { setStatus('PNG・JPEGなどの画像ファイルを読み込んでください。'); return; }
    importBusyRef.current = true; setBusy(true);
    const generation = generationRef.current;
    try {
      await addImportedAssets(await Promise.all(images.map(imageFileToAsset)), generation);
    } catch (error) { if (mountedRef.current && generation === generationRef.current) setStatus(error instanceof Error ? error.message : '画像を読み込めませんでした。'); }
    finally { if (generation === generationRef.current) { importBusyRef.current = false; if (mountedRef.current) setBusy(false); } }
  }
  async function pasteImage() {
    if (readOnly || busy || !documentReadyRef.current || importBusyRef.current || gestureRef.current) return;
    importBusyRef.current = true; setBusy(true);
    const generation = generationRef.current;
    try {
      const pasted = await readClipboardAsset();
      if (!mountedRef.current || generation !== generationRef.current) return;
      if (pasted) await addImportedAssets([pasted], generation);
      else setStatus('クリップボードに画像がありません。画像をコピーしてから貼り付けてください。');
    } catch { if (mountedRef.current && generation === generationRef.current) setStatus('画像を貼り付けできませんでした。Ctrl＋V またはファイル読み込みをお試しください。'); }
    finally { if (generation === generationRef.current) { importBusyRef.current = false; if (mountedRef.current) setBusy(false); } }
  }

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    const generation = ++generationRef.current;
    const shouldFocus = !persistent && (!embedded || viewportFocused() || !everInitializedRef.current);
    documentReadyRef.current = false;
    cancelAnimationFrame(strokeRenderRef.current);strokeRenderRef.current=0;passCacheRef.current.clear();
    importBusyRef.current = false;
    gestureRef.current = null;
    documentMetaRef.current = { id: asset?.id || crypto.randomUUID(), name: asset?.name || '描画.png' };
    const previousFocus = focusedElement(dialogRef.current) as HTMLElement|null;
    async function initialize() {
      try {
        await Promise.resolve();
        if (!active) return;
        setBusy(true); setSpaceHeld(false); setStatus('キャンバスを準備しています…');
        const stored=asset?.drawingLayers?.filter(layer=>layer && typeof layer.id==='string' && (layer.kind==='vector'&&Array.isArray(layer.objects)||typeof layer.src==='string'&&layer.src.startsWith('data:image/')));
        const image = asset && !stored?.length ? await loadAssetImage(asset.src) : null;
        if (!active || !canvasRef.current || !overlayRef.current) return;
        const sourceWidth=image?.naturalWidth||asset?.width||1920,sourceHeight=image?.naturalHeight||asset?.height||1080;
        const frame=asset?.frame;
        const width=Math.max(1,Math.round(frame?.width||sourceWidth)),height=Math.max(1,Math.round(frame?.height||sourceHeight));
        frameSizeRef.current={width,height};
        const canvas = canvasRef.current;
        canvas.width = width; canvas.height = height;
        overlayRef.current.width = width; overlayRef.current.height = height;
        if(stored?.length) {
          const restored=await Promise.all(stored.map(async layer=>{
            const vector=layer.kind==='vector';
            const source=vector?null:await loadAssetImage(layer.src),sourceRatio=source?Math.min(1,8192/Math.max(source.naturalWidth,source.naturalHeight)):1;
            const lw=vector?Math.max(1,layer.width||width):Math.max(1,Math.round(source!.naturalWidth*sourceRatio)),lh=vector?Math.max(1,layer.height||height):Math.max(1,Math.round(source!.naturalHeight*sourceRatio));
            const raster=makeCanvas(vector?1:lw,vector?1:lh);if(source)raster.getContext('2d')!.drawImage(source,0,0,lw,lh);
            const incoming=layer.transform?.corners;
            const corners=Array.isArray(incoming)&&incoming.length===4&&incoming.every(p=>p&&Number.isFinite(p.x)&&Number.isFinite(p.y))?copyCorners(incoming):fitCorners(lw,lh,width,height);
            const objects=vector?(layer.objects??[]).filter(object=>object&&['stroke','lasso','airbrush'].includes(object.type)&&Array.isArray(object.points)).map(object=>({...object,opacity:clamp(object.opacity??1,0,1),size:Math.max(.1,object.size||14),points:object.points.filter(point=>Number.isFinite(point.x)&&Number.isFinite(point.y)).map(point=>({...point,pressure:clamp(point.pressure??1,.03,1)}))})):undefined;
            const data:DrawingLayer={...layer,id:layer.id||crypto.randomUUID(),name:layer.name||'レイヤー',src:layer.src||'',kind:vector?'vector':'raster',objects,width:lw,height:lh,visible:layer.visible!==false,opacity:clamp(Number.isFinite(layer.opacity)?layer.opacity:1,0,1),blendMode:BLEND_MODES.some(mode=>mode.value===layer.blendMode)?layer.blendMode:'source-over',transform:{corners:validQuad(corners)?corners:fitCorners(lw,lh,width,height)}};
            return{data,canvas:raster,dirty:sourceRatio!==1};
          }));
          if(!active)return;layersRef.current=restored;
        }else{
          const raster=makeCanvas(sourceWidth,sourceHeight);if(image)raster.getContext('2d')!.drawImage(image,0,0,sourceWidth,sourceHeight);
          const pixels=image?raster.getContext('2d')!.getImageData(0,0,sourceWidth,sourceHeight).data:null;
          let painted=false;if(pixels)for(let index=3;index<pixels.length;index+=4)if(pixels[index]){painted=true;break;}
          if(painted){const x=-(frame?.x||0),y=-(frame?.y||0);const data:DrawingLayer={id:crypto.randomUUID(),name:'元の画像',src:'',kind:'raster',width:sourceWidth,height:sourceHeight,visible:true,opacity:1,blendMode:'source-over',transform:{corners:[{x,y},{x:x+sourceWidth,y},{x:x+sourceWidth,y:y+sourceHeight},{x,y:y+sourceHeight}]}};layersRef.current=[{data,canvas:raster,dirty:true}];}
          else{layersRef.current=[];ensureDrawingStream();}
        }
        ensureDrawingStream();syncLayers();renderComposite();
        setSize({ width, height });
        // Exposure changes share one drawing workspace, including its current hand/zoom/rotation view.
        if(!embedded||!persistent||!everInitializedRef.current)fitCanvas(width,height);
        documentReadyRef.current = true; everInitializedRef.current = true;
        historyRef.current = { snapshots: [], index: -1 }; recordSnapshot(false);
        setStatus('描画できます。画像の貼り付け・ドロップにも対応しています。');
        if (shouldFocus) viewportRef.current?.focus({ preventScroll: true });
      } catch { if (active) setStatus('元の画像を読み込めませんでした。閉じて、もう一度お試しください。'); }
      finally { if (active && generation === generationRef.current) setBusy(false); }
    }
    void initialize();
    return () => { active = false; mountedRef.current = false; spaceRef.current = false;cancelAnimationFrame(strokeRenderRef.current);strokeRenderRef.current=0;if (!embedded) previousFocus?.focus({ preventScroll: true }); };
    // Parent autosave echoes new pixels with the same ID; only a new document ID hydrates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset?.id, revisionKey]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let animation = 0,observer:ResizeObserver|null=null;
    const resize=()=>{
      cancelAnimationFrame(animation);
      animation = requestAnimationFrame(() => { if (autoFitRef.current && documentReadyRef.current) fitCanvas(); });
    };
    const observe=()=>{observer?.disconnect();const NativeObserver=viewport.ownerDocument.defaultView?.ResizeObserver??ResizeObserver;observer=new NativeObserver(resize);observer.observe(viewport);resize();};
    observe();window.addEventListener('sso:workspace-layout-change',observe);
    return () => { observer?.disconnect(); cancelAnimationFrame(animation);window.removeEventListener('sso:workspace-layout-change',observe); };
    // Fitting reads the current canvas dimensions and view from refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    if(liveComposition&&compositionTargets){
      const canvas=onionRef.current,context=canvas?.getContext('2d');
      if(canvas&&context){context.resetTransform();context.clearRect(0,0,canvas.width,canvas.height);}
      return;
    }
    let active = true;
    async function drawGuides(canvas: HTMLCanvasElement | null, sources: Array<{ src: string; opacity: number; tint?: string }>) {
      if (!canvas) return;
      canvas.width = worldSize.width; canvas.height = worldSize.height;
      const context = canvas.getContext('2d')!;
      context.clearRect(0, 0, worldSize.width, worldSize.height);
      const images = await Promise.all(sources.map(async source => ({ ...source, image: await loadAssetImage(source.src) })));
      if (!active) return;
      context.clearRect(0, 0, worldSize.width, worldSize.height);
      for (const source of images) {
        let image: CanvasImageSource = source.image;
        if (source.tint) {
          const tinted = makeCanvas(worldSize.width, worldSize.height), tintContext = tinted.getContext('2d')!;
          tintContext.drawImage(source.image, 0, 0, worldSize.width, worldSize.height);
          tintContext.globalCompositeOperation = 'source-in'; tintContext.fillStyle = source.tint; tintContext.fillRect(0, 0, worldSize.width, worldSize.height);
          image = tinted;
        }
        context.save(); context.globalAlpha = clamp(source.opacity, 0, 1); context.drawImage(image, 0, 0, worldSize.width, worldSize.height); context.restore();
      }
    }
    void Promise.all([
      drawGuides(referenceRef.current, referenceSrc ? [{ src: referenceSrc, opacity: 1 }] : []),
      drawGuides(onionRef.current, (onionSkins ?? []).filter(skin => skin.src && skin.opacity > 0)),
      drawGuides(foregroundRef.current, foregroundSrc ? [{ src: foregroundSrc, opacity: 1 }] : []),
      drawGuides(subtitleRef.current, overlaySrc ? [{ src: overlaySrc, opacity: 1 }] : []),
    ]).catch(() => { if (active) setStatus('参照画像を表示できませんでした。描画と保存は続けられます。'); });
    return () => { active = false; };
  }, [referenceSrc, foregroundSrc, overlaySrc, onionSkins, worldSize.width, worldSize.height, liveComposition, compositionTargets]);

  const keyDown = useEffectEvent((event: KeyboardEvent) => {
      if(isExternalWorkspaceEvent(event)&&!ownsEvent(event))return;
      if (event.defaultPrevented || embedded && !dialogRef.current?.contains(focusedElement(dialogRef.current))&&!ownsEvent(event)) return;
      if(onNavigate&&!editableTarget(event.target)&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&['a','s'].includes(event.key.toLowerCase())){event.preventDefault();event.stopPropagation();onNavigate(event.key.toLowerCase()==='a'?-1:1);return;}
      if (event.key === 'Escape') { if(persistent)return;event.preventDefault(); event.stopPropagation(); if (!gestureRef.current) onClose(); return; }
      if (!embedded && event.key === 'Tab') {
        const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]') || []).filter(element => element.offsetParent !== null);
        const first = focusable[0], last = focusable[focusable.length - 1];
        const activeElement=focusedElement(dialogRef.current);
        if (event.shiftKey && (activeElement === first || !dialogRef.current?.contains(activeElement))) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && activeElement === last) { event.preventDefault(); first?.focus(); }
        return;
      }
      if (editableTarget(event.target)) return;
      if(event.key==='Enter'&&onTogglePlayback&&!event.repeat){event.preventDefault();event.stopPropagation();onTogglePlayback();return;}
      if (event.code==='Space'){event.preventDefault();event.stopPropagation();spaceRef.current=true;setSpaceHeld(true);return;}
      if(event.key.toLowerCase()==='v'&&!event.ctrlKey&&!event.metaKey&&onCameraActiveChange){event.preventDefault();event.stopPropagation();onCameraActiveChange(cameraOnly||!cameraActive);return;}
      if(readOnly||cameraOnly)return;
      if(cameraActive){const key=event.key.toLowerCase();if(!event.ctrlKey&&!event.metaKey&&!event.altKey&&['b','l','j','t'].includes(key)){event.preventDefault();event.stopPropagation();onCameraActiveChange?.(false);setTool(key==='b'?'brush':key==='l'?'lasso':key==='j'?'airbrush':event.shiftKey?'free':'scale');}return;}
      if ((event.ctrlKey || event.metaKey) && event.code === 'KeyZ') { event.preventDefault(); event.stopPropagation(); const direction=event.shiftKey?1:-1;if(onProjectHistory&&historyRef.current.snapshots.length===1)onProjectHistory(direction);else void restoreHistory(direction); }
      else if ((event.ctrlKey || event.metaKey) && event.code === 'KeyY') { event.preventDefault(); event.stopPropagation(); if(onProjectHistory&&historyRef.current.snapshots.length===1)onProjectHistory(1);else void restoreHistory(1); }
      else if (!(event.ctrlKey || event.metaKey || event.altKey)) {
        const key = event.key.toLowerCase();
        if (key === 'b') { event.stopPropagation();onCameraActiveChange?.(false); setTool('brush'); }
        if (key === 'l') { event.stopPropagation();onCameraActiveChange?.(false); setTool('lasso'); }
        if (key === 'j') { event.stopPropagation();onCameraActiveChange?.(false); setTool('airbrush'); }
        if (key === 't') { event.stopPropagation();onCameraActiveChange?.(false); setTool(event.shiftKey?'free':'scale'); }
        if (key === 'e'||key==='c') { event.preventDefault();event.stopPropagation(); setInk(previous => previous === 'transparent' ? editInk : 'transparent'); }
        if (key === 'x') { event.stopPropagation(); setMainColor(subColor); setSubColor(mainColor); }
      }
  });
  const keyUp = useEffectEvent((event: KeyboardEvent) => { if (event.code === 'Space') { spaceRef.current = false; setSpaceHeld(false); } });
  const blur = useEffectEvent(() => { spaceRef.current = false; setSpaceHeld(false); });
  const paste = useEffectEvent((event: ClipboardEvent) => {
      if(isExternalWorkspaceEvent(event)&&!ownsEvent(event))return;
      if(readOnly)return;
      if (embedded && !viewportFocused()) return;
      if (editableTarget(event.target)) return;
      const files = Array.from(event.clipboardData?.items || []).filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => !!file);
      if (files.length) { event.preventDefault(); event.stopPropagation(); void importFiles(files); }
  });
  useEffect(() => {
    window.addEventListener('keydown', keyDown, true); window.addEventListener('keyup', keyUp, true);
    window.addEventListener('blur', blur); window.addEventListener('paste', paste, true);
    return () => { window.removeEventListener('keydown', keyDown, true); window.removeEventListener('keyup', keyUp, true); window.removeEventListener('blur', blur); window.removeEventListener('paste', paste, true); };
  }, []);

  function pointAt(clientX: number, clientY: number, pressure: number, pointerType: string, compositionOnly = false): Point | null {
    const rect = viewportRef.current!.getBoundingClientRect(), matrix = sceneMatrixRef.current;
    const point = drawingPointInSource({ x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 }, viewRef.current, matrix ? DRAWING_COMPOSITION_SIZE : frameSizeRef.current, compositionOnly ? undefined : matrix);
    return point ? { ...point, pressure: pointerType === 'pen' ? clamp(pressure || 0.01, 0.03, 1) : 1 } : null;
  }
  function addBrushPoint(gesture: Gesture, point: Point, time: number) {
    const previous = gesture.points.at(-1);
    const last = gesture.lastSample;
    gesture.lastSample = { point, time };
    if (gesture.kind !== 'brush' || (gesture.stabilization ?? 1) <= 1 || !previous || !last) {
      gesture.points.push(point);
      return;
    }
    const timeConstant = 60 * ((gesture.stabilization! - 1) / 99);
    const blend = 1 - Math.exp(-clamp(time - last.time, 1, 40) / timeConstant);
    gesture.points.push({
      x: previous.x + (point.x - previous.x) * blend,
      y: previous.y + (point.y - previous.y) * blend,
      pressure: point.pressure,
    });
  }
  function freezeStrokeBounds(): DrawingBounds | null {
    const rect=viewportRef.current!.getBoundingClientRect(),points=[[rect.left,rect.top],[rect.right,rect.top],[rect.right,rect.bottom],[rect.left,rect.bottom]].map(([x,y])=>pointAt(x,y,1,'mouse'));
    if (points.some(point=>!point)) return null;
    const visiblePoints=points as Point[];
    const current=boundsRef.current,padding=Math.max(cursorDiameter,64/Math.max(.01,viewRef.current.scale));
    const left=Math.floor(Math.min(current.x,...visiblePoints.map(point=>point.x))-padding),top=Math.floor(Math.min(current.y,...visiblePoints.map(point=>point.y))-padding);
    const right=Math.ceil(Math.max(current.x+current.width,...visiblePoints.map(point=>point.x))+padding),bottom=Math.ceil(Math.max(current.y+current.height,...visiblePoints.map(point=>point.y))+padding);
    return{x:left,y:top,width:right-left,height:bottom-top};
  }
  function fingerPair() {
    const [a,b] = fingers.current.values();
    return { x:(a.x+b.x)/2, y:(a.y+b.y)/2, distance:Math.max(2, Math.hypot(b.x-a.x,b.y-a.y)),
      angle: Math.atan2(b.y-a.y,b.x-a.x) };
  }
  function touchStart(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'touch' || cameraActive || spaceRef.current ||
        (event.target as Element).closest('.movie-dialogue-board-handle')) return;
    const points = fingers.current, stroke = gestureRef.current;
    if (stroke && !points.has(stroke.pointerId)) { event.stopPropagation(); return; }
    points.set(event.pointerId, {x:event.clientX,y:event.clientY});
    event.currentTarget.setPointerCapture(event.pointerId);
    if (points.size === 1 && !pencilOnly) return;
    event.preventDefault(); event.stopPropagation();
    if (points.size !== 2) return;
    if (stroke) finishGesture(event, true, stroke.pointerId);
    autoFitRef.current = false;
    pinch.current = {...fingerPair(),view:{...viewRef.current}};
  }
  function touchMove(event: ReactPointerEvent<HTMLDivElement>) {
    moveToolCursor(event);
    const points = fingers.current;
    if (!points.has(event.pointerId)) return;
    points.set(event.pointerId,{x:event.clientX,y:event.clientY});
    const start = pinch.current;
    if (!start || points.size !== 2) return;
    event.preventDefault(); event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect(), pair = fingerPair();
    const scale = clamp(start.view.scale * pair.distance / start.distance, .01, 16);
    const angle = pair.angle - start.angle, ratio = scale/start.view.scale;
    const ox = rect.left + rect.width/2, oy = rect.top + rect.height/2;
    const x = start.x-ox-start.view.x, y = start.y-oy-start.view.y;
    // Keep the point under the fingers stationary in document coordinates.
    const next = {scale, rotation:start.view.rotation+angle*180/Math.PI,
      x:pair.x-ox-ratio*(x*Math.cos(angle)-y*Math.sin(angle)),
      y:pair.y-oy-ratio*(x*Math.sin(angle)+y*Math.cos(angle))};
    viewRef.current = next;
    setViewState(next); // Re-rasterize once at the end of the gesture.
  }
  function touchEnd(event: ReactPointerEvent<HTMLDivElement>) {
    if (!fingers.current.delete(event.pointerId) || !pinch.current) return;
    if (fingers.current.size === 2) pinch.current={...fingerPair(), view:{...viewRef.current}};
    if (fingers.current.size < 2) { pinch.current=null; renderComposite(); }
  }
  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType==='pen' && fingers.current.has(gestureRef.current?.pointerId ?? -1)) {
      finishGesture(event,true,gestureRef.current!.pointerId);
    }
    if (event.pointerType==='pen') { fingers.current.clear(); pinch.current=null; }
    if (readOnly&&!spaceRef.current || cameraActive&&!spaceRef.current || busy || !documentReadyRef.current || event.button !== 0 || gestureRef.current) return;
    event.preventDefault(); event.stopPropagation(); viewportRef.current?.focus({ preventScroll: true });
    const point = pointAt(event.clientX, event.clientY, event.pressure, event.pointerType, spaceRef.current);
    if (!point) { setStatus('カメラの変形を元に戻してから描画してください。倍率が0に近い状態では描画できません。'); return; }
    if ((event.altKey || sampling) && !spaceRef.current) {
      setSampling(false);
      const canvas = canvasRef.current;
      const bounds=boundsRef.current;if(!canvas)return;
      const x=Math.floor((point.x-bounds.x)*canvas.width/bounds.width),y=Math.floor((point.y-bounds.y)*canvas.height/bounds.height);
      if(x<0||y<0||x>=canvas.width||y>=canvas.height)return;
      const pixel = canvas.getContext('2d')!.getImageData(x,y,1,1).data;
      if (pixel[3] === 0) { setInk('transparent'); setStatus('透明色を取得しました'); }
      else { const color = fromRgb(pixel[0], pixel[1], pixel[2]); if (editInk === 'main') setMainColor(color); else setSubColor(color); setInk(editInk); setStatus(`色を取得しました：${colorHex(color)}`); }
      return;
    }
    let kind:Gesture['kind'] = spaceRef.current ? event.ctrlKey || event.metaKey ? 'zoom' : event.shiftKey ? 'rotate' : 'pan' : tool;
    if (kind === 'pan' || kind === 'zoom' || kind === 'rotate') autoFitRef.current = false;
    let layer=layersRef.current.find(item=>item.data.id===activeIdRef.current);
    const writing=kind==='brush'||kind==='lasso'||kind==='airbrush',previousLayerId=layer?.data.id;
    const frozenBounds=writing?freezeStrokeBounds():undefined;
    if (writing&&!frozenBounds) { setStatus('カメラの変形が無効なため描画を停止しました。'); return; }
    let createdLayer=false;
    let handle=-1;
    if(writing||kind==='scale'||kind==='free') {
      if(!layer)return;
      if(!layer.data.visible){layer=ensureDrawingStream();syncLayers();}
      if(writing&&layer.data.kind!=='vector'){layer=ensureDrawingStream();createdLayer=true;syncLayers();}
      if(kind==='scale'||kind==='free') {
        const element=eventElement(event)?.closest<HTMLElement>('[data-drawing-handle]');
        handle=element?Number(element.dataset.drawingHandle):-1;
        if(handle<0){const linear=drawingCursorMatrix(viewRef.current,sceneMatrixRef.current);handle=layer.data.transform.corners.findIndex(p=>{const x=p.x-point.x,y=p.y-point.y;return Math.hypot(linear.a*x+linear.c*y,linear.b*x+linear.d*y)<14;});}
        if(handle<0){const local=localPoint(layer,point);if(local.x<0||local.y<0||local.x>layer.data.width||local.y>layer.data.height)return;kind='move';}
      }
    }
    const gesture: Gesture = { kind, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, view: { ...viewRef.current }, points: [], color: currentColor, erase: ink === 'transparent', size: brushSize, spread:kind==='airbrush'?DEFAULT_AIRBRUSH_SPREAD:undefined, softness:airbrushSoftness, stabilization, opacity: opacity / 100,objectId:crypto.randomUUID(),createdLayer,previousLayerId,channel:ink==='sub'?'sub':'main',frozenBounds:frozenBounds??undefined };
    if(!writing&&['scale','free','move'].includes(kind))gesture.companions=layersRef.current.map(item=>({id:item.data.id,corners:copyCorners(item.data.transform.corners)}));
    if(layer){gesture.layerId=layer.data.id;gesture.corners=copyCorners(layer.data.transform.corners);gesture.origin=point;gesture.handle=handle;}
    if (writing) {
      const local=localPoint(layer!,point);
      const corners=layer!.data.transform.corners,areaScale=Math.sqrt(Math.abs((corners[1].x-corners[0].x)*(corners[3].y-corners[0].y)-(corners[1].y-corners[0].y)*(corners[3].x-corners[0].x))/(layer!.data.width*layer!.data.height));
      gesture.size=brushSize/Math.max(.01,areaScale);
      addBrushPoint(gesture, local, event.timeStamp);
    }
    gestureRef.current = gesture;renderComposite();event.currentTarget.setPointerCapture(event.pointerId);
  }
  function pointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    event.preventDefault(); event.stopPropagation();
    const dx = event.clientX - gesture.startX, dy = event.clientY - gesture.startY;
    if (gesture.kind === 'pan') { setView({ ...gesture.view, x: gesture.view.x + dx, y: gesture.view.y + dy }); return; }
    if (gesture.kind === 'rotate') { setView({ ...gesture.view, rotation: gesture.view.rotation + dx * 0.4 }); return; }
    if (gesture.kind === 'zoom') {
      const rect = viewportRef.current!.getBoundingClientRect(), scale = clamp(gesture.view.scale * Math.exp((dx - dy) * 0.006), 0.01, 16), factor = scale / gesture.view.scale;
      const x = gesture.startX - rect.left - rect.width / 2 - gesture.view.x, y = gesture.startY - rect.top - rect.height / 2 - gesture.view.y;
      setView({ ...gesture.view, scale, x: gesture.view.x + x * (1 - factor), y: gesture.view.y + y * (1 - factor) }); return;
    }
    const layer=layersRef.current.find(item=>item.data.id===gesture.layerId);if(!layer)return;
    if(gesture.kind==='scale'||gesture.kind==='free'||gesture.kind==='move') {
      const point=pointAt(event.clientX,event.clientY,event.pressure,event.pointerType),original=gesture.corners!;
      if (!point) { finishGesture(event,true); setStatus('カメラの変形が無効なため描画を停止しました。'); return; }
      let corners=copyCorners(original);
      if(gesture.kind==='move')corners=corners.map(p=>({x:p.x+point.x-gesture.origin!.x,y:p.y+point.y-gesture.origin!.y})) as Corners;
      else if(gesture.kind==='free')corners[gesture.handle!]={x:point.x,y:point.y};
      else {
        const anchor=original[(gesture.handle!+2)%4],handle=original[gesture.handle!],vx=handle.x-anchor.x,vy=handle.y-anchor.y;
        const uniform=clamp(((point.x-anchor.x)*vx+(point.y-anchor.y)*vy)/(vx*vx+vy*vy),.02,50);
        const sx=event.shiftKey&&Math.abs(vx)>.01?clamp((point.x-anchor.x)/vx,.02,50):uniform,sy=event.shiftKey&&Math.abs(vy)>.01?clamp((point.y-anchor.y)/vy,.02,50):uniform;
        corners=corners.map(p=>({x:anchor.x+(p.x-anchor.x)*sx,y:anchor.y+(p.y-anchor.y)*sy})) as Corners;
      }
      if(validQuad(corners)){
        const basis={...layer,data:{...layer.data,transform:{corners:gesture.corners!}}};
        for(const companion of gesture.companions??[]){const target=layersRef.current.find(item=>item.data.id===companion.id);if(!target||target===layer)continue;const mapped=companion.corners.map(point=>{const local=localPoint(basis,{...point,pressure:1});return mapPoint(corners,local.x/layer.data.width,local.y/layer.data.height);}) as Corners;if(validQuad(mapped)){target.data.transform={corners:mapped};target.dirty=true;}}
        layer.data.transform={corners};layer.dirty=true;syncLayers();renderComposite();
      }return;
    }
    const events = typeof event.nativeEvent.getCoalescedEvents === 'function' ? event.nativeEvent.getCoalescedEvents() : [];
    const samples = events.length ? events : [event.nativeEvent];
    for (const sample of samples) {
      const sourcePoint=pointAt(sample.clientX, sample.clientY, sample.pressure, sample.pointerType);
      if (!sourcePoint) { finishGesture(event,true); setStatus('カメラの変形が無効なため描画を停止しました。'); return; }
      const point = localPoint(layer,sourcePoint);
      if (gesture.kind === 'brush'||gesture.kind==='airbrush') addBrushPoint(gesture, point, sample.timeStamp);
      else if (Math.hypot(point.x - gesture.points[gesture.points.length - 1].x, point.y - gesture.points[gesture.points.length - 1].y) > 1 / Math.max(.01,viewRef.current.scale*drawingMatrixScale(sceneMatrixRef.current))) gesture.points.push(point);
    }
    requestStrokeRender();
  }
  function finishGesture(event: ReactPointerEvent<HTMLDivElement>, cancelled = false, pointerId = event.pointerId) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== pointerId) return;
    cancelAnimationFrame(strokeRenderRef.current);strokeRenderRef.current=0;
    event.preventDefault(); event.stopPropagation(); gestureRef.current = null;
    const layer=layersRef.current.find(item=>item.data.id===gesture.layerId);
    if(cancelled && layer && gesture.corners){layer.data.transform={corners:copyCorners(gesture.corners)};for(const companion of gesture.companions??[]){const target=layersRef.current.find(item=>item.data.id===companion.id);if(target)target.data.transform={corners:copyCorners(companion.corners)};}}
    else if (!cancelled && layer && ['brush','airbrush','lasso'].includes(gesture.kind) && (gesture.kind!=='lasso'||gesture.points.length>2)) {
      if (gesture.kind === 'brush' && (gesture.stabilization ?? 1) > 1 && gesture.lastSample && gesture.points.length > 1) {
        const tip = gesture.points.at(-1)!;
        const end = gesture.lastSample.point;
        if (Math.hypot(end.x - tip.x, end.y - tip.y) > .1) gesture.points.push(end);
      }
      layer.data.objects=[...(layer.data.objects??[]),gestureObject(gesture)];layer.dirty=true;setSelectedObjectId(gesture.objectId!);
    }
    if(cancelled&&gesture.createdLayer){layersRef.current=layersRef.current.filter(item=>item.data.id!==gesture.layerId);if(gesture.previousLayerId)selectLayer(gesture.previousLayerId);}
    overlayRef.current?.getContext('2d')?.clearRect(0, 0, size.width, size.height);
    renderComposite();syncLayers();
    if (!cancelled && !['pan','zoom','rotate'].includes(gesture.kind)) recordSnapshot();
    if (pointerId === event.pointerId && event.currentTarget.hasPointerCapture(pointerId)) event.currentTarget.releasePointerCapture(pointerId);
  }
  function changeColor(channel: 'r' | 'g' | 'b' | 'h' | 'l' | 's', value: number) {
    if (!Number.isFinite(value)) return;
    const next = { ...selectedColor, [channel]: clamp(value, 0, channel === 'h' ? 359 : ['r', 'g', 'b'].includes(channel) ? 255 : 100) };
    const converted = ['r', 'g', 'b'].includes(channel) ? fromRgb(next.r, next.g, next.b) : fromHls(next.h, next.l, next.s);
    if (editInk === 'main') setMainColor(converted); else setSubColor(converted);
  }
  function gradient(channel: 'r' | 'g' | 'b' | 'h' | 'l' | 's') {
    if (channel === 'h') return 'linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)';
    if (channel === 'l') return `linear-gradient(to right, #000, hsl(${selectedColor.h} ${selectedColor.s}% 50%), #fff)`;
    if (channel === 's') return `linear-gradient(to right, hsl(${selectedColor.h} 0% ${selectedColor.l}%), hsl(${selectedColor.h} 100% ${selectedColor.l}%))`;
    const values = [selectedColor.r, selectedColor.g, selectedColor.b], index = ['r', 'g', 'b'].indexOf(channel), start = [...values], end = [...values]; start[index] = 0; end[index] = 255;
    return `linear-gradient(to right, rgb(${start.join(',')}), rgb(${end.join(',')}))`;
  }
  function save() {
    if (busy || !canvasRef.current || gestureRef.current) return;
    try { const next = buildAsset(); if (next) onSave(next); }
    catch { setStatus('画像を保存できませんでした。もう一度お試しください。'); }
  }
  function fileSelected(event: ChangeEvent<HTMLInputElement>) { const files = Array.from(event.target.files || []); event.target.value = ''; void importFiles(files); }
  function moveToolCursor(event: ReactPointerEvent<HTMLDivElement>) {
    if(event.pointerType==='touch'){event.currentTarget.dataset.cursorInside='false';return;}
    const viewport=event.currentTarget,rect=viewport.getBoundingClientRect();
    viewport.style.setProperty('--drawing-pointer-x',`${event.clientX-rect.left}px`);
    viewport.style.setProperty('--drawing-pointer-y',`${event.clientY-rect.top}px`);
    viewport.dataset.cursorInside='true';
    viewport.dataset.cursorModifier=event.altKey?'alt':'';
  }
  const showInkCursor=!cameraActive&&!cameraOnly&&!readOnly&&!busy&&!spaceHeld&&(tool==='brush'||tool==='airbrush'||tool==='lasso');
  const Container = embedded ? 'section' : 'div';

  return <Container className={embedded ? 'drawing-inline' : 'drawing-backdrop'} data-drawing-inline={embedded ? '' : undefined} data-drawing-owner={drawingOwner} data-drawing-camera-active={cameraActive?'true':undefined} aria-label={embedded ? 'プレビュー内描画' : undefined} onPointerDown={event => event.stopPropagation()} onDragOver={event => { event.preventDefault(); event.stopPropagation(); }} onDrop={event => { event.preventDefault(); event.stopPropagation(); setDragging(false); void importFiles(Array.from(event.dataTransfer.files)); }}>
    <div className="drawing-dialog" ref={dialogRef} role={embedded ? undefined : 'dialog'} aria-modal={embedded ? undefined : true} aria-labelledby={embedded ? undefined : 'drawing-title'}>
      <header className="drawing-header">
        <div><h2 id="drawing-title">{embedded ? '描画' : '描画スペース'}</h2><span>{size.width} × {size.height} px · {embedded ? '確定操作ごとに自動保存' : '透明部分は白で表示'}</span></div>
        {!persistent&&<div className="drawing-header-actions"><button type="button" onClick={onClose}>{embedded ? '閉じる' : 'キャンセル'}</button><button type="button" className="drawing-primary" onClick={save} disabled={busy}>{embedded ? '描画を終了' : '画像を反映'}</button></div>}
      </header>
      <div className="drawing-body">
        <WorkspacePanel id="tools" title="ツール" className="drawing-controls" as="aside" ariaLabel="ツールパレット">
          <fieldset className="drawing-edit-fieldset" disabled={readOnly}>
          <div className="drawing-tool-options"><button type="button" disabled={cameraOnly} aria-label="ブラシ B" aria-pressed={!cameraActive&&tool === 'brush'} onClick={() => {onCameraActiveChange?.(false);setTool('brush');}}><svg className="drawing-tool-icon" data-tool-icon="brush" data-brush-size={brushSize} viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r={Math.max(2,Math.min(10,Math.sqrt(brushSize/300)*10))} fill="none" stroke="currentColor" strokeWidth="1.5"/></svg><span>ブラシ <kbd>B</kbd></span></button><button type="button" disabled={cameraOnly} aria-label="投げ縄塗り L" aria-pressed={!cameraActive&&tool === 'lasso'} onClick={() => {onCameraActiveChange?.(false);setTool('lasso');}}><svg className="drawing-tool-icon" data-tool-icon="lasso" viewBox="0 0 24 24" aria-hidden="true"><polygon points="3,12 20,3 20,21" transform="rotate(45 12 12)" fill="currentColor"/></svg><span>投げ縄塗り <kbd>L</kbd></span></button><button type="button" disabled={cameraOnly} aria-label="エアブラシ" aria-pressed={!cameraActive&&tool==='airbrush'} onClick={()=>{onCameraActiveChange?.(false);setTool('airbrush');}}><svg className="drawing-tool-icon drawing-airbrush-icon" data-tool-icon="airbrush" data-brush-size={brushSize} viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r={Math.max(2,Math.min(10,Math.sqrt(brushSize/300)*10))} fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="1.5" strokeDasharray="1.5 1.5"/><circle cx="12" cy="12" r={Math.max(1,Math.min(3.5,Math.sqrt(brushSize/300)*3.5))} fill="currentColor" fillOpacity=".6"/></svg><span>エアブラシ</span></button><button type="button" disabled={cameraOnly} aria-pressed={!cameraActive&&tool==='scale'} onClick={()=>{onCameraActiveChange?.(false);setTool('scale');}}>拡大縮小 <kbd>T</kbd></button><button type="button" disabled={cameraOnly} aria-pressed={!cameraActive&&tool==='free'} onClick={()=>{onCameraActiveChange?.(false);setTool('free');}}>自由変形</button>{onCameraActiveChange&&<button type="button" aria-label="カメラツール" aria-pressed={cameraActive} onClick={()=>onCameraActiveChange(true)}>カメラ <kbd>V</kbd></button>}</div>
          {!cameraActive&&(tool==='scale'||tool==='free')&&<p className="drawing-transform-hint">{tool==='scale'?'角をドラッグして拡大縮小。Shiftで縦横を別々に変更。':'四隅をそれぞれドラッグして変形。'}<br/>内側をドラッグして作画を移動。</p>}
          <label className="drawing-slider-label"><span>サイズ <b>{brushSize} px</b></span><input aria-label="ブラシサイズ" type="range" min="1" max="300" value={brushSize} onChange={event => setBrushSize(Number(event.target.value))} /></label>
          <label className="drawing-slider-label"><span>不透明度 <b>{opacity}%</b></span><input aria-label="描画の不透明度" type="range" min="0" max="100" value={opacity} onChange={event => setOpacities(current=>({...current,[inkTool]:Number(event.target.value)}))} /></label>
          {!cameraActive && tool === 'brush' && <label className="drawing-slider-label"><span>手振れ補正 <b>{stabilization}</b></span><input aria-label="手振れ補正" type="range" min="1" max="100" value={stabilization} onChange={event => setStabilization(Number(event.target.value))} /></label>}
          {!cameraActive && tool === 'airbrush' && <label className="drawing-slider-label"><span>ガウスぼけ <b>{airbrushSoftness}</b></span><input aria-label="ガウスぼけ" type="range" min="1" max="100" value={airbrushSoftness} onChange={event => setAirbrushSoftness(Number(event.target.value))} /></label>}
          <p className={cameraOnly ? 'drawing-note' : 'drawing-note drawing-pressure-note'}>{cameraOnly?'リンク動画はカメラツールで操作します。':'ペン入力の筆圧で太さが変わります。'}</p>
          <div className="drawing-history"><button type="button" aria-label="元に戻す" title="Ctrl+Z" disabled={busy || cameraOnly || cameraActive || historyPosition.index <= 0} onClick={() => void restoreHistory(-1)}>↶ 元に戻す</button><button type="button" aria-label="やり直す" title="Ctrl+Shift+Z / Ctrl+Y" disabled={busy || cameraOnly || cameraActive || historyPosition.index >= historyPosition.length - 1} onClick={() => void restoreHistory(1)}>↷ やり直す</button></div>
          {!embedded&&<><button type="button" className="drawing-import" disabled={busy} onClick={() => fileRef.current?.click()}>画像を読み込む</button>
          <button type="button" className="drawing-paste" disabled={busy} onClick={() => void pasteImage()}>画像を貼り付け</button>
          <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={fileSelected} /></>}
          <label className="pencil-preference"><input type="checkbox" checked={pencilOnly} onChange={event=>setPencilOnly(event.target.checked)}/>ペンのみで描画</label>
          <div className="drawing-canvas-actions"><button type="button" disabled={busy} onClick={() => fitCanvas()}>全体を表示</button><button type="button" disabled={busy} onClick={() => { autoFitRef.current = false; setView({ x: 0, y: 0, scale: 1, rotation: 0 }); }}>100%</button><button type="button" disabled={busy||cameraOnly} title="作画を消去" onClick={() => {layersRef.current=[];ensureDrawingStream();syncLayers();renderComposite();recordSnapshot();setStatus('作画を消去しました。元に戻すこともできます。');}}>全消去</button></div>
          </fieldset>
        </WorkspacePanel>
        <WorkspacePanel id="color" title="カラー" className="drawing-color-palette" as="aside" ariaLabel="カラーパレット">
          <fieldset className="drawing-edit-fieldset" disabled={readOnly}>
          <h3>カラー</h3>
          <div className="drawing-color-swatches" aria-label="使用する色">
            <button type="button" className={ink === 'main' ? 'drawing-selected-swatch' : ''} aria-pressed={ink === 'main'} onClick={() => { setInk('main'); setEditInk('main'); }}><span style={{ background: colorHex(mainColor) }} />メイン</button>
            <button type="button" className={ink === 'sub' ? 'drawing-selected-swatch' : ''} aria-pressed={ink === 'sub'} onClick={() => { setInk('sub'); setEditInk('sub'); }}><span style={{ background: colorHex(subColor) }} />サブ</button>
            <button type="button" className={ink === 'transparent' ? 'drawing-selected-swatch' : ''} aria-pressed={ink === 'transparent'} onClick={() => setInk('transparent')}><span className="drawing-transparent-swatch" />透明色</button>
          </div>
          <button type="button" className="drawing-swap" onClick={() => { setMainColor(subColor); setSubColor(mainColor); }}>メイン ↔ サブ <kbd>X</kbd></button>
          <button type="button" className="drawing-swap" disabled={cameraOnly} aria-pressed={sampling} onClick={()=>{onCameraActiveChange?.(false);setSampling(!sampling);}}>{sampling?'色をタップ · 解除':'スポイト'}</button>
          <div className="drawing-color-editor">
            <div className="drawing-color-editor-heading"><span>{editInk === 'main' ? 'メイン' : 'サブ'}カラー</span><label className="drawing-native-color"><input aria-label="カラーを選択" type="color" value={colorHex(selectedColor)} onChange={event => { const color = fromHex(event.target.value); if (editInk === 'main') setMainColor(color); else setSubColor(color); }} /><code>{colorHex(selectedColor).toUpperCase()}</code></label></div>
            <div className="drawing-color-tabs" role="tablist" aria-label="色の調整方式"><button id="drawing-rgb-tab" type="button" role="tab" aria-selected={colorTab === 'rgb'} aria-controls="drawing-color-bars" onClick={() => setColorTab('rgb')}>RGB</button><button id="drawing-hls-tab" type="button" role="tab" aria-selected={colorTab === 'hls'} aria-controls="drawing-color-bars" onClick={() => setColorTab('hls')}>HLS</button></div>
            <div id="drawing-color-bars" role="tabpanel" aria-labelledby={colorTab === 'rgb' ? 'drawing-rgb-tab' : 'drawing-hls-tab'}>
              {(colorTab === 'rgb' ? ['r', 'g', 'b'] as const : ['h', 'l', 's'] as const).map(channel => <label className="drawing-channel" key={channel}><span>{channel.toUpperCase()}</span><input aria-label={`${colorTab.toUpperCase()} ${channel.toUpperCase()}`} type="range" min="0" max={channel === 'h' ? 359 : ['r', 'g', 'b'].includes(channel) ? 255 : 100} value={Math.round(selectedColor[channel])} style={{ background: gradient(channel) }} onChange={event => changeColor(channel, Number(event.target.value))} /><input aria-label={`${channel.toUpperCase()} の数値`} type="number" min="0" max={channel === 'h' ? 359 : ['r', 'g', 'b'].includes(channel) ? 255 : 100} value={Math.round(selectedColor[channel])} onChange={event => changeColor(channel, Number(event.target.value))} /></label>)}
            </div>
          </div>
          </fieldset>
        </WorkspacePanel>
        <div className="drawing-workspace">
          <div ref={viewportRef} className={`drawing-viewport${spaceHeld ? ' drawing-view-gesture' : ''}${dragging ? ' drawing-drop-active' : ''}${showInkCursor ? ' drawing-ink-cursor' : ''}`} data-drawing-live-composition={liveComposition} onPointerDownCapture={touchStart} onPointerMoveCapture={touchMove} onPointerUpCapture={touchEnd} onPointerCancelCapture={touchEnd} onLostPointerCaptureCapture={touchEnd} onPointerEnter={moveToolCursor} onPointerLeave={event=>{event.currentTarget.dataset.cursorInside='false';}} tabIndex={0} aria-label="描画キャンバス" aria-busy={busy} onBlur={event => { if (embedded && !event.currentTarget.contains(event.relatedTarget as Node | null)) { spaceRef.current = false; setSpaceHeld(false); } }} onContextMenu={event => event.preventDefault()} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event => finishGesture(event)} onPointerCancel={event => finishGesture(event, true)} onLostPointerCapture={event => finishGesture(event, true)} onDragEnter={event => { event.preventDefault(); setDragging(true); }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}>
            <div className="drawing-canvas-sheet" data-drawing-frame={`${worldSize.width} ${worldSize.height}`} style={{ width: worldSize.width, height: worldSize.height, visibility:cameraActive?'hidden':undefined, transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) rotate(${view.rotation}deg) scale(${view.scale})` }}>
              <canvas ref={referenceRef} className="drawing-reference-canvas" aria-label="参照画像" />
              <div className="drawing-artwork" data-drawing-scene-matrix={sceneMatrix?JSON.stringify(sceneMatrix):undefined} style={{width:size.width,height:size.height,transform:sceneMatrix?`matrix(${sceneMatrix.a},${sceneMatrix.b},${sceneMatrix.c},${sceneMatrix.d},${sceneMatrix.e},${sceneMatrix.f})`:undefined}}>
                <canvas ref={canvasRef} className="drawing-image-canvas" aria-label="画像の描画面" style={{position:'absolute',left:bounds.x,top:bounds.y,width:bounds.width,height:bounds.height,opacity:Number.isFinite(sceneOpacity)?clamp(sceneOpacity,0,1):1}} />
                <canvas ref={overlayRef} className="drawing-overlay-canvas" aria-hidden="true" />
                {(tool==='scale'||tool==='free')&&activeLayer?.visible&&<>
                  <svg className="drawing-transform-outline" width={size.width} height={size.height} aria-hidden="true"><polygon points={activeLayer.transform.corners.map(p=>`${p.x},${p.y}`).join(' ')} fill="none" stroke="#fff" strokeWidth={4/Math.max(.01,view.scale*drawingMatrixScale(sceneMatrix))}/><polygon points={activeLayer.transform.corners.map(p=>`${p.x},${p.y}`).join(' ')} fill="none" stroke="#1e68ba" strokeWidth={2/Math.max(.01,view.scale*drawingMatrixScale(sceneMatrix))} strokeDasharray={`${6/Math.max(.01,view.scale*drawingMatrixScale(sceneMatrix))} ${4/Math.max(.01,view.scale*drawingMatrixScale(sceneMatrix))}`}/></svg>
                  {activeLayer.transform.corners.map((point,index)=><button key={index} type="button" tabIndex={-1} className="drawing-transform-handle" data-drawing-handle={index} aria-label={`${tool==='scale'?'拡大縮小':'自由変形'} ${['左上','右上','右下','左下'][index]}`} style={{left:point.x,top:point.y,width:12/Math.max(.01,view.scale*drawingMatrixScale(sceneMatrix)),height:12/Math.max(.01,view.scale*drawingMatrixScale(sceneMatrix)),borderWidth:1.5/Math.max(.01,view.scale*drawingMatrixScale(sceneMatrix))}} />)}
                </>}
              </div>
              <canvas ref={onionRef} className="drawing-onion-canvas" aria-label="オニオンスキン" />
              <canvas ref={foregroundRef} className="drawing-foreground-canvas" aria-label="前面の参照画像" />
              <canvas ref={subtitleRef} className="drawing-subtitle-canvas" aria-label="字幕とタイムコード" />
              <svg className="drawing-frame-mask" data-drawing-frame-mask="" width={worldSize.width} height={worldSize.height} aria-label="枠外の50%マスク"><path d={`M -100000 -100000 H 100000 V 100000 H -100000 Z M 0 0 V ${worldSize.height} H ${worldSize.width} V 0 Z`} fill="#000" fillOpacity={frameMaskOpacity} fillRule="evenodd"/><rect x="0" y="0" width={worldSize.width} height={worldSize.height} fill="none" stroke="#777" strokeWidth={1/view.scale}/></svg>
              {overlayControls&&<div className="drawing-overlay-controls">{overlayControls}</div>}
            </div>
            {cameraSurface&&<div className="drawing-camera-sheet" style={{width:1920,height:1080,visibility:cameraActive?'visible':'hidden',transform:`translate(-50%,-50%) translate(${view.x}px,${view.y}px) rotate(${view.rotation}deg) scale(${sceneMatrix?view.scale:view.scale*Math.max(size.width/1920,size.height/1080)})`}}>{cameraSurface}{cameraOverlay}</div>}
            {showInkCursor&&(tool==='lasso'?<svg className="drawing-tool-cursor drawing-lasso-cursor" data-lasso-cursor="" data-cursor-tool="lasso" data-cursor-hotspot="tip" viewBox={`${LASSO_CURSOR_TIP} ${LASSO_CURSOR_TIP} 24 24`} aria-hidden="true"><polygon points="3,12 20,3 20,21" transform="rotate(45 12 12)" fill="#fff" stroke="#000" strokeWidth="1.5"/></svg>:<svg className="drawing-tool-cursor drawing-brush-cursor" data-brush-cursor={tool} data-cursor-tool={tool} data-brush-size={brushSize} data-brush-screen-size={cursorScreenSize} data-brush-cursor-matrix={JSON.stringify(cursorMatrix)} viewBox="0 0 100 100" style={{width:cursorDiameter,height:cursorDiameter,transform:`translate(var(--drawing-pointer-x, -1000px), var(--drawing-pointer-y, -1000px)) matrix(${cursorMatrix.a},${cursorMatrix.b},${cursorMatrix.c},${cursorMatrix.d},0,0) translate(-50%,-50%)`}} aria-hidden="true"><circle cx="50" cy="50" r="50" fill="none" stroke="#000" strokeWidth="3" vectorEffect="non-scaling-stroke"/><circle cx="50" cy="50" r="50" fill="none" stroke="#fff" strokeWidth="1" vectorEffect="non-scaling-stroke"/></svg>)}
            {busy && <div className="drawing-busy">処理中…</div>}
            {dragging && <div className="drawing-drop-message">画像をドロップして追加</div>}
          </div>
          <div className="drawing-view-info"><span role="status" aria-live="polite">{status}</span><span>{Math.round(view.scale * 100)}% · {Math.round(view.rotation)}°</span></div>
        </div>
        <WorkspacePanel id="shapes" title="形状" className="drawing-object-panel" as="aside" ariaLabel="ベクター形状の編集"><fieldset className="drawing-edit-fieldset" disabled={readOnly}>
          <h3>形状</h3>
                      {activeLayer?.kind==='vector'&&activeLayer.objects?.length? <div className="drawing-object-editor"><label>形状<select aria-label="編集するベクター形状" value={activeObject?.id??''} onChange={event=>setSelectedObjectId(event.target.value)}>{activeLayer.objects.map((object,index)=><option value={object.id} key={object.id}>{index+1} · {object.erase?'透明色':object.type==='lasso'?'投げ縄':object.type==='airbrush'?'エアブラシ':'ブラシ'}</option>)}</select></label>{activeObject&&<><label>形状の不透明度<input aria-label="形状の不透明度" type="range" min="0" max="100" value={Math.round(activeObject.opacity*100)} onChange={event=>editVectorObject({opacity:Number(event.target.value)/100})}/></label><label>形状の太さ<input aria-label="形状の太さ" type="number" min="1" max="1000" value={Math.round(activeObject.size)} onChange={event=>editVectorObject({size:Math.max(1,Number(event.target.value))})}/></label><label>形状の色<input aria-label="形状の色" type="color" value={activeObject.color} onChange={event=>editVectorObject({color:event.target.value})}/></label><button type="button" onClick={()=>{const layer=layersRef.current.find(item=>item.data.id===activeIdRef.current);if(!layer)return;layer.data.objects=layer.data.objects?.filter(object=>object.id!==activeObject.id);layer.dirty=true;renderComposite();recordSnapshot();}}>選択した形状を削除</button></>}</div>:null}
          {!activeObject&&<p className="drawing-note">描いた形状はここで色・太さ・不透明度を変更できます。</p>}
        </fieldset></WorkspacePanel>
      </div>
      <footer className="drawing-footer">Space：手のひら　 Space＋Ctrl＋ドラッグ：拡大縮小　 Space＋Shift＋ドラッグ：回転　 Alt＋クリック：スポイト　 Ctrl＋V：画像を貼り付け　 C：透明色　 V：カメラ　 Enter：再生／停止</footer>
    </div>
  </Container>;
}

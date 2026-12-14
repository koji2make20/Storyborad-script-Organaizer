import type { DrawingLayer, DrawingObject } from './media-model';

export type DrawingBounds = { x: number; y: number; width: number; height: number };
type XY = { x: number; y: number };
type Corners = DrawingLayer['transform']['corners'];
const n = (value: number) => Math.round(value * 1000) / 1000;
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const DEFAULT_AIRBRUSH_SPREAD = 2;
/** Untagged strokes retain their original footprint when old projects are edited. */
export function airbrushSpread(object: Pick<DrawingObject, 'spread' | 'softness'>): number {
  const base = Number.isFinite(object.spread) ? Math.max(1, Math.min(4, object.spread!)) : 1;
  return base * (1 + softnessAmount(object) * 1.5);
}

function softnessAmount(object: Pick<DrawingObject, 'softness'>) {
  return Math.max(0, Math.min(1, ((Number.isFinite(object.softness) ? object.softness! : 1) - 1) / 99));
}

function airbrushStops(object: DrawingObject): [number, number][] {
  const amount = softnessAmount(object);
  if (!amount) return [[0, 1], [.25, 1], [1, 0]];
  const edge = Math.exp(-4);
  return Array.from({ length: 9 }, (_, index) => {
    const offset = index / 8;
    const original = Math.min(1, (1 - offset) / .75);
    const gaussian = (Math.exp(-4 * offset * offset) - edge) / (1 - edge);
    return [offset, original + (gaussian - original) * amount];
  });
}
export function airbrushRadius(object: DrawingObject, pressure: number): number {
  return Math.max(.25, object.size * Math.max(.03, pressure) / 2 * airbrushSpread(object));
}
export function svgDataUrl(source: string) { return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(source); }
export function isDrawingStream(layer: DrawingLayer) { return layer.kind==='vector' && layer.id.startsWith('drawing-stream-'); }
export function drawingPasses(layers: DrawingLayer[]): { layer: DrawingLayer; channel: 'all' | 'sub' | 'main'; objects: DrawingObject[] }[] {
  const streams=layers.filter(isDrawingStream),legacy=layers.filter(layer=>!isDrawingStream(layer));
  const pass=(layer:DrawingLayer,channel:'sub'|'main')=>({layer,channel,objects:(layer.objects??[]).filter(object=>object.erase||(channel==='sub'?object.channel==='sub':object.channel!=='sub'))});
  return [...streams.map(layer=>pass(layer,'sub')),...legacy.map(layer=>({layer,channel:'all' as const,objects:layer.objects??[]})),...streams.map(layer=>pass(layer,'main'))];
}
export function mapVectorPoint(layer: DrawingLayer, point: XY): XY {
  const u = point.x / Math.max(1, layer.width), v = point.y / Math.max(1, layer.height), [a,b,c,d] = layer.transform.corners;
  return { x: a.x*(1-u)*(1-v)+b.x*u*(1-v)+c.x*u*v+d.x*(1-u)*v, y: a.y*(1-u)*(1-v)+b.y*u*(1-v)+c.y*u*v+d.y*(1-u)*v };
}
function polygon(points: XY[], map: (point: XY) => XY) { return points.map((point,index) => { const p=map(point); return `${index?'L':'M'}${n(p.x)} ${n(p.y)}`; }).join(' ') + ' Z'; }
function circle(point: XY, radius: number, map: (point: XY) => XY) {
  return polygon(Array.from({length:40},(_,index)=>{const angle=index/40*Math.PI*2;return{x:point.x+Math.cos(angle)*radius,y:point.y+Math.sin(angle)*radius};}),map);
}
/** One opaque union path; applying its opacity once avoids dark joints in pressure strokes. */
export function objectPath(object: DrawingObject, map: (point: XY) => XY = point => point): string {
  const points=object.points;if(!points.length)return '';
  if(object.type==='lasso')return polygon(points,map);
  let path='';
  for(let index=0;index<points.length;index++){
    const point=points[index],radius=Math.max(.15,object.size*Math.max(.03,point.pressure)/2);
    path+=circle(point,radius,map)+' ';
    if(!index)continue;
    const before=points[index-1],beforeRadius=Math.max(.15,object.size*Math.max(.03,before.pressure)/2),dx=point.x-before.x,dy=point.y-before.y,length=Math.hypot(dx,dy);
    if(length<.001)continue;
    const nx=-dy/length,ny=dx/length;
    path+=polygon([{x:before.x+nx*beforeRadius,y:before.y+ny*beforeRadius},{x:before.x-nx*beforeRadius,y:before.y-ny*beforeRadius},{x:point.x-nx*radius,y:point.y-ny*radius},{x:point.x+nx*radius,y:point.y+ny*radius}],map)+' ';
  }
  return path;
}
export function airbrushPoints(object: DrawingObject) {
  const result: DrawingObject['points']=[];
  object.points.forEach((point,index)=>{
    if(!index){result.push(point);return;}
    const previous=object.points[index-1],steps=Math.max(1,Math.ceil(Math.hypot(point.x-previous.x,point.y-previous.y)/Math.max(1,object.size*airbrushSpread(object)*.14)));
    for(let step=1;step<=steps;step++){const t=step/steps;result.push({x:previous.x+(point.x-previous.x)*t,y:previous.y+(point.y-previous.y)*t,pressure:previous.pressure+(point.pressure-previous.pressure)*t});}
  });
  return result;
}
const geometryCache=new WeakMap<DrawingObject,Map<string,Path2D>>();
function cachedPath(object:DrawingObject,layer:DrawingLayer,map:(point:XY)=>XY) {
  const key=JSON.stringify([layer.width,layer.height,layer.transform.corners]);
  let paths=geometryCache.get(object);if(!paths){paths=new Map();geometryCache.set(object,paths);}
  let path=paths.get(key);if(!path){path=new Path2D(objectPath(object,map));if(paths.size>2)paths.clear();paths.set(key,path);}return path;
}
const airbrushMasks=new WeakMap<HTMLCanvasElement,HTMLCanvasElement>();
const transparentColors=new Map<string,string>();
let colorContext:CanvasRenderingContext2D|null=null;
function transparentColor(color:string):string {
  const cached=transparentColors.get(color);if(cached)return cached;
  let transparent:string;
  if(/^#[\da-f]{6}([\da-f]{2})?$/i.test(color))transparent=color.slice(0,7)+'00';
  else if(/^#[\da-f]{3}([\da-f])?$/i.test(color))transparent='#'+[...color.slice(1,4)].map(value=>value+value).join('')+'00';
  else {
    if(!colorContext){const canvas=document.createElement('canvas');canvas.width=canvas.height=1;colorContext=canvas.getContext('2d',{willReadFrequently:true})!;}
    colorContext.clearRect(0,0,1,1);colorContext.fillStyle=color;colorContext.fillRect(0,0,1,1);
    const [r,g,b]=colorContext.getImageData(0,0,1,1).data;transparent=`rgba(${r},${g},${b},0)`;
  }
  if(transparentColors.size>=128)transparentColors.clear();transparentColors.set(color,transparent);return transparent;
}
export function renderVectorObjects(context: CanvasRenderingContext2D, layer: DrawingLayer, objects=layer.objects??[]) {
  const map=(point:XY)=>mapVectorPoint(layer,point);
  for(const object of objects){
    if(object.opacity<=0 || !object.points.length)continue;
    context.save();context.globalAlpha=object.opacity;context.globalCompositeOperation=object.erase?'destination-out':'source-over';context.fillStyle=object.color;
    if(object.type!=='airbrush')context.fill(cachedPath(object,layer,map));
    else {
      let mask=airbrushMasks.get(context.canvas);if(!mask){mask=document.createElement('canvas');airbrushMasks.set(context.canvas,mask);}
      if(mask.width!==context.canvas.width||mask.height!==context.canvas.height){mask.width=context.canvas.width;mask.height=context.canvas.height;}
      const soft=mask.getContext('2d')!;soft.resetTransform();soft.clearRect(0,0,mask.width,mask.height);soft.setTransform(context.getTransform());
      const edgeColor = transparentColor(object.color);
      const stops = airbrushStops(object).map(([offset, alpha]) => [
        offset, alpha >= 1 ? object.color : alpha <= 0 ? edgeColor : 'color-mix(in srgb, ' + object.color + ' ' + (alpha * 100) + '%, transparent)',
      ] as const);
      for(const point of airbrushPoints(object)){
        const p=map(point),localRadius=airbrushRadius(object,point.pressure),edge=map({x:point.x+localRadius,y:point.y}),radius=Math.max(.25,Math.hypot(edge.x-p.x,edge.y-p.y));
        const gradient=soft.createRadialGradient(p.x,p.y,0,p.x,p.y,radius);for (const [offset, color] of stops) gradient.addColorStop(offset, color);soft.fillStyle=gradient;soft.beginPath();soft.arc(p.x,p.y,radius,0,Math.PI*2);soft.fill();
      }
      const transform=context.getTransform();context.resetTransform();context.drawImage(mask,0,0);context.setTransform(transform);
    }
    context.restore();
  }
}
export function vectorBounds(layers: DrawingLayer[], frameWidth: number, frameHeight: number): DrawingBounds {
  let left=0,top=0,right=frameWidth,bottom=frameHeight;
  const extend=(point:XY)=>{if(!Number.isFinite(point.x)||!Number.isFinite(point.y))return;left=Math.min(left,point.x);top=Math.min(top,point.y);right=Math.max(right,point.x);bottom=Math.max(bottom,point.y);};
  for(const layer of layers){
    if(layer.kind==='vector'){
      for(const object of layer.objects??[]){
        if(object.erase||object.opacity<=0)continue;
        for(const point of object.points){const radius=object.type==='lasso'?1:object.type==='airbrush'?airbrushRadius(object,point.pressure)+2:Math.max(.15,object.size*Math.max(.03,point.pressure)/2)+2;for(const offset of [[-radius,-radius],[radius,-radius],[radius,radius],[-radius,radius]])extend(mapVectorPoint(layer,{x:point.x+offset[0],y:point.y+offset[1]}));}
      }
    }else layer.transform.corners.forEach(extend);
  }
  left=Math.floor(left);top=Math.floor(top);return{x:left,y:top,width:Math.max(1,Math.ceil(right)-left),height:Math.max(1,Math.ceil(bottom)-top)};
}
function affine(corners:Corners,width:number,height:number){const[a,b,c,d]=corners;if(Math.abs(c.x-(b.x+d.x-a.x))+Math.abs(c.y-(b.y+d.y-a.y))>.001)return null;return[(b.x-a.x)/width,(b.y-a.y)/width,(d.x-a.x)/height,(d.y-a.y)/height,a.x,a.y].map(n).join(' ');}
function blend(mode:GlobalCompositeOperation){return mode==='source-over'?'normal':mode==='lighter'?'plus-lighter':mode;}
/** Self-contained SVG: editable shape data remains separate in drawingLayers. */
export function drawingSvg(layers: DrawingLayer[], bounds: DrawingBounds): string {
  let sequence=0;const definitions:string[]=[];
  const renderObject=(object:DrawingObject,layer:DrawingLayer,erase=false)=>{
    const color=erase?'#000':object.color,map=(point:XY)=>mapVectorPoint(layer,point);
    if(object.type!=='airbrush')return `<path d="${objectPath(object,map)}" fill="${xml(color)}" opacity="${n(object.opacity)}"/>`;
    const id = 'soft-' + sequence++;
    const stops = airbrushStops(object).map(([offset, alpha]) =>
      '<stop offset="' + offset + '" stop-color="' + xml(color) + '"' + (alpha < 1 ? ' stop-opacity="' + n(alpha) + '"' : '') + '/>').join('');
    definitions.push('<radialGradient id="' + id + '">' + stops + '</radialGradient>');
    const matrix=affine(layer.transform.corners,layer.width,layer.height);
    const stamps=airbrushPoints(object).map(point=>{const p=matrix?point:map(point),r=airbrushRadius(object,point.pressure),edge=map({x:point.x+r,y:point.y}),radius=matrix?r:Math.hypot(edge.x-p.x,edge.y-p.y);return `<circle cx="${n(p.x)}" cy="${n(p.y)}" r="${n(radius)}" fill="url(#${id})"/>`;}).join('');
    return `<g opacity="${n(object.opacity)}"${matrix?` transform="matrix(${matrix})"`:''}>${stamps}</g>`;
  };
  const content=drawingPasses(layers).filter(pass=>pass.layer.visible&&pass.layer.opacity>0).map(({layer,objects})=>{
    let markup='';
    if(layer.kind==='vector'){
      for(const object of objects){
        if(object.opacity<=0)continue;
        if(object.erase){const id=`erase-${sequence++}`;definitions.push(`<mask id="${id}" maskUnits="userSpaceOnUse" x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}" style="mask-type:luminance"><rect x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}" fill="#fff"/>${renderObject(object,layer,true)}</mask>`);markup=`<g mask="url(#${id})">${markup}</g>`;}
        else markup+=renderObject(object,layer);
      }
    }else {
      const matrix=affine(layer.transform.corners,layer.width,layer.height);
      if(matrix)markup=`<image href="${xml(layer.src)}" width="${layer.width}" height="${layer.height}" transform="matrix(${matrix})"/>`;
      else {
        const imageId=`image-${sequence++}`;definitions.push(`<image id="${imageId}" href="${xml(layer.src)}" width="${layer.width}" height="${layer.height}"/>`);
        const mesh=18;
        const triangle=(s:XY[],t:XY[])=>{const[s0,s1,s2]=s,[t0,t1,t2]=t,den=(s1.x-s0.x)*(s2.y-s0.y)-(s2.x-s0.x)*(s1.y-s0.y);const a=((t1.x-t0.x)*(s2.y-s0.y)-(t2.x-t0.x)*(s1.y-s0.y))/den,b=((t1.y-t0.y)*(s2.y-s0.y)-(t2.y-t0.y)*(s1.y-s0.y))/den,c=((t2.x-t0.x)*(s1.x-s0.x)-(t1.x-t0.x)*(s2.x-s0.x))/den,d=((t2.y-t0.y)*(s1.x-s0.x)-(t1.y-t0.y)*(s2.x-s0.x))/den,id=`clip-${sequence++}`;definitions.push(`<clipPath id="${id}" clipPathUnits="userSpaceOnUse"><path d="${polygon(t,p=>p)}"/></clipPath>`);return `<g clip-path="url(#${id})"><use href="#${imageId}" transform="matrix(${[a,b,c,d,t0.x-a*s0.x-c*s0.y,t0.y-b*s0.x-d*s0.y].map(n).join(' ')})"/></g>`;};
        for(let y=0;y<mesh;y++)for(let x=0;x<mesh;x++){const p=[{x:x/mesh*layer.width,y:y/mesh*layer.height},{x:(x+1)/mesh*layer.width,y:y/mesh*layer.height},{x:(x+1)/mesh*layer.width,y:(y+1)/mesh*layer.height},{x:x/mesh*layer.width,y:(y+1)/mesh*layer.height}],t=p.map(v=>mapVectorPoint(layer,v));markup+=triangle([p[0],p[1],p[2]],[t[0],t[1],t[2]])+triangle([p[0],p[2],p[3]],[t[0],t[2],t[3]]);}
      }
    }
    return `<g opacity="${n(layer.opacity)}" style="mix-blend-mode:${blend(layer.blendMode)}">${markup}</g>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${bounds.width}" height="${bounds.height}" viewBox="${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}"><defs>${definitions.join('')}</defs><g style="isolation:isolate">${content}</g></svg>`;
}

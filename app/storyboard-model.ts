import { COLUMN_LABELS, FPS, type BoardColumn, type BoardPanel, type DesktopMediaState, type ImageClip, type MediaCut } from './media-model';
import { drawMediaLayers, getComposedClipMatrix, layerCameraKey, prepareMediaImages, prepareMovieFrame } from './movie-render';

export const STORYBOARD_FONT = '"Yu Gothic UI", "Meiryo", sans-serif';
export type StoryboardLayoutOptions = { fontSize?: number; showCut?: boolean; showDuration?: boolean; includeAction?: boolean; blockWidth?: number; blockHeight?: number };
export type StoryboardSegment = { start: number; end: number; clips: ImageClip[]; camera: boolean; horizontalPan: boolean; samples: number[] };
export type StoryboardRow = {
  id: string; panelId: string; cutId: string | null; cutName: string; blank: boolean;
  kind: 'composition' | 'camera' | 'pan' | 'pan-text' | 'text' | 'blank';
  frame?: number; sampleLabel?: string; segment?: StoryboardSegment;
  snapshot?: {canvas:HTMLCanvasElement;x:number;y:number;width:number;height:number};
  mediaError?:string;
  cut: string[]; action: string[]; dialogue: string[]; duration: string[]; continued: boolean;
};
export type StoryboardLayout = {
  rows: StoryboardRow[]; columns: BoardColumn[]; widths: Record<BoardColumn, number>;
  rowHeight: number; fontSize: number; lineHeight: number; width: number; cuts?:MediaCut[];
};

const bounded = (value: number | undefined, fallback: number, min: number, max: number) => Math.max(min, Math.min(max, Number.isFinite(value) ? value! : fallback));
/** The image cell follows the composed 16:9 frame; text width remains independently configurable. */
export const storyboardImageColumnWidth=(rowHeight:number)=>Math.ceil(Math.max(1,rowHeight-24)*16/9+24);
export const storyboardDuration = (frames: number) => `${Math.floor(frames / FPS)}＋${String(frames % FPS).padStart(2, '0')}`;
export function wrapStoryboardText(context: Pick<CanvasRenderingContext2D, 'measureText'>, text: string, maxWidth: number): string[] {
  if (!text) return [];
  const result: string[] = [];
  for (const paragraph of text.replace(/\r\n?/g, '\n').split('\n')) {
    let line = '';
    for (const character of paragraph) {
      if (line && context.measureText(line + character).width > maxWidth) { result.push(line); line = character; }
      else line += character;
    }
    result.push(line);
  }
  return result;
}

function orderedVisibleClips(media: DesktopMediaState, frame: number): ImageClip[] {
  const available = new Set(media.assets.map(asset => asset.id));
  return media.layers.filter(layer => layer.visible).flatMap(layer => media.clips.filter(clip => clip.layerId === layer.id && available.has(clip.assetId) && frame >= clip.start && frame < clip.start + clip.duration));
}
function compositionSignature(clips: ImageClip[],videoAssets:Set<string>,cutId:string): string {
  // Layer count alone never creates rows. Adjacent identical image compositions
  // are merged, including projects whose old auto clips were migrated to clips.
  return JSON.stringify(clips.map(clip => [clip.layerId, clip.assetId, clip.cutGroupId??cutId, clip.transform, clip.keyframes.length ? [clip.id, clip.keyframes] : null,videoAssets.has(clip.assetId)?Math.round(((clip.sourceStart??0)-clip.start/FPS)*1_000_000)/1_000_000:null]));
}
function sampleFrames(start: number, end: number): number[] {
  const last = Math.max(start, end - 1);
  return [...new Set([start, Math.round((start + last) / 2), last])];
}
function cameraSamples(segment: StoryboardSegment, cut: MediaCut, media: DesktopMediaState, cuts: MediaCut[]) {
  const groupIds = [...new Set(segment.clips.map(clip => clip.cutGroupId ?? cut.id))];
  const tracks = groupIds.flatMap(id => {
    const track = media.cutCameras?.[id];
    if (!track?.keyframes.length) return [];
    const origin = media.cutImageStarts?.[id] ?? cuts.find(item => item.id === id)?.globalStart ?? cut.globalStart;
    return [{ track, origin }];
  });
  if (!tracks.length) return { samples: segment.camera ? sampleFrames(segment.start, segment.end) : [segment.start], camera: segment.camera };
  const frames = [...new Set(tracks.flatMap(({ track, origin }) => track.keyframes.map(key => origin + key.frame)).filter(frame => frame >= segment.start && frame < segment.end))].sort((a, b) => a - b);
  // Image changes still need one picture when no camera key falls in this exposure.
  return { samples: frames.length ? frames : [segment.start], camera: frames.length > 0 };
}
function composedMatrix(clip:ImageClip,media:DesktopMediaState,cuts:MediaCut[],frame:number){const asset=media.assets.find(a=>a.id===clip.assetId);return asset?getComposedClipMatrix(media,cuts,clip,frame,asset):new DOMMatrix();}
function isHorizontalPan(clip: ImageClip, media:DesktopMediaState,cuts:MediaCut[],samples:number[]): boolean {
  if(samples.length<2)return false;const first=composedMatrix(clip,media,cuts,samples[0]),last=composedMatrix(clip,media,cuts,samples[samples.length-1]);
  const horizontal=Math.abs(last.e-first.e),vertical=Math.abs(last.f-first.f),tolerance=.03*Math.max(1,Math.abs(first.a),Math.abs(first.b),Math.abs(first.c),Math.abs(first.d));
  return horizontal>=40&&horizontal>vertical*2&&(['a','b','c','d'] as const).every(key=>Math.abs(first[key]-last[key])<tolerance);
}
function horizontalPanInfo(segment:StoryboardSegment,media:DesktopMediaState,cuts:MediaCut[]){
 const panClip=segment.clips.find(clip=>isHorizontalPan(clip,media,cuts,segment.samples));if(!panClip)return null;
 const middle=segment.samples[Math.floor(segment.samples.length/2)],matrix=composedMatrix(panClip,media,cuts,middle);
 const cameras=segment.samples.map(frame=>({frame,x:matrix.e-composedMatrix(panClip,media,cuts,frame).e}));
 return{middle,cameras,minX:Math.min(...cameras.map(camera=>camera.x)),maxX:Math.max(...cameras.map(camera=>camera.x+1920))};
}
function hasCameraMotion(clip:ImageClip,media:DesktopMediaState,cut:MediaCut){const id=clip.cutGroupId??cut.id;return clip.keyframes.length>0||(media.cutCameras?.[id]?.keyframes.length??0)>0||(media.layerCameras?.[layerCameraKey(id,clip.layerId)]?.keyframes.length??0)>0;}

/** Timeline image composition changes, independent of image-layer count. */
export function storyboardSegments(cut: MediaCut, media: DesktopMediaState, cuts:MediaCut[]=[cut]): StoryboardSegment[] {
  const start = Math.max(0, cut.globalStart), end = start + Math.max(1, cut.frames);
  const visibleLayers = new Set(media.layers.filter(layer => layer.visible).map(layer => layer.id));
  const videoAssets=new Set(media.assets.filter(asset=>asset.kind==='video').map(asset=>asset.id));
  const boundaries = [...new Set([start, end, ...media.clips.filter(clip => visibleLayers.has(clip.layerId)).flatMap(clip => [clip.start, clip.start + clip.duration]).filter(frame => frame > start && frame < end)])].sort((a, b) => a - b);
  const segments: StoryboardSegment[] = [];
  let previousSignature = '';
  for (let index = 0; index < boundaries.length - 1; index++) {
    const from = boundaries[index], to = boundaries[index + 1], clips = orderedVisibleClips(media, from);
    const signature = compositionSignature(clips,videoAssets,cut.id);
    if (segments.length && signature === previousSignature) segments[segments.length - 1].end = to;
    else segments.push({ start: from, end: to, clips, camera: clips.some(clip => hasCameraMotion(clip,media,cut)), horizontalPan: false, samples: [] });
    previousSignature = signature;
  }
  return segments.map(segment => {const sampled=cameraSamples(segment,cut,media,cuts);return { ...segment, ...sampled, horizontalPan: segment.clips.some(clip => isHorizontalPan(clip,media,cuts,sampled.samples)) };});
}

export function storyboardPanels(cuts: MediaCut[], media: DesktopMediaState): BoardPanel[] {
  const valid = new Set(cuts.map(cut => cut.id));
  const before = new Map<string, BoardPanel[]>(); let pending: BoardPanel[] = [];
  for (const panel of media.panels) {
    if (panel.cutId === null) pending.push(panel);
    else if (valid.has(panel.cutId)) { before.set(panel.cutId, pending); pending = []; }
  }
  return cuts.flatMap(cut => [...(before.get(cut.id) ?? []), media.panels.find(panel => panel.cutId === cut.id) ?? { id: `panel-${cut.id}`, cutId: cut.id, assetIds: [] }]).concat(pending);
}

/** Shared row layout: live preview, PNG and XLSX consume these exact rows. */
export async function createStoryboardLayout(cuts: MediaCut[], media: DesktopMediaState, options: StoryboardLayoutOptions = {}): Promise<StoryboardLayout> {
  if (document.fonts?.ready) await document.fonts.ready;
  await prepareMediaImages(media);
  const fontSize = bounded(options.fontSize, 30, 12, 64), blockWidth = bounded(options.blockWidth, 420, 100, 1200);
  const lineHeight = Math.ceil(fontSize * 1.55), rowHeight = Math.max(bounded(options.blockHeight, 420, 100, 1200), lineHeight + 32);
  const widths: Record<BoardColumn, number> = { cut: Math.max(92, fontSize * 3.6), image: storyboardImageColumnWidth(rowHeight), action: blockWidth, dialogue: blockWidth, duration: Math.max(124, fontSize * 5) };
  const columns = [...new Set([...media.columns, 'cut', 'image', 'action', 'dialogue', 'duration'] as BoardColumn[])].filter(column => !(column === 'cut' && options.showCut === false || column === 'duration' && options.showDuration === false || column === 'action' && options.includeAction === false));
  const context = document.createElement('canvas').getContext('2d');
  if (!context) throw new Error('コンテの描画領域を作成できませんでした。');
  context.font = `${fontSize}px ${STORYBOARD_FONT}`;
  const linesPerRow = Math.max(1, Math.floor((rowHeight - 32) / lineHeight));
  const cutsById = new Map(cuts.map(cut => [cut.id, cut]));
  const rows: StoryboardRow[] = [];
  for (const panel of storyboardPanels(cuts, media)) {
    const cut = panel.cutId ? cutsById.get(panel.cutId) : undefined;
    const base = { panelId: panel.id, cutId: panel.cutId, cutName: cut?.name ?? '', cut: [] as string[], action: [] as string[], dialogue: [] as string[], duration: [] as string[], continued: false };
    if (!cut) { rows.push({ ...base, id: panel.id, blank: true, kind: 'blank' }); continue; }
    const cutRows: StoryboardRow[] = [];
    for (const [segmentIndex, segment] of storyboardSegments(cut, media,cuts).entries()) {
      const id = `${panel.id}-segment-${segmentIndex}`;
      if (segment.horizontalPan) {
        cutRows.push({ ...base, id: `${id}-pan`, blank: false, kind: 'pan', segment, frame: segment.samples[0] });
        cutRows.push({ ...base, id: `${id}-pan-text`, blank: false, kind: 'pan-text', segment });
      } else for (const [sampleIndex, frame] of segment.samples.entries()) {
        const label = segment.camera ? segment.samples.length === 1 ? 'キー' : sampleIndex === 0 ? '開始' : sampleIndex === segment.samples.length - 1 ? '終了' : '中間' : '';
        cutRows.push({ ...base, id: `${id}-${sampleIndex}`, blank: false, kind: segment.camera ? 'camera' : 'composition', segment, frame, sampleLabel: label });
      }
    }
    // A PAN occupies the first row across text columns; its text starts in row 2.
    const textStart = cutRows[0]?.kind === 'pan' ? 1 : 0;
    const text = { cut: options.showCut !== false ? wrapStoryboardText(context, cut.name, widths.cut - 24) : [], action: options.includeAction !== false ? wrapStoryboardText(context, cut.action, widths.action - 32) : [], dialogue: wrapStoryboardText(context, cut.dialogue, widths.dialogue - 32) };
    const required = Math.max(textStart + Math.ceil(text.action.length / linesPerRow), textStart + Math.ceil(text.dialogue.length / linesPerRow), Math.ceil(text.cut.length / linesPerRow), 1);
    while (cutRows.length < required) cutRows.push({ ...base, id: `${panel.id}-text-${cutRows.length}`, blank: false, kind: 'text' });
    let actionOffset = 0, dialogueOffset = 0;
    for (let index = 0; index < cutRows.length; index++) {
      const row = cutRows[index];
      row.continued = index > 0;
      row.cut = text.cut.slice(index * linesPerRow, (index + 1) * linesPerRow);
      if (row.kind !== 'pan' && index >= textStart) {
        row.action = text.action.slice(actionOffset, actionOffset + linesPerRow); actionOffset += row.action.length;
        row.dialogue = text.dialogue.slice(dialogueOffset, dialogueOffset + linesPerRow); dialogueOffset += row.dialogue.length;
      }
      if (options.showDuration !== false && index === cutRows.length - 1) row.duration = [storyboardDuration(cut.frames)];
    }
    // Later PAN rows can consume text rows; retain every remaining line.
    while (actionOffset < text.action.length || dialogueOffset < text.dialogue.length) {
      const row: StoryboardRow = { ...base, id: `${panel.id}-text-${cutRows.length}`, blank: false, kind: 'text', continued: true,
        action: text.action.slice(actionOffset, actionOffset + linesPerRow), dialogue: text.dialogue.slice(dialogueOffset, dialogueOffset + linesPerRow), duration: options.showDuration !== false ? [storyboardDuration(cut.frames)] : [] };
      actionOffset += row.action.length; dialogueOffset += row.dialogue.length;
      if (cutRows.length) cutRows[cutRows.length - 1].duration = [];
      cutRows.push(row);
    }
    rows.push(...cutRows);
  }
  // Video decoders seek asynchronously. Freeze each sampled composition so later
  // rows and export cannot accidentally reuse another row's decoded video time.
  const videoIds=new Set(media.assets.filter(asset=>asset.kind==='video').map(asset=>asset.id));
  const snapshots=new Map<string,NonNullable<StoryboardRow['snapshot']>>();
  for(const row of rows){
    if(row.frame===undefined||!row.segment?.clips.some(clip=>videoIds.has(clip.assetId)))continue;
    const pan=row.kind==='pan'?horizontalPanInfo(row.segment,media,cuts):null;
    const frame=pan?.middle??row.frame,x=Math.floor(Math.min(0,pan?.minX??0)),right=Math.ceil(Math.max(1920,pan?.maxX??1920)),width=right-x,height=1080;
    const key=frame+':'+x+':'+width,cached=snapshots.get(key);if(cached){row.snapshot=cached;continue;}
    try{
      await prepareMovieFrame(media,frame);
      const canvas=document.createElement('canvas'),ratio=Math.min((rowHeight-24)/1080,8192/width,8192/height,Math.sqrt(16_000_000/(width*height)));
      canvas.width=Math.max(1,Math.ceil(width*ratio));canvas.height=Math.max(1,Math.ceil(height*ratio));
      const ctx=canvas.getContext('2d');if(!ctx)throw new Error('動画の静止画を作成できませんでした。');
      ctx.setTransform(canvas.width/width,0,0,canvas.height/height,-x*canvas.width/width,0);
      ctx.beginPath();if(pan)for(const camera of pan.cameras)ctx.rect(camera.x,0,1920,1080);else ctx.rect(0,0,1920,1080);ctx.clip();
      ctx.fillStyle='#fff';ctx.fillRect(x,0,width,height);
      drawMediaLayers(ctx,media,frame,1920,1080,cuts);row.snapshot={canvas,x,y:0,width,height};snapshots.set(key,row.snapshot);
    }catch{row.mediaError='リンク動画を表示できません。ムービーモードで元のファイルを読み込み直してください。';}
  }
  return { rows, columns, widths, rowHeight, fontSize, lineHeight,cuts, width: columns.reduce((sum, column) => sum + widths[column], 0) };
}

function columnPositions(layout: StoryboardLayout): Record<BoardColumn, { x: number; width: number }> {
  let x = 0;
  const positions = {} as Record<BoardColumn, { x: number; width: number }>;
  for (const column of layout.columns) { positions[column] = { x, width: layout.widths[column] }; x += layout.widths[column]; }
  return positions;
}
function panColumnRange(layout: StoryboardLayout): [number, number] {
  const imageIndex = layout.columns.indexOf('image'); let first = imageIndex, last = imageIndex;
  while (first > 0 && ['action', 'dialogue'].includes(layout.columns[first - 1])) first--;
  while (last < layout.columns.length - 1 && ['action', 'dialogue'].includes(layout.columns[last + 1])) last++;
  return [first, last];
}
function drawCameraFrame(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, label?: string, camera = false) {
  context.strokeStyle = camera ? '#d32626' : '#253b46'; context.lineWidth = 2; context.strokeRect(x, y, width, height);
  const corner = Math.min(16, width * .08); context.lineWidth = 3;
  for (const [cx, cy, dx, dy] of [[x,y,1,1],[x+width,y,-1,1],[x,y+height,1,-1],[x+width,y+height,-1,-1]]) { context.beginPath(); context.moveTo(cx + dx * corner, cy); context.lineTo(cx, cy); context.lineTo(cx, cy + dy * corner); context.stroke(); }
  if (label) { context.font = `15px ${STORYBOARD_FONT}`; context.fillStyle = '#fff'; const size = context.measureText(label).width + 12; context.fillRect(x + 4, y + 4, size, 23); context.fillStyle = '#203d4d'; context.fillText(label, x + 10, y + 7); }
}
function drawRowComposition(context:CanvasRenderingContext2D,media:DesktopMediaState,row:StoryboardRow,frame:number,cuts:MediaCut[]){
 const snapshot=row.snapshot;if(snapshot)context.drawImage(snapshot.canvas,snapshot.x,snapshot.y,snapshot.width,snapshot.height);else if(!row.mediaError)drawMediaLayers(context,media,frame,1920,1080,cuts);
}
function drawFrame(context: CanvasRenderingContext2D, media: DesktopMediaState, row: StoryboardRow, x: number, width: number, height: number,cuts:MediaCut[]=[]) {
  if (row.frame === undefined) return;
  const availableWidth = Math.max(1, width - 24), availableHeight = Math.max(1, height - 24);
  const scale = Math.min(availableWidth / 1920, availableHeight / 1080), w = 1920 * scale, h = 1080 * scale;
  const left = x + 12, top = (height - h) / 2;
  context.save(); context.beginPath(); context.rect(left, top, w, h); context.clip(); context.translate(left, top); context.scale(scale, scale); drawRowComposition(context,media,row,row.frame,cuts); context.restore();
  drawCameraFrame(context,left,top,w,h,row.sampleLabel?`${row.sampleLabel} · ${row.frame} F`:undefined,row.kind==='camera');
  if(row.mediaError){context.save();context.fillStyle='#9b342f';context.font=`16px ${STORYBOARD_FONT}`;context.textAlign='left';const lines=wrapStoryboardText(context,row.mediaError,w-24);lines.slice(0,4).forEach((line,index)=>context.fillText(line,left+12,top+34+index*23));context.restore();}
}
function drawHorizontalPan(context: CanvasRenderingContext2D, media: DesktopMediaState, row: StoryboardRow, layout: StoryboardLayout, positions: ReturnType<typeof columnPositions>) {
  const segment = row.segment!,cuts=layout.cuts??[];
  const pan=horizontalPanInfo(segment,media,cuts);if(!pan)return;
  const {middle,cameras,minX,maxX}=pan;
  const [first,last]=panColumnRange(layout);
  const fromX=positions[layout.columns[first]].x,width=layout.columns.slice(first,last+1).reduce((sum,column)=>sum+layout.widths[column],0);
  const sceneWidth = maxX - minX;
  const scale = Math.min((width - 28) / sceneWidth, (layout.rowHeight - 60) / 1080);
  const left = fromX + 12, top = (layout.rowHeight - 1080 * scale) / 2;
  context.save(); context.translate(left - minX * scale, top); context.scale(scale, scale);
  context.beginPath();for(const camera of cameras)context.rect(camera.x,0,1920,1080);context.clip();
  drawRowComposition(context,media,row,middle,cuts); context.restore();
  for (const [index, camera] of cameras.entries()) {
    const label = `${index === 0 ? '開始' : index === cameras.length - 1 ? '終了' : '中間'} ${camera.frame}F`;
    drawCameraFrame(context, left + (camera.x - minX) * scale, top, 1920 * scale, 1080 * scale, label,true);
  }
  const startX = left + (cameras[0].x - minX + 960) * scale, endX = left + (cameras[cameras.length - 1].x - minX + 960) * scale;
  const arrowY = top + 1080 * scale + 16;
  context.strokeStyle = '#203f50'; context.fillStyle = '#203f50'; context.lineWidth = 2; context.beginPath(); context.moveTo(startX, arrowY); context.lineTo(endX, arrowY); context.stroke();
  const direction = Math.sign(endX - startX) || 1; context.beginPath(); context.moveTo(endX, arrowY); context.lineTo(endX - direction * 10, arrowY - 5); context.lineTo(endX - direction * 10, arrowY + 5); context.closePath(); context.fill();
}

/** All three destinations draw the same composited rows and independent frames. */
export function drawStoryboardRow(context: CanvasRenderingContext2D, row: StoryboardRow, media: DesktopMediaState, layout: StoryboardLayout): void {
  context.save(); context.textBaseline = 'top'; context.textAlign = 'left'; context.fillStyle = '#fff'; context.fillRect(0, 0, layout.width, layout.rowHeight);
  const positions = columnPositions(layout);
  for (const column of layout.columns) {
    const { x, width } = positions[column];
    if (column === 'image') {
      if (row.blank) { context.strokeStyle = '#26343c'; context.lineWidth = 1.5; context.beginPath(); context.moveTo(x + width / 2, 1); context.lineTo(x + width / 2, layout.rowHeight - 1); context.stroke(); }
      else if (row.kind !== 'pan') drawFrame(context, media, row, x, width, layout.rowHeight,layout.cuts);
    } else if (!row.blank && (row.kind !== 'pan' || column === 'cut')) {
      const lines = row[column]; const center = column === 'cut' || column === 'duration';
      context.font = `${column === 'cut' ? 'bold ' : ''}${layout.fontSize}px ${STORYBOARD_FONT}`; context.fillStyle = '#1b2b34'; context.textAlign = center ? 'center' : 'left';
      lines.forEach((line, index) => context.fillText(line, center ? x + width / 2 : x + 16, 16 + index * layout.lineHeight));
      context.textAlign = 'left';
    }
  }
  // PAN is painted after text/grid backgrounds so it can cross text columns.
  if (!row.blank && row.kind === 'pan'){drawHorizontalPan(context, media, row, layout, positions);if(row.mediaError){context.fillStyle='#9b342f';context.font=`16px ${STORYBOARD_FONT}`;wrapStoryboardText(context,row.mediaError,positions.image.width-24).slice(0,4).forEach((line,index)=>context.fillText(line,positions.image.x+12,36+index*23));}}
  context.strokeStyle = '#8799a3'; context.lineWidth = 1; context.beginPath();
  const panRange = row.kind === 'pan' ? panColumnRange(layout) : null;
  for (const [index, column] of layout.columns.entries()) {
    if (panRange && index > panRange[0] && index <= panRange[1]) continue;
    const { x } = positions[column]; context.moveTo(x + .5, 0); context.lineTo(x + .5, layout.rowHeight);
  }
  context.moveTo(layout.width - .5, 0); context.lineTo(layout.width - .5, layout.rowHeight); context.moveTo(0, .5); context.lineTo(layout.width, .5); context.moveTo(0, layout.rowHeight - .5); context.lineTo(layout.width, layout.rowHeight - .5); context.stroke();
  context.restore();
}

export function drawStoryboardHeader(context: CanvasRenderingContext2D, layout: StoryboardLayout, height = 40): void {
  context.fillStyle = '#e6edf1'; context.fillRect(0, 0, layout.width, height); context.font = `bold 18px ${STORYBOARD_FONT}`; context.textBaseline = 'top'; context.textAlign = 'center'; context.fillStyle = '#243d4b';
  let x = 0;
  for (const column of layout.columns) { context.fillText(COLUMN_LABELS[column], x + layout.widths[column] / 2, 10); context.strokeStyle = '#8799a3'; context.strokeRect(x + .5, .5, layout.widths[column], height); x += layout.widths[column]; }
  context.textAlign = 'left';
}

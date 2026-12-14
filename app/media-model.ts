export type EditorMode = 'scenario' | 'storyboard' | 'movie';
export type FrameShortcuts = { add: string; remove: string };
export type BoardColumn = 'cut' | 'image' | 'action' | 'dialogue' | 'duration';
export type DrawingObject = { id: string; type: 'stroke' | 'lasso' | 'airbrush'; points: { x: number; y: number; pressure: number }[]; color: string; opacity: number; size: number; spread?: number; softness?: number; erase: boolean; channel?: 'main' | 'sub' };
export type DrawingLayer = { id: string; name: string; src: string; width: number; height: number; visible: boolean; opacity: number; blendMode: GlobalCompositeOperation; kind?: 'vector' | 'raster'; objects?: DrawingObject[]; transform: { corners: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] } };
export type MediaAsset = { kind?:'image'|'video'; linkPath?:string; durationSeconds?:number; poster?:string; id: string; name: string; src: string; width: number; height: number; drawingLayers?: DrawingLayer[]; frame?: { x: number; y: number; width: number; height: number } };
export type MediaCut = { id: string; name: string; start: number; end: number; frames: number; globalStart: number; action: string; dialogue: string };
export type BoardPanel = { id: string; cutId: string | null; assetIds: string[] };
export type ImageLayer = { id: string; name: string; visible: boolean; locked: boolean };
export type CameraTransform = { x: number; y: number; scaleX: number; scaleY: number; rotation: number; opacity: number; skewX: number; skewY: number };
export type CameraKeyframe = { id: string; frame: number; transform: CameraTransform };
export type CameraTrack = { transform: CameraTransform; keyframes: CameraKeyframe[] };
export type ImageClip = { id: string; assetId: string; layerId: string; start: number; duration: number; sourceStart?:number; cutId?: string; cutGroupId?: string; auto?: boolean; transform: CameraTransform; keyframes: CameraKeyframe[] };
export type DialogueBoardPosition = { x: number; y: number };
export type DesktopMediaState = { firstCutTrimRows?:number; cameraMaskOpacity:number; version: 2 | 3; cutDurations: Record<string, number>; dialogueStarts: Record<string, number>; dialogueDurations: Record<string, number>; cutImageStarts: Record<string, number>; subtitlePosition: { x: number; y: number }; dialogueBoardPosition: DialogueBoardPosition; dialogueBoardPositions: Record<string, DialogueBoardPosition>; cutCameras: Record<string,CameraTrack>; layerCameras: Record<string,CameraTrack>; mode: EditorMode; assets: MediaAsset[]; panels: BoardPanel[]; columns: BoardColumn[]; layers: ImageLayer[]; clips: ImageClip[]; previewFrame: number; excludedAutoClipIds: string[] };
export type MediaSetter = (update: DesktopMediaState | ((current: DesktopMediaState) => DesktopMediaState)) => void;
export type TimelineEdit =
  | { type: 'split-cut'; frame: number }
  | { type: 'split-image'; clipId:string; frame:number }
  | { type: 'move-boundary'; cutId: string; frame: number; gestureId?: string }
  | { type: 'set-duration'; cutId: string; frames: number }
  | { type: 'move-cut'; cutId: string; targetIndex: number }
  | { type: 'insert-images'; assets: MediaAsset[]; layerId: string; frame: number; sourceClip?: ImageClip }
  | { type: 'edit-frame'; frame: number; delta: 1 | -1; includeDialogue: boolean }
  | { type: 'set-dialogue-duration'; key: string; duration: number }
  | { type: 'move-dialogue'; key: string; frame: number }
  | { type: 'move-cut-images'; cutId: string; frame: number; copy?: boolean };
function cleanBoardPositions(value: unknown): Record<string, DialogueBoardPosition> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([key, position]) =>
    position && Number.isFinite(position.x) && Number.isFinite(position.y)
      ? [[key, { x: position.x, y: position.y }]]
      : []));
}
function cleanFrameMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([,v])=>Number.isFinite(v)&&Number(v)>=0).map(([k,v])=>[k,Math.round(Number(v))]));
}
function cleanCameraTracks(value: unknown): Record<string,CameraTrack> {
  if(!value||typeof value!=='object'||Array.isArray(value))return {};
  const transform=(value:Partial<CameraTransform>|undefined):CameraTransform=>Object.fromEntries(Object.entries(DEFAULT_TRANSFORM).map(([key,fallback])=>[key,Number.isFinite(value?.[key as keyof CameraTransform])?value![key as keyof CameraTransform]:fallback])) as CameraTransform;
  return Object.fromEntries(Object.entries(value).filter(([,track])=>track&&typeof track==='object').map(([key,raw])=>{const track=raw as Partial<CameraTrack>;return[key,{transform:transform(track.transform),keyframes:Array.isArray(track.keyframes)?track.keyframes.filter(k=>k&&Number.isFinite(k.frame)).map(k=>({...k,id:typeof k.id==='string'?k.id:crypto.randomUUID(),frame:Math.max(0,Math.round(k.frame)),transform:transform(k.transform)})):[]}];}));
}
export type DrawingTarget = { panelId?: string; clipId?: string; assetId?: string; layerId?: string; frame?: number };
declare global {
  interface Window {
    ssoDesktop?: {
      onCommand: (callback: (command: string) => void) => () => void;
      setMode: (mode: EditorMode) => void;
      setWorkspaceWindowLocked?: (id:string,locked:boolean) => void;
      readWorkspace?: () => Promise<unknown>;
      saveWorkspace?: (snapshot: unknown) => Promise<boolean>;
      readFrameShortcuts?: () => Promise<FrameShortcuts | null>;
      saveFrameShortcuts?: (shortcuts: FrameShortcuts) => Promise<boolean>;
      openFile: () => Promise<{ name: string; data: Uint8Array; type: string } | null>;
      openVideos:()=>Promise<LinkedVideoFile[]>;
      resolveVideoLink:(filename:string)=>Promise<LinkedVideoFile|null>;
      videoPathForFile:(file:File)=>string;
      readClipboardImage: () => Promise<string | null>;
    };
  }
}
export const FPS = 24;
export const DEFAULT_TRANSFORM: CameraTransform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, skewX: 0, skewY: 0 };
export const COLUMN_LABELS: Record<BoardColumn, string> = { cut: 'カットNO', image: '画像', action: 'ト書き', dialogue: 'セリフ', duration: '尺' };
/** Image layers are stored from the background upward. */
export function imageLayerName(indexFromBottom:number):string {
  let value=Number.isFinite(indexFromBottom)?Math.max(0,Math.floor(indexFromBottom)):0;if(!value)return '_bg';
  let name='';while(value>0){value--;name=String.fromCharCode(65+value%26)+name;value=Math.floor(value/26);}return name;
}
export function nextImageLayerName(layers:Pick<ImageLayer,'name'>[]):string {
  const used=new Set(layers.map(layer=>layer.name));
  let next=Math.max(1,layers.length);
  for(const layer of layers)if(/^[A-Z]+$/.test(layer.name)){let index=0;for(const letter of layer.name)index=index*26+letter.charCodeAt(0)-64;if(Number.isSafeInteger(index+1))next=Math.max(next,index+1);}
  for(let index=next;;index++){const name=imageLayerName(index);if(!used.has(name))return name;}
}
export function initialMedia(): DesktopMediaState {
  return { firstCutTrimRows:0,cameraMaskOpacity:.5,version: 3, cutDurations: {}, dialogueStarts: {}, dialogueDurations: {}, cutImageStarts: {}, subtitlePosition: {x:0,y:0}, dialogueBoardPosition:{x:0,y:0}, dialogueBoardPositions:{}, cutCameras:{}, layerCameras:{}, mode: 'scenario', assets: [], panels: [], columns: ['cut', 'image', 'action', 'dialogue', 'duration'], layers: [1, 2, 3].map(n => ({ id: `image-layer-${n}`, name: imageLayerName(n-1), visible: true, locked: false })), clips: [], previewFrame: 0, excludedAutoClipIds: [] };
}
export function frameTimecode(frame: number) {
  const value = Math.max(0, Math.floor(frame));
  return [Math.floor(value / 86400), Math.floor(value / 1440) % 60, Math.floor(value / 24) % 60, value % 24].map(n => String(n).padStart(2, '0')).join(':');
}
export async function imageFileToAsset(file: File): Promise<MediaAsset> {
  if (!file.type.startsWith('image/')) throw new Error('画像ファイルを選択してください。');
  const source = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error('画像を読み込めませんでした。')); reader.readAsDataURL(file); });
  const image = await loadAssetImage(source);
  // Rasterize pasted/dropped vectors as well, keeping project data self-contained.
  const canvas = document.createElement('canvas');
  const ratio = Math.min(1, 8192 / Math.max(image.naturalWidth, image.naturalHeight), Math.sqrt(16_000_000 / (image.naturalWidth * image.naturalHeight)));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio)); canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
  const src = canvas.toDataURL('image/png');
  imageCache.delete(source);
  if (!src.startsWith('data:image/')) throw new Error('画像を展開できません。小さい画像でお試しください。');
  return { id: crypto.randomUUID(), name: file.name || '貼り付けた画像', src, width: canvas.width, height: canvas.height };
}
export type LinkedVideoFile={name:string;path:string;src:string;url:string};
export function isVideoAsset(asset:MediaAsset|undefined):asset is MediaAsset&{kind:'video';linkPath:string}{return asset?.kind==='video'&&typeof asset.linkPath==='string';}
// Only URLs created from files explicitly selected in this page can be decoded.
const videoFiles = new Map<string, LinkedVideoFile>();
export function hasVideoLink(asset: MediaAsset) {
  return !!asset.linkPath && videoFiles.has(asset.linkPath);
}
export async function resolveVideoFile(asset: MediaAsset): Promise<LinkedVideoFile> {
  const file = asset.linkPath && videoFiles.get(asset.linkPath);
  if (!file) throw new Error('「'+asset.name+'」をファイルメニューから再リンクしてください。');
  return file;
}
export function createVideoElement(url:string):Promise<HTMLVideoElement>{
 return new Promise((resolve,reject)=>{const video=document.createElement('video');video.preload='auto';video.muted=true;video.playsInline=true;video.disableRemotePlayback=true;const timer=setTimeout(()=>finish(new Error('動画の読み込みに時間がかかっています。ファイルと形式を確認してください。')),15000);const finish=(error?:Error)=>{clearTimeout(timer);video.removeEventListener('loadeddata',ready);video.removeEventListener('error',failed);if(error){video.removeAttribute('src');video.load();reject(error);}else resolve(video);};const ready=()=>finish();const failed=()=>finish(new Error('この動画を読み込めません。MP4（H.264）またはWebM形式をお試しください。'));video.addEventListener('loadeddata',ready,{once:true});video.addEventListener('error',failed,{once:true});video.src=url;video.load();});
}
async function linkedVideoToAsset(file:LinkedVideoFile):Promise<MediaAsset>{
 const video=await createVideoElement(file.url);try{if(!Number.isFinite(video.duration)||video.duration<=0||!video.videoWidth)throw new Error('動画の長さを取得できません。MP4またはWebM形式をお試しください。');const canvas=document.createElement('canvas');canvas.width=Math.min(480,video.videoWidth);canvas.height=Math.max(1,Math.round(video.videoHeight*canvas.width/video.videoWidth));canvas.getContext('2d')!.drawImage(video,0,0,canvas.width,canvas.height);return{kind:'video',id:crypto.randomUUID(),name:file.name,src:file.src,linkPath:file.path,durationSeconds:video.duration,width:video.videoWidth,height:video.videoHeight,poster:canvas.toDataURL('image/png')};}finally{video.removeAttribute('src');video.load();}
}
export async function videoFileToAsset(file: File): Promise<MediaAsset> {
  const id = crypto.randomUUID();
  const link = { name: file.name, path: 'web-file:'+id, src: 'linked-video:'+id, url: URL.createObjectURL(file) };
  try {
    const asset = await linkedVideoToAsset(link);
    videoFiles.set(link.path, link);
    return asset;
  } catch (error) {
    URL.revokeObjectURL(link.url);
    throw error;
  }
}
const imageCache = new Map<string, HTMLImageElement>();
/** Inline painting replaces an asset after every stroke; do not retain decoded copies of its old pixels. */
export function pruneAssetImageCache(sources: Iterable<string>): void {
  const retained=new Set(sources);for(const source of imageCache.keys())if(!retained.has(source))imageCache.delete(source);
}
export async function loadAssetImage(src: string): Promise<HTMLImageElement> {
  const cached = imageCache.get(src); if (cached?.complete && cached.naturalWidth) return cached;
  return new Promise((resolve, reject) => { const image = new Image(); image.onload = () => { imageCache.set(src, image); resolve(image); }; image.onerror = () => reject(new Error('画像を読み込めませんでした。')); image.src = src; });
}
export function cachedAssetImage(src: string): HTMLImageElement | undefined { return imageCache.get(src); }
export async function readClipboardAsset(): Promise<MediaAsset | null> {
  const source = await window.ssoDesktop?.readClipboardImage();
  if (source) { const image = await loadAssetImage(source); return { id: crypto.randomUUID(), name: '貼り付けた画像', src: source, width: image.naturalWidth, height: image.naturalHeight }; }
  if (!navigator.clipboard?.read) return null;
  for (const item of await navigator.clipboard.read()) {
    const type = item.types.find(t => t.startsWith('image/'));
    if (type) return imageFileToAsset(new File([await item.getType(type)], '貼り付けた画像.png', {type}));
  }
  return null;
}
export function hydrateMedia(value: unknown): DesktopMediaState {
  const defaults = initialMedia();
  if (!value || typeof value !== 'object') return defaults;
  const data = value as Partial<DesktopMediaState>;
  const columns = Array.isArray(data.columns) ? data.columns.filter((v): v is BoardColumn => Object.hasOwn(COLUMN_LABELS, v)) : defaults.columns;
  return { ...defaults,dialogueBoardPositions:cleanBoardPositions(data.dialogueBoardPositions),firstCutTrimRows:Number.isFinite(data.firstCutTrimRows)?Math.max(0,Math.floor(Number(data.firstCutTrimRows))):0,cameraMaskOpacity:Number.isFinite(data.cameraMaskOpacity)?Math.max(0,Math.min(1,Number(data.cameraMaskOpacity))):.5, version: (value as {version?:number}).version === 3 ? 3 : 2, cutDurations: cleanFrameMap(data.cutDurations), dialogueStarts: cleanFrameMap(data.dialogueStarts), dialogueDurations: cleanFrameMap(data.dialogueDurations), cutImageStarts: cleanFrameMap(data.cutImageStarts), cutCameras:cleanCameraTracks(data.cutCameras), layerCameras:cleanCameraTracks(data.layerCameras), dialogueBoardPosition:{x:Number.isFinite(data.dialogueBoardPosition?.x)?Number(data.dialogueBoardPosition!.x):(Number.isFinite(data.subtitlePosition?.x)?Number(data.subtitlePosition!.x):0),y:Number.isFinite(data.dialogueBoardPosition?.y)?Number(data.dialogueBoardPosition!.y):(Number.isFinite(data.subtitlePosition?.y)?Number(data.subtitlePosition!.y):0)}, subtitlePosition: {x:Number.isFinite(data.subtitlePosition?.x)?Number(data.subtitlePosition!.x):0,y:Number.isFinite(data.subtitlePosition?.y)?Number(data.subtitlePosition!.y):0}, mode: ['scenario', 'storyboard', 'movie'].includes(data.mode ?? '') ? data.mode! : 'scenario',
    assets: Array.isArray(data.assets) ? data.assets.filter(a => a && typeof a.id === 'string' && typeof a.src === 'string' && (a.src.startsWith('data:image/')||(a.kind==='video'&&a.src.startsWith('linked-video:')&&typeof a.linkPath==='string'&&/^(?:web-file:[a-f0-9-]+$|[A-Za-z]:[\\/]|\\\\)/.test(a.linkPath)))).map(a => ({...a, width: Math.max(1, Number(a.width) || 1920), height: Math.max(1, Number(a.height) || 1080),...(a.kind==='video'?{drawingLayers:undefined,durationSeconds:Math.max(1/FPS,Number.isFinite(a.durationSeconds)?Number(a.durationSeconds):1/FPS),poster:typeof a.poster==='string'&&a.poster.startsWith('data:image/')?a.poster:undefined}:{})})) : [],
    panels: Array.isArray(data.panels) ? data.panels.filter(p => p && typeof p.id === 'string' && Array.isArray(p.assetIds)).map(p => ({...p, cutId: typeof p.cutId === 'string' ? p.cutId : null})) : [],
    columns: [...new Set([...columns, ...defaults.columns])], layers: Array.isArray(data.layers) && data.layers.length ? data.layers.map((l,index) => ({...l,name:typeof l.name==='string'&&Number(l.name.match(/^画像\s*(\d+)$/)?.[1])===index+1?imageLayerName(index):l.name, visible:l.visible !== false, locked:!!l.locked})) : defaults.layers,
    clips: Array.isArray(data.clips) ? data.clips.filter(c => c && typeof c.id === 'string' && typeof c.assetId === 'string').map(c => ({...c, start:Math.max(0, Number(c.start)||0),...(data.assets?.some(a=>a.id===c.assetId&&a.kind==='video')?{sourceStart:Math.max(0,Number(c.sourceStart)||0)}:{}), duration:Math.max(1,Number(c.duration)||1), transform:{...DEFAULT_TRANSFORM,...c.transform}, keyframes:Array.isArray(c.keyframes) ? c.keyframes.map(k=>({...k,transform:{...DEFAULT_TRANSFORM,...k.transform}})) : []})) : [],
    previewFrame: Math.max(0, Number(data.previewFrame) || 0), excludedAutoClipIds: Array.isArray(data.excludedAutoClipIds) ? data.excludedAutoClipIds.filter(id=>typeof id==='string') : [] };
}
export function synchronizeMedia(media: DesktopMediaState, cuts: MediaCut[]): DesktopMediaState {
  const validCuts = new Set(cuts.map(c => c.id));
  const blanks = new Map<string, BoardPanel[]>();
  let pending: BoardPanel[] = [];
  for (const panel of media.panels) {
    if (!panel.cutId) pending.push(panel);
    else if (validCuts.has(panel.cutId)) { blanks.set(panel.cutId, pending); pending = []; }
  }
  const panels = cuts.flatMap(cut => [...(blanks.get(cut.id) ?? []), media.panels.find(p => p.cutId === cut.id) ?? { id: `panel-${cut.id}`, cutId: cut.id, assetIds: [] }]).concat(pending);
  const assets = new Set(media.assets.map(a => a.id));
  const manual = media.clips.filter(c => !c.auto && assets.has(c.assetId)).map(clip=>{
    const panel=panels.find(p=>p.cutId===clip.cutId);
    return panel && clip.id.startsWith('auto-') ? {...clip,id:`auto-${panel.id}-${clip.assetId}`} : clip;
  });
  const manualIds = new Set(manual.map(c => c.id));
  const clips: ImageClip[] = [];
  for (const cut of cuts) {
    if (cut.frames <= 0) continue;
    const panel = panels.find(p => p.cutId === cut.id);
    const ids = panel?.assetIds.filter(id => assets.has(id)) ?? [];
    ids.forEach((assetId, index) => {
      const id = `auto-${panel!.id}-${assetId}`;
      if (manualIds.has(id) || media.excludedAutoClipIds.some(excluded=>excluded===id||excluded.startsWith(id+'-'))) return;
      const previous = media.clips.find(c => c.id === id || (c.auto && c.assetId===assetId && c.cutId===cut.id));
      const start = cut.globalStart + Math.floor(index * cut.frames / ids.length);
      const end = cut.globalStart + Math.floor((index + 1) * cut.frames / ids.length);
      if (end <= start) return;
      clips.push({ id, assetId, layerId: previous && media.layers.some(l=>l.id===previous.layerId) ? previous.layerId : media.layers[0]?.id ?? 'image-layer-1', start, duration: end - start, cutId: cut.id, auto: true, transform: previous?.transform ?? {...DEFAULT_TRANSFORM}, keyframes: previous?.keyframes ?? [] });
    });
  }
  const allClips = media.version === 3 ? media.clips.filter(c=>assets.has(c.assetId)).map(c=>c.auto?{...c,auto:false}:c) : [...clips, ...manual].map(c=>({...c,auto:false}));
  if (media.version === 3 && JSON.stringify(panels) === JSON.stringify(media.panels) && JSON.stringify(allClips) === JSON.stringify(media.clips)) return media;
  return { ...media, version: 3, panels, clips: allClips };
}

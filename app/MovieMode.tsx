'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type CSSProperties } from 'react';
import {
  DEFAULT_TRANSFORM, FPS, frameTimecode, imageFileToAsset, readClipboardAsset, videoFileToAsset, nextImageLayerName,
  type CameraTransform, type DesktopMediaState, type DrawingTarget, type ImageClip,
  type MediaAsset, type MediaCut, type MediaSetter, type TimelineEdit, type FrameShortcuts,
} from './media-model';
import { activeMovieCue, dialogueBoardPosition, dialogueBoardBounds, dialogueBoardColor, drawMediaLayers,drawMovieOverlays,drawMoviePreview, getComposedClipMatrix, getClipCameraOpacity, getCutCameraMatrix, getCutCameraTransform, getLayerCameraTransform, prepareMediaImages, prepareMovieFrame, type MovieSubtitle } from './movie-render';
import { cameraFrameMatrix, cameraFramePoints, cameraFromFrame, type CameraPoint } from './camera-model';
import DrawingDialog, { type DrawingCompositionTargets } from './DrawingDialog';
import WorkspacePanel, { WorkspaceProvider, useMovieWorkspace } from './WorkspacePanel';
import { WORKSPACE_RESTORE_EVENT, WORKSPACE_SAVED_EVENT } from './workspace-state';
import MoviePreviewWindow, { notifyMoviePreview } from './MoviePreviewWindow';
import { eventElement, isExternalWorkspaceEvent } from './dom-context';
import {editTimelineExposure,snapTimelineEdge} from './timeline-snap';
import { buildDrawingReferences, getOnionCandidates, type DrawingReferences, type OnionSettings } from './onion-model';
import {TIMELINE_LABEL_WIDTH,TIMELINE_DEFAULT_HEIGHT,clampTimelineHeight,timelineHeightLimits,timelineZoom,timelineDragZoom,timelineViewPreference,timelineGeometry,timelineMinimumHeight,clampTimelineVerticalScale} from './timeline-view';
import {dialogueTimelinePalette,type TimelinePalette} from './timeline-colors';
import {formatCutDuration,parseCutDuration,type CutDurationMode} from './timeline-format';
import {clipStartTiming,timelineGridStyle} from './timeline-details';
import { frameEditError } from './timeline-model';
import './movie.css';

export type MovieAudio = { sampleRate: number; pcmSections: Float32Array[]; subtitleSections: MovieSubtitle[][] };
type Props = {
  cuts: MediaCut[];
  media: DesktopMediaState;
  onChange: MediaSetter;
  onTimelineEdit: (edit: TimelineEdit) => void;
  onDraw?: (target: DrawingTarget) => void;
  onDrawingChange: (target: DrawingTarget, asset: MediaAsset) => void;
  onRenderAudio: () => Promise<MovieAudio>;
  onProjectHistory?:(direction:-1|1)=>void;
  speakerColors: Record<string, string>;
  showCutNumber?: boolean;
  showTimecode?: boolean;
  dialogueBold?: boolean;
  showDialogueBoard?:boolean;showSubtitles?:boolean;onOverlayVisibilityChange?:(patch:{showDialogueBoard?:boolean;showSubtitles?:boolean;showCutNumber?:boolean;showTimecode?:boolean})=>void;
  subtitleSections?: MovieSubtitle[][];
  audioEnabled?: boolean;
  onAudioEnabledChange?: (enabled: boolean) => void;
  audioSettingsKey?: string;
  workspaceLocked?: boolean;
};
type SplitTarget={kind:'cut'}|{kind:'image';clipId:string|null};
type TimelineViewGesture={pointerId:number;x:number;y:number;scrollLeft:number;scrollTop:number;scale:number;anchor:number;kind:'pan'|'zoom'};
type TimelineResizeGesture={pointerId:number;y:number;height:number};
type ClipDrag = { pointerId: number; x: number; clip: ImageClip; kind: 'move' | 'start' | 'end'; clips:ImageClip[] };
type BoundaryDrag = { gestureId: string; pointerId: number; x: number; cutId: string; frame: number; min: number; max: number };
type DialogueDrag = { pointerId: number; x: number; key: string; frame: number; duration: number; targetFrame: number; resize: boolean; targetDuration: number };
type CutDrag = { pointerId:number;x:number;cutId:string;index:number;start:number;duration:number;targetIndex:number;moved:boolean };
type CameraGesture = { pointerId: number; kind: 'move' | 'scale' | 'rotate'; point: CameraPoint; transform: CameraTransform; matrix: DOMMatrix; outer: DOMMatrix; center: CameraPoint; angle: number; corner?: number };
type KeySelection={id:string;cutId:string;scope:'cut'|'layer';layerId:string};
type KeyDrag={selection:KeySelection;pointerId:number;x:number;frame:number;targetFrame:number};
type CopiedClip = { kind: 'sso-image-clip'; sourceClip: ImageClip; assets: MediaAsset[] };
const CLIP_MIME = 'application/x-sso-image-clip';
type PreparedAudio = MovieAudio & { signature: string; buffer: AudioBuffer | null };
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const DEFAULT_DIALOGUE_PALETTE=dialogueTimelinePalette('#57af9b');
const DEFAULT_FRAME_SHORTCUTS: FrameShortcuts = { add: 'PageUp', remove: 'PageDown' };
function shortcutCode(event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>) {
  return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta', event.code].filter(Boolean).join('+');
}
const shortcutLabel = (value: string) => value.replace(/(^|\+)(Key|Digit)(?=[A-Z0-9]$)/, '$1');
const paletteStyle=(palette:TimelinePalette)=>({'--timeline-block-background':palette.background,'--timeline-block-border':palette.border,'--timeline-block-text':palette.text} as CSSProperties);
function blankDrawing(): MediaAsset {
  const width = 1920, height = 1080;
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"></svg>`)}`;
  return { id: crypto.randomUUID(), name: '描画.svg', src, width, height, frame: { x: 0, y: 0, width, height }, drawingLayers: [{ id: crypto.randomUUID(), name: 'レイヤー 1', src: '', width, height, visible: true, opacity: 1, blendMode: 'source-over', kind: 'vector', objects: [], transform: { corners: [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }] } }] };
}

function fallbackSubtitles(cuts: MediaCut[]): MovieSubtitle[][] {
  let activeSpeaker = '';
  return cuts.map(cut => {
    const lines = cut.dialogue.split('\n').map(line => line.trim()).filter(Boolean);
    const weights = lines.map(line => Math.max(1, line.replace(/^\s*[［\[][^\]］]+[\]］]\s*/, '').length));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    let position = 0;
    return lines.map((line, index) => {
      const parsed = line.match(/^\s*[［\[]([^\]］]+)[\]］]\s*(.*)$/);
      if (parsed) activeSpeaker = parsed[1].trim();
      const startFrame = Math.round(position / Math.max(1, totalWeight) * cut.frames);
      position += weights[index];
      return { startFrame, endFrame: Math.round(position / Math.max(1, totalWeight) * cut.frames), body: parsed ? parsed[2] : line, speaker: activeSpeaker };
    }).filter(cue => cue.endFrame > cue.startFrame);
  });
}

export default function MovieMode({ cuts, media, onChange, onTimelineEdit, onDrawingChange, onRenderAudio, onProjectHistory, speakerColors, showCutNumber = true, showTimecode = true, dialogueBold = true, showDialogueBoard=dialogueBold, showSubtitles=dialogueBold,onOverlayVisibilityChange, subtitleSections: initialSubtitles, audioEnabled = false, onAudioEnabledChange, audioSettingsKey = '', workspaceLocked = false }: Props) {
  const totalFrames = Math.max(1, ...cuts.map(cut => cut.globalStart + cut.frames));
  const frame = clamp(Math.floor(media.previewFrame), 0, totalFrames - 1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedLayer, setSelectedLayer] = useState(media.layers[0]?.id ?? '');
  const [pixelsPerFrame, setPixelsPerFrame] = useState(3);
  const [splitTarget,setSplitTarget]=useState<SplitTarget>({kind:'cut'});
  const [timelineHeight,setTimelineHeight]=useState(TIMELINE_DEFAULT_HEIGHT);
  const [timelineVerticalScale,setTimelineVerticalScale]=useState(1);
  const [timelineLimits,setTimelineLimits]=useState({min:220,max:600});
  const [timelineSpaceHeld,setTimelineSpaceHeld]=useState(false);
  const [timelineZoomHeld,setTimelineZoomHeld]=useState(false);
  const [timelineGestureKind,setTimelineGestureKind]=useState<'pan'|'zoom'|null>(null);
  const [timelineResizing,setTimelineResizing]=useState(false);
  const [playing, setPlaying] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<PreparedAudio | null>(null);
  const [message, setMessage] = useState('画像を読み込むか、描画スペース・画像トラックへドロップしてください。');
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const [editMode, setEditMode] = useState<'drawing' | 'camera'>('drawing');
  const [previewWindowOpen,setPreviewWindowOpen]=useState(false);
  const [boardPositioning,setBoardPositioning]=useState(false);
  const boardDragRef=useRef<{pointerId:number;key:string;inverse:DOMMatrix;point:DOMPoint;position:{x:number;y:number}}|null>(null);
  const [cameraScope, setCameraScope] = useState<'layer' | 'cut'>('layer');
  const [selectedKey,setSelectedKey]=useState<KeySelection|null>(null);
  const [snapFrame,setSnapFrame]=useState<number|null>(null);
  const [selectedCutId, setSelectedCutId] = useState<string | null>(null);
  const [selectedDialogueKey, setSelectedDialogueKey] = useState<string | null>(null);
  const [dialoguePreview, setDialoguePreview] = useState<{ key: string; offset: number; end?: number } | null>(null);
  const [includeDialogue, setIncludeDialogue] = useState(false);
  const [frameShortcuts, setFrameShortcuts] = useState(DEFAULT_FRAME_SHORTCUTS);
  const [recordingShortcut, setRecordingShortcut] = useState<keyof FrameShortcuts | null>(null);
  const [drawingRevision, setDrawingRevision] = useState(0);
  const [selectedImageGroupId, setSelectedImageGroupId] = useState<string | null>(null);
  const [cutMovePreview,setCutMovePreview]=useState<{cutId:string;start:number;guide:number;targetIndex:number}|null>(null);
  const [cutDurationMode,setCutDurationMode]=useState<CutDurationMode>('secondsFrames');
  const [editingDuration,setEditingDuration]=useState<{cutId:string;name:string;value:string;error:string}|null>(null);
  const [pendingDrawing, setPendingDrawing] = useState<{ asset: MediaAsset; target: DrawingTarget } | null>(null);
  const [onion, setOnion] = useState<OnionSettings>({ enabled: false, before: 1, after: 1, opacity: 0.3 });
  const [references, setReferences] = useState<(DrawingReferences & { key: string }) | null>(null);
  const editorRef = useRef<HTMLElement>(null);
  const {workspace,saveStartupLayout,reset:resetWorkspace}=useMovieWorkspace(workspaceLocked,editorRef);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingCompositionRef=useRef<DrawingCompositionTargets|null>(null);
  const cameraSourceRef = useRef<HTMLCanvasElement>(null);
  const cameraHudRef=useRef<HTMLCanvasElement>(null);
  const keyDragRef=useRef<KeyDrag|null>(null);
  const cameraSvgRef = useRef<SVGSVGElement>(null);
  const cameraGestureRef = useRef<CameraGesture | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const pendingSplitPlacementRef=useRef<{layerId:string;frame:number;beforeIds:Set<string>}|null>(null);
  const timelineSpaceRef=useRef(false),timelineViewGestureRef=useRef<TimelineViewGesture|null>(null),timelineResizeRef=useRef<TimelineResizeGesture|null>(null);
  const timelineScaleRef=useRef(pixelsPerFrame),timelinePendingZoomRef=useRef<{scale:number;scrollLeft:number}|null>(null),timelineManualFollowUntilRef=useRef(0),timelinePreferencesReadyRef=useRef(false),timelineSuppressClickRef=useRef(false);
  timelineScaleRef.current=pixelsPerFrame;
  const videoRef = useRef<HTMLInputElement>(null);
  const [miniPreview,setMiniPreview] = useState(false);
  useEffect(()=>{
    const query = matchMedia('(pointer: coarse), (max-width: 900px)');
    const sync = () => setMiniPreview(query.matches);
    sync(); query.addEventListener('change',sync);
    return ()=>query.removeEventListener('change',sync);
  },[]);
  const [compactPanel, setCompactPanel] = useState('tools');
  const [panTimeline, setPanTimeline] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const clockRef = useRef<{ frame: number; contextTime: number } | null>(null);
  const animationRef = useRef(0);
  const playbackSessionRef = useRef({ generation: 0, active: false });
  const generationRef = useRef(0);
  const aliveRef = useRef(true);
  const clipDragRef = useRef<ClipDrag | null>(null);
  const boundaryDragRef = useRef<BoundaryDrag | null>(null);
  const dialogueDragRef = useRef<DialogueDrag | null>(null);
  const [hasClipCopy,setHasClipCopy] = useState(false);
  const copiedClipRef = useRef<CopiedClip | null>(null);
  const cutDragRef = useRef<CutDrag | null>(null);
  const durationInputRef=useRef<HTMLInputElement>(null),durationPreferenceReadyRef=useRef(false);
  const scrubRef = useRef<number | null>(null);
  const explicitSelectedClip = media.clips.find(clip => clip.id === selectedId);
  const drawingLayer = media.layers.find(layer => layer.id === selectedLayer) ?? media.layers[0];
  const frameLayerClip = explicitSelectedClip && explicitSelectedClip.layerId === drawingLayer?.id && frame >= explicitSelectedClip.start && frame < explicitSelectedClip.start + explicitSelectedClip.duration ? explicitSelectedClip : media.clips.filter(clip => clip.layerId === drawingLayer?.id && frame >= clip.start && frame < clip.start + clip.duration).at(-1);
  const selectedClip = frameLayerClip;
  const selectedTiming=selectedClip?clipStartTiming(selectedClip,cuts,media.cutImageStarts):null;
  const selectedAsset = media.assets.find(asset => asset.id === selectedClip?.assetId);
  const selectedIsVideo=selectedAsset?.kind==='video';
  const cameraActive=selectedIsVideo||editMode==='camera';
  const selectedLayerInfo = media.layers.find(layer => layer.id === (selectedClip?.layerId ?? selectedLayer));
  const signature = JSON.stringify([audioEnabled, audioSettingsKey, cuts.map(cut => [cut.id, cut.frames, cut.globalStart, cut.dialogue]), initialSubtitles?.map(cues => cues.map(cue => [cue.key, cue.startFrame, cue.endFrame]))]);
  const fallback = useMemo(() => fallbackSubtitles(cuts), [cuts]);
  const subtitleSections = prepared?.signature === signature ? prepared.subtitleSections : initialSubtitles ?? fallback;
  const dialogueRanges = useMemo(() => {
    const ranges = new Map<string, { start: number; end: number }>();
    cuts.forEach((cut, index) => (subtitleSections[index] ?? []).forEach((cue, cueIndex) => {
      const key = cue.key ?? cut.id + ':' + cueIndex;
      const previous = ranges.get(key);
      ranges.set(key, {
        start: Math.min(previous?.start ?? Infinity, cut.globalStart + cue.startFrame),
        end: Math.max(previous?.end ?? -Infinity, cut.globalStart + cue.endFrame),
      });
    }));
    return ranges;
  }, [cuts, subtitleSections]);
  const dialoguePalettes=useMemo(()=>{const speakers=[...new Set(subtitleSections.flat().map(cue=>cue.speaker).filter(Boolean))];return Object.fromEntries(speakers.map(speaker=>[speaker,dialogueTimelinePalette(dialogueBoardColor(speaker,speakerColors,speakers))]));},[speakerColors,subtitleSections]);
  const timelineLayout=timelineGeometry(timelineVerticalScale);
  const actualTimelineHeight=clampTimelineHeight(timelineHeight,{...timelineLimits,min:timelineLayout.minHeight});
  const timelineStyle={...Object.fromEntries([['--movie-timeline-height',actualTimelineHeight+'px'],...Object.entries(timelineLayout).filter(([key])=>key!=='scale').map(([key,value])=>['--timeline-'+key.replace(/[A-Z]/g,letter=>'-'+letter.toLowerCase()),value+'px'])]),...timelineGridStyle(pixelsPerFrame)} as CSSProperties;
  const splitClip=splitTarget.kind==='image'?media.clips.find(clip=>clip.id===splitTarget.clipId):undefined;
  const splitTiming=splitClip?clipStartTiming(splitClip,cuts,media.cutImageStarts):undefined;
  const canSplitImage=!!splitClip&&frame>splitClip.start&&frame<splitClip.start+splitClip.duration&&!media.layers.find(layer=>layer.id===splitClip.layerId)?.locked;
  const canSplitCut=cuts.some(cut=>frame>cut.globalStart&&frame<cut.globalStart+cut.frames);
  const timelineWidth = Math.max(760, totalFrames * pixelsPerFrame);
  const tickStep = pixelsPerFrame >= 6 ? 6 : pixelsPerFrame >= 2 ? 24 : pixelsPerFrame >= 0.65 ? 72 : 240;
  const ticks = Array.from({ length: Math.floor(totalFrames / tickStep) + 1 }, (_, index) => index * tickStep);
  const activeCut = cuts.find(cut => frame >= cut.globalStart && frame < cut.globalStart + cut.frames) ?? cuts[0];
  const selectedCut = cuts.find(cut => cut.id === selectedCutId) ?? activeCut;
  const cameraGroupId = selectedImageGroupId ?? selectedClip?.cutGroupId ?? activeCut?.id ?? '';
  const cameraGroupCut = cuts.find(cut => cut.id === cameraGroupId);
  const cameraOrigin = media.cutImageStarts[cameraGroupId] ?? cameraGroupCut?.globalStart ?? 0;
  const localFrame = clamp(frame - cameraOrigin, 0, Math.max(0, (cameraGroupCut?.frames ?? 1) - 1));
  const cameraTrackKey = `${cameraGroupId}|${drawingLayer?.id ?? ''}`;
  const cameraTrack = (cameraScope === 'cut' ? media.cutCameras[cameraGroupId] : media.layerCameras[cameraTrackKey]) ?? { transform: { ...DEFAULT_TRANSFORM }, keyframes: [] };
  const selectedTransform = cameraScope === 'cut' ? getCutCameraTransform(media, cuts, cameraOrigin + localFrame, cameraGroupId) : getLayerCameraTransform(media, cuts, drawingLayer?.id ?? '', cameraOrigin + localFrame, cameraGroupId);
  const currentKey = cameraTrack.keyframes.find(key => key.frame === localFrame);
  const cameraLocked = !cameraGroupCut || (cameraScope === 'layer' && !!drawingLayer?.locked);
  const outerCamera = cameraScope === 'layer' ? getCutCameraMatrix(media, cuts, cameraOrigin + localFrame, cameraGroupId) : new DOMMatrix();
  const cameraWindowMatrix = cameraFrameMatrix(selectedTransform, outerCamera);
  const cameraWindowPoints = cameraFramePoints(cameraWindowMatrix);
  const gapStart = Math.max(activeCut?.globalStart ?? 0, ...media.clips.filter(clip => clip.layerId === drawingLayer?.id && clip.start + clip.duration <= frame).map(clip => clip.start + clip.duration));
  // A placement consumes the old placeholder even if the gap boundaries do not change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const emptyAsset = useMemo(() => ({ ...blankDrawing(), id: `blank-${drawingLayer?.id ?? 'layer'}-${activeCut?.id ?? 'cut'}-${gapStart}-${crypto.randomUUID()}` }), [drawingLayer?.id, activeCut?.id, gapStart, media.clips]);
  const pendingIsCurrent = pendingDrawing && pendingDrawing.target.layerId === drawingLayer?.id && pendingDrawing.target.frame === frame && !media.assets.some(asset => asset.id === pendingDrawing.asset.id);
  const inlineAsset = pendingIsCurrent ? pendingDrawing.asset : media.assets.find(asset => asset.id === frameLayerClip?.assetId) ?? emptyAsset;
  const videoCanvasAsset=useMemo(()=>({...blankDrawing(),id:'linked-camera-'+(selectedAsset?.id??'empty')}),[selectedAsset?.id]);
  const inlineTarget: DrawingTarget = pendingIsCurrent ? pendingDrawing.target : { clipId: frameLayerClip?.id, assetId: inlineAsset.id, layerId: drawingLayer?.id, frame };
  const drawingClip=frameLayerClip??{id:'drawing-placement',assetId:inlineAsset.id,layerId:drawingLayer?.id??'',start:frame,duration:1,transform:{...DEFAULT_TRANSFORM},keyframes:[]};
  const drawingMatrix=getComposedClipMatrix(media,cuts,drawingClip,frame,inlineAsset).translate(inlineAsset.frame?.x??0,inlineAsset.frame?.y??0);
  const drawingOpacity=getClipCameraOpacity(media,cuts,drawingClip,frame)*(drawingLayer?.visible===false?0:1);
  const activeBoard = activeMovieCue({ frame, cuts, subtitleSections });
  const boardKey = activeBoard?.cue.speaker ? activeBoard.key : undefined;
  const boardBounds=dialogueBoardBounds({media,frame,cuts,speakerColors,subtitleSections,showDialogueBoard,showSubtitles},canvasRef.current?.getContext('2d'));
  const onionCandidates = useMemo(() => getOnionCandidates(media, cuts, frame, drawingLayer?.id ?? '', frameLayerClip?.id, onion), [media, cuts, frame, drawingLayer?.id, frameLayerClip?.id, onion]);
  const referenceKey = playing || cameraActive ? 'playback' : JSON.stringify([inlineAsset.id, inlineAsset.width, inlineAsset.height, inlineAsset.frame, frame, drawingLayer?.id, frameLayerClip?.id, frameLayerClip?.transform, frameLayerClip?.keyframes, media.layers, media.clips, media.cutCameras, media.layerCameras, media.assets.filter(asset => asset.id !== inlineAsset.id || onionCandidates.some(candidate => candidate.clip.assetId === asset.id)).map(asset => [asset.id, asset.src]), onion, subtitleSections, media.dialogueBoardPosition, media.dialogueBoardPositions, speakerColors, showCutNumber, showTimecode, dialogueBold,showDialogueBoard,showSubtitles]);
  const visibleReferences = references?.key === referenceKey ? references : null;

  useEffect(()=>{
    const restore=(event:Event)=>{const snapshot=(event as CustomEvent<{windows?:Record<string,unknown>}>).detail;setPreviewWindowOpen(!!snapshot?.windows?.preview);};
    const saved = (event: Event) => {
      const { saved, fromLock } = (event as CustomEvent<{ saved: boolean; fromLock: boolean }>).detail;
      setMessage(saved ? (fromLock ? 'ワークスペースの配置を保存して固定しました。' : '起動時の配置に登録しました。') : 'ワークスペースの配置を保存できませんでした。');
    };
    window.addEventListener(WORKSPACE_RESTORE_EVENT,restore);window.addEventListener(WORKSPACE_SAVED_EVENT,saved);
    return()=>{window.removeEventListener(WORKSPACE_RESTORE_EVENT,restore);window.removeEventListener(WORKSPACE_SAVED_EVENT,saved);};
  },[]);

  function stopPlayback() {
    cancelAnimationFrame(animationRef.current);
    sourceRef.current?.stop(); sourceRef.current = null;
    clockRef.current = null; setPlaying(false);
    const session=playbackSessionRef.current;session.generation++;
    session.active=false;
  }

  useEffect(() => {
    aliveRef.current = true;
    const generation = generationRef,session=playbackSessionRef.current;
    return () => {
      aliveRef.current = false; generation.current++;
      session.active=false;session.generation++;
      cancelAnimationFrame(animationRef.current);
      sourceRef.current?.stop(); sourceRef.current = null;
      void contextRef.current?.close(); contextRef.current = null;
    };
  }, []);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('sso-frame-shortcuts') ?? 'null');
      if (typeof saved?.add === 'string' && typeof saved?.remove === 'string' && saved.add!==saved.remove)
        setFrameShortcuts({add:saved.add,remove:saved.remove});
    } catch { /* Use defaults when browser storage is unavailable. */ }
  }, []);

  useEffect(() => {
    const linked = () => setMessage('動画を再リンクしました。');
    window.addEventListener('sso:video-linked',linked);
    const command = () => { void togglePlayback(); };
    const stop = () => { generationRef.current++; stopPlayback(); setPreparing(false); };
    const historyChange = () => {
      boundaryDragRef.current=null;clipDragRef.current=null;dialogueDragRef.current=null;cutDragRef.current=null;
      keyDragRef.current=null;cameraGestureRef.current=null;boardDragRef.current=null;scrubRef.current=null;pendingSplitPlacementRef.current=null;
      setDialoguePreview(null);setCutMovePreview(null);setEditingDuration(null);setSnapFrame(null);
      setDrawingRevision(value => value + 1); setPendingDrawing(null); setSelectedId(null);
    };
    const navigation = (event: KeyboardEvent) => {
      const target = eventElement(event);
      const pageTarget = !target || target === document.body || target === document.documentElement;
      if (event.defaultPrevented || !editorRef.current || document.querySelector('.modal-backdrop,[aria-modal="true"]') || (!pageTarget && !editorRef.current.contains(target) && !isExternalWorkspaceEvent(event)) || target?.closest('.external-movie-preview,input:not([type="checkbox"]),textarea,select,[contenteditable="true"]')) return;
      const key = event.key.toLowerCase();
      if(target?.closest('.workspace-panel-header,.workspace-panel-resize,.movie-shortcut-settings,.movie-dialogue-trim'))return;
      if (!event.isComposing) {
        const shortcut = shortcutCode(event);
        if (shortcut === frameShortcuts.add || shortcut === frameShortcuts.remove) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) editFrame(shortcut === frameShortcuts.add ? 1 : -1);
          return;
        }
      }
      if (event.altKey || target?.closest('input')) return;
      if(target?.closest('.movie-dialogue-board-handle')&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Escape'].includes(event.key))return;
      if ((event.ctrlKey || event.metaKey) && key === 'b') { event.preventDefault(); event.stopPropagation(); stopPlayback(); splitAtPlayhead(); return; }
      if (event.ctrlKey || event.metaKey) return;
      if(target?.closest('[data-timeline-resize]'))return;
      if(event.key==='Enter' && target?.closest('.movie-frame-tools button')) return;
      if(event.key==='Enter'){event.preventDefault();event.stopPropagation();if(!event.repeat)void togglePlayback();return;}
      if(key==='k'&&cameraActive&&!playing){event.preventDefault();event.stopPropagation();insertKey();return;}
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); event.stopPropagation(); jumpCut(event.key === 'ArrowUp' ? -1 : 1); }
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); event.stopPropagation(); seek(frame + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? FPS : 1)); }
      else if ((key === 'a' || key === 's') && !target?.closest('.drawing-viewport')) { event.preventDefault(); event.stopPropagation(); navigateDrawing(key === 'a' ? -1 : 1); }
    };
    window.addEventListener('sso:movie-play', command);
    window.addEventListener('sso:movie-stop', stop);
    window.addEventListener('sso:history-change', historyChange);
    window.addEventListener('keydown', navigation, true);
    return () => { window.removeEventListener('sso:video-linked',linked); window.removeEventListener('sso:movie-play', command); window.removeEventListener('sso:movie-stop', stop); window.removeEventListener('sso:history-change', historyChange); window.removeEventListener('keydown', navigation, true); };
  });

  useEffect(() => {
    // A changed voice setting or cut timing invalidates in-flight synthesis too.
    generationRef.current++;
    cancelAnimationFrame(animationRef.current);
    sourceRef.current?.stop(); sourceRef.current = null; clockRef.current = null;
    const update = requestAnimationFrame(() => { stopPlayback(); setPreparing(false); });
    return () => cancelAnimationFrame(update);
  }, [signature]);

  useEffect(() => {
    if (gainRef.current) gainRef.current.gain.value = muted ? 0 : volume;
  }, [muted, volume]);

  useEffect(() => {
    const timeline=timelineRef.current;
    if(!timeline||timelineViewGestureRef.current||performance.now()<timelineManualFollowUntilRef.current)return;
    const width=Math.max(1,timeline.clientWidth-TIMELINE_LABEL_WIDTH),position=frame*timelineScaleRef.current;
    if(position<timeline.scrollLeft+20||position>timeline.scrollLeft+width-35)timeline.scrollLeft=Math.max(0,position-width*.3);
  },[frame]);

  useEffect(()=>{
    const timeline=timelineRef.current;
    if(!timeline || !matchMedia('(pointer:coarse), (max-width:1200px)').matches)return;
    const raf=requestAnimationFrame(()=>{
      const row=timeline.querySelector<HTMLElement>('.movie-selected-layer');
      if (!row) return;
      const rect = row.getBoundingClientRect(), frame = timeline.getBoundingClientRect();
      const lower = frame.bottom-timelineLayout.stickyHeight;
      if (rect.bottom>lower) timeline.scrollTop+=rect.bottom-lower;
      else if(rect.top<frame.top+timelineLayout.ruler) timeline.scrollTop+=rect.top-frame.top-timelineLayout.ruler;
    });
    return ()=>cancelAnimationFrame(raf);
  },[selectedLayer,media.layers.length,timelineLayout.ruler,timelineLayout.stickyHeight,actualTimelineHeight]);
  useLayoutEffect(()=>{const pending=timelinePendingZoomRef.current;if(pending&&timelineRef.current){timelineRef.current.scrollLeft=pending.scrollLeft;timelinePendingZoomRef.current=null;}},[pixelsPerFrame]);
  useEffect(()=>{
    const editor=editorRef.current;if(!editor)return;let animation=0;
    const fixedElements=editor.querySelectorAll<HTMLElement>('.movie-toolbar,.movie-camera-toolbar,.movie-onion-controls,.movie-timeline-toolbar,.movie-timeline-resize,[data-workspace-panel="timeline"] > .workspace-panel-header');
    const measure=()=>{cancelAnimationFrame(animation);animation=requestAnimationFrame(()=>{const fixed=Array.from(fixedElements).filter(child=>child.closest('[data-workspace-panel="timeline"]')?.getAttribute('data-detached')!=='true').reduce((sum,child)=>sum+child.offsetHeight,0);const next=timelineHeightLimits(editor.clientHeight,fixed,timelineVerticalScale);setTimelineLimits(old=>old.min===next.min&&old.max===next.max?old:next);});};
    const observer=new ResizeObserver(measure);observer.observe(editor);fixedElements.forEach(child=>observer.observe(child));measure();return()=>{observer.disconnect();cancelAnimationFrame(animation);};
  },[workspace.positions.timeline,timelineVerticalScale]);
  useEffect(()=>{const animation=requestAnimationFrame(()=>{let preference=timelineViewPreference(matchMedia('(pointer: coarse), (max-width: 1200px)').matches?{height:208,verticalScale:.75}:null);try{const saved=localStorage.getItem('sso-timeline-view-v35');if(saved)preference=timelineViewPreference(JSON.parse(saved));}catch{}timelinePreferencesReadyRef.current=true;setTimelineHeight(preference.height);setTimelineVerticalScale(preference.verticalScale);zoomTimelineTo(preference.scale);});return()=>cancelAnimationFrame(animation);
    // Preferences load once; pointer gestures read the current viewport directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  useEffect(()=>{if(timelinePreferencesReadyRef.current)try{localStorage.setItem('sso-timeline-view-v35',JSON.stringify({height:timelineHeight,scale:pixelsPerFrame,verticalScale:timelineVerticalScale}));}catch{}},[timelineHeight,pixelsPerFrame,timelineVerticalScale]);
  useEffect(()=>{const animation=requestAnimationFrame(()=>{try{const stored=localStorage.getItem('sso-cut-duration-display');if(stored==='secondsFrames'||stored==='frames'||stored==='seconds')setCutDurationMode(stored);}catch{}durationPreferenceReadyRef.current=true;});return()=>cancelAnimationFrame(animation);},[]);
  useEffect(()=>{if(durationPreferenceReadyRef.current)try{localStorage.setItem('sso-cut-duration-display',cutDurationMode);}catch{}},[cutDurationMode]);
  useEffect(()=>{durationInputRef.current?.focus();durationInputRef.current?.select();},[editingDuration?.cutId]);
  useEffect(()=>{
    const space=(event:KeyboardEvent)=>{if(event.code==='Space'){timelineSpaceRef.current=event.type==='keydown';setTimelineSpaceHeld(timelineSpaceRef.current);}setTimelineZoomHeld(event.ctrlKey||event.metaKey);if(event.code==='Space'&&event.type==='keydown'&&eventElement(event)&&timelineRef.current?.contains(event.target as Node)&&!eventElement(event)?.closest('input,textarea,select,[contenteditable="true"]')){event.preventDefault();event.stopPropagation();}};
    const blur=()=>{timelineSpaceRef.current=false;setTimelineSpaceHeld(false);setTimelineZoomHeld(false);};window.addEventListener('keydown',space,true);window.addEventListener('keyup',space,true);window.addEventListener('blur',blur);return()=>{window.removeEventListener('keydown',space,true);window.removeEventListener('keyup',space,true);window.removeEventListener('blur',blur);};
  },[]);

  useLayoutEffect(() => {
    let cancelled = false;
    const auxiliary = (ready:boolean) => {
      const targets=drawingCompositionRef.current;
      if(playing&&!cameraActive&&targets){
        const layerIndex=media.layers.findIndex(layer=>layer.id===drawingLayer?.id);
        const paint=(canvas:HTMLCanvasElement,layers:DesktopMediaState['layers']|null)=>{
          if(canvas.width!==1920||canvas.height!==1080){canvas.width=1920;canvas.height=1080;}
          const context=canvas.getContext('2d');if(!context)return;
          context.resetTransform();context.clearRect(0,0,canvas.width,canvas.height);
          if(layers)drawMediaLayers(context,{...media,layers},frame,1920,1080,cuts);
          else drawMovieOverlays(context,{media,frame,cuts,speakerColors,subtitleSections,showCutNumber,showTimecode,dialogueBold,showDialogueBoard,showSubtitles});
          canvas.dataset.drawingFrame=String(frame);if(ready)canvas.dataset.renderedFrame=String(frame);
        };
        paint(targets.reference,media.layers.filter((_,index)=>index<layerIndex));
        paint(targets.foreground,media.layers.filter((_,index)=>index>layerIndex));
        paint(targets.overlay,null);
        const onion=targets.onion.getContext('2d');onion?.clearRect(0,0,targets.onion.width,targets.onion.height);
      }
      const hud=cameraHudRef.current?.getContext('2d');if(hud&&cameraActive){hud.resetTransform();hud.clearRect(0,0,hud.canvas.width,hud.canvas.height);hud.save();hud.beginPath();hud.rect(0,0,1920,1080);hud.clip();drawMovieOverlays(hud,{media,frame,cuts,speakerColors,subtitleSections,showCutNumber,showTimecode,dialogueBold,showDialogueBoard,showSubtitles});hud.restore();}
      const source = cameraSourceRef.current?.getContext('2d');
      if (source&&cameraActive) {
        const background = cameraScope === 'cut' ? { ...media, cutCameras: { ...media.cutCameras, [cameraGroupId]: { transform: { ...DEFAULT_TRANSFORM }, keyframes: [] } } } : { ...media, layerCameras: { ...media.layerCameras, [cameraTrackKey]: { transform: { ...DEFAULT_TRANSFORM }, keyframes: [] } } };
        source.resetTransform();source.clearRect(0,0,source.canvas.width,source.canvas.height);source.fillStyle='#fff';source.fillRect(0,0,source.canvas.width,source.canvas.height);
        source.setTransform(.5,0,0,.5,960,540);drawMediaLayers(source,background,frame,1920,1080,cuts);
      }

    };
    const draw = () => {
      const ctx = canvasRef.current?.getContext('2d');
      if (ctx && !cancelled && previewWindowOpen) {drawMoviePreview(ctx, { media, frame, cuts, speakerColors, subtitleSections, showCutNumber, showTimecode, dialogueBold,showDialogueBoard,showSubtitles });notifyMoviePreview(ctx.canvas,frame,false);}
      if (!cancelled) auxiliary(false);
    };
    draw();
    const render = async () => {
      const previewMedia = media;
      await prepareMediaImages(previewMedia);
      await prepareMovieFrame(previewMedia,frame,{interactive:true});
      const ctx = canvasRef.current?.getContext('2d');
      if (ctx && !cancelled && previewWindowOpen) {drawMoviePreview(ctx, { media: previewMedia, frame, cuts, speakerColors, subtitleSections, showCutNumber, showTimecode, dialogueBold,showDialogueBoard,showSubtitles });notifyMoviePreview(ctx.canvas,frame,true);}
      if (!cancelled) auxiliary(true);
    };
    void render().catch(error => { if (!cancelled) setMessage(error instanceof Error ? error.message : '画像を表示できませんでした。'); });
    return () => { cancelled = true; };
  }, [media, frame, cuts, speakerColors, subtitleSections, showCutNumber, showTimecode, dialogueBold, inlineAsset, onionCandidates, onion.opacity, cameraScope, cameraGroupId, cameraTrackKey, cameraActive,playing,showDialogueBoard,showSubtitles,previewWindowOpen,drawingLayer?.id]);

  useEffect(() => {
    if (playing || cameraActive || !drawingLayer) return;
    let cancelled = false;
    void buildDrawingReferences(media, frame, drawingLayer.id, inlineAsset, frameLayerClip, onionCandidates, onion.opacity, { media, frame, cuts, speakerColors, subtitleSections, showCutNumber, showTimecode, dialogueBold,showDialogueBoard,showSubtitles },true).then(result => { if (!cancelled) setReferences({ ...result, key: referenceKey }); }).catch(error => { if (!cancelled) setMessage(error instanceof Error ? error.message : '参照画像を表示できませんでした。'); });
    return () => { cancelled = true; };
    // The key includes the entire reference composition but excludes fresh strokes on this asset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceKey]);

  function audioContext() {
    if (!contextRef.current || contextRef.current.state === 'closed') {
      if (typeof AudioContext === 'undefined') throw new Error('この環境では音声プレビューを利用できません。音声プレビューをオフにしてください。');
      const context = new AudioContext();
      contextRef.current = context;
      gainRef.current = context.createGain();
      gainRef.current.gain.value = muted ? 0 : volume;
      gainRef.current.connect(context.destination);
    }
    return contextRef.current;
  }

  async function prepareAudio(force = false): Promise<PreparedAudio | null> {
    if (!force && prepared?.signature === signature) return prepared;
    const generation = ++generationRef.current;
    setPreparing(true); setMessage('音声とセリフのタイミングを準備中…');
    try {
      const context = audioEnabled ? audioContext() : null;
      await context?.resume();
      const rendered = await onRenderAudio();
      if (!aliveRef.current || generation !== generationRef.current) return null;
      const buffer = context?.createBuffer(1, Math.max(1, Math.round(totalFrames / FPS * rendered.sampleRate)), rendered.sampleRate) ?? null;
      const destination = buffer?.getChannelData(0);
      if (destination) cuts.forEach((cut, index) => {
        const pcm = rendered.pcmSections[index];
        const offset = Math.round(cut.globalStart / FPS * rendered.sampleRate);
        const maximum = Math.min(destination.length - offset, Math.round(cut.frames / FPS * rendered.sampleRate));
        if (pcm && maximum > 0) destination.set(pcm.subarray(0, maximum), offset);
      });
      const result = { ...rendered, buffer, signature };
      setPrepared(result); setMessage('音声・セリフのタイミングを準備しました。');
      return result;
    } catch (error) {
      if (aliveRef.current) setMessage(error instanceof Error ? error.message : '音声の準備に失敗しました。VOICEVOXの起動と音声設定を確認してください。');
      return null;
    } finally { if (aliveRef.current && generation === generationRef.current) setPreparing(false); }
  }

  function startPreparedAudio(data: PreparedAudio, startFrame: number) {
    const context = data.buffer ? audioContext() : null;
    sourceRef.current?.stop();
    sourceRef.current = null;
    if (context && data.buffer) {
      const source = context.createBufferSource(); source.buffer = data.buffer;
      source.connect(gainRef.current!); source.start(0, startFrame / FPS);
      sourceRef.current = source;
    }
    const now = () => context?.currentTime ?? performance.now()/1000;
    clockRef.current = { frame: startFrame, contextTime: now() };
    playbackSessionRef.current.active=true;
    setPlaying(true);
    let previous = -1;
    const tick = () => {
      const clock = clockRef.current;
      if (!clock || !aliveRef.current) return;
      const next = Math.floor(clock.frame + (now() - clock.contextTime) * FPS);
      if (next >= totalFrames) {
        stopPlayback();
        onChange(current => ({ ...current, previewFrame: totalFrames - 1 }));
        return;
      }
      if (next !== previous) { previous = next; onChange(current => ({ ...current, previewFrame: next })); }
      animationRef.current = requestAnimationFrame(tick);
    };
    cancelAnimationFrame(animationRef.current);
    animationRef.current = requestAnimationFrame(tick);
  }

  async function togglePlayback() {
    if (playing) { stopPlayback(); return; }
    if (preparing) return;
    const session=playbackSessionRef.current,generation=++session.generation;session.active=true;
    setBoardPositioning(false);
    try{
      if(audioEnabled) await audioContext().resume();
      await prepareMediaImages(media);
      if(!aliveRef.current||generation!==session.generation)return;
      const data = await prepareAudio();
      if(!aliveRef.current||generation!==session.generation)return;
      if(!data){stopPlayback();return;}
      if(!aliveRef.current||generation!==session.generation)return;
      startPreparedAudio(data, frame >= totalFrames - 1 ? 0 : frame);
    }catch(error){
      if(aliveRef.current&&generation===session.generation){setMessage(error instanceof Error?error.message:'再生を開始できませんでした。');stopPlayback();}
    }
  }

  function seek(value: number) {
    timelineManualFollowUntilRef.current=0;
    const next = clamp(Math.round(value), 0, totalFrames - 1);
    if (playing) {
      stopPlayback();
      if (prepared?.signature === signature) startPreparedAudio(prepared, next);
    }
    onChange(current => ({ ...current, previewFrame: next }));
  }

  useEffect(()=>{const pending=pendingSplitPlacementRef.current;if(!pending)return;const clip=media.clips.find(item=>item.layerId===pending.layerId&&item.start===pending.frame&&!pending.beforeIds.has(item.id));if(!clip)return;pendingSplitPlacementRef.current=null;const animation=requestAnimationFrame(()=>{setSelectedId(clip.id);setSplitTarget({kind:'image',clipId:clip.id});});return()=>cancelAnimationFrame(animation);},[media.clips]);
  function prepareImageSelection(layerId:string,at:number){pendingSplitPlacementRef.current={layerId,frame:at,beforeIds:new Set(media.clips.map(clip=>clip.id))};setSplitTarget({kind:'image',clipId:null});}
  function splitAtPlayhead(){
    stopPlayback();
    if(splitTarget.kind==='image'){
      if(!splitClip){setMessage('分割する画像クリップを選択してください。');return;}
      if(media.layers.find(layer=>layer.id===splitClip.layerId)?.locked){setMessage('画像レイヤーのロックを解除してから分割してください。');return;}
      if(!canSplitImage){setMessage('選択した画像の内側へ再生位置を移動してから分割してください。');return;}
      prepareImageSelection(splitClip.layerId,frame);onTimelineEdit({type:'split-image',clipId:splitClip.id,frame});setMessage('選択画像だけを分割しました。カット割りと他のレイヤーはそのままです。');
    }else if(canSplitCut){onTimelineEdit({type:'split-cut',frame});setMessage('カットを分割しました。追加されたカットは画像なしになります。');}
  }
  function zoomTimelineTo(value:number){const timeline=timelineRef.current;if(!timeline)return;const offset=Math.max(0,(timeline.clientWidth-TIMELINE_LABEL_WIDTH)/2),next=timelineZoom(timelineScaleRef.current,timeline.scrollLeft,offset,value);applyTimelineZoom(next);}
  function applyTimelineZoom(next:{scale:number;scrollLeft:number}){timelineManualFollowUntilRef.current=performance.now()+1000;timelinePendingZoomRef.current=next;if(next.scale===timelineScaleRef.current){if(timelineRef.current)timelineRef.current.scrollLeft=next.scrollLeft;timelinePendingZoomRef.current=null;}else{timelineScaleRef.current=next.scale;setPixelsPerFrame(next.scale);}}
  function startTimelineView(event:ReactPointerEvent<HTMLDivElement>){
    if(event.button!==0||(!timelineSpaceRef.current && !panTimeline)||(event.target as Element).closest('input,textarea,select,[contenteditable="true"]'))return;
    event.preventDefault();event.stopPropagation();const timeline=event.currentTarget,rect=timeline.getBoundingClientRect();timeline.focus({preventScroll:true});
    const kind=event.ctrlKey||event.metaKey?'zoom':'pan';timelineViewGestureRef.current={pointerId:event.pointerId,x:event.clientX,y:event.clientY,scrollLeft:timeline.scrollLeft,scrollTop:timeline.scrollTop,scale:timelineScaleRef.current,anchor:Math.max(0,event.clientX-rect.left-TIMELINE_LABEL_WIDTH),kind};timelineManualFollowUntilRef.current=performance.now()+1000;timelineSuppressClickRef.current=true;setTimelineGestureKind(kind);timeline.setPointerCapture(event.pointerId);
  }
  function moveTimelineView(event:ReactPointerEvent<HTMLDivElement>){const gesture=timelineViewGestureRef.current;if(!gesture||gesture.pointerId!==event.pointerId)return;event.preventDefault();event.stopPropagation();if(gesture.kind==='zoom')applyTimelineZoom(timelineDragZoom(gesture.scale,gesture.scrollLeft,gesture.anchor,event.clientX-gesture.x));else{event.currentTarget.scrollLeft=gesture.scrollLeft-(event.clientX-gesture.x);event.currentTarget.scrollTop=gesture.scrollTop-(event.clientY-gesture.y);}timelineManualFollowUntilRef.current=performance.now()+1000;}
  function endTimelineView(event:ReactPointerEvent<HTMLDivElement>){if(timelineViewGestureRef.current?.pointerId!==event.pointerId)return;event.preventDefault();event.stopPropagation();timelineViewGestureRef.current=null;setTimelineGestureKind(null);timelineManualFollowUntilRef.current=performance.now()+1000;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);window.setTimeout(()=>{timelineSuppressClickRef.current=false;},0);}
  function startTimelineResize(event:ReactPointerEvent<HTMLDivElement>){if(event.button!==0)return;event.preventDefault();event.stopPropagation();event.currentTarget.focus({preventScroll:true});timelineResizeRef.current={pointerId:event.pointerId,y:event.clientY,height:actualTimelineHeight};setTimelineResizing(true);event.currentTarget.setPointerCapture(event.pointerId);}
  function changeTimelineVerticalScale(value:number){
    const next=clampTimelineVerticalScale(value);
    setTimelineHeight(current=>Math.max(timelineMinimumHeight(next),Math.round(current*next/timelineVerticalScale)));
    setTimelineVerticalScale(next);
  }
  function moveTimelineResize(event:ReactPointerEvent<HTMLDivElement>){const gesture=timelineResizeRef.current;if(!gesture||gesture.pointerId!==event.pointerId)return;event.preventDefault();event.stopPropagation();setTimelineHeight(clampTimelineHeight(gesture.height+gesture.y-event.clientY,timelineLimits));}
  function endTimelineResize(event:ReactPointerEvent<HTMLDivElement>){if(timelineResizeRef.current?.pointerId!==event.pointerId)return;timelineResizeRef.current=null;setTimelineResizing(false);if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}

  function selectClip(clip: ImageClip) {
    setSplitTarget({kind:'image',clipId:clip.id});
    setSelectedId(clip.id); setSelectedLayer(clip.layerId);
    setSelectedImageGroupId(null);
    setCameraScope('layer');
    setSelectedCutId(null); setSelectedDialogueKey(null);
    if (frame < clip.start || frame >= clip.start + clip.duration) seek(clip.start);
  }

  function newDrawing() {
    const layer = drawingLayer;
    if (!layer || layer.locked) return;
    stopPlayback();
    setEditMode('drawing');
    setBoardPositioning(false);
    const asset: MediaAsset = { ...blankDrawing(), name: `描画 ${frameTimecode(frame).replaceAll(':', '-')}.svg` };
    const target: DrawingTarget = { layerId: layer.id, frame, assetId: asset.id };
    prepareImageSelection(layer.id,frame);
    setPendingDrawing({ asset, target }); setSelectedId(null); setSelectedLayer(layer.id);
    onDrawingChange(target, asset);
    setMessage('描画スペースへ直接描けます。変更はその都度保存します。タイムラインで前後の画像へ移動できます。');
  }

  function editDrawing(clip: ImageClip) {
    if (media.layers.find(layer => layer.id === clip.layerId)?.locked) return;
    stopPlayback();setBoardPositioning(false); selectClip(clip); setPendingDrawing(null);setEditMode(media.assets.find(a=>a.id===clip.assetId)?.kind==='video'?'camera':'drawing');
    setMessage('選択画像を直接編集中です。変更は自動保存します。');
  }

  function navigateDrawing(direction: -1 | 1) {
    if (!activeCut) return;
    const first = activeCut.globalStart, last = first + activeCut.frames - 1;
    const candidates = new Set<number>([first, last]);
    for (const clip of media.clips) {
      candidates.add(clip.start); candidates.add(clip.start + clip.duration);
      clip.keyframes.forEach(key => { if (key.frame >= 0 && key.frame < clip.duration) candidates.add(clip.start + key.frame); });
    }
    for (const cut of cuts) {
      const origin = media.cutImageStarts[cut.id] ?? cut.globalStart;
      const tracks = [media.cutCameras[cut.id], ...media.layers.map(layer => media.layerCameras[`${cut.id}|${layer.id}`])];
      tracks.forEach(track => track?.keyframes.forEach(key => candidates.add(origin + key.frame)));
    }
    const positions = [...candidates].filter(value => value >= first && value <= last).sort((a, b) => a - b);
    const next = direction < 0 ? positions.filter(value => value < frame).at(-1) : positions.find(value => value > frame);
    if (next == null) return;
    stopPlayback(); setSelectedId(null);
    onChange(current => ({ ...current, previewFrame: next }));
  }

  function changeClip(update: (clip: ImageClip) => ImageClip) {
    if (!selectedClip || selectedLayerInfo?.locked) return;
    onChange(current => ({ ...current, clips: current.clips.map(clip => clip.id === selectedClip.id ? { ...update(clip), auto: false } : clip) }));
  }

  function updateCameraTrack(update: (track: typeof cameraTrack) => typeof cameraTrack) {
    if (cameraLocked) return;
    onChange(current => cameraScope === 'cut' ? { ...current, cutCameras: { ...current.cutCameras, [cameraGroupId]: update(current.cutCameras[cameraGroupId] ?? { transform: { ...DEFAULT_TRANSFORM }, keyframes: [] }) } } : { ...current, layerCameras: { ...current.layerCameras, [cameraTrackKey]: update(current.layerCameras[cameraTrackKey] ?? { transform: { ...DEFAULT_TRANSFORM }, keyframes: [] }) } });
  }

  function transformCamera(patch: Partial<CameraTransform>) {
    const transform = { ...selectedTransform, ...patch };
    updateCameraTrack(track => {
      const existing = track.keyframes.find(key => key.frame === localFrame);
      return { ...track, keyframes: [...track.keyframes.filter(key => key.frame !== localFrame), { id: existing?.id ?? crypto.randomUUID(), frame: localFrame, transform }].sort((a, b) => a.frame - b.frame) };
    });
  }

  function insertKey() {
    transformCamera({});
  }

  function mutateKey(selection:KeySelection,update:(keys:typeof cameraTrack.keyframes)=>typeof cameraTrack.keyframes){
    onChange(current=>{const map=selection.scope==='cut'?'cutCameras':'layerCameras',id=selection.scope==='cut'?selection.cutId:selection.cutId+'|'+selection.layerId,track=current[map][id];if(!track)return current;return{...current,[map]:{...current[map],[id]:{...track,keyframes:update(track.keyframes)}}};});
  }
  function chooseKey(selection:KeySelection,at:number){stopPlayback();setBoardPositioning(false);setSelectedKey(selection);setSelectedImageGroupId(selection.cutId);setSelectedCutId(selection.cutId);setSelectedLayer(selection.layerId||drawingLayer?.id||'');setSelectedId(null);setCameraScope(selection.scope);setEditMode('camera');const cut=cuts.find(c=>c.id===selection.cutId);seek((media.cutImageStarts[selection.cutId]??cut?.globalStart??0)+at);}
  function startKeyDrag(event:ReactPointerEvent<HTMLElement>,selection:KeySelection,at:number){if(event.button!==0)return;event.preventDefault();event.stopPropagation();chooseKey(selection,at);event.currentTarget.focus({preventScroll:true});keyDragRef.current={selection,pointerId:event.pointerId,x:event.clientX,frame:at,targetFrame:at};event.currentTarget.setPointerCapture(event.pointerId);}
  function moveKeyDrag(event:ReactPointerEvent<HTMLElement>){const drag=keyDragRef.current;if(!drag||drag.pointerId!==event.pointerId)return;const cut=cuts.find(c=>c.id===drag.selection.cutId);if(!cut)return;const origin=media.cutImageStarts[cut.id]??cut.globalStart;const value=clamp(drag.frame+Math.round((event.clientX-drag.x)/pixelsPerFrame),0,Math.max(0,cut.frames-1));const snapped=event.altKey?value:snapTimelineEdge(value,[0,cut.frames-1,...media.clips.filter(c=>drag.selection.scope==='cut'||c.layerId===drag.selection.layerId).flatMap(c=>[c.start-origin,c.start+c.duration-origin])],8/pixelsPerFrame).value;drag.targetFrame=clamp(snapped,0,Math.max(0,cut.frames-1));mutateKey(drag.selection,keys=>{const key=keys.find(k=>k.id===drag.selection.id);return key?[...keys.filter(k=>k.id!==key.id&&k.frame!==drag.targetFrame),{...key,frame:drag.targetFrame}].sort((a,b)=>a.frame-b.frame):keys;});seek(origin+drag.targetFrame);}
  function endKeyDrag(event:ReactPointerEvent<HTMLElement>){if(keyDragRef.current?.pointerId===event.pointerId)keyDragRef.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}
  function keyMarkers(scope:'cut'|'layer',layerId=''){
    return cuts.flatMap(cut=>{const track=scope==='cut'?media.cutCameras[cut.id]:media.layerCameras[cut.id+'|'+layerId],origin=media.cutImageStarts[cut.id]??cut.globalStart,layer=media.layers.find(l=>l.id===layerId),locked=scope==='layer'&&layer?.locked;return(track?.keyframes??[]).map(key=>{const selection:KeySelection={id:key.id,cutId:cut.id,scope,layerId};return<button type="button" key={cut.id+'-'+key.id} data-camera-key-id={key.id} data-camera-key-scope={scope} aria-label={`カット${cut.name} ${scope==='cut'?'全体カメラ':(layer?.name??'画像')+' カメラ'} ${key.frame}F キーフレーム`} aria-pressed={selectedKey?.id===key.id&&selectedKey?.cutId===cut.id&&selectedKey?.scope===scope} disabled={locked} className="movie-camera-key" style={{left:(origin+key.frame)*pixelsPerFrame}} title={`${key.frame} F · ドラッグで移動 / Deleteで削除`} onPointerDown={event=>{if(!locked)startKeyDrag(event,selection,key.frame);}} onPointerMove={moveKeyDrag} onPointerUp={endKeyDrag} onPointerCancel={endKeyDrag} onKeyDown={event=>{if(event.key==='Delete'||event.key==='Backspace'){event.preventDefault();event.stopPropagation();if(!locked)mutateKey(selection,keys=>keys.filter(k=>k.id!==key.id));setSelectedKey(null);}}}>◆</button>;});});
  }

  function cameraPoint(event: ReactPointerEvent<SVGElement>): CameraPoint {
    const matrix = cameraSvgRef.current?.getScreenCTM();
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix ? matrix.inverse() : new DOMMatrix());
    return { x: point.x, y: point.y };
  }

  function startCameraGesture(event: ReactPointerEvent<SVGElement>, kind: CameraGesture['kind'], corner?: number) {
    if (event.button !== 0 || cameraLocked) return;
    event.preventDefault(); event.stopPropagation(); stopPlayback(); editorRef.current?.querySelector<HTMLElement>('.drawing-viewport')?.focus({ preventScroll: true });
    const point = cameraPoint(event), center = new DOMPoint(960, 540).matrixTransform(cameraWindowMatrix);
    cameraGestureRef.current = { pointerId: event.pointerId, kind, corner, point, center, transform: { ...selectedTransform }, matrix: cameraWindowMatrix, outer: outerCamera, angle: Math.atan2(point.y - center.y, point.x - center.x) };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveCameraGesture(event: ReactPointerEvent<SVGElement>) {
    const gesture = cameraGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const point = cameraPoint(event);
    let matrix: DOMMatrix;
    if (gesture.kind === 'move') matrix = new DOMMatrix().translate(point.x - gesture.point.x, point.y - gesture.point.y).multiply(gesture.matrix);
    else if (gesture.kind === 'rotate') {
      let angle = (Math.atan2(point.y - gesture.center.y, point.x - gesture.center.x) - gesture.angle) * 180 / Math.PI;
      if (event.shiftKey) angle = Math.round(angle / 15) * 15;
      matrix = new DOMMatrix().translate(gesture.center.x, gesture.center.y).rotate(angle).translate(-gesture.center.x, -gesture.center.y).multiply(gesture.matrix);
    } else {
      const local = new DOMPoint(point.x, point.y).matrixTransform(gesture.matrix.inverse());
      const left = gesture.corner === 0 || gesture.corner === 3, top = gesture.corner === 0 || gesture.corner === 1;
      let x = (local.x - 960) / (left ? -960 : 960), y = (local.y - 540) / (top ? -540 : 540);
      if (!event.shiftKey) x = y = Math.abs(x) >= Math.abs(y) ? x : y;
      const limited = (value: number) => Math.sign(value || 1) * clamp(Math.abs(value), 0.05, 20);
      matrix = gesture.matrix.multiply(new DOMMatrix().translate(960, 540).scale(limited(x), limited(y)).translate(-960, -540));
    }
    transformCamera(cameraFromFrame(matrix, gesture.transform, gesture.outer));
  }

  function endCameraGesture(event: ReactPointerEvent<SVGElement>) {
    if (cameraGestureRef.current?.pointerId === event.pointerId) { cameraGestureRef.current = null; }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  async function importAssets(assets: MediaAsset[], layerId = selectedLayer, atFrame = frame, sourceClip?: ImageClip) {
    const layer = media.layers.find(item => item.id === layerId) ?? media.layers[0];
    if (!layer) { setMessage('画像レイヤーを追加してください。'); return; }
    if (layer.locked) { setMessage('選択レイヤーのロックを解除してください。'); return; }
    if (!assets.length) return;
    const start = clamp(Math.round(atFrame), 0, totalFrames);
    stopPlayback();
    prepareImageSelection(layer.id,Math.min(start,totalFrames-1));
    try{onTimelineEdit({ type: 'insert-images', assets, layerId: layer.id, frame: start, sourceClip });}catch(error){pendingSplitPlacementRef.current=null;throw error;}
    setSelectedId(null); setSelectedLayer(layer.id);
    setMessage(`${assets.length}枚を「${layer.name}」の${start} Fから選択位置へ配置しました。`);
  }

  async function importFiles(files: File[], layerId = selectedLayer, atFrame = frame) {
    const accepted=files.filter(file=>file.type.startsWith('image/')||file.type.startsWith('video/')||/\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(file.name));
    if(!accepted.length){setMessage('画像または動画ファイルを選択してください。');return;}
    try{await importAssets(await Promise.all(accepted.map(file=>file.type.startsWith('video/')||/\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(file.name)?videoFileToAsset(file):imageFileToAsset(file))),layerId,atFrame);}catch(error){setMessage(error instanceof Error?error.message:'素材を読み込めませんでした。');}
  }

  async function pasteImage() {
    try { const asset = await readClipboardAsset(); if (asset) await importAssets([asset]); else if (copiedClipRef.current) await importAssets(copiedClipRef.current.assets, selectedLayer, frame, copiedClipRef.current.sourceClip); else setMessage('クリップボードに画像がありません。画像かクリップをコピーしてから貼り付けてください。'); }
    catch (error) {
      const copy=copiedClipRef.current;
      if(copy && error instanceof DOMException && error.name==='NotAllowedError') await importAssets(copy.assets,selectedLayer,frame,copy.sourceClip);
      else setMessage(error instanceof Error ? error.message : '画像を貼り付けられませんでした。');
    }
  }

  function copySelectedClip(): CopiedClip | null {
    if (!selectedClip || !selectedAsset) return null;
    const copy: CopiedClip = { kind: 'sso-image-clip', sourceClip: structuredClone(selectedClip), assets: [structuredClone(selectedAsset)] };
    copiedClipRef.current = copy;
    setHasClipCopy(true);
    setMessage(`「${selectedAsset.name}」をコピーしました。再生位置を移動し、「クリップを挿入」またはCtrl＋Vで配置できます。`);
    return copy;
  }

  function startBoundaryDrag(event: ReactPointerEvent<HTMLElement>, leftIndex: number) {
    setSplitTarget({kind:'cut'});
    const cut = cuts[leftIndex];
    if (!cut || event.button !== 0) return;
    event.preventDefault(); event.stopPropagation(); stopPlayback();
    setSelectedCutId(cut.id); setSelectedId(null);
    const next = cuts[leftIndex + 1];
    boundaryDragRef.current = { gestureId: crypto.randomUUID(), pointerId: event.pointerId, x: event.clientX, cutId: cut.id, frame: cut.globalStart + cut.frames, min: cut.globalStart + 1, max: next ? next.globalStart + next.frames - 1 : Number.MAX_SAFE_INTEGER };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveBoundaryDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = boundaryDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const next = clamp(drag.frame + Math.round((event.clientX - drag.x) / pixelsPerFrame), drag.min, drag.max);
    onTimelineEdit({ type: 'move-boundary', cutId: drag.cutId, frame: next, gestureId: drag.gestureId });
  }

  function endBoundaryDrag(event: ReactPointerEvent<HTMLElement>) {
    if (boundaryDragRef.current?.pointerId === event.pointerId) boundaryDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function editFrame(delta: 1 | -1) {
    const error = frameEditError(media, cuts, frame, delta);
    if (error) { setMessage(error); return; }
    onTimelineEdit({ type: 'edit-frame', frame, delta, includeDialogue });
    setMessage(delta > 0 ? '再生位置に1フレーム追加しました。' : '再生位置の1フレームを削除しました。');
  }

  function saveFrameShortcuts(next: FrameShortcuts) {
    setFrameShortcuts(next);
    try { localStorage.setItem('sso-frame-shortcuts', JSON.stringify(next)); }
    catch { setMessage('ショートカット設定を保存できませんでした。'); }
  }

  function startDialogueDrag(event: ReactPointerEvent<HTMLElement>, key: string, resize = false) {
    if (event.button !== 0) return;
    const range = dialogueRanges.get(key);
    if (!range || (resize && !includeDialogue)) return;
    event.preventDefault(); event.stopPropagation(); stopPlayback();
    setSelectedDialogueKey(key); setSelectedId(null); setSelectedCutId(null);
    editorRef.current?.focus({ preventScroll: true });
    const duration = range.end - range.start;
    dialogueDragRef.current = { pointerId: event.pointerId, x: event.clientX, key, frame: range.start, duration, targetFrame: range.start, resize, targetDuration: duration };
    setDialoguePreview({ key, offset: 0 });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDialogueDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = dialogueDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const offset = Math.round((event.clientX - drag.x) / pixelsPerFrame);
    if (drag.resize) {
      drag.targetDuration = clamp(drag.duration + offset, 1, totalFrames - drag.frame);
      setDialoguePreview({ key: drag.key, offset: 0, end: drag.frame + drag.targetDuration });
      return;
    }
    const next = clamp(drag.frame + offset, 0, Math.max(0, totalFrames - drag.duration));
    drag.targetFrame = next;
    setDialoguePreview({ key: drag.key, offset: next - drag.frame });
  }

  function endDialogueDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = dialogueDragRef.current;
    if (drag?.pointerId === event.pointerId) {
      event.stopPropagation();
      dialogueDragRef.current = null; setDialoguePreview(null);
      if (event.type !== 'pointercancel' && event.type !== 'lostpointercapture') {
        if (drag.resize && drag.targetDuration !== drag.duration)
          onTimelineEdit({ type: 'set-dialogue-duration', key: drag.key, duration: drag.targetDuration });
        else if (!drag.resize && drag.targetFrame !== drag.frame)
          onTimelineEdit({ type: 'move-dialogue', key: drag.key, frame: drag.targetFrame });
      }
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function jumpCut(direction: -1 | 1) {
    const starts = cuts.filter(cut => cut.frames > 0).map(cut => cut.globalStart);
    const target = direction < 0 ? [...starts].reverse().find(start => start < frame) ?? 0 : starts.find(start => start > frame) ?? starts.at(-1) ?? 0;
    setSelectedCutId(null); seek(target);
  }

  function imageGroupClips(cut: MediaCut) {
    return media.clips.filter(clip => clip.cutGroupId ? clip.cutGroupId === cut.id : clip.start < cut.globalStart + cut.frames && clip.start + clip.duration > cut.globalStart);
  }

  function imageGroupLocked(cut: MediaCut) {
    return imageGroupClips(cut).some(clip => media.layers.find(layer => layer.id === clip.layerId)?.locked);
  }

  function selectCutGroup(cut:MediaCut,at=cut.globalStart){
    setSplitTarget({kind:'cut'});setSelectedImageGroupId(cut.id);setSelectedCutId(cut.id);setSelectedId(null);
    setCameraScope('cut');setEditMode('camera');seek(at);editorRef.current?.focus({preventScroll:true});
  }

  function startCutDrag(event: ReactPointerEvent<HTMLElement>, cut: MediaCut,index:number) {
    if (event.button !== 0) return;
    event.stopPropagation();const track=event.currentTarget.parentElement!.getBoundingClientRect();selectCutGroup(cut,clamp((event.clientX-track.left)/pixelsPerFrame,cut.globalStart,cut.globalStart+cut.frames-1));
    if (imageGroupLocked(cut)) { setMessage('カット内の画像レイヤーのロックを解除してから移動してください。'); return; }
    stopPlayback();
    cutDragRef.current={pointerId:event.pointerId,x:event.clientX,cutId:cut.id,index,start:cut.globalStart,duration:cut.frames,targetIndex:index,moved:false};
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveCutDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = cutDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx=event.clientX-drag.x;if(!drag.moved&&Math.abs(dx)<4)return;
    event.preventDefault();event.stopPropagation();drag.moved=true;
    const start=clamp(drag.start+dx/pixelsPerFrame,0,Math.max(0,totalFrames-drag.duration)),center=drag.start+drag.duration/2+dx/pixelsPerFrame;
    drag.targetIndex=cuts.filter(cut=>cut.id!==drag.cutId&&cut.globalStart+cut.frames/2<center).length;
    const target=cuts[drag.targetIndex],guide=drag.targetIndex>drag.index?target.globalStart+target.frames:target.globalStart;
    setCutMovePreview({cutId:drag.cutId,start,guide,targetIndex:drag.targetIndex});
  }

  function endCutDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = cutDragRef.current;
    if (drag?.pointerId === event.pointerId) {
      cutDragRef.current=null;setCutMovePreview(null);
      if(event.type!=='pointercancel'&&drag.moved&&drag.targetIndex!==drag.index){
        onTimelineEdit({type:'move-cut',cutId:drag.cutId,targetIndex:drag.targetIndex});
        setSelectedImageGroupId(null);setSelectedCutId(null);
        setMessage('セリフの位置を保ち、カットと画像を移動しました。');
      }
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function editCutDuration(cut:MediaCut){stopPlayback();setEditingDuration({cutId:cut.id,name:cut.name,value:formatCutDuration(cut.frames,cutDurationMode),error:''});}
  function commitCutDuration(){
    if(!editingDuration)return;
    const frames=parseCutDuration(editingDuration.value,cutDurationMode);
    if(frames===null){setEditingDuration({...editingDuration,error:'1コマ以上の尺を入力してください。例：2＋0、48 F、2秒'});return;}
    onTimelineEdit({type:'set-duration',cutId:editingDuration.cutId,frames});setEditingDuration(null);editorRef.current?.focus({preventScroll:true});
  }

  function startClipDrag(event: ReactPointerEvent<HTMLElement>, clip: ImageClip, kind: ClipDrag['kind']) {
    if (event.button !== 0) return;
    event.stopPropagation(); selectClip(clip);
    editorRef.current?.focus({ preventScroll: true });
    if (media.layers.find(layer => layer.id === clip.layerId)?.locked) return;
    stopPlayback();
    clipDragRef.current = { pointerId: event.pointerId, x: event.clientX, clip, kind,clips:media.clips.map(item=>({...item})) };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveClipDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = clipDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta=Math.round((event.clientX-drag.x)/pixelsPerFrame),original=drag.clip;
    let layerId=original.layerId;
    if(drag.kind==='move'){const hovered=event.currentTarget.ownerDocument.elementFromPoint(event.clientX,event.clientY)?.closest<HTMLElement>('[data-movie-layer]'),layer=media.layers.find(item=>item.id===hovered?.dataset.movieLayer);if(layer&&!layer.locked)layerId=layer.id;}
    const requested=drag.kind==='end'?original.start+original.duration+delta:original.start+delta;
    const result=editTimelineExposure(drag.clips,cuts,original,drag.kind,requested,layerId,16/pixelsPerFrame,!event.altKey);
    onChange(current=>({...current,clips:result.clips}));setSnapFrame(result.snapped);setSelectedLayer(layerId);
  }

  function endClipDrag(event: ReactPointerEvent<HTMLElement>) {
    if (clipDragRef.current?.pointerId === event.pointerId){clipDragRef.current=null;setSnapFrame(null);}
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function scrub(event: ReactPointerEvent<HTMLElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    seek((event.clientX - rect.left) / pixelsPerFrame);
  }

  function addLayer() {
    const id = crypto.randomUUID();
    onChange(current => ({ ...current, layers: [...current.layers, { id, name: nextImageLayerName(current.layers), visible: true, locked: false }] }));
    setSelectedLayer(id); setSelectedId(null);
  }

  function removeLayer(layerId: string) {
    const layer = media.layers.find(item => item.id === layerId);
    if (!layer || layer.locked || media.layers.length <= 3) return;
    onChange(current => ({ ...current,
      excludedAutoClipIds: [...new Set([...current.excludedAutoClipIds, ...current.clips.filter(clip => clip.layerId === layerId && clip.id.startsWith('auto-')).map(clip => clip.id)])],
      layers: current.layers.filter(item => item.id !== layerId),
      clips: current.clips.filter(clip => clip.layerId !== layerId),
    }));
    if (selectedLayer === layerId) setSelectedLayer(media.layers.find(item => item.id !== layerId)?.id ?? '');
  }

  function removeSelectedClip() {
    if (!selectedClip || selectedLayerInfo?.locked) return;
    onChange(current => ({ ...current,
      excludedAutoClipIds: selectedClip.id.startsWith('auto-') ? [...new Set([...current.excludedAutoClipIds, selectedClip.id])] : current.excludedAutoClipIds,
      clips: current.clips.filter(clip => clip.id !== selectedClip.id) })); setSelectedId(null);
  }

  function startBoardMove(event:ReactPointerEvent<SVGRectElement>){
    if(event.button!==0 || !boardKey)return;
    const screen=event.currentTarget.ownerSVGElement?.getScreenCTM();if(!screen)return;
    const inverse=screen.inverse();if(![inverse.a,inverse.b,inverse.c,inverse.d,inverse.e,inverse.f].every(Number.isFinite))return;
    event.preventDefault();event.stopPropagation();stopPlayback();
    boardDragRef.current={pointerId:event.pointerId,key:boardKey,inverse,point:new DOMPoint(event.clientX,event.clientY).matrixTransform(inverse),position:dialogueBoardPosition(media, boardKey)};
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function moveBoard(event:ReactPointerEvent<SVGRectElement>){
    const drag=boardDragRef.current;if(!drag||drag.pointerId!==event.pointerId)return;
    event.preventDefault();event.stopPropagation();const point=new DOMPoint(event.clientX,event.clientY).matrixTransform(drag.inverse);
    const position={x:Math.round(drag.position.x+point.x-drag.point.x),y:Math.round(drag.position.y+point.y-drag.point.y)};
    onChange(current=>({...current,dialogueBoardPositions:{...current.dialogueBoardPositions,[drag.key]:position}}));
  }
  function endBoardMove(event:ReactPointerEvent<SVGRectElement>){if(boardDragRef.current?.pointerId!==event.pointerId)return;event.preventDefault();event.stopPropagation();boardDragRef.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}
  function boardControls(){return boardPositioning&&boardBounds&&!playing?<svg className="movie-dialogue-board-controls" viewBox="0 0 1920 1080" aria-label="セリフボールドの位置編集"><rect role="button" tabIndex={0} aria-label="セリフボールドを移動" className="movie-dialogue-board-handle" x={boardBounds.x} y={boardBounds.y} width={boardBounds.width} height={boardBounds.height} onPointerDown={startBoardMove} onPointerMove={moveBoard} onPointerUp={endBoardMove} onPointerCancel={endBoardMove} onLostPointerCapture={endBoardMove} onKeyDown={event=>{const delta=event.shiftKey?10:1,dx=event.key==='ArrowLeft'?-delta:event.key==='ArrowRight'?delta:0,dy=event.key==='ArrowUp'?-delta:event.key==='ArrowDown'?delta:0;if ((dx || dy) && boardKey) {
      event.preventDefault(); event.stopPropagation();
      onChange(current => {
        const position = dialogueBoardPosition(current, boardKey);
        return { ...current, dialogueBoardPositions: { ...current.dialogueBoardPositions, [boardKey]: { x: position.x + dx, y: position.y + dy } } };
      });
    }if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setBoardPositioning(false);}}}/></svg>:null;}
  const cameraRotationHandle = new DOMPoint(960, -110).matrixTransform(cameraWindowMatrix);
  const cameraTopCenter = new DOMPoint(960, 0).matrixTransform(cameraWindowMatrix);

  return <WorkspaceProvider value={workspace}><section ref={editorRef} data-movie-view="drawing" data-palette={compactPanel} className={`movie-editor movie-drawing-active${playing ? ' movie-playing' : ''}${timelineResizing?' movie-timeline-resizing':''}`} style={timelineStyle} aria-label="ムービーモード" tabIndex={0}
    onCopy={event => {
      if ((event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]')) return;
      const copied = copySelectedClip();
      if (!copied) return;
      event.preventDefault(); event.clipboardData.setData(CLIP_MIME, JSON.stringify(copied));
      event.clipboardData.setData('text/plain', JSON.stringify(copied));
    }}
    onPaste={event => {
      if ((event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]')) return;
      const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
      if (files.length) { event.preventDefault(); void importFiles(files); return; }
      const text = event.clipboardData.getData(CLIP_MIME) || event.clipboardData.getData('text/plain');
      try {
        const copied = JSON.parse(text) as CopiedClip;
        if (copied.kind !== 'sso-image-clip' || !copied.sourceClip || !Array.isArray(copied.assets) || !copied.assets.length || !copied.assets.every(asset => typeof asset.src === 'string' && asset.src.startsWith('data:image/'))) return;
        event.preventDefault(); event.stopPropagation();
        void importAssets(copied.assets, selectedLayer, frame, copied.sourceClip);
      } catch { /* Plain text copied outside the editor is not an image clip. */ }
    }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
    onDrop={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); event.stopPropagation();
      const target = event.target as HTMLElement;
      const track = target.closest<HTMLElement>('.movie-track');
      const layerId = target.closest<HTMLElement>('[data-movie-layer]')?.dataset.movieLayer ?? selectedLayer;
      const targetFrame = track ? (event.clientX - track.getBoundingClientRect().left) / pixelsPerFrame : frame;
      void importFiles(Array.from(event.dataTransfer.files), layerId, targetFrame);
    }}
    onKeyDown={event => {
      if ((event.target as HTMLElement).closest('[data-drawing-inline],.workspace-panel-header,.workspace-panel-resize,.movie-frame-tools,.movie-dialogue-trim,input,textarea,select,[contenteditable="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') { event.preventDefault(); event.stopPropagation(); stopPlayback(); splitAtPlayhead(); }
      else if(event.key==='Enter'){event.preventDefault();if(!event.repeat)void togglePlayback();}
      else if (event.key === 'ArrowLeft') { event.preventDefault(); seek(frame - (event.shiftKey ? FPS : 1)); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); seek(frame + (event.shiftKey ? FPS : 1)); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); jumpCut(-1); }
      else if (event.key === 'ArrowDown') { event.preventDefault(); jumpCut(1); }
      else if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); removeSelectedClip(); }
      else if (event.key.toLowerCase() === 'k' && !event.ctrlKey && !event.metaKey) { event.preventDefault(); insertKey(); }
    }}>
    <header className="movie-toolbar">
      <div className="movie-toolbar-group">
        <div className="web-palette-tabs">
          {[['tools','ツール'],['color','カラー'],['shapes','形状'],['inspector','表示・設定']].map(([id,label])=>
            <button key={id} aria-pressed={compactPanel===id} onClick={()=>setCompactPanel(compactPanel===id?'':id)}>{label}</button>)}
        </div>
        <button type="button" aria-label={miniPreview?(previewWindowOpen?'プレビューを閉じる':'プレビューを表示'):previewWindowOpen?'プレビューウィンドウを閉じる':'プレビューを別ウィンドウで表示'} aria-pressed={previewWindowOpen} onClick={()=>setPreviewWindowOpen(value=>!value)}>{miniPreview?(previewWindowOpen?'プレビューを閉じる':'プレビュー'):(previewWindowOpen?'プレビュー窓を閉じる':'プレビューを別窓で表示')}</button>
        <button type="button" onClick={() => void saveStartupLayout()}>起動時の配置に登録</button>
        <button type="button" disabled={workspaceLocked} onClick={()=>{resetWorkspace();setPreviewWindowOpen(false);}}>配置をリセット</button>
        <span className="movie-tool-hint">カメラはツールパレットから選択 · Spaceは手のひら · Enterで再生／停止</span>
      </div>
      <div className="movie-toolbar-group">
        {onAudioEnabledChange && <label className="movie-small-check"><input type="checkbox" checked={audioEnabled} onChange={event => { stopPlayback(); onAudioEnabledChange(event.target.checked); }} />音声プレビュー</label>}
        <button disabled={preparing} onClick={() => { stopPlayback(); void prepareAudio(true); }}>{preparing ? '音声を準備中…' : '音声を再生成'}</button>
      </div>
    </header>

    <div className="movie-camera-toolbar" hidden={!cameraActive} aria-label="カメラツールの操作">
        <strong>カメラツール</strong>
        <label className="movie-camera-target">対象<select aria-label="カメラの対象" value={cameraScope} onChange={event => setCameraScope(event.target.value as 'layer' | 'cut')}><option value="layer">画像レイヤー</option><option value="cut">カット全体</option></select></label>
        <p className="movie-camera-target-info">カット{cameraGroupCut?.name ?? ''} · {cameraScope === 'cut' ? '全画像レイヤー' : drawingLayer?.name ?? ''}</p>
        <div className="movie-keyframe-bar"><span>{currentKey ? '◆' : '◇'} {localFrame} F</span><button disabled={cameraLocked} onClick={insertKey}>キーを追加</button><button aria-label="現在のキーフレームを削除" disabled={!currentKey || cameraLocked} onClick={() => updateCameraTrack(track => ({ ...track, keyframes: track.keyframes.filter(key => key.id !== currentKey?.id) }))}>削除</button></div>
        <div className="movie-keyframe-navigation"><button aria-label="前のキーフレーム" onClick={() => { const previous = [...cameraTrack.keyframes].filter(key => key.frame < localFrame).sort((a, b) => b.frame - a.frame)[0]; if (previous) seek(cameraOrigin + previous.frame); }}>◀ キー</button><span>{cameraTrack.keyframes.length} キー</span><button aria-label="次のキーフレーム" onClick={() => { const next = [...cameraTrack.keyframes].filter(key => key.frame > localFrame).sort((a, b) => a.frame - b.frame)[0]; if (next) seek(cameraOrigin + next.frame); }}>キー ▶</button></div>
        <button disabled={cameraLocked} onClick={() => transformCamera({ ...DEFAULT_TRANSFORM })}>カメラをリセット</button>
    </div>

    <div className="movie-onion-controls" data-onion-before={onionCandidates.filter(candidate => candidate.direction === 'before').map(candidate => candidate.clip.id).join(',')} data-onion-after={onionCandidates.filter(candidate => candidate.direction === 'after').map(candidate => candidate.clip.id).join(',')}>
      <label className="movie-small-check"><input type="checkbox" aria-label="オニオンスキンを表示" checked={onion.enabled} onChange={event => setOnion(current => ({ ...current, enabled: event.target.checked }))} />オニオンスキン</label>
      <label>前 <input aria-label="オニオン 前の画像数" type="number" min={0} max={5} value={onion.before} onChange={event => setOnion(current => ({ ...current, before: clamp(Math.floor(Number(event.target.value)), 0, 5) }))} />枚</label>
      <label>後 <input aria-label="オニオン 後の画像数" type="number" min={0} max={5} value={onion.after} onChange={event => setOnion(current => ({ ...current, after: clamp(Math.floor(Number(event.target.value)), 0, 5) }))} />枚</label>
      <label>不透明度 <input aria-label="オニオンの不透明度" type="range" min={0} max={100} step={1} value={Math.round(onion.opacity * 100)} onChange={event => setOnion(current => ({ ...current, opacity: Number(event.target.value) / 100 }))} /><span>{Math.round(onion.opacity * 100)}%</span></label>
      <span className="movie-drawing-context">{playing ? '再生中 · 描画は一時停止後に再開できます' : cameraActive ? `カメラ · ${cameraScope === 'cut' ? 'カット全体' : drawingLayer?.name ?? ''} · カット${cameraGroupCut?.name ?? ''}` : `作画 · ${drawingLayer?.name ?? ''} · ${selectedTiming ? '開始 '+selectedTiming.label : '空白 · 描くと現在位置に保存します'}`} · A / S：前後の絵・キー</span>
    </div>

    <div className="movie-main">
      <WorkspacePanel id="surface" title="描画" className="movie-preview-column" as="div">
        <div className="movie-preview-shell movie-inline-drawing-shell">
          <canvas ref={canvasRef} width={1920} height={1080} className="movie-render-canvas" aria-hidden="true"/>
          <div className="movie-drawing-surface"><DrawingDialog key={drawingRevision} asset={selectedIsVideo?videoCanvasAsset:inlineAsset} embedded persistent sceneMatrix={drawingMatrix} sceneOpacity={drawingOpacity} overlayControls={boardControls()} onImportImages={files=>importFiles(files)} revisionKey={drawingRevision} readOnly={playing||boardPositioning||!!drawingLayer?.locked||!activeCut?.frames} cameraOnly={selectedIsVideo} cameraActive={cameraActive} onCameraActiveChange={active=>{if(!active&&selectedIsVideo)return;stopPlayback();setBoardPositioning(false);setEditMode(active?'camera':'drawing');}} frameMaskOpacity={media.cameraMaskOpacity??.5} onTogglePlayback={()=>void togglePlayback()} onNavigate={navigateDrawing} onProjectHistory={onProjectHistory} compositionTargets={drawingCompositionRef} liveComposition={playing} onChange={asset=>{if(!selectedIsVideo)onDrawingChange(inlineTarget,asset);}} onSave={asset=>{if(!selectedIsVideo)onDrawingChange(inlineTarget,asset);}} onClose={()=>{}} referenceSrc={visibleReferences?.referenceSrc} foregroundSrc={visibleReferences?.foregroundSrc} overlaySrc={visibleReferences?.overlaySrc} onionSkins={visibleReferences?.onionSkins}
            cameraSurface={<><canvas ref={cameraSourceRef} width={cameraActive?2880:1} height={cameraActive?1620:1} data-camera-source-bounds="-1920 -1080 5760 3240" style={{left:-1920,top:-1080,width:5760,height:3240}} aria-label="カメラ編集の背景" className="movie-camera-tool-source"/><canvas ref={cameraHudRef} width={cameraActive?1920:1} height={cameraActive?1080:1} aria-label="カメラ枠内の表示項目" className="movie-camera-hud" style={{left:0,top:0,width:1920,height:1080,background:'transparent',transformOrigin:'0 0',transform:`matrix(${cameraWindowMatrix.a},${cameraWindowMatrix.b},${cameraWindowMatrix.c},${cameraWindowMatrix.d},${cameraWindowMatrix.e},${cameraWindowMatrix.f})`}}/></>}
            cameraOverlay={<><svg ref={cameraSvgRef} viewBox="0 0 1920 1080" className="movie-camera-tool-handles" aria-label="カメラの画角枠"><path data-camera-frame-mask="" d={`M -100000 -100000 H 100000 V 100000 H -100000 Z M ${cameraWindowPoints.map(point=>point.x+' '+point.y).join(' L ')} Z`} fill="#000" fillOpacity={media.cameraMaskOpacity??.5} fillRule="evenodd" pointerEvents="none"/>
              <polygon role="button" aria-label="カメラ枠を移動" className="movie-camera-frame" points={cameraWindowPoints.map(point=>point.x+','+point.y).join(' ')} onPointerDown={event=>startCameraGesture(event,'move')} onPointerMove={moveCameraGesture} onPointerUp={endCameraGesture} onPointerCancel={endCameraGesture}/>
              <line x1={cameraTopCenter.x} y1={cameraTopCenter.y} x2={cameraRotationHandle.x} y2={cameraRotationHandle.y} stroke="#e8a642" strokeWidth={5}/>
              {cameraWindowPoints.map((point,index)=><rect key={index} role="button" aria-label={`カメラ枠 ${['左上','右上','右下','左下'][index]}`} className="movie-camera-corner" x={point.x-22} y={point.y-22} width={44} height={44} onPointerDown={event=>startCameraGesture(event,'scale',index)} onPointerMove={moveCameraGesture} onPointerUp={endCameraGesture} onPointerCancel={endCameraGesture}/>)}
              <circle role="button" aria-label="カメラ枠を回転" className="movie-camera-rotate" cx={cameraRotationHandle.x} cy={cameraRotationHandle.y} r={24} onPointerDown={event=>startCameraGesture(event,'rotate')} onPointerMove={moveCameraGesture} onPointerUp={endCameraGesture} onPointerCancel={endCameraGesture}/>
            </svg>{boardPositioning&&<div style={{position:'absolute',left:0,top:0,width:1920,height:1080,transformOrigin:'0 0',transform:`matrix(${cameraWindowMatrix.a},${cameraWindowMatrix.b},${cameraWindowMatrix.c},${cameraWindowMatrix.d},${cameraWindowMatrix.e},${cameraWindowMatrix.f})`,pointerEvents:'none',zIndex:13}}>{boardControls()}</div>}</>}/></div>
        </div>
        <div className="movie-playback">
          <button aria-label="先頭へ" onClick={() => seek(0)}>⏮</button>
          <button aria-label="1フレーム戻る" onClick={() => seek(frame - 1)}>◀|</button>
          <button className="movie-play-button" disabled={preparing} onClick={() => void togglePlayback()}>{preparing ? '準備中…' : playing ? '一時停止' : '▶ 再生'}</button>
          <button aria-label="1フレーム進む" onClick={() => seek(frame + 1)}>|</button>
          <span className="movie-timecode">{frameTimecode(frame)} <small>/ {frameTimecode(totalFrames)}</small></span>
          <label className="movie-frame-input">F <input aria-label="現在のフレーム" type="number" value={frame} min={0} max={totalFrames - 1} onChange={event => seek(Number(event.target.value))} /></label>
          <button aria-label={muted ? '消音を解除' : '消音'} aria-pressed={muted} onClick={() => setMuted(value => !value)}>{muted ? '消音中' : '音声'}</button>
          <input className="movie-volume" aria-label="音量" type="range" min={0} max={1} step={0.05} value={volume} onChange={event => setVolume(Number(event.target.value))} />
        </div>
        <p className="movie-status" role="status">{message}</p>
      </WorkspacePanel>

      <WorkspacePanel id="inspector" title="表示・クリップ設定" className="movie-inspector" as="aside" ariaLabel="表示とクリップの設定">
        <section className="movie-display-settings" aria-label="表示設定">
          <h3>表示設定</h3><div className="movie-overlay-toggles">
            <label><input aria-label="セリフボールドを表示" type="checkbox" checked={showDialogueBoard} onChange={event=>onOverlayVisibilityChange?.({showDialogueBoard:event.target.checked})}/>セリフボールド</label>
            <label><input aria-label="字幕を表示" type="checkbox" checked={showSubtitles} onChange={event=>onOverlayVisibilityChange?.({showSubtitles:event.target.checked})}/>字幕</label>
            <label><input aria-label="カットナンバーを表示" type="checkbox" checked={showCutNumber} onChange={event=>onOverlayVisibilityChange?.({showCutNumber:event.target.checked})}/>カットナンバー</label>
            <label><input aria-label="タイムコードを表示" type="checkbox" checked={showTimecode} onChange={event=>onOverlayVisibilityChange?.({showTimecode:event.target.checked})}/>タイムコード</label>
          </div>
          <div className="movie-subtitle-position" aria-label="セリフボールドの位置"><h4>セリフボールドの位置</h4><div className="movie-board-position-actions"><button type="button" aria-label="セリフボールドの位置を変更" aria-pressed={boardPositioning} onClick={()=>{stopPlayback();setEditMode('drawing');setBoardPositioning(value=>!value);if(!showDialogueBoard)onOverlayVisibilityChange?.({showDialogueBoard:true});if(!boardBounds)setMessage('セリフが表示されるフレームで、ボールドをつかんで移動できます。');}}>位置</button><button type="button" disabled={!boardKey} onClick={() => {
              if (!boardKey) return;
              onChange(current => {
                const dialogueBoardPositions = { ...current.dialogueBoardPositions };
                delete dialogueBoardPositions[boardKey];
                return { ...current, dialogueBoardPositions };
              });
            }}>このセリフを既定位置へ</button></div>{boardPositioning&&<p>表示中のセリフボールドをつかんで移動</p>}</div>
          <label className="movie-mask-opacity">枠外の黒<input aria-label="枠外マスクの濃さ" type="range" min={0} max={100} step={1} value={Math.round((media.cameraMaskOpacity??.5)*100)} onChange={event=>onChange(current=>({...current,cameraMaskOpacity:Number(event.target.value)/100}))}/><span>{Math.round((media.cameraMaskOpacity??.5)*100)}%</span></label>
        </section>
        <h3 className="movie-clip-heading">画像クリップ</h3>
        {hasClipCopy && <button onClick={()=>{
          const copy=copiedClipRef.current;
          if(copy) void importAssets(copy.assets,selectedLayer,frame,copy.sourceClip);
        }}>クリップを挿入</button>}
        {selectedClip && selectedAsset ? <>
          <div className="movie-selected-name" title={selectedAsset.name}>カット{selectedTiming?.cutName} · 開始 {selectedTiming?.label}</div>
          <label className="movie-inspector-row">画像レイヤー<select aria-label="クリップの画像レイヤー" value={selectedClip.layerId} disabled={selectedLayerInfo?.locked} onChange={event => {
            const layer = media.layers.find(item => item.id === event.target.value);
            if (!layer || layer.locked) return; changeClip(clip => ({ ...clip, layerId: layer.id })); setSelectedLayer(layer.id);
          }}>{media.layers.map(layer => <option key={layer.id} value={layer.id} disabled={layer.locked && layer.id !== selectedClip.layerId}>{layer.name}{layer.locked ? '（ロック）' : ''}</option>)}</select></label>
          <div className="movie-timing-fields">
            <label>開始 F<input type="number" min={0} max={totalFrames - 1} value={selectedClip.start} disabled={selectedLayerInfo?.locked} onChange={event => changeClip(clip => { const start = clamp(Math.round(Number(event.target.value)), 0, totalFrames - 1); return { ...clip, start, duration: Math.min(clip.duration, totalFrames - start) }; })} /></label>
            <label>長さ F<input type="number" min={1} max={totalFrames - selectedClip.start} value={selectedClip.duration} disabled={selectedLayerInfo?.locked} onChange={event => changeClip(clip => ({ ...clip, duration: clamp(Math.round(Number(event.target.value)), 1, totalFrames - clip.start) }))} /></label>
          </div>
          <button onClick={copySelectedClip}>クリップをコピー</button>
          <button className="movie-delete-button" disabled={selectedLayerInfo?.locked} onClick={removeSelectedClip}>クリップを削除</button>
        </> : <div className="movie-inspector-empty"><p>画像を選択して、描画やタイミングを編集できます。カメラツールでは枠をつかんで画角を変更できます。</p><p>画像は上のレイヤーほど手前に重なります。セリフは長さを保って横へ移動できます。</p><p>A / S：カット内の前後の絵・キー<br />Enter：再生 / 停止<br />← →：1フレーム<br />Shift＋← →：1秒<br />↑ ↓：前後のカット<br />Ctrl＋B：カットを分割<br />Ctrl＋C / V：クリップをコピー / 挿入<br />K：キー追加</p></div>}
      </WorkspacePanel>
    </div>

    <WorkspacePanel id="timeline" title="タイムライン" className="movie-timeline-panel">
    <div role="separator" aria-label="タイムラインの高さを変更" aria-orientation="horizontal" aria-valuemin={timelineLimits.min} aria-valuemax={timelineLimits.max} aria-valuenow={actualTimelineHeight} tabIndex={0} data-timeline-resize="" className="movie-timeline-resize" title="上下にドラッグしてタイムラインの高さを変更" onPointerDown={startTimelineResize} onPointerMove={moveTimelineResize} onPointerUp={endTimelineResize} onPointerCancel={endTimelineResize} onLostPointerCapture={endTimelineResize} onDoubleClick={()=>setTimelineHeight(Math.round(TIMELINE_DEFAULT_HEIGHT*timelineVerticalScale))} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();event.stopPropagation();return;}const change=event.key==='ArrowUp'?16:event.key==='ArrowDown'?-16:0;if(change||event.key==='Home'||event.key==='End'){event.preventDefault();event.stopPropagation();setTimelineHeight(clampTimelineHeight(event.key==='Home'?timelineLimits.min:event.key==='End'?timelineLimits.max:actualTimelineHeight+change,timelineLimits));}}}><span/></div>
    <div className="movie-timeline-toolbar"><div className="movie-toolbar-group"><strong>タイムライン</strong>
        <button type="button" aria-pressed={panTimeline} onClick={()=>setPanTimeline(value=>!value)}>手のひら</button>
        <button disabled={!selectedCut} onClick={()=>selectedCut&&editCutDuration(selectedCut)}>カット尺</button><p className="movie-split-target" aria-label="分割対象" data-split-target={splitTarget.kind} data-split-clip-id={splitTarget.kind==='image'?splitTarget.clipId??'':''}>{splitTarget.kind==='image'?'分割対象：画像 '+(splitTiming?.label??'未選択'):'分割対象：カット全体'}</p><button className="movie-split-cut" aria-label={splitTarget.kind==='image'?'選択画像を分割':'カット全体を分割'} disabled={splitTarget.kind==='image'?!canSplitImage:!canSplitCut} title="画像を選ぶと画像だけ分割。カット割りを選ぶとカットを分割し、追加カットは画像なしにします" onClick={splitAtPlayhead}>{splitTarget.kind==='image'?'選択画像だけを分割':'現在位置でカット全体を分割'} <kbd>Ctrl＋B</kbd></button><button className="add-exposure" disabled={drawingLayer?.locked} onClick={newDrawing}>＋コマを追加</button><button onClick={addLayer}>＋ 画像レイヤー</button><button onClick={() => fileRef.current?.click()}>画像を読み込む</button><button onClick={() => void pasteImage()}>画像を貼り付け</button><button onClick={()=>videoRef.current?.click()}>動画をリンク</button>
        <input ref={videoRef} type="file" accept="video/*,.mov,.mkv,.avi" multiple hidden aria-label="リンク動画ファイル" onChange={event=>{void importFiles(Array.from(event.target.files??[]));event.target.value='';}}/><input ref={fileRef} type="file" accept="image/*,video/*,.mkv,.avi,.mov" multiple hidden aria-label="ムービー画像ファイル" onChange={event => { void importFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} /><label>配置先 <select aria-label="画像の配置先レイヤー" value={media.layers.some(layer => layer.id === selectedLayer) ? selectedLayer : media.layers[0]?.id ?? ''} onChange={event => { setSelectedLayer(event.target.value); setSelectedId(null); setSelectedImageGroupId(null); }}>{media.layers.map(layer => <option key={layer.id} value={layer.id}>{layer.name}{layer.locked ? '（ロック）' : ''}</option>)}</select></label></div><div className="movie-toolbar-group"><button onClick={() => { if (timelineRef.current) timelineRef.current.scrollLeft = Math.max(0, frame * pixelsPerFrame - timelineRef.current.clientWidth / 2); }}>再生位置へ</button><label>尺表示<select aria-label="カットの尺表示" value={cutDurationMode} onChange={event=>setCutDurationMode(event.target.value as CutDurationMode)}><option value="secondsFrames">秒＋コマ</option><option value="frames">コマ数</option><option value="seconds">秒</option></select></label><label>表示倍率<input aria-label="タイムライン表示倍率" type="range" min={0.25} max={12} step="any" value={pixelsPerFrame} onChange={event => zoomTimelineTo(Number(event.target.value))} /></label><label>縦倍率<input aria-label="タイムラインの縦倍率" type="range" min={50} max={125} step={5} value={Math.round(timelineVerticalScale*100)} onChange={event=>changeTimelineVerticalScale(Number(event.target.value)/100)}/><output>{Math.round(timelineVerticalScale*100)}%</output></label><span>{FPS} fps</span></div>
      <div className="movie-toolbar-group movie-frame-tools">
        <button type="button" aria-label="1フレーム追加" title={'1フレーム追加 (' + shortcutLabel(frameShortcuts.add) + ')'} onClick={() => editFrame(1)}>＋ 1F</button>
        <button type="button" aria-label="1フレーム削除" title={'1フレーム削除 (' + shortcutLabel(frameShortcuts.remove) + ')'} onClick={() => editFrame(-1)}>− 1F</button>
        <label><input type="checkbox" checked={includeDialogue} onChange={event => setIncludeDialogue(event.target.checked)} />セリフボールドも連動</label>
        <details className="movie-shortcut-settings">
          <summary>ショートカット設定</summary>
          <div>
            {(['add', 'remove'] as const).map(action => <button type="button" key={action}
              aria-label={action === 'add' ? '1フレーム追加のショートカット' : '1フレーム削除のショートカット'}
              onClick={() => setRecordingShortcut(action)} onBlur={() => setRecordingShortcut(null)}
              onKeyDown={event => {
                event.stopPropagation();
                if (recordingShortcut !== action || event.isDefaultPrevented() || event.nativeEvent.isComposing) return;
                if (event.key === 'Escape') { event.preventDefault(); setRecordingShortcut(null); return; }
                if (['Tab', 'Enter', 'Space'].includes(event.code) || /^(Shift|Control|Alt|Meta)/.test(event.code) || !/^[A-Za-z0-9]{1,24}$/.test(event.code)) return;
                event.preventDefault();
                const code = shortcutCode(event);
                if (code === frameShortcuts[action === 'add' ? 'remove' : 'add']) {
                  setMessage('同じキーは追加と削除の両方に割り当てられません。');
                  return;
                }
                saveFrameShortcuts({ ...frameShortcuts, [action]: code });
                setRecordingShortcut(null);
              }}>
              {action === 'add' ? '追加' : '削除'} {recordingShortcut === action ? 'キーを押す…' : shortcutLabel(frameShortcuts[action])}
            </button>)}
            <button type="button" onClick={() => saveFrameShortcuts(DEFAULT_FRAME_SHORTCUTS)}>既定のキーに戻す</button>
          </div>
        </details>
      </div>
    </div>

    <div className="movie-timeline-scroll" data-hand={panTimeline} ref={timelineRef} aria-label="ムービーのタイムライン" tabIndex={0} data-pixels-per-frame={pixelsPerFrame} data-vertical-scale={timelineVerticalScale} data-space-held={timelineSpaceHeld||undefined} data-zoom-held={timelineZoomHeld||undefined} data-view-gesture={timelineGestureKind??undefined} onPointerDownCapture={startTimelineView} onPointerMoveCapture={moveTimelineView} onPointerUpCapture={endTimelineView} onPointerCancelCapture={endTimelineView} onLostPointerCapture={endTimelineView} onClickCapture={event=>{if(timelineSuppressClickRef.current){event.preventDefault();event.stopPropagation();}}}>
      <div className="movie-timeline-content" style={{ width: timelineWidth + 168 }}>
        <div className="movie-timeline-row movie-ruler-row"><div className="movie-track-label">時間 / フレーム</div><div className="movie-track movie-ruler" style={{ width: timelineWidth }} onPointerDown={event => { if(event.button!==0)return;event.preventDefault();event.currentTarget.ownerDocument.defaultView?.getSelection()?.removeAllRanges();scrubRef.current = event.pointerId; event.currentTarget.setPointerCapture(event.pointerId); scrub(event); }} onPointerMove={event => { if (scrubRef.current === event.pointerId){event.preventDefault();scrub(event);} }} onPointerUp={event => { scrubRef.current = null; if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId); }} onPointerCancel={() => { scrubRef.current = null; }}>
          {ticks.map(tick => <span key={tick} className="movie-ruler-tick" style={{ left: tick * pixelsPerFrame }}>{frameTimecode(tick)}</span>)}
          <span className="movie-playhead-head" style={{ left: frame * pixelsPerFrame }} />
        </div></div>
        {[...media.layers].reverse().map(layer => <div key={layer.id} className={`movie-timeline-row movie-image-row${layer.id === selectedLayer ? ' movie-selected-layer' : ''}${layer.locked ? ' movie-locked-layer' : ''}`} data-movie-layer={layer.id}>
          <div className="movie-track-label" onClick={event => {if((event.target as Element).closest('input,button,select,textarea'))return;setSelectedLayer(layer.id);setSelectedId(null);setSplitTarget({kind:'image',clipId:media.clips.find(clip=>clip.layerId===layer.id&&frame>=clip.start&&frame<clip.start+clip.duration)?.id??null});}}>
            <input className="movie-layer-name" aria-label={`${layer.name} の名前`} value={layer.name} onChange={event => onChange(current => ({ ...current, layers: current.layers.map(item => item.id === layer.id ? { ...item, name: event.target.value } : item) }))} />
            <div className="movie-layer-actions"><button aria-label={`${layer.name} ${layer.visible ? 'を非表示' : 'を表示'}`} aria-pressed={layer.visible} onClick={event => { event.stopPropagation(); onChange(current => ({ ...current, layers: current.layers.map(item => item.id === layer.id ? { ...item, visible: !item.visible } : item) })); }}>{layer.visible ? '表示' : '非表示'}</button><button aria-label={`${layer.name} ${layer.locked ? 'のロック解除' : 'をロック'}`} aria-pressed={layer.locked} onClick={event => { event.stopPropagation(); onChange(current => ({ ...current, layers: current.layers.map(item => item.id === layer.id ? { ...item, locked: !item.locked } : item) })); }}>{layer.locked ? '固定中' : '固定'}</button><button aria-label={`${layer.name} を削除`} disabled={media.layers.length <= 3 || layer.locked} title={media.layers.length <= 3 ? '画像レイヤーは3つ以上使えます' : 'レイヤーとクリップを削除'} onClick={event => { event.stopPropagation(); removeLayer(layer.id); }}>×</button></div>
          </div>
          <div className="movie-track movie-image-track" data-movie-layer={layer.id} style={{ width: timelineWidth }} onPointerDown={event => { if (event.target !== event.currentTarget) return; setSelectedLayer(layer.id); setSelectedId(null);setSplitTarget({kind:'image',clipId:null});scrub(event); }} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => { event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); void importFiles(Array.from(event.dataTransfer.files), layer.id, (event.clientX - rect.left) / pixelsPerFrame); }}>
            {!media.clips.some(clip => clip.layerId === layer.id) && <span className="movie-track-placeholder">画像をドロップ / 貼り付け・描画は再生位置へ配置</span>}
            {media.clips.filter(clip => clip.layerId === layer.id).map(clip => {
              const asset = media.assets.find(item => item.id === clip.assetId);
              const timing=clipStartTiming(clip,cuts,media.cutImageStarts);
              const visibleStart = clamp(clip.start, 0, totalFrames - 1), visibleDuration = clamp(clip.duration, 1, totalFrames - visibleStart);
              const group = cuts.find(cut => cut.id === selectedImageGroupId);
              const inGroup = group && (clip.cutGroupId ? clip.cutGroupId === group.id : clip.start < group.globalStart + group.frames && clip.start + clip.duration > group.globalStart);
              return <div key={clip.id} role="button" tabIndex={0} aria-label={`${asset?.name ?? '画像'} 開始${clip.start}フレーム 長さ${clip.duration}フレーム`} title={`${asset?.name ?? '画像'} / ${clip.start} F → ${clip.start + clip.duration} F`} className={`movie-image-clip${clip.id === (splitTarget.kind==='image'?splitTarget.clipId:selectedId) ? ' movie-selected-clip' : ''}${inGroup ? ' movie-group-selected-clip' : ''}${clip.auto ? ' movie-auto-clip' : ''}`} style={{ left: visibleStart * pixelsPerFrame, width: Math.max(3, visibleDuration * pixelsPerFrame), backgroundImage: asset ? `url("${asset.kind==='video'?asset.poster??'':asset.src}")` : undefined }} onPointerDown={event => startClipDrag(event, clip, 'move')} onPointerMove={moveClipDrag} onPointerUp={endClipDrag} onPointerCancel={endClipDrag} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); selectClip(clip); } }} onDoubleClick={() => editDrawing(clip)}>
                <span className="movie-clip-title" data-cut-start-frame={timing.frame}>{asset?.kind==='video'?'🔗 ':''}{timing.label}</span>
                <span className="movie-trim-handle movie-trim-start" title="開始をトリミング" onPointerDown={event => startClipDrag(event, clip, 'start')} onPointerMove={moveClipDrag} onPointerUp={endClipDrag} onPointerCancel={endClipDrag} />
                <span className="movie-trim-handle movie-trim-end" title="終了をトリミング" onPointerDown={event => startClipDrag(event, clip, 'end')} onPointerMove={moveClipDrag} onPointerUp={endClipDrag} onPointerCancel={endClipDrag} />
                {clip.keyframes.filter(key => key.frame < clip.duration).map(key => <span key={key.id} className="movie-clip-key" style={{ left: key.frame * pixelsPerFrame }} title={`${key.frame} F のキーフレーム`}>◆</span>)}
              </div>;
            })}
            <div className="movie-layer-camera-key-lane" aria-label={layer.name+' カメラキー'}>{keyMarkers('layer',layer.id)}</div>
          </div>
        </div>)}
        <div className="movie-timeline-row movie-dialogue-row"><div className="movie-track-label">セリフ / 音声</div><div className="movie-track movie-dialogue-track" style={{ width: timelineWidth }} onPointerDown={scrub}>
          {cuts.flatMap((cut, index) => (subtitleSections[index] ?? []).map((cue, cueIndex) => {
            const key = cue.key ?? cut.id + ':' + cueIndex;
            const start = cut.globalStart + cue.startFrame;
            const end = cut.globalStart + cue.endFrame;
            const range = dialogueRanges.get(key)!;
            const preview = dialoguePreview?.key === key ? dialoguePreview : null;
            const last = end === range.end;
            const displayEnd = preview?.end === undefined ? end : last ? preview.end : Math.min(end, preview.end);
            return <div key={cut.id + ':' + key} role="button" tabIndex={0} aria-label={cue.speaker + 'のセリフ ' + cue.body}
              className={'movie-dialogue-clip' + (selectedDialogueKey === key ? ' movie-selected-dialogue' : '')}
              style={{ left: (start + (preview?.offset ?? 0)) * pixelsPerFrame, width: Math.max(2, (displayEnd - start) * pixelsPerFrame), ...paletteStyle(dialoguePalettes[cue.speaker] ?? DEFAULT_DIALOGUE_PALETTE) }}
              title={cue.speaker + ' ' + cue.body + ' / ' + (range.end - range.start) + ' F'}
              onPointerDown={event => startDialogueDrag(event, key)} onPointerMove={moveDialogueDrag} onPointerUp={endDialogueDrag} onPointerCancel={endDialogueDrag} onLostPointerCapture={endDialogueDrag}>
              <b>{cue.speaker}</b><span>{cue.body}</span>
              {includeDialogue && last && <button type="button" className="movie-dialogue-trim" aria-label={cue.speaker + 'のセリフボールドの尺を変更'}
                title="右端をドラッグ、または左右キーで尺を変更"
                onPointerDown={event => startDialogueDrag(event, key, true)}
                onKeyDown={event => {
                  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                  event.preventDefault(); event.stopPropagation();
                  const duration = clamp(range.end - range.start + (event.key === 'ArrowLeft' ? -1 : 1), 1, totalFrames - range.start);
                  onTimelineEdit({ type: 'set-dialogue-duration', key, duration });
                }} />}
            </div>;
          }))}
          <span className="movie-track-note">{prepared?.signature === signature ? '音声と同期' : '再生すると音声のタイミングを反映'}</span>
        </div></div>
        <div className="movie-timeline-row movie-cut-row"><div className="movie-track-label">カット割り</div><div className="movie-track movie-cut-track" style={{ width: timelineWidth }} onPointerDown={event=>{setSplitTarget({kind:'cut'});setSelectedCutId(null);setSelectedId(null);scrub(event);}}>
          {cuts.map((cut, index) => <div key={cut.id} role="button" tabIndex={0} data-cut-group={cut.id} aria-label={`カット ${cut.name} ${cut.frames}フレーム`} aria-pressed={selectedImageGroupId===cut.id} className={`movie-cut-clip movie-cut-color-${index % 3}${splitTarget.kind==='cut'&&selectedCut?.id === cut.id ? ' movie-selected-cut' : ''}${cutMovePreview?.cutId===cut.id?' movie-moving-cut':''}`} style={{ left: cut.globalStart * pixelsPerFrame, width: Math.max(2, cut.frames * pixelsPerFrame) }} title={`カット${cut.name} / ${formatCutDuration(cut.frames,cutDurationMode)} · ${imageGroupClips(cut).length}画像（ドラッグで順番を移動・端で境界調整・ダブルクリックで尺を入力）`} onPointerDown={event=>startCutDrag(event,cut,index)} onPointerMove={moveCutDrag} onPointerUp={endCutDrag} onPointerCancel={endCutDrag} onLostPointerCapture={endCutDrag} onDoubleClick={event=>{event.preventDefault();event.stopPropagation();editCutDuration(cut);}} onKeyDown={event => { if(event.key==='Enter'){event.preventDefault();event.stopPropagation();selectCutGroup(cut);}else if(event.key==='F2'){event.preventDefault();event.stopPropagation();editCutDuration(cut);} }}>
            <strong>{cut.name}</strong><span className="movie-cut-duration">{formatCutDuration(cut.frames,cutDurationMode)}</span><span className="movie-cut-image-count">{imageGroupClips(cut).length}画像</span>
            {index > 0 && <span role="separator" aria-label={`カット${cut.name}の開始境界`} aria-orientation="vertical" className="movie-boundary-handle movie-boundary-left" onPointerDown={event => startBoundaryDrag(event, index - 1)} onPointerMove={moveBoundaryDrag} onPointerUp={endBoundaryDrag} onPointerCancel={endBoundaryDrag} />}
            <span role="separator" aria-label={`カット${cut.name}の終了境界`} aria-orientation="vertical" className="movie-boundary-handle movie-boundary-right" onPointerDown={event => startBoundaryDrag(event, index)} onPointerMove={moveBoundaryDrag} onPointerUp={endBoundaryDrag} onPointerCancel={endBoundaryDrag} />
          </div>)}
          {cutMovePreview&&<><div className="movie-cut-drag-ghost" style={{left:cutMovePreview.start*pixelsPerFrame,width:Math.max(4,(cuts.find(cut=>cut.id===cutMovePreview.cutId)?.frames??1)*pixelsPerFrame)}}/><div className="movie-cut-insert-guide" data-cut-insert-index={cutMovePreview.targetIndex} style={{left:cutMovePreview.guide*pixelsPerFrame}}><span>ここへ移動</span></div></>}
        </div></div>
        <div className="movie-timeline-row movie-camera-key-row"><div className="movie-track-label">全体カメラ <span>◆</span></div><div className="movie-track movie-camera-key-track" style={{width:timelineWidth}} onDoubleClick={()=>{setCameraScope('cut');setEditMode('camera');insertKey();}}>{keyMarkers('cut')}</div></div>
        {snapFrame!==null&&<div className="movie-snap-guide" data-snap-frame={snapFrame} style={{left:168+snapFrame*pixelsPerFrame}}/>}
        <div className="movie-playhead-line" style={{ left: 168 + frame * pixelsPerFrame }} />
      </div>
    </div>
    </WorkspacePanel>
    {editingDuration&&<div className="movie-duration-backdrop" onPointerDown={event=>{if(event.target===event.currentTarget)setEditingDuration(null);}}>
      <form className="movie-duration-dialog" role="dialog" aria-modal="true" aria-label="カットの尺を変更" onSubmit={event=>{event.preventDefault();commitCutDuration();}} onKeyDown={event=>{event.stopPropagation();if(event.key==='Escape'){event.preventDefault();setEditingDuration(null);editorRef.current?.focus({preventScroll:true});}}}>
        <h3>カット{editingDuration.name}の尺</h3>
        <label>尺<input ref={durationInputRef} aria-label="カットの尺" aria-describedby="movie-duration-help" value={editingDuration.value} onChange={event=>setEditingDuration({...editingDuration,value:event.target.value,error:''})}/></label>
        <p id="movie-duration-help">秒＋コマ：2＋0 ／ コマ数：48 F ／ 秒：2秒</p>
        {editingDuration.error&&<p role="alert" className="movie-duration-error">{editingDuration.error}</p>}
        <div><button type="button" onClick={()=>{setEditingDuration(null);editorRef.current?.focus({preventScroll:true});}}>キャンセル</button><button type="submit">変更</button></div>
      </form>
    </div>}
    <MoviePreviewWindow floating={miniPreview} open={previewWindowOpen} source={canvasRef} frame={frame} locked={workspaceLocked} onClose={()=>setPreviewWindowOpen(false)} onError={message=>{setPreviewWindowOpen(false);setMessage(message);}}/>
  </section></WorkspaceProvider>;
}

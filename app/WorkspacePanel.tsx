'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useExternalWindow } from './ExternalWindowPortal';
import { captureWorkspaceWindows, LEGACY_WORKSPACE_STORAGE_KEY, prepareWorkspaceWindowRestore, readWorkspaceSnapshot, WORKSPACE_RESTORE_EVENT, WORKSPACE_SAVED_EVENT, WORKSPACE_STORAGE_KEY, type PanelPosition, type PanelPositions, type WorkspaceSnapshot } from './workspace-state';
import './workspace.css';

type Workspace = {
  locked: boolean;
  positions: PanelPositions;
  setPosition: (id: string, position: PanelPosition | null) => void;
  bounds: () => { top: number; width: number; height: number };
  activate: (id: string) => void;
  active: string;
  resetRevision: number;
  restoredWindows: WorkspaceSnapshot['windows'];
  restoreWindow: (id: string) => boolean;
};
const WorkspaceContext = createContext<Workspace | null>(null);
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(Math.max(min, max), value));

function fitPosition(position: PanelPosition, bounds: ReturnType<Workspace['bounds']>): PanelPosition {
  const width = clamp(position.width, 150, bounds.width - 12);
  const height = clamp(position.height, 120, bounds.height - bounds.top - 12);
  return { width, height, x: clamp(position.x, 6, bounds.width - width - 6), y: clamp(position.y, bounds.top + 4, bounds.height - height - 6) };
}

export function useMovieWorkspace(locked: boolean, root: RefObject<HTMLElement | null>) {
  const [positions, setPositions] = useState<PanelPositions>({});
  const [active, setActive] = useState('');
  const [resetRevision,setResetRevision]=useState(0);
  const [restoredWindows,setRestoredWindows]=useState<WorkspaceSnapshot['windows']>({});
  const previousLocked=useRef(locked);
  const restoreRevision=useRef(0);
  const pendingRestores=useRef(new Set<string>());
  const restoreWindow=useCallback((id:string)=>pendingRestores.current.delete(id),[]);
  const bounds = () => ({ top: Math.max(0, root.current?.getBoundingClientRect().top ?? 0), width: window.innerWidth, height: window.innerHeight });
  useEffect(() => {
    let alive=true,animation=0;
    const revision=restoreRevision.current;
    void (async()=>{
      let stored:WorkspaceSnapshot;
      try {
        const saved=await window.ssoDesktop?.readWorkspace?.();
        stored=readWorkspaceSnapshot(saved??JSON.parse(localStorage.getItem(WORKSPACE_STORAGE_KEY)??localStorage.getItem(LEGACY_WORKSPACE_STORAGE_KEY)??'{}'));
      } catch {
        try { stored=readWorkspaceSnapshot(JSON.parse(localStorage.getItem(WORKSPACE_STORAGE_KEY)??localStorage.getItem(LEGACY_WORKSPACE_STORAGE_KEY)??'{}')); }
        catch { stored=readWorkspaceSnapshot(null); }
      }
      if(!alive||restoreRevision.current!==revision)return;
      animation=requestAnimationFrame(()=>{
        if(!alive||restoreRevision.current!==revision)return;
        const clean = Object.fromEntries(Object.entries(stored.positions).map(([id, position]) => [id, fitPosition(position, bounds())]));
        setPositions(clean);
        prepareWorkspaceWindowRestore(stored.windows);
        pendingRestores.current=new Set(Object.keys(stored.windows));
        setRestoredWindows(stored.windows);
        window.dispatchEvent(new CustomEvent<WorkspaceSnapshot>(WORKSPACE_RESTORE_EVENT,{detail:{...stored,positions:clean}}));
      });
    })();
    return () => {alive=false;cancelAnimationFrame(animation);};
    // The saved layout is restored once for this workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const saveStartupLayout = useCallback(async (fromLock = false) => {
    restoreRevision.current++;
    const snapshot = readWorkspaceSnapshot({ version: 1, positions, windows: captureWorkspaceWindows() });
    let saved = false;
    try {
      if (window.ssoDesktop?.saveWorkspace) saved = await window.ssoDesktop.saveWorkspace(snapshot);
      else {
        localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(snapshot));
        saved = true;
      }
      if (saved) {
        try { localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(snapshot)); } catch { /* The native save is still valid. */ }
      }
    } catch { /* Report the failure through the workspace status. */ }
    window.dispatchEvent(new CustomEvent(WORKSPACE_SAVED_EVENT, { detail: { saved, fromLock } }));
  }, [positions]);
  useEffect(() => {
    const justLocked = locked && !previousLocked.current;
    previousLocked.current = locked;
    if (justLocked) void saveStartupLayout(true);
  }, [locked, saveStartupLayout]);
  useEffect(() => {
    const keepVisible = () => setPositions(current => Object.fromEntries(Object.entries(current).map(([id, position]) => [id, fitPosition(position, bounds())])));
    window.addEventListener('resize', keepVisible); return () => window.removeEventListener('resize', keepVisible);
    // Resize reads the current root rectangle rather than retaining a viewport size.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const workspace: Workspace = {
    locked, positions, active, bounds, activate: setActive,resetRevision,restoredWindows,restoreWindow,
    setPosition(id, position) {
      if (locked) return;
      restoreRevision.current++;
      setPositions(current => { const next = { ...current }; if (position) next[id] = fitPosition(position, bounds()); else delete next[id]; return next; });
      setActive(id);
    },
  };
  return { workspace, saveStartupLayout, reset: () => { if (!locked) {restoreRevision.current++;pendingRestores.current.clear();prepareWorkspaceWindowRestore({});setPositions({});setResetRevision(value=>value+1);} } };
}

export function WorkspaceProvider({ value, children }: { value: Workspace; children: ReactNode }) {
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

type Gesture = { pointerId: number; kind: 'move' | 'resize'; x: number; y: number; position: PanelPosition; moved: boolean; native:boolean };
export default function WorkspacePanel({ id, title, className = '', ariaLabel, as: Tag = 'section', children }: { id: string; title: string; className?: string; ariaLabel?: string; as?: 'aside' | 'section' | 'div'; children: ReactNode }) {
  const workspace = useContext(WorkspaceContext);
  const home=useRef<HTMLDivElement>(null);
  const [element,setElement]=useState<HTMLElement|null>(null);
  const [externalOpen,setExternalOpen]=useState(false);
  const [popupBounds,setPopupBounds]=useState({width:700,height:650,left:70,top:70});
  const [error,setError]=useState('');
  const gesture = useRef<Gesture | null>(null);
  const position = workspace?.positions[id];
  const enabled=!!workspace;
  const resetRevision=workspace?.resetRevision??0;
  const restoredWindows=workspace?.restoredWindows;
  const restoreWindow=workspace?.restoreWindow;
  useLayoutEffect(()=>{if(!enabled)return;const node=document.createElement(Tag);home.current?.appendChild(node);setElement(node);return()=>{node.remove();};},[Tag,enabled]);
  useEffect(()=>{setExternalOpen(false);},[resetRevision]);
  useEffect(()=>{if(restoredWindows?.[id]&&restoreWindow?.(id))setExternalOpen(true);},[id,restoredWindows,restoreWindow]);
  const {childWindow}=useExternalWindow({id,title,open:externalOpen,container:element,home:home.current,locked:workspace?.locked,...popupBounds,context:['tools','color','shapes'].includes(id)?'drawing':'movie',onClose:()=>setExternalOpen(false),onError:setError});
  useLayoutEffect(()=>{
    if(!element||!workspace)return;
    element.className=`workspace-panel ${className}${position&&!externalOpen?' workspace-panel-floating':''}${externalOpen?' workspace-panel-native':''}`;
    element.setAttribute('aria-label',ariaLabel??title+'パネル');element.dataset.workspacePanel=id;element.dataset.detached=String(externalOpen||!!position);element.dataset.nativeDetached=String(externalOpen);element.dataset.workspaceLocked=String(workspace.locked);
    element.style.cssText=externalOpen?'position:relative;width:100%;height:100%':position?`position:fixed;left:${position.x}px;top:${position.y}px;width:${position.width}px;height:${position.height}px;z-index:${workspace.active===id?85:80}`:'';
  },[element,workspace,className,ariaLabel,title,id,position,externalOpen]);
  const currentPosition = (): PanelPosition => {
    const rect = element!.getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  };
  function detach(){
    if(!workspace||workspace.locked||!element)return;
    const rect=currentPosition(),source=element.ownerDocument.defaultView??window;
    if (source.matchMedia('(pointer:coarse)').matches) {
      workspace.activate(id);
      const large=id==='surface'||id==='timeline';
      workspace.setPosition(id,{x:20,y:Math.max(workspace.bounds().top+8,rect.y-40),
        width:large?source.innerWidth*.88:Math.max(rect.width,224),
        height:large?source.innerHeight*.48:Math.max(336,rect.height)});
      return;
    }
    const width=Math.max(id==='surface'?700:id==='timeline'?900:220,Math.round(rect.width));
    const height=Math.max(id==='surface'?500:id==='timeline'?320:420,Math.round(rect.height));
    setPopupBounds({width,height,left:Math.round(source.screenX+rect.x+30),top:Math.round(source.screenY+rect.y+50)});setError('');setExternalOpen(true);
  }
  function start(event: ReactPointerEvent<HTMLButtonElement>, kind: Gesture['kind']) {
    if (!workspace || workspace.locked || event.button !== 0) return;
    event.preventDefault(); event.stopPropagation(); workspace.activate(id);
    const native=!!childWindow;
    gesture.current = { pointerId: event.pointerId, kind, x: native?event.screenX:event.clientX, y: native?event.screenY:event.clientY, position: native?{x:childWindow!.screenX,y:childWindow!.screenY,width:childWindow!.outerWidth,height:childWindow!.outerHeight}:currentPosition(), moved: false,native };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: ReactPointerEvent<HTMLButtonElement>) {
    const active = gesture.current; if (!workspace || workspace.locked || !active || active.pointerId !== event.pointerId) return;
    const dx = (active.native?event.screenX:event.clientX) - active.x, dy = (active.native?event.screenY:event.clientY) - active.y;
    if (!active.moved && Math.hypot(dx, dy) < 4) return;
    active.moved = true; event.preventDefault(); event.stopPropagation();
    if(active.native){if(active.kind==='move')childWindow?.moveTo(active.position.x+dx,active.position.y+dy);else childWindow?.resizeTo(active.position.width+dx,active.position.height+dy);}
    else workspace.setPosition(id, active.kind === 'move' ? { ...active.position, x: active.position.x + dx, y: active.position.y + dy } : { ...active.position, width: active.position.width + dx, height: active.position.height + dy });
  }
  function finish(event: ReactPointerEvent<HTMLButtonElement>) {
    if (gesture.current?.pointerId !== event.pointerId) return;
    gesture.current = null; event.stopPropagation();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  if (!workspace) return <Tag className={className} aria-label={ariaLabel}>{children}</Tag>;
  const detached=externalOpen||!!position;
  const dock=()=>{if(externalOpen)setExternalOpen(false);else workspace.setPosition(id,null);};
  const content=<>
    <header className="workspace-panel-header" onKeyDown={event=>event.stopPropagation()}>
      <button type="button" className="workspace-panel-handle" aria-label={`${title}パネルを移動`} disabled={workspace.locked} title={workspace.locked ? '上部の「ワークスペースを固定」を解除すると移動できます' : 'ドラッグして分離・移動 · 矢印キーで移動 · Escapeで元の位置'} onPointerDown={event => start(event, 'move')} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={event => {
        if (workspace.locked) return;
        const step = event.shiftKey ? 30 : 10, dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0, dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
        if (dx || dy) { event.preventDefault(); event.stopPropagation(); if(childWindow)childWindow.moveBy(dx,dy);else{const current = currentPosition(); workspace.setPosition(id, { ...current, x: current.x + dx, y: current.y + dy });} }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dock(); }
      }}><span aria-hidden="true">⠿</span><span>{title}</span></button>
      <button type="button" className="workspace-panel-dock" disabled={workspace.locked} aria-label={`${title}パネルを${detached ? '元の位置へ戻す' : '分離'}`} title={detached ? '元の位置へ戻す' : '別ウィンドウへ分離'} onClick={event => { event.stopPropagation();if(detached)dock();else detach(); }}>{detached ? '戻す' : '分離'}</button>
    </header>
    <div className="workspace-panel-body">{children}</div>
    {position&&!externalOpen && <button type="button" className="workspace-panel-resize" disabled={workspace.locked} aria-label={`${title}パネルのサイズを変更`} title="ドラッグしてパネルのサイズを変更" onPointerDown={event => start(event, 'resize')} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} />}
  </>;
  return <div ref={home} className={`workspace-panel-slot${externalOpen?' workspace-panel-away':''}`} data-home-panel={id} onPointerDownCapture={()=>{if(position||externalOpen)workspace.activate(id);}}>
    {externalOpen&&<div className="workspace-panel-placeholder"><span>{title} · 別ウィンドウに表示中</span><button type="button" disabled={workspace.locked} aria-label={`${title}パネルを元の位置へ戻す`} onClick={dock}>戻す</button></div>}
    {error&&<p role="status" className="workspace-panel-error">{error}</p>}
    {element?createPortal(content,element):null}
  </div>;
}

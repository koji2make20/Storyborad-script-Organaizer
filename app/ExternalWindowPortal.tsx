'use client';

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { registerWorkspaceWindow, unregisterWorkspaceWindow, takeWorkspaceWindowRestore } from './workspace-state';
import './workspace.css';

type Options={id:string;title:string;open:boolean;container:HTMLElement|null;home:HTMLElement|null;onClose:()=>void;onError?:(message:string)=>void;width?:number;height?:number;left?:number;top?:number;locked?:boolean;context?:'movie'|'drawing'};
const copiedData=['data-mode','data-movie-view','data-drawing-inline','data-drawing-camera-active','data-drawing-owner'];
function absoluteCssUrls(css:string,base:string){
  return css.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi,(match,_quote:string,value:string)=>{
    if(!value||/^(?:data:|blob:|https?:|#|\/\/)/i.test(value))return match;
    try{return `url("${new URL(value,base).href.replaceAll('"','%22')}")`;}catch{return match;}
  });
}

function mirrorKeyboard(source:Window,child:Window){
  const childDocument=child.document;
  const key=(event:KeyboardEvent)=>{
    const forwarded=new KeyboardEvent(event.type,{key:event.key,code:event.code,location:event.location,ctrlKey:event.ctrlKey,shiftKey:event.shiftKey,altKey:event.altKey,metaKey:event.metaKey,repeat:event.repeat,isComposing:event.isComposing,bubbles:true,cancelable:true});
    Object.defineProperties(forwarded,{target:{value:event.target},ssoWorkspaceWindow:{value:true}});
    source.dispatchEvent(forwarded);
    if(forwarded.defaultPrevented){event.preventDefault();event.stopImmediatePropagation();}
  };
  const paste=(event:ClipboardEvent)=>{
    const forwarded=new ClipboardEvent('paste',{clipboardData:event.clipboardData,bubbles:true,cancelable:true});
    Object.defineProperties(forwarded,{target:{value:event.target},ssoWorkspaceWindow:{value:true}});
    source.dispatchEvent(forwarded);
    if(forwarded.defaultPrevented){event.preventDefault();event.stopImmediatePropagation();}
  };
  const blur=()=>source.dispatchEvent(new Event('blur'));
  childDocument.addEventListener('keydown',key,true);childDocument.addEventListener('keyup',key,true);childDocument.addEventListener('paste',paste,true);child.addEventListener('blur',blur);
  return()=>{childDocument.removeEventListener('keydown',key,true);childDocument.removeEventListener('keyup',key,true);childDocument.removeEventListener('paste',paste,true);child.removeEventListener('blur',blur);};
}

/** Move a stable portal container between documents, keeping the React tree and canvas alive. */
export function useExternalWindow(options:Options){
  const callbacks=useRef(options);callbacks.current=options;
  const windowRef=useRef<Window|null>(null);
  const [childWindow,setChildWindow]=useState<Window|null>(null);
  const {id,title,open,container,home,width=700,height=650,left,top,context='movie'}=options;
  useLayoutEffect(()=>{
    if(!container||!home||!open)return;
    const source=window;
    let child:Window|null=null,closing=false,cleanBridge:()=>void=()=>{},cleanContext:()=>void=()=>{};
    const observers:MutationObserver[]=[];
    const layoutChanged=()=>source.dispatchEvent(new Event('sso:workspace-layout-change'));
    const restore=()=>{if(home.isConnected)home.appendChild(container);else source.document.createDocumentFragment().appendChild(container);layoutChanged();};
    try{
      const restored=takeWorkspaceWindowRestore(id);
      const x=Math.round(restored?.left??left??source.screenX+70),y=Math.round(restored?.top??top??source.screenY+70);
      child=source.open('about:blank','sso-workspace-'+id,`popup=yes,width=${Math.max(180,Math.round(restored?.width??width))},height=${Math.max(160,Math.round(restored?.height??height))},left=${x},top=${y}`);
      if(!child)throw new Error('別ウィンドウを開けませんでした。分離をもう一度お試しください。');
      const doc=child.document;doc.title=title;doc.documentElement.lang='ja';doc.body.dataset.workspaceWindow=id;doc.body.className='workspace-window-body';
      const base=doc.createElement('base');base.href=source.document.baseURI;doc.head.appendChild(base);
      const styles=()=>{
        doc.head.querySelectorAll('[data-workspace-style-copy]').forEach(node=>node.remove());
        for(const sheet of Array.from(source.document.styleSheets)){
          if(sheet.disabled)continue;
          try{
            // about:blank resource loading can be delayed by interception. Reuse rules already loaded by the editor.
            const style=doc.createElement('style');style.dataset.workspaceStyleCopy='';style.dataset.sourceHref=sheet.href??'';
            style.textContent=absoluteCssUrls(Array.from(sheet.cssRules,rule=>rule.cssText).join('\n'),sheet.href??source.document.baseURI);
            if(sheet.media.mediaText)style.media=sheet.media.mediaText;doc.head.appendChild(style);
          }catch{
            const owner=sheet.ownerNode;
            if(owner&&owner.nodeType===1){const clone=owner.cloneNode(true) as HTMLElement;clone.dataset.workspaceStyleCopy='';if(owner.nodeName==='LINK')(clone as HTMLLinkElement).href=(owner as HTMLLinkElement).href;doc.head.appendChild(clone);}
          }
        }
      };
      styles();const headObserver=new MutationObserver(styles);headObserver.observe(source.document.head,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['href','media','disabled']});observers.push(headObserver);
      const contextObservers:MutationObserver[]=[];
      const contextChanged=()=>{
        contextObservers.splice(0).forEach(observer=>observer.disconnect());
        const parked=doc.createDocumentFragment();parked.appendChild(container);doc.body.replaceChildren();
        const ancestors:HTMLElement[]=[];let ancestor=home.parentElement;
        while(ancestor&&ancestor!==home.ownerDocument.body){ancestors.unshift(ancestor);ancestor=ancestor.parentElement;}
        let host:HTMLElement=doc.body;
        for(const original of ancestors){
          const clone=doc.createElement(original.tagName.toLowerCase());
          // A nested detached panel must keep following the real movie editor after its parent docks.
          const live=original.classList.contains('movie-editor')?source.document.querySelector<HTMLElement>('.movie-editor')??original:original;
          const sync=()=>{clone.className=live.className;for(const name of copiedData){const value=live.getAttribute(name);if(value===null)clone.removeAttribute(name);else clone.setAttribute(name,value);}clone.style.cssText='display:contents';for(let i=0;i<live.style.length;i++){const property=live.style[i];if(property.startsWith('--'))clone.style.setProperty(property,live.style.getPropertyValue(property));}};
          sync();const observer=new MutationObserver(sync);observer.observe(live,{attributes:true,attributeFilter:['class','style',...copiedData]});contextObservers.push(observer);host.appendChild(clone);host=clone;
        }
        if(!ancestors.some(node=>node.classList.contains('movie-editor'))){const wrapper=doc.createElement('section');wrapper.className='movie-editor workspace-window-context';wrapper.style.display='contents';host.appendChild(wrapper);host=wrapper;}
        if(context==='drawing'&&!ancestors.some(node=>node.classList.contains('drawing-dialog'))){const inline=doc.createElement('section'),dialog=doc.createElement('div');inline.className='drawing-inline';inline.style.display='contents';dialog.className='drawing-dialog';dialog.style.display='contents';host.appendChild(inline);inline.appendChild(dialog);host=dialog;}
        const mount=doc.createElement('div');mount.className='workspace-window-mount';host.appendChild(mount);mount.appendChild(container);
      };
      contextChanged();layoutChanged();source.addEventListener('sso:workspace-layout-change',contextChanged);
      cleanContext=()=>{source.removeEventListener('sso:workspace-layout-change',contextChanged);contextObservers.splice(0).forEach(observer=>observer.disconnect());};
      cleanBridge=mirrorKeyboard(source,child);
      const externalClose=()=>{if(closing)return;closing=true;unregisterWorkspaceWindow(id,child);cleanContext();restore();windowRef.current=null;setChildWindow(null);callbacks.current.onClose();};
      child.addEventListener('beforeunload',externalClose);
      windowRef.current=child;registerWorkspaceWindow(id,child);setChildWindow(child);
      source.ssoDesktop?.setWorkspaceWindowLocked?.(id,!!callbacks.current.locked);
      doc.body.dataset.workspaceReady='false';
      source.requestAnimationFrame(()=>{if(closing||child?.closed)return;layoutChanged();source.requestAnimationFrame(()=>{if(!closing&&child&&!child.closed)doc.body.dataset.workspaceReady='true';});});
      child.focus();
      return()=>{closing=true;unregisterWorkspaceWindow(id,child);child?.removeEventListener('beforeunload',externalClose);cleanContext();cleanBridge();observers.forEach(observer=>observer.disconnect());restore();windowRef.current=null;setChildWindow(null);if(child&&!child.closed)child.close();};
    }catch(error){
      closing=true;unregisterWorkspaceWindow(id,child);cleanContext();cleanBridge();observers.forEach(observer=>observer.disconnect());restore();if(child&&!child.closed)child.close();windowRef.current=null;setChildWindow(null);callbacks.current.onError?.(error instanceof Error?error.message:'別ウィンドウを開けませんでした。');callbacks.current.onClose();
    }
  },[id,title,open,container,home,width,height,left,top,context]);
  useLayoutEffect(()=>{if(childWindow&&!childWindow.closed)window.ssoDesktop?.setWorkspaceWindowLocked?.(id,!!options.locked);},[childWindow,id,options.locked]);
  return {childWindow,windowRef};
}

type Props=Omit<Options,'container'|'home'>&{children:ReactNode};
export default function ExternalWindowPortal({children,...options}:Props){
  const homeRef=useRef<HTMLDivElement>(null),[container,setContainer]=useState<HTMLDivElement|null>(null);
  useLayoutEffect(()=>{const node=document.createElement('div');node.className='workspace-external-content';setContainer(node);return()=>{node.remove();};},[]);
  useExternalWindow({...options,container,home:homeRef.current});
  return <div ref={homeRef} className="workspace-external-home" hidden>{container&&options.open?createPortal(children,container):null}</div>;
}

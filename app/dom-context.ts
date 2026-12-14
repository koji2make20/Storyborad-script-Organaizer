/** DOM nodes can belong to a native workspace window rather than the opener realm. */
export function eventElement(event: { target: EventTarget | null }): Element | null {
  const target=event.target as Node|null;
  return target?.nodeType===1?target as Element:null;
}
export function focusedElement(root:Element|null|undefined):Element|null {
  return root?.ownerDocument.activeElement??null;
}
export function isExternalWorkspaceEvent(event:Event):boolean {
  return (event as Event&{ssoWorkspaceWindow?:boolean}).ssoWorkspaceWindow===true;
}

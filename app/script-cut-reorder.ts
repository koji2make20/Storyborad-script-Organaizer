import type { MediaCut } from './media-model';

type Boundary = { id:string; name:string; line:number; trimRows?:number; frames?:number; manual?:boolean; locked?:boolean };
type Divider = { id:string; line:number; color:string; text:string };
type Script = { action:string; dialogue:string; sceneText:string; firstCutName:string; firstCutTrimRows?:number; cuts:Boundary[]; sceneDividers:Divider[]; partDividers:Divider[] };

/** Move complete script rows together with their cut, including the implicit first cut. */
export function reorderScriptCut(script:Script, before:MediaCut[], cutId:string, targetIndex:number, newId:()=>string=()=>crypto.randomUUID()) {
  const index=before.findIndex(cut=>cut.id===cutId);
  if(index<0||!Number.isFinite(targetIndex)||before.some(cut=>cut.end<cut.start))return null;
  const destination=Math.max(0,Math.min(before.length-1,Math.round(targetIndex)));
  if(index===destination)return null;
  const ordered=[...before], [moved]=ordered.splice(index,1);ordered.splice(destination,0,moved);
  const cutIdMap:Record<string,string>=Object.fromEntries(before.map(cut=>[cut.id,cut.id]));
  if(ordered[0].id!=='first'){cutIdMap.first=newId();cutIdMap[ordered[0].id]='first';}
  const rowMap:Record<number,number>={}, starts=new Map<string,number>();
  let row=0;
  for(const cut of ordered){starts.set(cut.id,row);for(let old=cut.start;old<cut.end;old++)rowMap[old]=row++;if(cut.start===cut.end)row++;}
  const oldEnd=Math.max(0,...before.map(cut=>cut.end));
  const boundary=(cut:MediaCut):Boundary=>cut.id==='first'?{id:'first',name:script.firstCutName,line:0,trimRows:script.firstCutTrimRows??0}:script.cuts.find(item=>item.id===cut.id)??{id:cut.id,name:cut.name,line:cut.start,trimRows:0};
  const dialogueRows=script.dialogue.split('\n');let speaker='';
  for(const cut of before){
    let first=true;
    for(let i=cut.start+(boundary(cut).trimRows??0);i<cut.end;i++){
      const line=dialogueRows[i]??'',tag=line.match(/^\s*[［\[]([^\]］]+)[\]］]/);
      if(tag)speaker=tag[1].trim();
      if(!line.trim())continue;
      if(first&&!tag)dialogueRows[i]=`[${speaker||' '}]${line}`;
      first=false;
    }
  }
  const reorderText=(text:string,source=text.split('\n'))=>{
    const rows=ordered.flatMap(cut=>Array.from({length:Math.max(1,cut.end-cut.start)},(_,i)=>source[cut.start+i]??''));
    return rows.concat(source.slice(oldEnd)).join('\n');
  };
  const remapDividers=(dividers:Divider[])=>dividers.map(divider=>({...divider,line:rowMap[divider.line]??Math.max(0,divider.line+row-oldEnd)})).sort((a,b)=>a.line-b.line);
  return {
    action:reorderText(script.action),dialogue:reorderText(script.dialogue,dialogueRows),sceneText:reorderText(script.sceneText),
    firstCutName:ordered[0].name,firstCutTrimRows:boundary(ordered[0]).trimRows??0,
    cuts:ordered.slice(1).map(cut=>({...boundary(cut),id:cutIdMap[cut.id],name:cut.name,line:starts.get(cut.id)!})),
    sceneDividers:remapDividers(script.sceneDividers),partDividers:remapDividers(script.partDividers),
    orderedIds:ordered.map(cut=>cut.id),cutIdMap,rowMap,
  };
}

import type { DialogueBoardPosition, MediaCut } from './media-model';

type Boundary={id:string;line:number};
type Divider={line:number};
export type CutText={action:string;dialogue:string};
type Script<C extends Boundary,D extends Divider>={action:string;dialogue:string;sceneText:string;cuts:C[];sceneDividers:D[];partDividers:D[]};
const rows=(text:string)=>text.replace(/\r\n?/g,'\n').split('\n');
function cutRows(text:string,cut:Pick<MediaCut,'start'|'end'>){const source=rows(text);return Array.from({length:Math.max(0,cut.end-cut.start)},(_,i)=>source[cut.start+i]??'');}
export function scriptCutText(script:CutText,cut:Pick<MediaCut,'start'|'end'>):CutText {
  return {action:cutRows(script.action,cut).join('\n'),dialogue:cutRows(script.dialogue,cut).join('\n')};
}

/** Match intact cues around an edit; pair replacements within each unmatched span. */
function matchRows(before:string[],after:string[]){
  const matched=new Map<number,number>();let prefix=0,suffix=0;
  while(prefix<Math.min(before.length,after.length)&&before[prefix]===after[prefix]){matched.set(prefix,prefix);prefix++;}
  while(suffix<Math.min(before.length,after.length)-prefix&&before[before.length-1-suffix]===after[after.length-1-suffix]){matched.set(before.length-1-suffix,after.length-1-suffix);suffix++;}
  const oldEnd=before.length-suffix,newEnd=after.length-suffix,n=oldEnd-prefix,m=newEnd-prefix;
  if(n*m<=1000000){
    const table=Array.from({length:n+1},()=>new Uint32Array(m+1));
    for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)table[i][j]=before[prefix+i]===after[prefix+j]?table[i+1][j+1]+1:Math.max(table[i+1][j],table[i][j+1]);
    let i=0,j=0;while(i<n&&j<m){if(before[prefix+i]===after[prefix+j]){matched.set(prefix+i,prefix+j);i++;j++;}else if(table[i+1][j]>=table[i][j+1])i++;else j++;}
  }
  const anchors=[[-1,-1],...Array.from(matched).sort(([a],[b])=>a-b),[before.length,after.length]];
  for(let k=1;k<anchors.length;k++){
    const [oldStart,newStart]=anchors[k-1],[oldStop,newStop]=anchors[k];
    const oldCues=Array.from({length:oldStop-oldStart-1},(_,i)=>oldStart+i+1).filter(i=>before[i].trim());
    const newCues=Array.from({length:newStop-newStart-1},(_,i)=>newStart+i+1).filter(i=>after[i].trim());
    oldCues.slice(0,newCues.length).forEach((row,i)=>matched.set(row,newCues[i]));
  }
  return matched;
}

/** Replace only this cut's text, keeping a row for every existing cut and preserving cue times. */
export function replaceScriptCutText<C extends Boundary,D extends Divider>(script:Script<C,D>,cut:Pick<MediaCut,'id'|'start'|'end'>,edit:CutText,dialogueStarts:Record<string,number>, dialogueBoardPositions:Record<string,DialogueBoardPosition> = {}, dialogueDurations:Record<string,number> = {}){
  if(cut.start<0||cut.end<cut.start||!Number.isInteger(cut.start)||!Number.isInteger(cut.end))return null;
  const before=scriptCutText(script,cut),next={action:rows(edit.action).join('\n'),dialogue:rows(edit.dialogue).join('\n')};
  if(before.action===next.action&&before.dialogue===next.dialogue)return null;
  const oldLength=cut.end-cut.start,newLength=Math.max(oldLength,rows(next.action).length,rows(next.dialogue).length,1),delta=newLength-oldLength;
  const replace=(text:string,value:string,changed:boolean)=>{
    if(!changed&&!delta)return text;
    const source=rows(text);while(source.length<cut.end)source.push('');
    const replacement=changed?rows(value):cutRows(text,cut);while(replacement.length<newLength)replacement.push('');
    source.splice(cut.start,oldLength,...replacement);return source.join('\n');
  };
  const beforeDialogue=cutRows(script.dialogue,cut),afterDialogue=next.dialogue===before.dialogue?[...beforeDialogue]:rows(next.dialogue);
  while(afterDialogue.length<newLength)afterDialogue.push('');
  const matched = matchRows(beforeDialogue, afterDialogue);
  const remapRow = (row: number) => {
    if (row < cut.start) return row;
    if (row >= cut.end) return row + delta;
    const mapped = matched.get(row - cut.start);
    return mapped !== undefined && afterDialogue[mapped]?.trim() ? cut.start + mapped : undefined;
  };
  const scene=rows(script.sceneText);if(delta){while(scene.length<cut.end)scene.push('');scene.splice(cut.end,0,...Array(delta).fill(''));}
  const shift=<T extends Divider>(items:T[])=>delta?items.map(item=>item.line>=cut.end?{...item,line:item.line+delta}:item):items;
  return {
    action:replace(script.action,next.action,before.action!==next.action),dialogue:replace(script.dialogue,next.dialogue,before.dialogue!==next.dialogue),
    sceneText:delta?scene.join('\n'):script.sceneText,
    cuts:delta?script.cuts.map(item=>item.id!==cut.id&&item.line>=cut.end?{...item,line:item.line+delta}:item):script.cuts,
    sceneDividers:shift(script.sceneDividers),partDividers:shift(script.partDividers),dialogueStarts:remapDialogueRows(dialogueStarts, remapRow),
    dialogueBoardPositions:remapDialogueRows(dialogueBoardPositions, remapRow),
    dialogueDurations:remapDialogueRows(dialogueDurations, remapRow),
  };
}

export function remapDialogueRows<T>(values: Record<string, T>, mapRow: (row: number) => number | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(values).flatMap(([key, value]) => {
    const match = key.match(/^row-(\d+)$/);
    if (!match) return [[key, value]];
    const row = mapRow(Number(match[1]));
    return row === undefined ? [] : [['row-' + row, value]];
  }));
}

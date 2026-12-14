import type {MediaCut} from './media-model';
export type DialogueTiming={key:string;body:string;sourceCutId:string;startFrame:number;endFrame:number};
export type DialogueOverflow={row:number;start:number;end:number};
/** Character ranges use the same cue timing as the movie, including a moved start. */
export function dialogueOverflowRanges(text:string,cuts:MediaCut[],timings:DialogueTiming[],measure:(text:string)=>number):DialogueOverflow[]{
 const rows=text.split('\n'),offsets:number[]=[];let offset=0;for(const row of rows){offsets.push(offset);offset+=row.length+1;}
 const ranges:DialogueOverflow[]=[];
 for(const cue of timings){
  const match=cue.key.match(/^row-(\d+)$/),cut=cuts.find(c=>c.id===cue.sourceCutId);if(!match||!cut||cue.endFrame<=cut.globalStart+cut.frames)continue;
  const row=Number(match[1]),line=rows[row];if(line===undefined||!cue.body)continue;
  const tag=line.match(/^\s*[［\[][^\]］]+[\]］]\s*/),from=tag?tag[0].length:Math.max(0,line.search(/\S/));
  const bodyStart=line.indexOf(cue.body,from);if(bodyStart<0)continue;
  const chars=Array.from(cue.body),weight=measure(cue.body);let length=0,first=-1;
  for(let index=0;index<chars.length;index++){
   const characterStart=length;length+=chars[index].length;
   const fraction=weight>0?Math.max(0,Math.min(1,measure(cue.body.slice(0,length))/weight)):(index+1)/chars.length;
   if(cue.startFrame+(cue.endFrame-cue.startFrame)*fraction>cut.globalStart+cut.frames+1e-7){first=characterStart;break;}
  }
  if(first>=0)ranges.push({row,start:offsets[row]+bodyStart+first,end:offsets[row]+bodyStart+cue.body.length});
 }
 const merged:DialogueOverflow[]=[];for(const range of ranges.sort((a,b)=>a.start-b.start)){const previous=merged.at(-1);if(previous&&previous.row===range.row&&range.start<=previous.end)previous.end=Math.max(previous.end,range.end);else merged.push({...range});}return merged;
}

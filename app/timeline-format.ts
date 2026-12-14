export type CutDurationMode = 'secondsFrames' | 'frames' | 'seconds';
const FPS=24;
export function formatCutDuration(frames:number,mode:CutDurationMode='secondsFrames'):string {
  const count=Math.max(0,Math.round(Number.isFinite(frames)?frames:0));
  if(mode==='frames')return `${count} F`;
  if(mode==='seconds')return `${Number((count/FPS).toFixed(3))}秒`;
  return `${Math.floor(count/FPS)}＋${count%FPS}`;
}
/** A bare value uses the selected display unit; explicit seconds+frames always works. */
export function parseCutDuration(value:string,mode:CutDurationMode='secondsFrames'):number|null {
  const source=value.normalize('NFKC').replaceAll(/\s/g,'').toLowerCase();
  let frames:number;
  const pair=source.match(/^(\d+)\+(\d+)$/);
  if(pair)frames=Number(pair[1])*FPS+Number(pair[2]);
  else if(/^\d+(?:f|frames?|コマ)$/.test(source))frames=Number(source.replace(/(?:f|frames?|コマ)$/,''));
  else if(/^\d+(?:\.\d+)?(?:s|sec|秒)$/.test(source))frames=Math.round(Number(source.replace(/(?:s|sec|秒)$/,''))*FPS);
  else if(mode==='frames'&&/^\d+$/.test(source))frames=Number(source);
  else if(mode!=='frames'&&/^\d+(?:\.\d+)?$/.test(source))frames=Math.round(Number(source)*FPS);
  else return null;
  return Number.isSafeInteger(frames)&&frames>0?frames:null;
}

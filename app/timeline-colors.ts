export type TimelinePalette={hue:number;background:string;border:string;text:string};
const palette=(hue:number,saturation:number):TimelinePalette=>({hue,background:`hsl(${hue} ${saturation}% 88%)`,border:`hsl(${hue} ${saturation}% 43%)`,text:`hsl(${hue} ${saturation}% 22%)`});

/** Keep the speaker's hue while giving text enough contrast against a light block. */
export function dialogueTimelinePalette(color:string):TimelinePalette {
  const source=color.trim(),short=source.match(/^#([\da-f])([\da-f])([\da-f])$/i),full=source.match(/^#([\da-f]{2})([\da-f]{2})([\da-f]{2})(?:[\da-f]{2})?$/i);
  const rgb=full?full.slice(1,4).map(value=>parseInt(value,16)/255):short?short.slice(1,4).map(value=>parseInt(value+value,16)/255):null;
  if(!rgb)return palette(154,36);
  const [r,g,b]=rgb,max=Math.max(...rgb),min=Math.min(...rgb),delta=max-min,light=(max+min)/2;
  if(!delta)return palette(0,0);
  const hue=Math.round((max===r?(g-b)/delta+(g<b?6:0):max===g?(b-r)/delta+2:(r-g)/delta+4)*60)%360;
  const saturation=Math.round(Math.min(85,Math.max(28,delta/(1-Math.abs(2*light-1))*100)));
  return palette(hue,saturation);
}

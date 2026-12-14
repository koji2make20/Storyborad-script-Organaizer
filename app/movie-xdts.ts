import type JSZip from 'jszip';
import { isVideoAsset, type DesktopMediaState, type MediaCut } from './media-model';
import {
  activeMovieCue, drawMediaLayers, drawMovieOverlays, getClipCameraOpacity,
  getComposedClipMatrix, prepareMediaImages, prepareMovieFrame, type MovieSubtitle,
} from './movie-render';

type Instruction = { frame: number; data: { id: number; values: string[] }[] };
const instruction = (frame: number, ...values: string[]): Instruction => ({ frame, data: [{ id: 0, values }] });
const HOLD = 'SYMBOL_HYPHEN';
const EMPTY = 'SYMBOL_NULL_CELL';

function trackName(label: string, used: Set<string>) {
  let name = label.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '').slice(0, 60) || '画像';
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
  const base = name;
  for (let suffix = 2; used.has(name.toLowerCase()); suffix++) name = base + '_' + suffix;
  used.add(name.toLowerCase());
  return name;
}

function dialogueTracks(cues: MovieSubtitle[], duration: number) {
  const tracks: { end: number; frames: Instruction[] }[] = [];
  for (const cue of cues.slice().sort((a, b) => a.startFrame - b.startFrame)) {
    const start = Math.max(0, Math.round(cue.startFrame));
    const end = Math.min(duration, Math.round(cue.endFrame));
    if (end <= start) continue;
    let track = tracks.find(item => item.end <= start);
    if (!track) { track = { end: 0, frames: [] }; tracks.push(track); }
    track.frames.push(instruction(start, cue.speaker, cue.body));
    for (let frame = start + 1; frame < end; frame++) track.frames.push(instruction(frame, HOLD));
    track.end = end;
  }
  return tracks.map(({ frames }, trackNo) => ({ trackNo, frames }));
}

/** The PNG basename is the XDTS cell value, inside the folder named for that track. */
export async function writeMovieXdts(
  root: JSZip, base: string, cutCodes: string[], media: DesktopMediaState,
  cuts: MediaCut[], subtitleSections: MovieSubtitle[][], speakerColors: Record<string, string>,
) {
  const layers = media.layers.filter(layer => layer.visible);
  const assets = new Map(media.assets.map(asset => [asset.id, asset]));
  const clips = media.clips.filter(clip => layers.some(layer => layer.id === clip.layerId) && assets.has(clip.assetId));
  await prepareMediaImages({ ...media, layers, clips });
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('XDTSの画像を作成できませんでした。');
  const png = () => new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('XDTSのPNGを作成できませんでした。')), 'image/png'));

  const folders = new Set<string>();
  for (const [cutIndex, cut] of cuts.entries()) {
    const code = cutCodes[cutIndex];
    const folder = trackName('C' + code, folders);
    const dir = root.folder(folder)!;
    const duration = Math.max(1, cut.frames);
    const used = new Set<string>();
    const cellTracks = layers.map(layer => {
      const name = trackName(layer.name, used);
      return {
        name, folder: dir.folder(name)!, frames: [] as Instruction[],
        layer, clips: clips.filter(clip => clip.layerId === layer.id && clip.start < cut.globalStart + cut.frames && clip.start + clip.duration > cut.globalStart),
        last: '', cells: new Map<string, string>(),
      };
    });
    const boardName = trackName('セリフボールド', used);
    const boardTrack = { name: boardName, folder: dir.folder(boardName)!, frames: [] as Instruction[], last: '', cells: new Map<string, string>() };
    const writeCell = async (track: typeof boardTrack, frame: number, signature: string, draw: () => void) => {
      if (!signature) {
        if (track.last || frame === 0) track.frames.push(instruction(frame, EMPTY));
      } else if (signature === track.last) {
        track.frames.push(instruction(frame, HOLD));
      } else {
        let cell = track.cells.get(signature);
        if (!cell) {
          cell = String(track.cells.size + 1);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          draw();
          track.folder.file(cell + '.png', await png());
          track.cells.set(signature, cell);
        }
        track.frames.push(instruction(frame, cell));
      }
      track.last = signature;
    };
    const cues = subtitleSections[cutIndex] ?? [];
    const hasBoards = cues.some(cue => cue.speaker);
    for (let local = 0; local < duration; local++) {
      const frame = cut.globalStart + local;
      const active = cellTracks.map(track => track.clips.filter(clip => frame >= clip.start && frame < clip.start + clip.duration));
      const videos = active.flat().filter(clip => isVideoAsset(assets.get(clip.assetId)));
      if (videos.length) await prepareMovieFrame({ ...media, layers, clips: videos }, frame);
      for (const [index, track] of cellTracks.entries()) {
        const exposures = active[index];
        const signature = exposures.length ? JSON.stringify(exposures.map(clip => {
          const asset = assets.get(clip.assetId)!;
          const matrix = getComposedClipMatrix(media, cuts, clip, frame, asset);
          return [clip.id, matrix.toString(), getClipCameraOpacity(media, cuts, clip, frame), isVideoAsset(asset) ? frame : null];
        })) : '';
        await writeCell(track, local, signature, () => drawMediaLayers(ctx, { ...media, layers: [track.layer], clips: exposures }, frame, 1920, 1080, cuts));
      }
      if (hasBoards) {
        const options = { media, frame, cuts, subtitleSections, speakerColors, showCutNumber: false, showTimecode: false, showSubtitles: false, showDialogueBoard: true };
        const board = activeMovieCue(options);
        await writeCell(boardTrack, local, board?.cue.speaker ? board.key : '', () => drawMovieOverlays(ctx, options));
      }
    }
    const cells = hasBoards ? [...cellTracks, boardTrack] : cellTracks;
    const dialog = dialogueTracks(cues, duration);
    const fields = [{ fieldId: 0, tracks: cells.map(({ frames }, trackNo) => ({ trackNo, frames })) }];
    const timeTableHeaders = [{ fieldId: 0, names: cells.map(track => track.name) }];
    if (dialog.length) {
      fields.push({ fieldId: 3, tracks: dialog });
      timeTableHeaders.push({ fieldId: 3, names: dialog.map((_, index) => index ? 'Dialog ' + (index + 1) : 'Dialog') });
    }
    const name = base + '_' + folder.slice(1);
    const cutNumber = /^\d{1,4}/.exec(code)?.[0] ?? String(cutIndex + 1);
    const xdts = { header: { cut: cutNumber, scene: '1' }, timeTables: [{ name, duration, fields, timeTableHeaders }], version: 5 };
    dir.file(name + '.xdts', 'exchangeDigitalTimeSheet Save Data\n' + JSON.stringify(xdts));
  }
}

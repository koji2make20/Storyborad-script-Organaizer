import { isVideoAsset, cachedAssetImage, loadAssetImage, DEFAULT_TRANSFORM, type DesktopMediaState, type ImageClip, type MediaAsset, type MediaCut } from './media-model';
import { drawMediaLayers, drawMovieOverlays, getClipCameraOpacity, getComposedClipMatrix, getClipTransform, getCutCameraTransform, getLayerCameraTransform, prepareMediaImages, prepareMovieFrame, type MoviePreviewOptions } from './movie-render';

export type OnionSettings = { enabled: boolean; before: number; after: number; opacity: number };
export type OnionCandidate = { clip: ImageClip; sampleFrame: number; direction: 'before' | 'after'; tint: string };
export type OnionSkin = { id: string; src: string; opacity: number; tint?: string };
export type DrawingReferences = { referenceSrc: string; foregroundSrc: string; overlaySrc: string; onionSkins: OnionSkin[] };

/** Only exposures starting in this cut and on the current drawing track qualify. */
export function getOnionCandidates(media: DesktopMediaState, cuts: MediaCut[], frame: number, layerId: string, currentClipId: string | undefined, settings: OnionSettings): OnionCandidate[] {
  if (!settings.enabled || settings.opacity <= 0) return [];
  const cut = cuts.find(item => frame >= item.globalStart && frame < item.globalStart + item.frames);
  const layer = media.layers.find(item => item.id === layerId);
  if (!cut || !layer?.visible) return [];
  const current = media.clips.find(clip => clip.id === currentClipId);
  const anchor = current ? Math.max(cut.globalStart, current.start) : frame;
  const end = cut.globalStart + cut.frames;
  const assets = new Set(media.assets.filter(asset=>!isVideoAsset(asset)).map(asset => asset.id));
  const candidates = media.clips.filter(clip => clip.layerId === layerId && clip.id !== currentClipId && assets.has(clip.assetId) && clip.duration > 0 && clip.start >= cut.globalStart && clip.start < end);
  const before = candidates.filter(clip => clip.start < anchor).sort((a, b) => b.start - a.start).slice(0, Math.max(0, Math.floor(settings.before))).map(clip => ({ clip, sampleFrame: Math.min(end, clip.start + clip.duration) - 1, direction: 'before' as const, tint: '#df5454' }));
  const after = candidates.filter(clip => clip.start > anchor).sort((a, b) => a.start - b.start).slice(0, Math.max(0, Math.floor(settings.after))).map(clip => ({ clip, sampleFrame: clip.start, direction: 'after' as const, tint: '#398cda' }));
  return [...before.reverse(), ...after.reverse()];
}

const tintCache = new Map<string, Promise<MediaAsset>>();
async function tintedAsset(asset: MediaAsset, tint: string): Promise<MediaAsset> {
  const key = `${tint}:${JSON.stringify(asset.frame)}:${asset.src}`;
  const cached = tintCache.get(key);
  if (cached) { const result = await cached; await loadAssetImage(result.src); return result; }
  const promise = (async () => {
    const image = await loadAssetImage(asset.src);
    const canvas = document.createElement('canvas'); canvas.width = asset.width; canvas.height = asset.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0, asset.width, asset.height);
    ctx.globalCompositeOperation = 'source-in'; ctx.fillStyle = tint; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const result = { id: `onion-${crypto.randomUUID()}`, name: 'オニオン表示用', src: canvas.toDataURL('image/png'), width: asset.width, height: asset.height, frame: asset.frame ? { ...asset.frame } : undefined };
    await loadAssetImage(result.src); return result;
  })();
  tintCache.set(key, promise);
  if (tintCache.size > 32) tintCache.delete(tintCache.keys().next().value!);
  try { return await promise; } catch (error) { tintCache.delete(key); throw error; }
}

/** This transient media object is never passed to project storage or export. */
export async function withOnionSkins(media: DesktopMediaState, candidates: OnionCandidate[], frame: number, opacity: number, cuts: MediaCut[] = []): Promise<DesktopMediaState> {
  const assetsById = new Map(media.assets.map(asset => [asset.id, asset]));
  const assets: MediaAsset[] = [];
  const clips: ImageClip[] = [];
  const cutCameras = { ...media.cutCameras }, layerCameras = { ...media.layerCameras };
  for (const candidate of candidates) {
    const original = assetsById.get(candidate.clip.assetId); if (!original) continue;
    const asset = await tintedAsset(original, candidate.tint);
    const transform = getClipTransform(candidate.clip, candidate.sampleFrame - candidate.clip.start);
    assets.push(asset);
    const groupId = `onion-camera-${candidate.clip.id}`;
    cutCameras[groupId] = { transform: getCutCameraTransform(media, cuts, candidate.sampleFrame, candidate.clip.cutGroupId), keyframes: [] };
    layerCameras[`${groupId}|${candidate.clip.layerId}`] = { transform: getLayerCameraTransform(media, cuts, candidate.clip.layerId, candidate.sampleFrame, candidate.clip.cutGroupId), keyframes: [] };
    clips.push({ ...candidate.clip, id: `onion-clip-${candidate.clip.id}`, cutGroupId: groupId, assetId: asset.id, start: frame, duration: 1, transform: { ...transform, opacity: transform.opacity * Math.max(0, Math.min(1, opacity)) }, keyframes: [] });
  }
  return { ...media, cutCameras, layerCameras, assets: [...media.assets, ...assets], clips: [...media.clips, ...clips] };
}

/** Map the composition and neighboring exposures back into the edited image's pixels. */
export async function buildDrawingReferences(media: DesktopMediaState, frame: number, layerId: string, asset: MediaAsset, clip: ImageClip | undefined, candidates: OnionCandidate[], opacity: number, overlays?: MoviePreviewOptions, compositionSpace = false): Promise<DrawingReferences> {
  await prepareMediaImages(media);
  await prepareMovieFrame(media,frame,{interactive:true});
  const target = clip ?? { id: 'new-drawing-reference', assetId: asset.id, layerId, start: frame, duration: 1, transform: { ...DEFAULT_TRANSFORM }, keyframes: [] };
  const cuts = overlays?.cuts ?? [];
  const bounds = asset.frame ?? { x: 0, y: 0, width: asset.width, height: asset.height };
  const matrix = compositionSpace ? new DOMMatrix() : new DOMMatrix().translate(-bounds.x, -bounds.y).multiply(getComposedClipMatrix(media, cuts, target, frame, asset).inverse());
  const canvas = document.createElement('canvas'); canvas.width = compositionSpace ? 1920 : bounds.width; canvas.height = compositionSpace ? 1080 : bounds.height;
  const ctx = canvas.getContext('2d')!;
  const world = document.createElement('canvas'); world.width = 1920; world.height = 1080;
  const worldContext = world.getContext('2d')!;
  const valid = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f].every(Number.isFinite);
  const layerIndex = media.layers.findIndex(layer => layer.id === layerId);
  const reference = (layers: DesktopMediaState['layers']) => {
    worldContext.clearRect(0, 0, world.width, world.height);
    drawMediaLayers(worldContext, { ...media, layers }, frame, 1920, 1080, cuts);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (valid) { ctx.setTransform(matrix); ctx.drawImage(world, 0, 0); }
    return canvas.toDataURL('image/png');
  };
  const referenceSrc = reference(media.layers.filter((_, index) => index < layerIndex));
  const foregroundSrc = reference(media.layers.filter((_, index) => index > layerIndex));
  worldContext.clearRect(0, 0, world.width, world.height);
  if (overlays) drawMovieOverlays(worldContext, overlays);
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (valid) { ctx.setTransform(matrix); ctx.drawImage(world, 0, 0); }
  const overlaySrc = canvas.toDataURL('image/png');
  const onionSkins: OnionSkin[] = [];
  for (const candidate of candidates) {
    const original = media.assets.find(item => item.id === candidate.clip.assetId); if (!original || !valid) continue;
    const tinted = await tintedAsset(original, candidate.tint);
    const image = cachedAssetImage(tinted.src); if (!image) continue;
    const camera = getComposedClipMatrix(media, cuts, candidate.clip, candidate.sampleFrame, original);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
    const combined = matrix.multiply(camera);
    ctx.setTransform(combined); ctx.globalAlpha = Math.max(0, Math.min(1, getClipCameraOpacity(media, cuts, candidate.clip, candidate.sampleFrame)));
    ctx.drawImage(image, 0, 0, original.width, original.height); ctx.globalAlpha = 1;
    onionSkins.push({ id: `onion-${candidate.clip.id}`, src: canvas.toDataURL('image/png'), opacity: Math.max(0, Math.min(1, opacity)) });
  }
  return { referenceSrc, foregroundSrc, overlaySrc, onionSkins };
}

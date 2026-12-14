export type PanelPosition = { x: number; y: number; width: number; height: number };
export type PanelPositions = Record<string, PanelPosition>;
export type WorkspaceWindowBounds = { left: number; top: number; width: number; height: number };
export type WorkspaceSnapshot = { version: 1; positions: PanelPositions; windows: Record<string, WorkspaceWindowBounds> };

export const WORKSPACE_STORAGE_KEY = 'sso-movie-workspace-v371';
export const LEGACY_WORKSPACE_STORAGE_KEY = 'sso-movie-workspace-v364';
export const WORKSPACE_RESTORE_EVENT = 'sso:workspace-restore';
export const WORKSPACE_SAVED_EVENT = 'sso:workspace-saved';
const panelIds = ['surface', 'timeline', 'tools', 'color', 'shapes', 'inspector'];
const windowIds = [...panelIds, 'preview'];
const liveWindows = new Map<string, Window>();
const restoredWindows = new Map<string, WorkspaceWindowBounds>();
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Validate saved coordinates without discarding negative positions on another monitor. */
export function readWorkspaceSnapshot(value: unknown): WorkspaceSnapshot {
  const raw = record(value) ? value : {};
  const positions = raw.version === 1 ? raw.positions : raw;
  const windows = raw.version === 1 ? raw.windows : {};
  const clean: WorkspaceSnapshot = { version: 1, positions: {}, windows: {} };
  if (record(positions)) for (const id of panelIds) {
    const position = positions[id];
    if (!record(position) || !finite(position.x) || !finite(position.y) || !finite(position.width) || !finite(position.height) || position.width <= 0 || position.height <= 0) continue;
    clean.positions[id] = { x: clamp(position.x, -100000, 100000), y: clamp(position.y, -100000, 100000), width: clamp(position.width, 150, 16384), height: clamp(position.height, 120, 16384) };
  }
  if (record(windows)) for (const id of windowIds) {
    const bounds = windows[id];
    if (!record(bounds) || !finite(bounds.left) || !finite(bounds.top) || !finite(bounds.width) || !finite(bounds.height) || bounds.width <= 0 || bounds.height <= 0) continue;
    clean.windows[id] = { left: clamp(bounds.left, -100000, 100000), top: clamp(bounds.top, -100000, 100000), width: clamp(bounds.width, 180, 16384), height: clamp(bounds.height, 160, 16384) };
  }
  return clean;
}

export function registerWorkspaceWindow(id: string, child: Window) {
  if (windowIds.includes(id)) liveWindows.set(id, child);
}
export function unregisterWorkspaceWindow(id: string, child: Window | null) {
  if (liveWindows.get(id) === child) liveWindows.delete(id);
}
export function captureWorkspaceWindows(): WorkspaceSnapshot['windows'] {
  const windows: WorkspaceSnapshot['windows'] = {};
  for (const [id, child] of liveWindows) {
    try {
      if (child.closed) { liveWindows.delete(id); continue; }
      windows[id] = { left: child.screenX, top: child.screenY, width: child.innerWidth, height: child.innerHeight };
    } catch { /* A window being destroyed is no longer part of the workspace. */ }
  }
  return readWorkspaceSnapshot({ version: 1, windows }).windows;
}
export function prepareWorkspaceWindowRestore(windows: WorkspaceSnapshot['windows']) {
  restoredWindows.clear();
  for (const [id, bounds] of Object.entries(windows)) restoredWindows.set(id, { ...bounds });
}
export function takeWorkspaceWindowRestore(id: string) {
  const bounds = restoredWindows.get(id);
  restoredWindows.delete(id);
  return bounds;
}

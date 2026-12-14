export type DrawingMatrix = { a: number; b: number; c: number; d: number; e: number; f: number };
export type DrawingView = { x: number; y: number; scale: number; rotation: number };
export type DrawingPoint = { x: number; y: number };
export const DRAWING_COMPOSITION_SIZE = { width: 1920, height: 1080 };
export const IDENTITY_DRAWING_MATRIX: DrawingMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

export function inverseDrawingMatrix(value?: DrawingMatrix): DrawingMatrix | null {
  const matrix = value ?? IDENTITY_DRAWING_MATRIX;
  const { a, b, c, d, e, f } = matrix, determinant = a * d - b * c;
  if (![a, b, c, d, e, f].every(Number.isFinite)) return null;
  if (!Number.isFinite(determinant) || Math.abs(determinant) <= 1e-12 * Math.max(1, a * a + b * b + c * c + d * d)) return null;
  return { a: d / determinant, b: -b / determinant, c: -c / determinant, d: a / determinant, e: (c * f - d * e) / determinant, f: (b * e - a * f) / determinant };
}

export function drawingPointInSource(point: DrawingPoint, view: DrawingView, frame: { width: number; height: number }, matrix?: DrawingMatrix): DrawingPoint | null {
  const inverse = inverseDrawingMatrix(matrix);
  if (!inverse || !Number.isFinite(view.scale) || view.scale <= 0) return null;
  const angle = -view.rotation * Math.PI / 180, x = point.x - view.x, y = point.y - view.y;
  const worldX = (x * Math.cos(angle) - y * Math.sin(angle)) / view.scale + frame.width / 2;
  const worldY = (x * Math.sin(angle) + y * Math.cos(angle)) / view.scale + frame.height / 2;
  const source = { x: inverse.a * worldX + inverse.c * worldY + inverse.e, y: inverse.b * worldX + inverse.d * worldY + inverse.f };
  return Number.isFinite(source.x) && Number.isFinite(source.y) ? source : null;
}

/** Largest singular value: the most magnified direction of a possibly skewed camera. */
export function drawingMatrixScale(value?: DrawingMatrix): number {
  const { a, b, c, d } = value ?? IDENTITY_DRAWING_MATRIX;
  if (![a, b, c, d].every(Number.isFinite)) return 0;
  const trace = a * a + b * b + c * c + d * d, determinant = a * d - b * c;
  return Math.sqrt(Math.max(0, (trace + Math.sqrt(Math.max(0, trace * trace - 4 * determinant * determinant))) / 2));
}

export function drawingCursorMatrix(view: DrawingView, value?: DrawingMatrix): DrawingMatrix {
  const { a, b, c, d } = value ?? IDENTITY_DRAWING_MATRIX, angle = view.rotation * Math.PI / 180;
  const cosine = Math.cos(angle) * view.scale, sine = Math.sin(angle) * view.scale;
  return { a: cosine * a - sine * b, b: sine * a + cosine * b, c: cosine * c - sine * d, d: sine * c + cosine * d, e: 0, f: 0 };
}

export function drawingRasterRatio(width: number, height: number, viewScale: number, matrix?: DrawingMatrix): number {
  const safeWidth = Math.max(1, width), safeHeight = Math.max(1, height);
  return Math.min(Math.max(1, (Number.isFinite(viewScale) ? viewScale : 1) * drawingMatrixScale(matrix)), 8192 / Math.max(safeWidth, safeHeight), Math.sqrt(16_000_000 / (safeWidth * safeHeight)));
}

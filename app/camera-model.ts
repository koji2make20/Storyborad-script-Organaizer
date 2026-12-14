import type { CameraTransform } from './media-model';

export type CameraPoint = { x: number; y: number };

export function cameraTransformMatrix(transform: CameraTransform): DOMMatrix {
  return new DOMMatrix().translate(960 + transform.x, 540 + transform.y).rotate(transform.rotation)
    .skewX(transform.skewX).skewY(transform.skewY).scale(transform.scaleX, transform.scaleY).translate(-960, -540);
}

export function cameraFrameMatrix(transform: CameraTransform, outer = new DOMMatrix()): DOMMatrix {
  const matrix = outer.multiply(cameraTransformMatrix(transform).inverse()).multiply(outer.inverse());
  return [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f].every(Number.isFinite) ? matrix : new DOMMatrix();
}

export function cameraFramePoints(matrix: DOMMatrix): CameraPoint[] {
  return [[0, 0], [1920, 0], [1920, 1080], [0, 1080]].map(([x, y]) => {
    const point = new DOMPoint(x, y).matrixTransform(matrix); return { x: point.x, y: point.y };
  });
}

/** Canonical affine decomposition keeps the edited frame and exported image equivalent. */
export function cameraFromFrame(matrix: DOMMatrix, previous: CameraTransform, outer = new DOMMatrix()): CameraTransform {
  const camera = outer.inverse().multiply(matrix.inverse()).multiply(outer);
  const determinant = camera.a * camera.d - camera.b * camera.c;
  const scaleX = Math.hypot(camera.a, camera.b);
  if (![camera.a, camera.b, camera.c, camera.d, camera.e, camera.f, determinant].every(Number.isFinite) || scaleX < 0.00001 || Math.abs(determinant) < 0.00001) return previous;
  return {
    ...previous,
    x: camera.e + camera.a * 960 + camera.c * 540 - 960,
    y: camera.f + camera.b * 960 + camera.d * 540 - 540,
    scaleX,
    scaleY: determinant / scaleX,
    rotation: Math.atan2(camera.b, camera.a) * 180 / Math.PI,
    skewX: Math.atan((camera.a * camera.c + camera.b * camera.d) / determinant) * 180 / Math.PI,
    skewY: 0,
  };
}

export interface Point {
  x: number
  y: number
}

export interface SimilarityTransform {
  a: number
  b: number
  tx: number
  ty: number
}

export const ARCFACE_TEMPLATE: ReadonlyArray<Point> = [
  { x: 38.2946, y: 51.6963 },
  { x: 73.5318, y: 51.5014 },
  { x: 56.0252, y: 71.7366 },
  { x: 41.5493, y: 92.3655 },
  { x: 70.7299, y: 92.2041 }
]

export function bgr24ToPlanarFloat(
  pixels: Uint8Array,
  width: number,
  height: number
): Float32Array {
  const pixelCount = width * height
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid BGR24 dimensions: ${width}x${height}`)
  }
  if (pixels.byteLength !== pixelCount * 3) {
    throw new Error(`Expected ${pixelCount * 3} BGR24 bytes, got ${pixels.byteLength}`)
  }

  const planes = new Float32Array(pixelCount * 3)
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const source = pixel * 3
    planes[pixel] = pixels[source]!
    planes[pixelCount + pixel] = pixels[source + 1]!
    planes[pixelCount * 2 + pixel] = pixels[source + 2]!
  }
  return planes
}

export function estimateSimilarityTransform(src: Point[], dst: Point[]): SimilarityTransform {
  if (src.length !== dst.length || src.length === 0) {
    throw new Error(`Point set size mismatch: ${src.length} source, ${dst.length} destination`)
  }

  const sourceCentroid = src.reduce(
    (sum, point) => ({ x: sum.x + point.x / src.length, y: sum.y + point.y / src.length }),
    { x: 0, y: 0 }
  )
  const destinationCentroid = dst.reduce(
    (sum, point) => ({ x: sum.x + point.x / dst.length, y: sum.y + point.y / dst.length }),
    { x: 0, y: 0 }
  )

  let denominator = 0
  let aNumerator = 0
  let bNumerator = 0
  for (let index = 0; index < src.length; index += 1) {
    const source = src[index]!
    const destination = dst[index]!
    const sx = source.x - sourceCentroid.x
    const sy = source.y - sourceCentroid.y
    const dx = destination.x - destinationCentroid.x
    const dy = destination.y - destinationCentroid.y
    denominator += sx * sx + sy * sy
    aNumerator += sx * dx + sy * dy
    bNumerator += sx * dy - sy * dx
  }
  if (denominator === 0) throw new Error('Cannot estimate transform from coincident source points')

  const a = aNumerator / denominator
  const b = bNumerator / denominator
  return {
    a,
    b,
    tx: destinationCentroid.x - a * sourceCentroid.x + b * sourceCentroid.y,
    ty: destinationCentroid.y - b * sourceCentroid.x - a * sourceCentroid.y
  }
}

export function warpToPatch(
  frame: { data: Uint8Array; width: number; height: number },
  transform: SimilarityTransform,
  out: { width: number; height: number }
): Uint8Array {
  if (frame.data.byteLength !== frame.width * frame.height * 3) {
    throw new Error(
      `Expected ${frame.width * frame.height * 3} source BGR24 bytes, got ${frame.data.byteLength}`
    )
  }
  if (out.width <= 0 || out.height <= 0) {
    throw new Error(`Invalid output dimensions: ${out.width}x${out.height}`)
  }

  const determinant = transform.a * transform.a + transform.b * transform.b
  if (determinant === 0) throw new Error('Cannot invert a zero-scale similarity transform')

  const result = new Uint8Array(out.width * out.height * 3)
  const sample = (x: number, y: number, channel: number): number => {
    if (x < 0 || x >= frame.width || y < 0 || y >= frame.height) return 0
    return frame.data[(y * frame.width + x) * 3 + channel]!
  }

  for (let y = 0; y < out.height; y += 1) {
    for (let x = 0; x < out.width; x += 1) {
      const translatedX = x - transform.tx
      const translatedY = y - transform.ty
      const sourceX = (transform.a * translatedX + transform.b * translatedY) / determinant
      const sourceY = (-transform.b * translatedX + transform.a * translatedY) / determinant
      const x0 = Math.floor(sourceX)
      const y0 = Math.floor(sourceY)
      const x1 = x0 + 1
      const y1 = y0 + 1
      const xWeight = sourceX - x0
      const yWeight = sourceY - y0
      const destination = (y * out.width + x) * 3

      for (let channel = 0; channel < 3; channel += 1) {
        const top = sample(x0, y0, channel) * (1 - xWeight) + sample(x1, y0, channel) * xWeight
        const bottom = sample(x0, y1, channel) * (1 - xWeight) + sample(x1, y1, channel) * xWeight
        result[destination + channel] = Math.round(top * (1 - yWeight) + bottom * yWeight)
      }
    }
  }
  return result
}

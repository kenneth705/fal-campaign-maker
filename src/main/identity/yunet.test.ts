import { describe, expect, it } from 'vitest'
import { buildYunetInput, decodeYunetOutputs, nonMaxSuppression, type DetectedFace } from './yunet'

function strideOutput(stride: 8 | 16 | 32) {
  const anchors = (640 / stride) ** 2
  return {
    cls: new Float32Array(anchors),
    obj: new Float32Array(anchors),
    bbox: new Float32Array(anchors * 4),
    kps: new Float32Array(anchors * 10),
    stride
  }
}

function face(x: number, y: number, score: number): DetectedFace {
  return {
    box: { x, y, width: 10, height: 10 },
    landmarks: Array.from({ length: 5 }, () => ({ x, y })),
    score
  }
}

describe('decodeYunetOutputs', () => {
  it('decodes a known anchor box and five landmarks', () => {
    const output = strideOutput(16)
    const row = 3
    const col = 5
    const index = row * 40 + col
    output.cls[index] = 1
    output.obj[index] = 1
    output.bbox.set([0.5, 0.25, Math.log(2), Math.log(3)], index * 4)
    output.kps.set([0, 0, 1, 0, 0.5, 0.5, 0, 1, 1, 1], index * 10)

    const decoded = decodeYunetOutputs([output], { scoreThreshold: 0.6 })
    expect(decoded).toHaveLength(1)
    expect(decoded[0]!.box.x).toBeCloseTo(72)
    expect(decoded[0]!.box.y).toBeCloseTo(28)
    expect(decoded[0]!.box.width).toBeCloseTo(32)
    expect(decoded[0]!.box.height).toBeCloseTo(48)
    expect(decoded[0]!.landmarks).toEqual([
      { x: 80, y: 48 },
      { x: 96, y: 48 },
      { x: 88, y: 56 },
      { x: 80, y: 64 },
      { x: 96, y: 64 }
    ])
    expect(decoded[0]!.score).toBe(1)
  })

  it('drops anchors below the score threshold', () => {
    const output = strideOutput(32)
    output.cls[0] = 0.25
    output.obj[0] = 1
    expect(decodeYunetOutputs([output], { scoreThreshold: 0.6 })).toEqual([])
  })
})

describe('nonMaxSuppression', () => {
  it('keeps the highest scoring overlap and a disjoint face', () => {
    const high = face(0, 0, 0.9)
    const overlap = face(1, 1, 0.8)
    const disjoint = face(30, 30, 0.7)
    expect(nonMaxSuppression([overlap, disjoint, high], 0.3)).toEqual([high, disjoint])
  })
})

describe('buildYunetInput', () => {
  it('packs a small BGR frame into channel planes and zero-pads the canvas', () => {
    const data = Uint8Array.from({ length: 4 * 2 * 3 }, (_, index) => index + 1)
    const { tensorData, scale } = buildYunetInput({ data, width: 4, height: 2 })
    const planeSize = 640 * 640

    expect(scale).toBe(1)
    expect(Array.from(tensorData.slice(0, 4))).toEqual([1, 4, 7, 10])
    expect(Array.from(tensorData.slice(planeSize, planeSize + 4))).toEqual([2, 5, 8, 11])
    expect(Array.from(tensorData.slice(planeSize * 2, planeSize * 2 + 4))).toEqual([3, 6, 9, 12])
    expect(tensorData[4]).toBe(0)
    expect(tensorData[640]).toBe(13)
    expect(tensorData[641]).toBe(16)
    expect(tensorData[1280]).toBe(0)
  })

  it('scales frames wider than the model canvas without upscaling', () => {
    const { scale } = buildYunetInput({
      data: new Uint8Array(1000 * 2 * 3),
      width: 1000,
      height: 2
    })
    expect(scale).toBeCloseTo(0.64)
  })
})

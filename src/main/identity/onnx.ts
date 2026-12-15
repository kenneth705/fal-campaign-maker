import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as ort from 'onnxruntime-node'
import { ARCFACE_TEMPLATE, estimateSimilarityTransform, warpToPatch, type Point } from './geometry'
import { buildSfaceInput, normalizeEmbedding, SFACE_INPUT_SIZE } from './sface'
import {
  buildYunetInput,
  decodeYunetOutputs,
  mapFaceToSource,
  nonMaxSuppression,
  YUNET_INPUT_SIZE,
  YUNET_NMS_THRESHOLD,
  YUNET_SCORE_THRESHOLD,
  type DetectedFace
} from './yunet'

const YUNET_MODEL_FILENAME = 'face_detection_yunet_2023mar.onnx'
const SFACE_MODEL_FILENAME = 'face_recognition_sface_2021dec.onnx'

let modelsDirectory: string | undefined
let yunetSession: Promise<ort.InferenceSession> | undefined
let sfaceSession: Promise<ort.InferenceSession> | undefined

export function configureIdentityModels(modelsDir: string): void {
  modelsDirectory = modelsDir
  yunetSession = undefined
  sfaceSession = undefined
}

function configuredModelPath(filename: string): string {
  if (!modelsDirectory) throw new Error('Identity models directory is not configured')
  const path = join(modelsDirectory, filename)
  if (!existsSync(path)) throw new Error(`Identity model file is missing: ${path}`)
  return path
}

function createSession(filename: string): Promise<ort.InferenceSession> {
  const modelPath = configuredModelPath(filename)
  return ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    logSeverityLevel: 3
  })
}

function getYunetSession(): Promise<ort.InferenceSession> {
  yunetSession ??= createSession(YUNET_MODEL_FILENAME)
  return yunetSession
}

function getSfaceSession(): Promise<ort.InferenceSession> {
  sfaceSession ??= createSession(SFACE_MODEL_FILENAME)
  return sfaceSession
}

function floatOutput(outputs: Record<string, ort.Tensor>, name: string): Float32Array {
  const output = outputs[name]
  if (!output) throw new Error(`ONNX model did not return expected output: ${name}`)
  if (!(output.data instanceof Float32Array)) {
    throw new Error(`ONNX output ${name} is not float32`)
  }
  return output.data
}

export async function detectFaces(frame: {
  data: Uint8Array
  width: number
  height: number
}): Promise<DetectedFace[]> {
  const { tensorData, scale } = buildYunetInput(frame)
  const session = await getYunetSession()
  const outputs = await session.run({
    input: new ort.Tensor('float32', tensorData, [1, 3, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE])
  })
  const decoded = decodeYunetOutputs(
    ([8, 16, 32] as const).map((stride) => ({
      cls: floatOutput(outputs, `cls_${stride}`),
      obj: floatOutput(outputs, `obj_${stride}`),
      bbox: floatOutput(outputs, `bbox_${stride}`),
      kps: floatOutput(outputs, `kps_${stride}`),
      stride
    })),
    { scoreThreshold: YUNET_SCORE_THRESHOLD }
  )

  return nonMaxSuppression(decoded, YUNET_NMS_THRESHOLD).map((face) => mapFaceToSource(face, scale))
}

export async function embedFace(
  frame: { data: Uint8Array; width: number; height: number },
  landmarks: Point[]
): Promise<Float32Array> {
  const transform = estimateSimilarityTransform(landmarks, [...ARCFACE_TEMPLATE])
  const patch = warpToPatch(frame, transform, {
    width: SFACE_INPUT_SIZE,
    height: SFACE_INPUT_SIZE
  })
  const tensorData = buildSfaceInput(patch)
  const session = await getSfaceSession()
  const outputs = await session.run({
    data: new ort.Tensor('float32', tensorData, [1, 3, SFACE_INPUT_SIZE, SFACE_INPUT_SIZE])
  })
  return normalizeEmbedding(floatOutput(outputs, 'fc1'))
}

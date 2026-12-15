import { describe, expect, it } from 'vitest'
import { createProviderInput, type MappingControl } from './provider-input'

const controls = (items: MappingControl[]): MappingControl[] => items

describe('createProviderInput', () => {
  it('builds nested provider paths and coerces declared scalar types', () => {
    const builder = createProviderInput(
      controls([
        // Pre-migration storyboard.ts:1654-1662 and voices.ts:575-583 delete
        // applyMapping's flat key and re-set dotted paths with setNestedValue.
        { control: 'prompt', path: 'request.prompt', schemaType: 'string' },
        // Pre-migration requestBuilder.ts:341-355 coerces before checking enum
        // membership and rounds integer controls with Math.round.
        {
          control: 'durationSeconds',
          path: 'request.duration',
          schemaType: 'string',
          enumValues: ['5', '10']
        },
        { control: 'fps', path: 'request.fps', schemaType: 'integer' }
      ]),
      'fal-ai/test'
    )

    expect(builder.setControl('prompt', 'A lighthouse')).toBe(true)
    expect(builder.setControl('durationSeconds', 5)).toBe(true)
    expect(builder.setControl('fps', 23.6)).toBe(true)

    expect(builder.input).toMatchInlineSnapshot(`
      {
        "request": {
          "duration": "5",
          "fps": 24,
          "prompt": "A lighthouse",
        },
      }
    `)
  })

  it('omits unknown, undefined, and out-of-enum values', () => {
    const builder = createProviderInput(
      controls([
        {
          control: 'resolution',
          path: 'resolution',
          schemaType: 'string',
          enumValues: ['720p', '1080p']
        }
      ]),
      'fal-ai/test'
    )

    expect(builder.setControl('seed', 42)).toBe(false)
    expect(builder.setControl('resolution', undefined)).toBe(false)
    expect(builder.setControl('resolution', '4k')).toBe(false)
    expect(builder.input).toMatchInlineSnapshot(`{}`)
  })

  // Duration is an estimate, not a picked enum member: it must be FITTED to
  // the endpoint's range, never dropped — a dropped duration falls back to the
  // endpoint default (Minimax h3: 5s), silently shrinking every clip.
  describe('durationSeconds fitting', () => {
    it('clamps to the schema minimum/maximum (Minimax h3: integer 5-15)', () => {
      const h3 = () =>
        createProviderInput(
          controls([
            {
              control: 'durationSeconds',
              path: 'duration',
              schemaType: 'integer',
              minimum: 5,
              maximum: 15
            }
          ]),
          'fal-ai/test'
        )

      const low = h3()
      expect(low.setControl('durationSeconds', 4)).toBe(true)
      expect(low.input).toEqual({ duration: 5 })

      const high = h3()
      expect(high.setControl('durationSeconds', 20)).toBe(true)
      expect(high.input).toEqual({ duration: 15 })

      const inRange = h3()
      expect(inRange.setControl('durationSeconds', 8.4)).toBe(true)
      expect(inRange.input).toEqual({ duration: 8 })
    })

    it('snaps to the nearest numeric enum member instead of dropping', () => {
      const enumDuration = () =>
        createProviderInput(
          controls([
            {
              control: 'durationSeconds',
              path: 'duration',
              schemaType: 'string',
              enumValues: ['5', '10']
            }
          ]),
          'fal-ai/test'
        )

      const down = enumDuration()
      expect(down.setControl('durationSeconds', 7)).toBe(true)
      expect(down.input).toEqual({ duration: '5' })

      const up = enumDuration()
      expect(up.setControl('durationSeconds', 8)).toBe(true)
      expect(up.input).toEqual({ duration: '10' })
    })

    it('leaves a non-numeric duration to the ordinary enum check', () => {
      const builder = createProviderInput(
        controls([
          {
            control: 'durationSeconds',
            path: 'duration',
            schemaType: 'string',
            enumValues: ['5', '10']
          }
        ]),
        'fal-ai/test'
      )
      expect(builder.setControl('durationSeconds', 'long')).toBe(false)
      expect(builder.input).toMatchInlineSnapshot(`{}`)
    })
  })

  it('seeds endpoint extras first and lets a mapped control override them', () => {
    // Pre-migration voiceover.ts:322 seeds requiredInputsFor(tts.endpointId);
    // the other service builders start from an empty object.
    const defaulted = createProviderInput([], 'fal-ai/f5-tts')
    expect(defaulted.input).toMatchInlineSnapshot(`
      {
        "model_type": "F5-TTS",
      }
    `)

    const overridden = createProviderInput(
      controls([{ control: 'voicePreset', path: 'model_type', schemaType: 'string' }]),
      'fal-ai/f5-tts'
    )
    expect(overridden.setControl('voicePreset', 'E2-TTS')).toBe(true)
    expect(overridden.input).toMatchInlineSnapshot(`
      {
        "model_type": "E2-TTS",
      }
    `)
  })

  it('uses append uploads for array controls and scalar uploads otherwise', () => {
    // Pre-migration requestBuilder.ts:361-367 and storyboard.ts:1670-1672 use
    // this exact schemaType-based [] convention.
    const builder = createProviderInput(
      controls([
        { control: 'referenceImages', path: 'image_urls', schemaType: 'array' },
        { control: 'voiceSample', path: 'audio_url', schemaType: 'string' }
      ]),
      'fal-ai/test'
    )

    expect(builder.pushUpload('referenceImages', 'revision-images')).toBe(true)
    expect(builder.pushUpload('voiceSample', 'revision-audio')).toBe(true)
    expect(builder.pushUpload('sourceAudio', 'missing')).toBe(false)
    expect(builder.uploads).toMatchInlineSnapshot(`
      [
        {
          "payloadPath": "image_urls[]",
          "revisionId": "revision-images",
        },
        {
          "payloadPath": "audio_url",
          "revisionId": "revision-audio",
        },
      ]
    `)
  })

  it('keeps reference image arrays but takes the first item for string controls', () => {
    // applyMapping(mapping.ts:445-451) special-cases string referenceImages by
    // taking index zero; array mappings retain the full value.
    const arrayBuilder = createProviderInput(
      controls([{ control: 'referenceImages', path: 'images', schemaType: 'array' }]),
      'fal-ai/test'
    )
    const stringBuilder = createProviderInput(
      controls([{ control: 'referenceImages', path: 'image', schemaType: 'string' }]),
      'fal-ai/test'
    )
    const references = ['first.png', 'second.png']

    expect(arrayBuilder.setControl('referenceImages', references)).toBe(true)
    expect(stringBuilder.setControl('referenceImages', references)).toBe(true)
    expect({ array: arrayBuilder.input, string: stringBuilder.input }).toMatchInlineSnapshot(`
      {
        "array": {
          "images": [
            "first.png",
            "second.png",
          ],
        },
        "string": {
          "image": "first.png",
        },
      }
    `)
  })

  it('never leaks writes back into caller-held extras across requests', () => {
    // extraInputs can hold OBJECT values (custom-LoRA `loras` arrays). A
    // shallow spread would hand the request the caller's SAME array — a
    // consumer writing into the payload would corrupt the family config held
    // by the caller for the process lifetime.
    const extras = { loras: [{ path: 'https://example.com/w.safetensors', scale: 1 }] }
    const first = createProviderInput(controls([]), 'any/endpoint', extras)
    const firstLoras = first.input.loras as Array<Record<string, unknown>>
    firstLoras[0]!.scale = 999

    expect(extras.loras[0]!.scale).toBe(1)
    const second = createProviderInput(controls([]), 'any/endpoint', extras)
    const secondLoras = second.input.loras as Array<Record<string, unknown>>
    expect(secondLoras[0]!.scale).toBe(1)
  })
})

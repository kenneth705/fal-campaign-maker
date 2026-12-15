/** Hand-written types for signalsmith-stretch@1.3.2 (MIT — ships no .d.ts).
 *  Only the surface retime.ts uses; full API in the package README. */
declare module 'signalsmith-stretch' {
  export interface StretchScheduleChange {
    /** Audio-context time for this change (seconds). */
    output?: number
    active?: boolean
    /** Position in the input buffer (seconds). */
    input?: number
    /** Playback rate, e.g. 0.5 == half speed. */
    rate?: number
    /** Pitch shift in semitones. */
    semitones?: number
    tonalityHz?: number
    formantSemitones?: number
    formantCompensation?: boolean
    formantBaseHz?: number
    loopStart?: number
    loopEnd?: number
  }

  export interface StretchNode extends AudioWorkletNode {
    inputTime: number
    schedule(change: StretchScheduleChange): Promise<unknown>
    start(when?: number): Promise<unknown>
    stop(when?: number): Promise<unknown>
    /** Append per-channel PCM (equal-length typed arrays). Resolves to the
     *  new input buffer end time in seconds. */
    addBuffers(channels: Float32Array[]): Promise<number>
    dropBuffers(toSeconds?: number): Promise<unknown>
    latency(): Promise<number>
    configure(options: { blockMs?: number | null; intervalMs?: number; splitComputation?: boolean; preset?: 'default' | 'cheaper' }): Promise<unknown>
    setUpdateInterval(seconds: number, callback?: (inputTime: number) => void): Promise<unknown>
  }

  export default function SignalsmithStretch(
    context: BaseAudioContext,
    channelOptions?: AudioWorkletNodeOptions
  ): Promise<StretchNode>
}

import { chooseRecordingMicrophone } from "./browserMicrophones";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { requestMicrophone } from "./requestMicrophone";

// 16 kHz samples, as the capture worklet sends them.
const PREROLL_SAMPLES = 8_000;
const MAX_HELD_SAMPLES = 160_000;

/**
 * The meter's latest 500 ms of audio. `hold` keeps it and what follows until `take`, so a
 * recording started on speech already under way begins with that speech.
 */
export function createMicrophonePreroll() {
  let chunks: Float32Array<ArrayBuffer>[] = [];
  let samples = 0;
  let holding = false;
  const trim = (limit: number) => {
    while (chunks.length > 0 && samples - chunks[0]!.length >= limit)
      samples -= chunks.shift()!.length;
  };
  return {
    push(pcm: Float32Array<ArrayBuffer>) {
      chunks.push(pcm);
      samples += pcm.length;
      trim(holding ? MAX_HELD_SAMPLES : PREROLL_SAMPLES);
    },
    hold() {
      trim(PREROLL_SAMPLES);
      holding = true;
    },
    /** Stops holding for a recording that did not start, back to the latest 500 ms. */
    release() {
      holding = false;
      trim(PREROLL_SAMPLES);
    },
    take(): ReadonlyArray<Float32Array<ArrayBuffer>> {
      const held = chunks;
      chunks = [];
      samples = 0;
      holding = false;
      return held;
    },
  };
}

/**
 * Opens the recording microphone with echo cancellation and noise suppression, and reports its
 * level about 20 times a second (smoothed RMS×4, 0..1) and its 16 kHz audio in 100 ms chunks.
 * Resolves to the function that closes it.
 */
export async function openMicrophoneMeter(
  onLevel: (level: number) => void,
  onAudio: (pcm: Float32Array<ArrayBuffer>) => void,
  signal: AbortSignal,
): Promise<() => void> {
  const microphoneId = await chooseRecordingMicrophone();
  signal.throwIfAborted();
  const stream = await requestMicrophone(microphoneId, signal, {
    echoCancellation: true,
    noiseSuppression: true,
  });
  const context = new AudioContext();
  let node: AudioWorkletNode | undefined;
  const close = () => {
    node?.disconnect();
    node?.port.close();
    stream.getTracks().forEach((track) => track.stop());
    void context.close();
  };
  try {
    await context.audioWorklet.addModule(workletUrl);
    signal.throwIfAborted();
    node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
    node.port.onmessage = ({
      data,
    }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped">) => {
      if (typeof data === "number") onLevel(data);
      else if (data !== "stopped") onAudio(data);
    };
    context.createMediaStreamSource(stream).connect(node);
    // The node outputs silence; a node that reaches no destination is not processed.
    node.connect(context.destination);
    node.port.postMessage("start", []);
    await context.resume();
    signal.throwIfAborted();
  } catch (error) {
    close();
    throw error;
  }
  return close;
}

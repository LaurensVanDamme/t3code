import { chooseRecordingMicrophone } from "./browserMicrophones";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { requestMicrophone } from "./requestMicrophone";

/**
 * Opens the recording microphone with echo cancellation and noise suppression, and reports its
 * level about 20 times a second (smoothed RMS×4, 0..1). Resolves to the function that closes it.
 */
export async function openMicrophoneMeter(
  onLevel: (level: number) => void,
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
    node = new AudioWorkletNode(context, "t3-pcm-capture", {
      channelCount: 1,
      processorOptions: { meterOnly: true },
    });
    node.port.onmessage = ({ data }: MessageEvent<number | "stopped">) => {
      if (typeof data === "number") onLevel(data);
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

let context: AudioContext | null = null;

/** A short blip: "listen" when voice conversation starts listening, "stop" when it gives up. */
export function playVoiceCue(kind: "listen" | "stop"): void {
  context ??= new AudioContext();
  if (context.state === "suspended") void context.resume();
  const start = context.currentTime;
  const [duration, peak] = kind === "listen" ? [0.09, 0.15] : [0.12, 0.06];
  const oscillator = context.createOscillator();
  oscillator.type = "sine";
  oscillator.frequency.setValueAtTime(kind === "listen" ? 880 : 520, start);
  if (kind === "stop") oscillator.frequency.linearRampToValueAtTime(400, start + duration);
  const gain = context.createGain();
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(peak, start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  oscillator.connect(gain).connect(context.destination);
  oscillator.addEventListener("ended", () => gain.disconnect(), { once: true });
  oscillator.start(start);
  oscillator.stop(start + duration);
}

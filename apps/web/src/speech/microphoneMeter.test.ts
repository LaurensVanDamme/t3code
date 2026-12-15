import { expect, it } from "vite-plus/test";
import { createMicrophonePreroll } from "./microphoneMeter";

it("keeps the latest 500 ms, and everything after it while the recording gets ready", () => {
  const preroll = createMicrophonePreroll();
  // 100 ms chunks, numbered by their fill.
  const push = (from: number, to: number) => {
    for (let index = from; index < to; index++) preroll.push(new Float32Array(1_600).fill(index));
  };
  const taken = () => preroll.take().map((pcm) => pcm[0]);

  push(0, 10);
  preroll.hold();
  push(10, 20);
  expect(taken()).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  expect(taken()).toEqual([]);

  push(20, 30);
  expect(taken()).toEqual([25, 26, 27, 28, 29]);
});

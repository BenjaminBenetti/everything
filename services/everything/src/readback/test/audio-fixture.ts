/** MPEG-1 Layer III, 128 kbit/s mono at 44.1 kHz. Zero side information decodes as silence. */
export function silence(frames = 8): Buffer {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0xc0]);
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

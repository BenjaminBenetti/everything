/** Layer III bit rates in kbit/s. Free-format frames have no self-contained length. */
const mpeg1 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const mpeg2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/**
 * Check complete MPEG Layer III frames, including variable bit rates. A byte cap alone cannot
 * bound the size of decoded PCM at low bit rates. Only optional ID3 metadata may surround audio.
 */
export function validMp3(data: Buffer, maxSeconds: number): boolean {
  let offset = 0;
  let duration = 0;
  let frames = 0;
  if (data.toString("ascii", 0, 3) === "ID3") {
    if (data.length < 10) return false;
    for (const value of data.subarray(6, 10)) {
      if (value >= 128) return false;
      offset = offset * 128 + value;
    }
    offset += 10 + (data[3] === 4 && data[5]! & 16 ? 10 : 0);
  }
  while (offset + 4 <= data.length) {
    if (
      offset + 128 === data.length &&
      data.toString("ascii", offset, offset + 3) === "TAG"
    )
      return frames >= 2;
    const flags = data[offset + 1]!;
    const format = data[offset + 2]!;
    const version = (flags >> 3) & 3;
    if (data[offset] !== 0xff || (flags & 0xe6) !== 0xe2 || version === 1)
      return false;
    const rate = [44100, 48000, 32000][(format >> 2) & 3];
    const bitrate = (version === 3 ? mpeg1 : mpeg2)[format >> 4];
    if (!rate || !bitrate) return false;
    const frequency = rate / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const samples = version === 3 ? 1152 : 576;
    duration += samples / frequency;
    if (duration > maxSeconds) return false;
    offset +=
      Math.floor((samples * bitrate * 125) / frequency) + ((format >> 1) & 1);
    frames++;
  }
  return offset === data.length && frames >= 2;
}

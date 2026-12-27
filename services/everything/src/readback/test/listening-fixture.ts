/** Coordinate in-flight synthetic work without a wall-clock race. */
export function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

/** 取可直接交给运行时的精确 ArrayBuffer；完整独占视图不复制正文。 */
export function saveStateArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const backing = bytes.buffer
  if (
    backing instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === backing.byteLength
  ) {
    return backing
  }
  return bytes.slice().buffer as ArrayBuffer
}

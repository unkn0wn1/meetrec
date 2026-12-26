import { open } from 'node:fs/promises'

export interface ChunkSource {
  readonly size: number
  readSlice(start: number, length: number): Promise<Uint8Array>
}

export function memoryChunkSource(body: Uint8Array): ChunkSource {
  return {
    size: body.byteLength,
    async readSlice(start: number, length: number): Promise<Uint8Array> {
      if (length <= 0 || start >= body.byteLength) return new Uint8Array(0)
      return body.subarray(start, Math.min(start + length, body.byteLength))
    }
  }
}

/**
 * Opens a file and exposes bounded slice reads (`fs.open` + `read`) so large
 * multi-hour audio files are never loaded whole into a single Buffer.
 */
export async function withFileChunkSource<T>(
  filePath: string,
  fn: (source: ChunkSource) => Promise<T>
): Promise<T> {
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    const size = info.size
    const source: ChunkSource = {
      size,
      async readSlice(start: number, length: number): Promise<Uint8Array> {
        if (length <= 0 || start >= size) return new Uint8Array(0)
        const targetLen = Math.min(length, size - start)
        const buffer = Buffer.allocUnsafe(targetLen)
        let offset = 0
        while (offset < targetLen) {
          const { bytesRead } = await handle.read(
            buffer,
            offset,
            targetLen - offset,
            start + offset
          )
          if (bytesRead <= 0) break
          offset += bytesRead
        }
        return offset === targetLen ? buffer : buffer.subarray(0, offset)
      }
    }
    return await fn(source)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

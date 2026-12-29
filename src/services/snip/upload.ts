import { InvalidInputError, PayloadTooLargeError } from '../../domain/errors'

export const PART_BYTES = 99_999
// Compact each group so the final request needs only a few R2 reads.
const GROUP_PARTS = 16
const uploadPattern = /^gzip ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) (\d+)\/(\d+) (\d+)$/

function invalidUpload() {
  return new InvalidInputError([], 'Invalid gzip upload')
}

async function readExactly(stream: ReadableStream<Uint8Array>, size: number) {
  const output = new Uint8Array(size)
  const reader = stream.getReader()
  let offset = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (offset + value.byteLength > size) {
        await reader.cancel()
        throw invalidUpload()
      }
      output.set(value, offset)
      offset += value.byteLength
    }
  } catch {
    throw invalidUpload()
  }
  if (offset !== size) throw invalidUpload()
  return output
}

function decompress(data: Uint8Array, size: number) {
  const stream = new Response(data).body!.pipeThrough(new DecompressionStream('gzip'))
  return readExactly(stream, size)
}

async function assemble(bucket: R2Bucket, keys: string[], tail: Uint8Array, length: number) {
  const data = new Uint8Array(length)
  let position = 0
  for (const key of keys) {
    const part = await bucket.get(key)
    if (!part || position + part.size > length - tail.length) throw invalidUpload()
    data.set(new Uint8Array(await part.arrayBuffer()), position)
    position += part.size
  }
  if (position !== length - tail.length) throw invalidUpload()
  data.set(tail, position)
  return data
}

export async function receiveUpload(
  bucket: R2Bucket,
  request: Request,
  header: string,
  maxSize: number
): Promise<Uint8Array | undefined> {
  const match = uploadPattern.exec(header)
  if (!match) throw invalidUpload()
  const [, id, start, length, original] = match
  const offset = Number(start)
  const total = Number(length)
  const size = Number(original)
  if (size > maxSize || total > maxSize + Math.ceil(maxSize / 100) + 64) {
    throw new PayloadTooLargeError()
  }
  if (offset >= total || offset % PART_BYTES !== 0) throw invalidUpload()

  if (!request.body) throw invalidUpload()
  const bytes = await readExactly(request.body, Math.min(PART_BYTES, total - offset))
  if (total <= PART_BYTES) return decompress(bytes, size)

  const prefix = `uploads/${id}/${total}-${size}/`
  const index = offset / PART_BYTES
  const final = offset + bytes.length === total
  const groupStart = index - index % GROUP_PARTS
  const key = prefix + index
  const keys: string[] = []
  if (final) {
    for (let end = GROUP_PARTS - 1; end < groupStart; end += GROUP_PARTS) {
      keys.push(prefix + end)
    }
  }
  const compact = index % GROUP_PARTS === GROUP_PARTS - 1
  if (final || compact) {
    for (let i = groupStart; i < index; i++) keys.push(prefix + i)
  }

  // Claim the last part before reading earlier ones to serialize concurrent completions.
  const data = compact && !final
    ? await assemble(bucket, keys, bytes, GROUP_PARTS * PART_BYTES)
    : bytes
  const stored = await bucket.put(key, data, { onlyIf: { etagDoesNotMatch: '*' } })
  if (!stored) throw invalidUpload()
  if (!final) {
    if (keys.length) await bucket.delete(keys)
    return
  }
  try {
    const packed = await assemble(bucket, keys, bytes, total)
    return await decompress(packed, size)
  } finally {
    await bucket.delete([...keys, key])
  }
}

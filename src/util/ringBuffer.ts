export class ByteRingBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  push(data: Buffer): number {
    if (data.length === 0) {
      return 0;
    }

    this.chunks.push(data);
    this.totalBytes += data.length;

    let dropped = 0;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const first = this.chunks[0];
      if (first.length <= overflow) {
        dropped += first.length;
        this.totalBytes -= first.length;
        this.chunks.shift();
        continue;
      }

      dropped += overflow;
      this.chunks[0] = first.subarray(overflow);
      this.totalBytes -= overflow;
    }

    return dropped;
  }

  readTail(maxBytes: number): Buffer {
    const wanted = Math.max(0, Math.min(maxBytes, this.totalBytes));
    if (wanted === 0) {
      return Buffer.alloc(0);
    }

    const out: Buffer[] = [];
    let remain = wanted;
    for (let i = this.chunks.length - 1; i >= 0 && remain > 0; i -= 1) {
      const chunk = this.chunks[i];
      if (chunk.length <= remain) {
        out.push(chunk);
        remain -= chunk.length;
      } else {
        out.push(chunk.subarray(chunk.length - remain));
        remain = 0;
      }
    }

    return Buffer.concat(out.reverse());
  }

  get size(): number {
    return this.totalBytes;
  }
}

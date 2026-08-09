/**
 * BinaryWriter over a DataView. Little-endian throughout — it matches every
 * target CPU, so neither side ever byte-swaps.
 *
 * Writers are pooled and reused; nothing in the hot path allocates.
 */
export class BinaryWriter {
  readonly buffer: ArrayBuffer;
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  private offset = 0;

  constructor(capacity: number) {
    this.buffer = new ArrayBuffer(capacity);
    this.view = new DataView(this.buffer);
    this.bytes = new Uint8Array(this.buffer);
  }

  reset(): this {
    this.offset = 0;
    return this;
  }

  get length(): number {
    return this.offset;
  }

  get capacity(): number {
    return this.buffer.byteLength;
  }

  get remaining(): number {
    return this.buffer.byteLength - this.offset;
  }

  u8(v: number): this {
    this.view.setUint8(this.offset, v);
    this.offset += 1;
    return this;
  }

  i8(v: number): this {
    this.view.setInt8(this.offset, v);
    this.offset += 1;
    return this;
  }

  u16(v: number): this {
    this.view.setUint16(this.offset, v, true);
    this.offset += 2;
    return this;
  }

  i16(v: number): this {
    this.view.setInt16(this.offset, v, true);
    this.offset += 2;
    return this;
  }

  i32(v: number): this {
    this.view.setInt32(this.offset, v, true);
    this.offset += 4;
    return this;
  }

  u32(v: number): this {
    this.view.setUint32(this.offset, v, true);
    this.offset += 4;
    return this;
  }

  f32(v: number): this {
    this.view.setFloat32(this.offset, v, true);
    this.offset += 4;
    return this;
  }

  /** Length-prefixed (u8) UTF-8. Names and short strings only. */
  str8(s: string): this {
    const encoded = textEncoder.encode(s);
    if (encoded.length > 255) throw new RangeError("str8 longer than 255 bytes");
    this.u8(encoded.length);
    this.bytes.set(encoded, this.offset);
    this.offset += encoded.length;
    return this;
  }

  raw(src: Uint8Array): this {
    this.bytes.set(src, this.offset);
    this.offset += src.length;
    return this;
  }

  /** Reserve a u8 and return a setter, for counts not known until later. */
  reserveU8(): (v: number) => void {
    const at = this.offset;
    this.offset += 1;
    return (v: number) => this.view.setUint8(at, v);
  }

  /** A view of what has been written. Valid until the next `reset`. */
  slice(): Uint8Array {
    return new Uint8Array(this.buffer, 0, this.offset);
  }
}

const textEncoder = new TextEncoder();

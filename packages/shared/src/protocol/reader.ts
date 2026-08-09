/** BinaryReader over a DataView. Little-endian, mirroring BinaryWriter. */
export class BinaryReader {
  private view: DataView;
  private offset = 0;

  constructor(source: DataView | ArrayBuffer | Uint8Array) {
    this.view = toView(source);
  }

  /** Rebind to a new payload without allocating a reader. */
  reset(source: DataView | ArrayBuffer | Uint8Array): this {
    this.view = toView(source);
    this.offset = 0;
    return this;
  }

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.view.byteLength - this.offset;
  }

  u8(): number {
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  i8(): number {
    const v = this.view.getInt8(this.offset);
    this.offset += 1;
    return v;
  }

  u16(): number {
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16(): number {
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i32(): number {
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  u32(): number {
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f32(): number {
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  str8(): string {
    const len = this.u8();
    const bytes = new Uint8Array(
      this.view.buffer,
      this.view.byteOffset + this.offset,
      len,
    );
    this.offset += len;
    return textDecoder.decode(bytes);
  }

  bytes(len: number): Uint8Array {
    const out = new Uint8Array(
      this.view.buffer.slice(
        this.view.byteOffset + this.offset,
        this.view.byteOffset + this.offset + len,
      ),
    );
    this.offset += len;
    return out;
  }

  skip(n: number): this {
    this.offset += n;
    return this;
  }
}

function toView(source: DataView | ArrayBuffer | Uint8Array): DataView {
  if (source instanceof DataView) return source;
  if (source instanceof Uint8Array)
    return new DataView(source.buffer, source.byteOffset, source.byteLength);
  return new DataView(source);
}

const textDecoder = new TextDecoder();

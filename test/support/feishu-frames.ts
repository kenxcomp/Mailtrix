/** A second, independent codec for `pbbp2.Frame`, so that a mistake of the product's own one is seen. */
export interface WireFrame { seq: bigint; log: bigint; service: number; method: number; headers: Record<string, string>; payload: Buffer; encoding?: string; type?: string; logNew?: string }

function varint(value: bigint): Buffer {
  const bytes: number[] = [];
  let rest = BigInt.asUintN(64, value);
  do { bytes.push(Number(rest & 0x7fn) | (rest > 0x7fn ? 0x80 : 0)); rest >>= 7n; } while (rest > 0n);
  return Buffer.from(bytes);
}
const number = (field: number, value: bigint) => Buffer.concat([varint(BigInt(field << 3)), varint(value)]);
const bytes = (field: number, value: Uint8Array) => Buffer.concat([varint(BigInt((field << 3) | 2)), varint(BigInt(value.length)), value]);
const text = (field: number, value: string) => bytes(field, Buffer.from(value));

export function writeFrame({ seq, log, service, method, headers, payload, encoding, type, logNew }: WireFrame): Buffer {
  return Buffer.concat([
    number(1, seq), number(2, log), number(3, BigInt(service)), number(4, BigInt(method)), ...Object.entries(headers).map(([key, value]) => bytes(5, Buffer.concat([text(1, key), text(2, value)]))),
    ...(encoding === undefined ? [] : [text(6, encoding)]), ...(type === undefined ? [] : [text(7, type)]), bytes(8, payload), ...(logNew === undefined ? [] : [text(9, logNew)]),
  ]);
}

function* fields(input: Buffer): Generator<{ field: number; value: bigint | Buffer }> {
  let at = 0;
  const read = (): bigint => {
    let result = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = input[at++];
      if (byte === undefined || shift > 63n) throw new Error('bad varint');
      result |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return result;
    }
  };
  while (at < input.length) {
    const tag = Number(read());
    if ((tag & 7) === 0) { yield { field: tag >> 3, value: read() }; continue; }
    if ((tag & 7) !== 2) throw new Error(`wire type ${tag & 7}`);
    const length = Number(read());
    if (at + length > input.length) throw new Error('cut off');
    yield { field: tag >> 3, value: input.subarray(at, at + length) };
    at += length;
  }
}

export function readFrame(input: Uint8Array): WireFrame {
  const frame: WireFrame = { seq: 0n, log: 0n, service: 0, method: 0, headers: {}, payload: Buffer.alloc(0) };
  for (const { field, value } of fields(Buffer.from(input))) {
    if (field === 1) frame.seq = value as bigint;
    else if (field === 2) frame.log = value as bigint;
    else if (field === 3) frame.service = Number(BigInt.asIntN(32, value as bigint));
    else if (field === 4) frame.method = Number(value);
    else if (field === 5) { const parts = [...fields(value as Buffer)].map((part) => String(part.value)); frame.headers[parts[0]!] = parts[1] ?? ''; }
    else if (field === 6) frame.encoding = String(value);
    else if (field === 7) frame.type = String(value);
    else if (field === 8) frame.payload = value as Buffer;
    else if (field === 9) frame.logNew = String(value);
  }
  return frame;
}

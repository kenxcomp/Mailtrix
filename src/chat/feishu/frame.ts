import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';

/** `pbbp2.Frame` of the long connection (plan 4B, section 3). Field numbers: 1 to 9 in this order. */
export interface Frame {
  /** uint64. */
  seqId: bigint; logId: bigint;
  /** int32. */
  service: number;
  /** 0: control, 1: data. */
  method: number;
  headers: { key: string; value: string }[];
  /** Null when the field is missing. An empty string is one. */
  payloadEncoding: string | null; payloadType: string | null; payload: Uint8Array | null; logIdNew: string | null;
}

const VARINT = 0;
const BYTES = 2;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function varint(value: bigint): Uint8Array {
  const bytes: number[] = [];
  // A negative int32 is written as 64 bits.
  let rest = BigInt.asUintN(64, value);
  do { bytes.push(Number(rest & 0x7fn) | (rest > 0x7fn ? 0x80 : 0)); rest >>= 7n; } while (rest > 0n);
  return Uint8Array.from(bytes);
}
const joined = (parts: readonly Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));
const numberField = (field: number, value: bigint): Uint8Array => joined([varint(BigInt(field << 3 | VARINT)), varint(value)]);
const bytesField = (field: number, value: Uint8Array | string | null): Uint8Array[] => {
  if (value === null) return [];
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  return [varint(BigInt(field << 3 | BYTES)), varint(BigInt(bytes.length)), bytes];
};

/** Fields in the order of their numbers. The first four are always written, the others unless they are null. */
export function encodeFrame({ seqId, logId, service, method, headers, payloadEncoding, payloadType, payload, logIdNew }: Frame): Uint8Array {
  return joined([
    numberField(1, seqId), numberField(2, logId), numberField(3, BigInt(service)), numberField(4, BigInt(method)),
    ...headers.flatMap(({ key, value }) => bytesField(5, joined([...bytesField(1, key), ...bytesField(2, value)]))),
    ...bytesField(6, payloadEncoding), ...bytesField(7, payloadType), ...bytesField(8, payload), ...bytesField(9, logIdNew),
  ]);
}

const broken = () => new MailtrixError('protocol_error', 'a frame of the chat service cannot be read');

/** One field after the other. A value of a type that this protocol does not use is skipped. */
function* fieldsOf(input: Uint8Array): Generator<{ field: number; value: bigint | Uint8Array | null }> {
  let at = 0;
  const number = (): bigint => {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = input[at];
      if (byte === undefined) throw broken();
      at += 1;
      result |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) { if (result >= 1n << 64n) throw broken(); return result; }
    }
    throw broken();
  };
  const take = (length: number): Uint8Array => {
    if (length > input.length - at) throw broken();
    at += length;
    return input.slice(at - length, at);
  };
  while (at < input.length) {
    const tag = number();
    const field = Number(tag >> 3n);
    if (field < 1 || field > 0x1fff_ffff) throw broken();
    switch (Number(tag & 7n)) {
      case VARINT: yield { field, value: number() }; break;
      case BYTES: { const length = number(); if (length > BigInt(input.length)) throw broken(); yield { field, value: take(Number(length)) }; break; }
      case 1: take(8); yield { field, value: null }; break;
      case 5: take(4); yield { field, value: null }; break;
      default: throw broken();
    }
  }
}

const numberOf = (value: bigint | Uint8Array | null): bigint => { if (typeof value !== 'bigint') throw broken(); return value; };
const bytesOf = (value: bigint | Uint8Array | null): Uint8Array => { if (!(value instanceof Uint8Array)) throw broken(); return value; };
const textOf = (value: bigint | Uint8Array | null): string => { try { return decoder.decode(bytesOf(value)); } catch { throw broken(); } };

/** Skips unknown fields. `protocol_error` for bytes that are cut off, too many or no frame, also without one of the first four fields. */
export function decodeFrame(bytes: Uint8Array): Frame {
  if (bytes.length > LIMITS.chatFrameMaxBytes) throw broken();
  const frame: Frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [], payloadEncoding: null, payloadType: null, payload: null, logIdNew: null };
  const seen = new Set<number>();
  for (const { field, value } of fieldsOf(bytes)) {
    seen.add(field);
    switch (field) {
      case 1: frame.seqId = numberOf(value); break;
      case 2: frame.logId = numberOf(value); break;
      case 3: frame.service = Number(BigInt.asIntN(32, numberOf(value))); break;
      case 4: frame.method = Number(BigInt.asIntN(32, numberOf(value))); break;
      case 5: frame.headers.push(headerOf(bytesOf(value))); break;
      case 6: frame.payloadEncoding = textOf(value); break;
      case 7: frame.payloadType = textOf(value); break;
      case 8: frame.payload = bytesOf(value); break;
      case 9: frame.logIdNew = textOf(value); break;
      default: break;
    }
  }
  if ([1, 2, 3, 4].some((field) => !seen.has(field))) throw broken();
  return frame;
}

function headerOf(bytes: Uint8Array): Frame['headers'][number] {
  let key: string | null = null;
  let value: string | null = null;
  for (const part of fieldsOf(bytes)) {
    if (part.field === 1) key = textOf(part.value);
    if (part.field === 2) value = textOf(part.value);
  }
  if (key === null || value === null) throw broken();
  return { key, value };
}

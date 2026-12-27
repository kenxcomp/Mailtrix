import { notImplemented } from '../../domain/errors.ts';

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

/** Fields in the order of their numbers. The first four are always written, the others unless they are null. */
export function encodeFrame(_frame: Frame): Uint8Array { return notImplemented('frames of Feishu'); }
/** Skips unknown fields. `protocol_error` for bytes that are cut off, too many or no frame, also without one of the first four fields. */
export function decodeFrame(_bytes: Uint8Array): Frame { return notImplemented('frames of Feishu'); }

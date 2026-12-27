import type { InstructionProblem } from '../domain/contracts/hub-names.ts';
import { notImplemented } from '../domain/errors.ts';

export type InstructionFile = { text: string } | { problem: InstructionProblem };

/** Reads `MAILTRIX.md`, bounded and without following a link or waiting for a pipe. Line ends become `\n`. */
export function readInstructionFile(_home: string): InstructionFile { return notImplemented('reading MAILTRIX.md'); }

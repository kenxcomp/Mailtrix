import { cutUnits, singleLine } from '../content/boundary.ts';
import { LIMITS } from '../domain/contracts/limits.ts';

const MAX_EXTENSION = 20;

/** The name under which a file is stored and sent, whatever its owner or sender called it. Applied to its own result it changes nothing. */
export function attachmentName(given: string): string {
  // Without the invisible characters first, because one of them could hide a separator or a dot.
  const name = singleLine(given, Number.MAX_SAFE_INTEGER).split(/[/\\]/).at(-1)!.trim();
  if (/^\.*$/.test(name)) return 'attachment';
  return shortened(name, '');
}

/** The names of one message, in order. One that is taken gets a number. Case makes no difference on most computers. */
export function distinctNames(given: readonly string[]): string[] {
  const taken = new Set<string>();
  return given.map((value) => {
    const name = attachmentName(value);
    let unique = name;
    for (let n = 2; taken.has(unique.toLowerCase()); n += 1) unique = shortened(name, ` (${n})`);
    taken.add(unique.toLowerCase());
    return unique;
  });
}

/** Puts `mark` before the extension. A name that is too long loses its middle, not its extension. */
function shortened(name: string, mark: string): string {
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 && name.length - dot <= MAX_EXTENSION ? name.slice(dot) : '';
  const stem = name.slice(0, name.length - extension.length);
  return `${cutUnits(stem, LIMITS.attachmentNameMaxChars - extension.length - mark.length).trimEnd()}${mark}${extension}`;
}

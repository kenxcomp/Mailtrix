import type { DigestSection } from '../domain/types.ts';

export interface SectionBasis { assigned: string | null; newestMessageId: number | null }

/** The one definition of a subscription's section. It is resolved when it is read, so a new rule also applies to old mail. */
export function createSectionResolver(sections: readonly DigestSection[], basisOf: (subscriptionId: number) => SectionBasis, byRules: (messageId: number) => string | null) {
  const known = new Map(sections.map((section) => [section.id, section]));
  const resolved = new Map<number, DigestSection | null>();
  return (subscriptionId: number): DigestSection | null => {
    let section = resolved.get(subscriptionId);
    if (section === undefined) {
      const { assigned, newestMessageId } = basisOf(subscriptionId);
      const id = assigned ?? (newestMessageId === null ? null : byRules(newestMessageId));
      resolved.set(subscriptionId, section = (id === null ? null : known.get(id)) ?? null);
    }
    return section;
  };
}

/** By position, then id, and what has no section last. */
export function compareSections(a: DigestSection | null, b: DigestSection | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

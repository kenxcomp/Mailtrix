import { GRAPH_API } from '../../domain/contracts/oauth.ts';
import { matchVendorRequest, type VendorRequestKind } from '../../domain/contracts/vendor-requests.ts';
import { MailtrixError } from '../../domain/errors.ts';

export const API = `${GRAPH_API}/v1.0/me`;

/** A link from an answer, unchanged, if it leads to this resource and nowhere else. */
export function checkedLink(link: string, kinds: readonly VendorRequestKind[], id: string | null): string {
  const match = matchVendorRequest('outlook', 'GET', link);
  if (!match || !kinds.includes(match.kind) || match.id !== id) throw new MailtrixError('protocol_error', 'Microsoft Graph sent a link that leads somewhere else');
  return link;
}

/** The link is the position. Graph's links do not tell whether they belong to the first round, which is the listing. */
export interface GraphCursor { listing: boolean; link: string }
export function encodeCursor({ listing, link }: GraphCursor): string { return `${listing ? 'listing' : 'changes'} ${link}`; }
export function decodeCursor(text: string, folderId: string): GraphCursor {
  const space = text.indexOf(' ');
  return { listing: text.slice(0, space) === 'listing', link: checkedLink(text.slice(space + 1), ['graph.delta'], folderId) };
}

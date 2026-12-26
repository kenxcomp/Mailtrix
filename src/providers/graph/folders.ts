import { MailtrixError } from '../../domain/errors.ts';
import { ApiRefusal, type ApiClient } from '../api-client.ts';
import { API, checkedLink } from './links.ts';
import { folder, folderList, type FolderList } from './schema.ts';

/** A bound for a server that never stops linking to a next page. */
const MAX_PAGES = 100;

/** The id behind `INBOX`, `id:<folder id>` or display names joined by `/`. The id is what stays when a folder is renamed. */
export async function resolveFolder(client: ApiClient, path: string): Promise<string> {
  try {
    if (path.startsWith('id:')) return await readId(client, path.slice(3));
    const [first, ...rest] = path.split('/') as [string, ...string[]];
    let id = first.toUpperCase() === 'INBOX' ? await readId(client, 'inbox') : await findChild(client, null, first);
    for (const name of rest) id = await findChild(client, id, name);
    return id;
  } catch (error) {
    if (error instanceof ApiRefusal && error.status === 404) throw missing();
    throw error;
  }
}

export async function readId(client: ApiClient, idOrName: string): Promise<string> {
  if (idOrName === '') throw missing();
  const { data } = await client.json(`${API}/mailFolders/${encodeURIComponent(idOrName)}?$select=id`, folder);
  return data.id;
}

async function findChild(client: ApiClient, parentId: string | null, name: string): Promise<string> {
  const base = parentId === null ? `${API}/mailFolders` : `${API}/mailFolders/${encodeURIComponent(parentId)}/childFolders`;
  let url: string | undefined = `${base}?$filter=${encodeURIComponent(`displayName eq '${name.replaceAll("'", "''")}'`)}&$select=id,displayName&$top=100`;
  const found: { id: string; displayName: string }[] = [];
  for (let pages = 0; url !== undefined; pages += 1) {
    if (pages === MAX_PAGES) throw new MailtrixError('protocol_error', 'Microsoft Graph lists folders without an end');
    const data: FolderList = (await client.json(url, folderList)).data;
    found.push(...data.value);
    const next: string | undefined = data['@odata.nextLink'];
    url = next === undefined ? undefined : checkedLink(next, [parentId === null ? 'graph.folders' : 'graph.child_folders'], parentId);
  }
  // The comparison of the server ignores case.
  const match = found.find(({ displayName }) => displayName === name) ?? found[0];
  if (!match) throw missing();
  return match.id;
}

function missing(): MailtrixError { return new MailtrixError('mailbox_missing', 'the mailbox has no such folder'); }

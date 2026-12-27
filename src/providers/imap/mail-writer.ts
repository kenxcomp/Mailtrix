import type { RemoteTarget } from '../../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { MailWriter } from '../../domain/ports.ts';
import type { Secret } from '../../domain/secret.ts';
import type { EngineTimings, ImapAccountConfig, SmtpConfig } from '../../domain/types.ts';
import { openSmtp, sendMail } from '../smtp/client.ts';
import { openConnection } from './client.ts';
import { ImapWriter } from './writer.ts';

export interface ImapWriterDeps {
  account: ImapAccountConfig;
  /** Null when the account has no mail server for sending. */
  smtp: SmtpConfig | null;
  password: () => Promise<Secret>; signal: AbortSignal; timings: EngineTimings;
}

/** The write side of an IMAP account: its mailboxes over IMAP, sending over SMTP with the same password. */
export function createImapMailWriter({ account, smtp, password, signal, timings }: ImapWriterDeps): MailWriter {
  const imap = new ImapWriter(async (idleMs) => openConnection(idleMs === undefined ? timings : { ...timings, socketIdleTimeoutMs: idleMs }, account, await password(), signal), timings.socketIdleTimeoutMs);
  return {
    saveDraft: ({ folder, mime }, dispatch) => imap.append(folder, mime, '\\Draft', dispatch),
    applyLabel: async (target, label, dispatch) => imap.label(own(target), label, dispatch),
    archive: async (target, dispatch) => imap.move(own(target), dispatch),
    quarantine: async (target, dispatch) => imap.move(own(target), dispatch),
    async move() { throw new MailtrixError('not_implemented', 'moving to a folder is not implemented yet'); },
    trash: async (target, dispatch) => imap.move(own(target), dispatch),
    erase: async (target, dispatch) => imap.erase(own(target), dispatch),
    async send(message, dispatch) {
      if (!smtp) throw new MailtrixError('unsupported', 'this account has no mail server for sending');
      const session = await openSmtp(smtp, await password(), signal, timings);
      let refusedRecipients: string[];
      try {
        refusedRecipients = await sendMail(session, message, dispatch, timings);
      } catch (error) { session.connection.destroy(); throw error; }
      session.connection.quit();
      // The mail is out. Whatever happens to the copy, it belongs to the same dispatch and is tried once.
      if (message.sentCopy !== 'append') return { refusedRecipients, sentCopy: 'provider' };
      const stored = await imap.append(message.folder, message.mime, '\\Seen', async () => {}).then(() => true, () => false);
      return { refusedRecipients, sentCopy: stored ? 'stored' : 'failed' };
    },
    close: () => imap.close(),
  };
}

function own(target: RemoteTarget): Extract<RemoteTarget, { provider: 'imap' }> {
  if (target.provider !== 'imap') throw new MailtrixError('invalid_input', 'the message belongs to another provider');
  return target;
}

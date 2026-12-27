import { CODE_QUESTION } from '../../approval/preview.ts';
import { toApprovalRow } from '../../app/read/write-rows.ts';
import type { OperationResult } from '../../app/write-services.ts';
import { sanitize, wrapUntrusted } from '../../content/boundary.ts';
import { EXIT_CODES, type ErrorCode } from '../../domain/contracts/enums.ts';
import type { CliResultOf } from '../../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { given } from '../args.ts';
import type { Command } from '../context.ts';
import { approvalsText, auditText, resultText, UNCLEAR_ADVICE, verifiedText } from '../format-writes.ts';
import { askAtTerminal } from '../secret-input.ts';
import { fitToWidth } from '../width.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;

export const approvalCommands: Record<string, Command> = {
  'approval list': {
    options: { all: { type: 'boolean' } },
    async run(context, args) {
      const approvals = await context.withServices((services) => services.approvals.list({ all: args.flag('all') }));
      const result = { approvals: approvals.map(toApprovalRow), next_cursor: null };
      context.print(result, approvalsText(result));
    },
  },
  'approval show': {
    positionals: ['<id>'], options: { html: { type: 'boolean' } },
    async run(context, args) {
      const preview = await context.withServices((services) => services.approvals.show(args.positional(0)));
      const result: CliResultOf<'approval show'> = { ...toApprovalRow(preview), payload_sha256: preview.payloadSha256, preview: wrapUntrusted(preview.text) };
      if (args.flag('html')) {
        // Nothing is lost by it: a request with a character that this removes cannot be approved.
        context.print({ ...result, html: preview.html === null ? null : wrapUntrusted(preview.html) } satisfies CliResultOf<'approval show'>, preview.html === null ? 'This request has no HTML part.' : sanitize(preview.html).trimEnd());
        return;
      }
      context.print(result, fitToWidth(preview.text, process.stdout.columns));
    },
  },
  'approval approve': {
    positionals: ['<id>'],
    async run(context, args) {
      const id = args.positional(0);
      let mayLeaveDraft = false;
      const result = await context.withServices((services) => services.approvals.approve(id, (preview) => {
        mayLeaveDraft = (preview.action === 'send' || preview.action === 'forward') && services.accounts.list().find((account) => account.id === preview.accountId)?.provider === 'outlook';
        // The preview goes where the question goes, so nobody can answer without having been shown it.
        return askAtTerminal(`${preview.text}\n\n${CODE_QUESTION}`);
      }));
      if (result.state !== 'done') throw failure(result, mayLeaveDraft);
      const answer: CliResultOf<'approval approve'> = { ok: true, id, outcome: result.outcome, refused_recipients: result.refusedRecipients.map(wrapUntrusted), sent_copy: result.sentCopy };
      context.print(answer, resultText(result));
    },
  },
  'approval reject': change((services, args) => services.approvals.reject(args.positional(0)), ['<id>'], 'Request rejected.'),
  'audit list': {
    options: { account: text, limit: text, cursor: text },
    async run(context, args) {
      const input = given<{ accountId?: string; limit?: number; cursor?: string }>({ accountId: args.text('account'), limit: args.number('limit'), cursor: args.text('cursor') });
      const result = await context.withServices((services) => services.audit.list(input));
      context.print(result, auditText(result));
    },
  },
  'audit verify': {
    async run(context) {
      const result = await context.withServices((services) => services.audit.verify());
      context.print(result, verifiedText(result));
      return result.ok ? EXIT_CODES.ok : EXIT_CODES.unexpected;
    },
  },
};

/** `mayLeaveDraft`: Outlook takes a large message as a draft first, and one that Mailtrix must not or cannot delete stays (plan 4A, section 6.9). */
function failure({ outcome }: OperationResult, mayLeaveDraft: boolean): MailtrixError {
  if (outcome === 'unknown') return new MailtrixError('outcome_unknown', `it is not known whether this was done. ${UNCLEAR_ADVICE}`);
  if (outcome === 'partial') return new MailtrixError('outcome_unknown', `only a part of this was done. ${UNCLEAR_ADVICE}`);
  if (outcome === 'gone') return new MailtrixError('not_found', 'the message is not there any more, or has changed; nothing was done');
  return new MailtrixError((outcome.startsWith('failed:') ? outcome.slice('failed:'.length) : 'protocol_error') as ErrorCode, `this was approved but could not be done, and ${mayLeaveDraft ? 'nothing was sent. Look into Drafts: an unfinished copy of a large message can be there' : 'nothing was changed'}. A new try needs a new request`);
}

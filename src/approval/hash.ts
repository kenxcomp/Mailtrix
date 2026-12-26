import { createHash } from 'node:crypto';
import { canonicalApproval, type ApprovalColumns } from '../domain/contracts/canonical.ts';

/** What a person approves: the lower-case hex SHA-256 of every other column of the request. */
export const payloadHash = (row: ApprovalColumns): string => createHash('sha256').update(canonicalApproval(row), 'utf8').digest('hex');

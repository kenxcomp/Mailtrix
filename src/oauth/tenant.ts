import { DEFAULT_TENANT, TENANT_KEYWORDS } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** The tenant becomes a path segment, so only the documented forms pass. */
export function validTenant(tenant: string = DEFAULT_TENANT): string {
  const known = (TENANT_KEYWORDS as readonly string[]).includes(tenant);
  if (known || UUID.test(tenant) || (tenant.length <= 253 && DOMAIN.test(tenant))) return tenant;
  throw new MailtrixError('invalid_input', `the tenant must be ${TENANT_KEYWORDS.join(', ')}, a tenant id or a domain name`);
}

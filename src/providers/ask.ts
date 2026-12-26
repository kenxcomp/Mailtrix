import type { HttpRequest, HttpResponse, HttpTransport } from '../domain/ports.ts';

/** What these mean does not depend on the body: slow down, or try again later. */
const asksToWait = (status: number) => status === 408 || status === 429 || status >= 500;

/**
 * One request to a mail or login service. When the answer breaks off after its headers, these can still ask to wait,
 * so such an answer counts without its body.
 */
export async function ask(http: HttpTransport, request: Omit<HttpRequest, 'progress'>, signal: AbortSignal | undefined, timeoutMs: number): Promise<HttpResponse> {
  let head: Pick<HttpResponse, 'status' | 'headers'> | null = null;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await http({ ...request, progress: { written() {}, answered(received) { head = received; } } }, signal ? AbortSignal.any([signal, timeout]) : timeout);
  } catch (error) {
    const { status, headers } = head ?? { status: 0, headers: {} };
    if (signal?.aborted || !asksToWait(status)) throw error;
    return { status, headers, body: '' };
  }
}

// Asks one of the price sources (price.ts, history.ts, halts.ts) and hands back its text, or why there is none.

const MAX_BYTES = 4_000_000;

type About = { status?: number; headers?: Headers };
export type Asked =
    | ({ ok: true; text: string } & About)
    | ({ ok: false; why: 'slow' | 'refused' | 'cut' | 'too large' | 'unreachable' } & About);

async function textWithin(res: Response, maxBytes: number): Promise<string | null> {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
        size += part.value.byteLength;
        if (size > maxBytes) {
            await reader.cancel();
            return null;
        }
        text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
}

// Only the kind of failure is passed on: the message of a failed request can repeat its headers, and with them a key.
// Redirects are not followed, because a followed one would send the headers to another host.
export async function ask(
    address: string,
    { fetch, timeLimitMs, headers }: { fetch: typeof globalThis.fetch; timeLimitMs: number; headers?: Record<string, string> },
): Promise<Asked> {
    let about: About = {};
    try {
        const res = await fetch(address, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeLimitMs) });
        about = { status: res.status, headers: res.headers };
        if (!res.ok) {
            await res.body?.cancel();
            return { ok: false, why: 'refused', ...about };
        }
        const text = await textWithin(res, MAX_BYTES);
        return text === null ? { ok: false, why: 'too large', ...about } : { ok: true, text, ...about };
    } catch (e) {
        const slow = (e as Error | undefined)?.name === 'TimeoutError';
        return { ok: false, why: slow ? 'slow' : about.status ? 'cut' : 'unreachable', ...about };
    }
}

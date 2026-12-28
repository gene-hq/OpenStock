// Finnhub's quote of one stock: the live price, today's opening price, the previous close and a trade time.

export const quoteUrl = (symbol: string) => `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}`;
export const quoteHeaders = (key: string) => ({ 'X-Finnhub-Token': key });

export type Quote = {
    ok: true;
    price: number;
    open: number | null;
    previousClose: number | null;
    tradedAt: number | null; // ms
};
export type UnreadQuote = { ok: false; why: 'empty' | 'cut' | 'wrong shape' | 'no price' };

const positive = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

export function readQuote(text: string): Quote | UnreadQuote {
    if (!text.trim()) return { ok: false, why: 'empty' };
    let json: { c?: unknown; o?: unknown; pc?: unknown; t?: unknown } | null;
    try {
        json = JSON.parse(text);
    } catch {
        return { ok: false, why: text.trimStart().startsWith('{') ? 'cut' : 'wrong shape' };
    }
    if (typeof json?.c !== 'number' || typeof json.t !== 'number') return { ok: false, why: 'wrong shape' };
    // An unknown symbol answers 200 with every number 0
    const price = positive(json.c);
    if (price === null) return { ok: false, why: 'no price' };
    // Unix seconds, unless they lie beyond the last moment a Date can hold
    const seconds = json.t <= 8.64e12 ? positive(json.t) : null;
    return { ok: true, price, open: positive(json.o), previousClose: positive(json.pc), tradedAt: seconds && seconds * 1000 };
}

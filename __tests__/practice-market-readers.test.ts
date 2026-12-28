import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ask } from '@/lib/practice/market/ask';
import { newYorkMoment, readHalts } from '@/lib/practice/market/halts';
import { barOf, daysUrl, minutesUrl, newYorkDay, readChart, splitOf, type Chart } from '@/lib/practice/market/history';
import { quoteHeaders, quoteUrl, readQuote } from '@/lib/practice/market/price';

const sample = (name: string) => readFileSync(new URL(`./fixtures/practice-price-probe/${name}`, import.meta.url), 'utf8');
const answering = (body: BodyInit | null, init?: ResponseInit) => vi.fn<typeof fetch>(async () => new Response(body, init));
// Never answers by itself, like a stalled socket: only the time limit ends it
const stalled = vi.fn<typeof fetch>((_, init) => new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))));
const limits = { timeLimitMs: 20 };

describe('AC-1 Finnhub quote', () => {
    const quote = sample('finnhub-aapl.json');

    it('reads the price, the opening, the previous close and the trade time', () => {
        expect(readQuote(quote)).toEqual({ ok: true, price: 343.76, open: 346.92, previousClose: 345.67, tradedAt: Date.parse('2026-12-28T21:00:00Z') });
    });

    it('tells a cut, an empty and a slow answer apart', async () => {
        expect(readQuote(quote.slice(0, 30))).toEqual({ ok: false, why: 'cut' });
        expect(readQuote(' ')).toEqual({ ok: false, why: 'empty' });
        await expect(ask(quoteUrl('AAPL'), { fetch: stalled, ...limits })).resolves.toEqual({ ok: false, why: 'slow' });
    });

    it('reports an unknown symbol, which answers with zeros, as no price', () => {
        expect(readQuote('{"c":0,"d":null,"dp":null,"h":0,"l":0,"o":0,"pc":0,"t":0}')).toEqual({ ok: false, why: 'no price' });
    });

    it('leaves out what is zero, and refuses anything that is not a quote', () => {
        expect(readQuote('{"c":5,"o":0,"pc":0,"t":0}')).toEqual({ ok: true, price: 5, open: null, previousClose: null, tradedAt: null });
        expect(readQuote('{"c":5,"o":5,"pc":5,"t":1e15}')).toMatchObject({ ok: true, tradedAt: null }); // later than any Date
        for (const text of ['<html></html>', 'null', '[]', '{"error":"no"}', '{"c":"5","t":1}']) expect(readQuote(text), text).toEqual({ ok: false, why: 'wrong shape' });
    });
});

describe('AC-1 Yahoo chart', () => {
    const smx = sample('yahoo-smx.json');

    it('reads the last price with the time of its trade, and the listed split', () => {
        const chart = readChart(smx) as Chart;
        expect(chart).toMatchObject({ ok: true, price: 7.705, tradedAt: Date.parse('2026-12-28T21:00:00Z') });
        expect(splitOf(chart, '2026-12-28')).toMatchObject({ from: 3.737367, into: 1 });
        expect(splitOf(chart, '2026-12-29')).toBeNull();
    });

    it('finds a day by its New York date, whichever moment the bar carries', () => {
        const chart = readChart(smx) as Chart;
        expect(new Date(chart.bars[0].at).toISOString()).toBe('2026-12-28T21:00:00.000Z'); // the last trade, not the opening
        expect(barOf(chart, '2026-12-28')).toMatchObject({ open: 9.12, close: 7.705, volume: 148759 });
        expect(barOf(chart, '2026-12-29')).toBeNull();
        expect(newYorkDay(Date.parse('2026-12-29T04:59:59Z'))).toBe('2026-12-28');
    });

    it('gives a day without trades no prices', () => {
        const chart = readChart(sample('yahoo-kmar.json')) as Chart;
        expect(barOf(chart, '2026-12-28')).toMatchObject({ open: null, close: null, volume: null });
        expect(barOf(chart, '2026-12-24')).toMatchObject({ open: 30.791, volume: 100 });
        expect(new Date(chart.tradedAt!).toISOString()).toBe('2026-12-23T18:54:44.000Z');
    });

    it('reads 1-minute bars', () => {
        const { bars } = readChart(sample('yahoo-kmar-minutes.json')) as Chart;
        expect(bars[0]).toEqual({ at: Date.parse('2026-12-28T14:46:00Z'), open: 30.7905, high: 30.7905, low: 30.7229, close: 30.7229, volume: 0 });
        expect(bars[1]).toMatchObject({ open: null, volume: null });
        expect([daysUrl('BRK-A'), minutesUrl('BRK-A')]).toEqual([
            'https://query1.finance.yahoo.com/v8/finance/chart/BRK-A?interval=1d&range=5d&events=div%2Csplits',
            'https://query1.finance.yahoo.com/v8/finance/chart/BRK-A?interval=1m&range=1d',
        ]);
    });

    it('turns 32-bit prices back into the price that was meant', () => {
        const priceOf = (sent: number) => (readChart(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: sent } }] } })) as Chart).price;
        expect([138.65499877929688, 0.11800000071525574, 884016.5, 343.76, 0.000012].map(priceOf)).toEqual([138.655, 0.118, 884016.5, 343.76, null]);
    });

    it('tells a cut, an empty and a slow answer apart', async () => {
        expect(readChart(smx.slice(0, 200))).toEqual({ ok: false, why: 'cut' });
        expect(readChart('')).toEqual({ ok: false, why: 'empty' });
        for (const result of ['null', '[]']) expect(readChart(`{"chart":{"result":${result}}}`)).toEqual({ ok: false, why: 'empty' });
        await expect(ask(daysUrl('AAPL'), { fetch: stalled, ...limits })).resolves.toEqual({ ok: false, why: 'slow' });
    });

    it('never throws for an answer of another shape', () => {
        for (const text of ['<html>', 'null', '7', '{}', '{"chart":{"result":[null]}}', '{"chart":{"result":[{"meta":{},"timestamp":"now"}]}}', '{"chart":{"result":[{"meta":{},"timestamp":["now"]}]}}', '{"chart":{"result":[{"meta":{},"timestamp":[1e15]}]}}']) {
            expect(readChart(text), text).toEqual({ ok: false, why: 'wrong shape' });
        }
        const odd = '{"chart":{"result":[{"meta":{},"timestamp":[1798468200],"events":{"splits":{"a":null,"b":{"date":1,"numerator":0,"denominator":2}}},"indicators":{"quote":[null]}}]}}';
        expect(readChart(odd)).toMatchObject({ ok: true, price: null, tradedAt: null, splits: [], bars: [{ open: null, volume: null }] });
    });
});

describe('AC-1 Nasdaq halt list', () => {
    const feed = sample('halts.xml');
    const [head, resumed, halted] = feed.split(/(?=<item>)/);

    it('reads a stock that was halted and resumed, and one halted without a resumption time', () => {
        expect(readHalts(feed)).toEqual({
            ok: true,
            halts: [
                { symbol: 'TDTH', market: 'NASDAQ', reason: 'LUDP', haltedAt: Date.parse('2026-12-28T20:51:57.156Z'), resumesAt: Date.parse('2026-12-28T21:00:00Z') },
                { symbol: 'VRNS', market: 'NASDAQ', reason: 'T12', haltedAt: Date.parse('2026-12-24T21:50:00Z'), resumesAt: null },
            ],
        });
    });

    it('never takes a cut feed for a shorter list', () => {
        expect(readHalts(feed.slice(0, feed.indexOf('VRNS')))).toEqual({ ok: false, why: 'cut' });
        expect(readHalts(`${head}${resumed}</channel></rss>`)).toEqual({ ok: false, why: 'cut' });
        expect(readHalts(`${head}</channel></rss>`)).toEqual({ ok: false, why: 'cut' });
        expect(readHalts('<rss><channel><ndaq:numItems>0</ndaq:numItems></channel></rss>')).toEqual({ ok: true, halts: [] });
    });

    it('tells an empty, a slow and a wrong answer apart', async () => {
        expect(readHalts('\n')).toEqual({ ok: false, why: 'empty' });
        await expect(ask('https://halts.test', { fetch: stalled, ...limits })).resolves.toEqual({ ok: false, why: 'slow' });
        expect(readHalts('<html>Sorry</html>')).toEqual({ ok: false, why: 'wrong shape' });
    });

    it('refuses the whole list when one halt cannot be read', () => {
        expect(readHalts(`${head}${resumed}${halted.replace('16:50:00.000', 'soon')}`)).toEqual({ ok: false, why: 'wrong shape' });
        expect(readHalts(`${head}${resumed}${halted.replace('>VRNS<', '><')}`)).toEqual({ ok: false, why: 'wrong shape' });
    });

    it('turns New York clock times into moments, summer and winter', () => {
        const at = (date: string, time: string) => newYorkMoment(date, time);
        expect(at('12/29/2026', '09:30:00')).toBe(Date.parse('2026-12-29T14:30:00Z'));
        expect(at('07/01/2026', '09:30:00.5')).toBe(Date.parse('2026-07-01T13:30:00.500Z'));
        expect(at('03/08/2026', '03:00:00')).toBe(Date.parse('2026-03-08T07:00:00Z')); // the hour the clocks go forward
        for (const [date, time] of [['02/30/2026', '09:30:00'], ['13/01/2026', '09:30:00'], ['12/29/2026', '25:00:00'], ['', ''], ['12/29/2026', '']]) expect(at(date, time), `${date} ${time}`).toBeNull();
    });
});

describe('asking a source', () => {
    it('hands back the text, the status and the headers', async () => {
        const fetch = answering('{}', { headers: { 'x-ratelimit-reset': '1' } });
        const answer = await ask(quoteUrl('BRK.A'), { fetch, ...limits, headers: quoteHeaders('secret-key') });
        expect(answer).toMatchObject({ ok: true, text: '{}', status: 200 });
        expect(answer.headers?.get('x-ratelimit-reset')).toBe('1');
    });

    it('says why there is no answer', async () => {
        await expect(ask('https://a.test', { fetch: answering('no', { status: 429 }), ...limits })).resolves.toMatchObject({ ok: false, why: 'refused', status: 429 });
        await expect(ask('https://a.test', { fetch: vi.fn().mockRejectedValue(new TypeError('fetch failed')), ...limits })).resolves.toEqual({ ok: false, why: 'unreachable' });
        const broken = new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode('{"c":')), pull: (stream) => stream.error(new TypeError('terminated')) });
        await expect(ask('https://a.test', { fetch: answering(broken), ...limits })).resolves.toMatchObject({ ok: false, why: 'cut', status: 200 });
        await expect(ask('https://a.test', { fetch: answering('x'.repeat(4_000_001)), ...limits })).resolves.toMatchObject({ ok: false, why: 'too large' });
    });

    it('AC-6 sends the key only in a header, never on to another host, and leaves it out of a failure', async () => {
        const fetch = answering(null, { status: 302, headers: { location: 'https://elsewhere.test' } });
        await expect(ask(quoteUrl('AAPL'), { fetch, ...limits, headers: quoteHeaders('secret-key') })).resolves.toMatchObject({ ok: false, why: 'refused', status: 302 });
        expect(fetch).toHaveBeenCalledWith('https://finnhub.io/api/v1/quote?symbol=AAPL', expect.objectContaining({ headers: { 'X-Finnhub-Token': 'secret-key' }, redirect: 'manual' }));
        const failed = await ask(quoteUrl('AAPL'), { fetch: vi.fn().mockRejectedValue(new TypeError('"secret-key" is an invalid header value')), ...limits });
        expect(JSON.stringify(failed)).not.toContain('secret-key');
    });
});

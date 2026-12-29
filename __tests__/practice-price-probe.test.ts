import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    closeShown, evaluate, evaluateClosing, isBeyond, planOfClosing, planOfDay, planOfTrial, readRun, readStocks, report, reportClosing, runProbe,
} from '../scripts/lib/practice-price-probe.mjs';

const DAY = '2026-12-29';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const at = (time: string) => Date.parse(`${DAY}T${time}Z`);
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const newYork = (ms: number) => {
    const [year, month, day, time] = new Date(ms - 5 * 60 * MINUTE).toISOString().slice(0, 23).split(/[-T]/);
    return { date: `${month}/${day}/${year}`, time };
};

type Trades = { at: number; open?: number | null; close?: number | null; volume?: number | null };
const quote = (c: number, { o = c, pc = c, t = at('15:00:00') } = {}) => JSON.stringify({ c, o, pc, t: t / 1000 });
const chart = (price: number, t: number, bars: Trades[] = [], split?: { into: number; from: number }) => JSON.stringify({
    chart: { result: [{
        meta: { regularMarketPrice: price, regularMarketTime: t / 1000 },
        timestamp: bars.map((bar) => bar.at / 1000),
        events: split && { splits: { a: { date: at('14:30:00') / 1000, numerator: split.into, denominator: split.from } } },
        indicators: { quote: [{ open: bars.map(({ open = price }) => open), close: bars.map(({ close = price }) => close), volume: bars.map(({ volume = 1000 }) => volume) }] },
    }] },
});
const feed = (halts: Array<{ symbol: string; from: number; to?: number }>) => `<rss><ndaq:numItems>${halts.length}</ndaq:numItems>${halts.map(({ symbol, from, to }) =>
    `<item><ndaq:IssueSymbol>${symbol}</ndaq:IssueSymbol><ndaq:HaltDate>${newYork(from).date}</ndaq:HaltDate><ndaq:HaltTime>${newYork(from).time}</ndaq:HaltTime><ndaq:ReasonCode>LUDP</ndaq:ReasonCode>`
    + (to ? `<ndaq:ResumptionDate>${newYork(to).date}</ndaq:ResumptionDate><ndaq:ResumptionTradeTime>${newYork(to).time}</ndaq:ResumptionTradeTime></item>` : '</item>')).join('')}</rss>`;

const FIXED = ['AAPL', 'SPY', 'BRK.A', 'KOOL', 'KMAR'];
const SPLITS = 'BOXL=1:20,DUO=1:10,AIDX=1:25,JEM=1:30,FFAI=1:50,MIRA=1:40,KTTA=1:15,SES=1:12,SEGG=1:10,AVAZ=1:5,CRDX=1:8,SUIL=1:6,HOWL=1:10,XRPI=2:1';
const PRICES: Record<string, number> = { AAPL: 343.76, SPY: 738.58, 'BRK.A': 884805, KOOL: 13.8335, KMAR: 30.7229, TMQ: 3.1, GSM: 4.2, CYH: 2.9, DSX: 1.8, GAU: 1.5, HDSN: 4.9, KO: 70, F: 12, IBKR: 81, GME: 25, JPM: 300 };

type Sent = { host: string; stock: string; at: number; key: string | null; address: string };
type Answer = Response | Error;
/** A market in which every stock trades all day, BOXL and DUO split with every sign, and three stocks are halted. */
function market({ halts = [], change = () => null, delay = 120 }: { halts?: Array<{ symbol: string; from: number; to: number }>; change?: (sent: Sent) => Answer | null; delay?: number } = {}) {
    const sent: Sent[] = [];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
        const address = String(input);
        const { host, pathname, searchParams } = new URL(address);
        const now = Date.now();
        const request = { host, address, at: now, stock: searchParams.get('symbol') ?? pathname.split('/').pop()!.replace('-', '.'), key: new Headers(init?.headers).get('x-finnhub-token') };
        sent.push(request);
        const other = change(request);
        if (other instanceof Error && other.name === 'TimeoutError') await new Promise((resolve) => setTimeout(resolve, 5 * SECOND));
        else await new Promise((resolve) => setTimeout(resolve, delay));
        if (other instanceof Error) throw other;
        if (other) return other;
        if (host === 'www.nasdaqtrader.com') {
            return new Response(feed(halts.filter(({ from }) => from <= now).map(({ to, ...halt }) => ({ ...halt, to: now >= to - 5 * MINUTE ? to : undefined }))));
        }
        const { stock } = request;
        const price = PRICES[stock] ?? 5;
        const traded = Math.floor(now / SECOND) * SECOND;
        const shows = ['BOXL', 'DUO'].includes(stock) && now >= at('14:30:00');
        const adjusted = { BOXL: 0.1552 * 20, DUO: 0.4382 * 10 }[stock];
        if (host === 'finnhub.io') return new Response(quote(price, { pc: shows ? adjusted : price, t: traded }));
        const bars = searchParams.get('interval') === '1m'
            ? Array.from({ length: Math.floor((now - at('14:30:00')) / MINUTE) }, (_, i) => ({ at: at('14:30:00') + i * MINUTE }))
            : now >= at('14:30:00') ? [{ at: at('14:30:00') }] : [];
        return new Response(chart(price, traded, bars, shows ? { BOXL: { into: 1, from: 20 }, DUO: { into: 1, from: 10 } }[stock] : undefined));
    });
    return { sent, fetch: fetch as unknown as typeof globalThis.fetch };
}

const most = (times: number[], span: number) => Math.max(...times.map((from) => times.filter((time) => time >= from && time <= from + span).length));
const timesOf = (sent: Sent[], host: string) => sent.filter((one) => one.host === host).map((one) => one.at);
const askedAt = (sent: Sent[], from: string, to: string) => [...new Set(sent.filter((one) => one.host === 'finnhub.io' && one.at >= at(from) && one.at < at(to)).map(({ stock }) => stock))];

async function run(plan: object, { fetch }: { fetch: typeof globalThis.fetch }, earlier: string[] = []) {
    const lines = [...earlier];
    const said: string[] = [];
    const running = runProbe({ plan, before: readRun(lines.join('\n')).entries, key: 'secret-key', fetch, write: (line: string) => lines.push(line), log: (line: string) => said.push(line) });
    await vi.runAllTimersAsync();
    await running;
    return { lines, said, result: () => readRun([JSON.stringify({ plan }), ...lines].join('\n')) };
}

describe('AC-2 schedule', { timeout: 60 * SECOND }, () => {
    const plan = planOfDay(DAY, { splits: readStocks(SPLITS) });
    const halts = [
        { symbol: 'HALA', from: at('14:40:00'), to: at('14:50:00') },
        { symbol: 'HALB', from: at('14:42:00'), to: at('14:55:00') },
        { symbol: 'HALC', from: at('14:45:00'), to: at('15:20:00') },
    ];
    beforeEach(() => void vi.useFakeTimers({ now: at('13:58:00') }));
    afterEach(() => void vi.useRealTimers());

    it('stays within 24 Finnhub requests and one halt list in any 60 seconds, all day long', async () => {
        const world = market({ halts });
        const { result } = await run(plan, world);
        expect(most(timesOf(world.sent, 'finnhub.io'), MINUTE)).toBe(24);
        expect(most(timesOf(world.sent, 'www.nasdaqtrader.com'), MINUTE)).toBe(1);

        for (const from of ['14:00:00', '14:05:00', '14:10:00', '14:15:00', '14:20:00']) {
            expect(askedAt(world.sent, from, clock(at(from) + MINUTE)).sort(), from).toEqual([...FIXED, ...plan.splits.map(({ symbol }) => symbol), 'TMQ', 'GSM'].sort());
        }
        const held = [...FIXED, 'BOXL', 'DUO', 'AIDX', 'JEM', 'TMQ', 'GSM'];
        const tenth = (from: string, to: string, places = held) => askedAt(world.sent, from, to).filter((stock) => !places.includes(stock));
        expect(askedAt(world.sent, '14:25:00', '14:25:30')).toEqual([...held, 'FFAI']);
        expect(tenth('14:25:30', '14:40:00')).toEqual(['MIRA', 'KTTA', 'SES', 'SEGG', 'AVAZ', 'CRDX', 'SUIL', 'HOWL', 'XRPI', 'FFAI']);
        // The first halt listed keeps place 10 until 5 minutes after it resumed, then comes the next
        expect(tenth('14:42:00', '14:55:00')).toEqual(['HALA']);
        expect(tenth('14:55:00', '15:00:00')).toEqual(['HALB']);
        expect(tenth('15:00:00', '15:25:00')).toEqual(['HALC']);
        expect(tenth('15:25:00', '15:30:00')).not.toContain('HALC');
        // BOXL and DUO have shown everything; AIDX and JEM have not and stay
        const later = [...FIXED, 'KO', 'F', 'AIDX', 'JEM', 'TMQ', 'GSM'];
        expect(askedAt(world.sent, '15:30:00', '15:30:30').slice(0, 11)).toEqual(later);
        expect(tenth('15:30:00', '16:05:00', later)).toEqual(expect.arrayContaining(['BOXL', 'DUO', 'FFAI', 'XRPI']));

        const { holders, missedRounds, gaps, coverage, a, b } = evaluate(result());
        expect(holders).toEqual([held, later]);
        expect([missedRounds, gaps]).toEqual([[], []]);
        expect(Math.max(...coverage.filter(({ stock }) => held.includes(stock)).map(({ finnhub }) => finnhub.longest))).toBeLessThan(31 * SECOND);
        expect(a.halts.map(({ symbol }) => symbol)).toEqual(['HALA', 'HALB', 'HALC']);
        expect([a.halted, b.halted]).toEqual(['no', 'no']); // this market trades on during a halt
        const cut = result();
        const stopped = evaluate({ ...cut, entries: cut.entries.filter(({ asked }) => asked < at('15:50:00')) }).gaps;
        expect(stopped).toHaveLength(11 * 2);
        expect(stopped[0]).toMatchObject({ stock: 'AAPL', to: at('16:05:00'), cause: 'the script was not running' });

        // The independent record: 1-minute bars and 3 months of daily bars of every stock that was asked
        const stocks = [...new Set(world.sent.filter(({ host }) => host === 'finnhub.io').map(({ stock }) => stock))];
        for (const query of ['interval=1m', 'range=3mo']) expect(world.sent.filter(({ address }) => address.includes(query)).map(({ stock }) => stock), query).toEqual(stocks);
        const { text, cited } = report(evaluate(result()));
        expect(text).toContain('| HALA | LUDP | 2026-12-29T14:40:00 | 14:50:00 |');
        expect(cited.length).toBeGreaterThan(50);
    });

    it('asks Finnhub and Yahoo for the same stock at the same moment', async () => {
        const world = market();
        await run(planOfTrial(plan, Date.now(), 3), world);
        const yahoo = world.sent.filter(({ address }) => address.includes('range=5d'));
        expect(world.sent.filter(({ host }) => host === 'finnhub.io').map(({ stock, at }) => [stock, at])).toEqual(yahoo.map(({ stock, at }) => [stock, at]));
    });

    it('goes on after failed, slow and refused requests without asking again in the round', async () => {
        const failures = [new TypeError('fetch failed'), new DOMException('', 'TimeoutError'), null, null];
        const world = market({
            change: ({ stock, at: now }) => {
                if (now >= at('14:20:00') || !['AAPL', 'SPY', 'KOOL'].includes(stock)) return null;
                return stock === 'KOOL' ? new Response('no', { status: 503 }) : failures[stock === 'AAPL' ? 0 : 1];
            },
        });
        const { result } = await run(plan, world);
        expect(most(timesOf(world.sent, 'finnhub.io'), MINUTE)).toBe(24);
        expect(world.sent.filter(({ stock, host, at: now }) => host === 'finnhub.io' && ['AAPL', 'SPY', 'KOOL'].includes(stock) && now < at('14:05:00'))).toHaveLength(3);
        const { missedRounds, coverage } = evaluate(result());
        expect(missedRounds).toHaveLength(4 * 3 * 2);
        expect(missedRounds.slice(0, 6).map(({ stock, source, cause }) => `${stock} ${source} ${cause}`)).toEqual([
            'AAPL finnhub unreachable ×1', 'AAPL yahoo unreachable ×1', 'SPY finnhub slow ×1', 'SPY yahoo slow ×1', 'KOOL finnhub refused ×1', 'KOOL yahoo refused ×1',
        ]);
        expect(clock(coverage[0].yahoo.last!)).toBe('16:04:30');
    });

    it('leaves Finnhub alone after a 429 until the time its header names, and still asks Yahoo', async () => {
        const world = market({
            change: ({ host, at: now }) => (host === 'finnhub.io' && now >= at('14:40:00') && now < at('14:41:00')
                ? new Response('', { status: 429, headers: { 'x-ratelimit-reset': String(at('14:43:00') / 1000) } }) : null),
        });
        const { result } = await run(plan, world);
        expect(world.sent.filter(({ host, at: now }) => host === 'finnhub.io' && now > at('14:40:01') && now < at('14:43:00'))).toEqual([]);
        expect(world.sent.filter(({ stock, address, at: now }) => stock === 'AAPL' && address.includes('range=5d') && now >= at('14:40:00') && now < at('14:43:00'))).toHaveLength(6);
        const { gaps } = evaluate(result());
        expect(gaps.map(({ stock, source }) => `${stock} ${source}`)).toContain('AAPL finnhub');
        expect(gaps.every(({ source, cause }) => source === 'finnhub' && cause.includes('paused'))).toBe(true);
    });

    it.each([120, 4_900])('goes on with the same file after a stop in the middle of requests that take %i ms', async (delay) => {
        const world = market({ halts, delay });
        const { lines } = await run(plan, world);
        const stopped = async (time: string) => {
            const stop = world.sent.findLast((one) => one.at < at(time))!.at + 50;
            vi.setSystemTime(stop + SECOND);
            const next = market({ halts, delay });
            const { result } = await run(plan, next, lines.filter((line) => Date.parse(JSON.parse(line).received) < stop));
            const all = [...world.sent.filter((one) => one.at < stop), ...next.sent];
            expect(most(timesOf(all, 'finnhub.io'), MINUTE)).toBeLessThanOrEqual(24);
            expect(most(timesOf(all, 'www.nasdaqtrader.com'), MINUTE)).toBe(1);
            return { next, ...evaluate(result()) };
        };
        const early = await stopped('14:05:21');
        expect(early.missedRounds).toEqual([]);
        expect(askedAt(early.next.sent, '14:05:21', '14:10:00').length).toBeLessThanOrEqual(21 - 7);

        const late = await stopped('15:39:51');
        expect(late.gaps).toEqual([]);
        expect(askedAt(late.next.sent, '15:43:00', '15:43:30')).toEqual(expect.arrayContaining([...FIXED, 'KO', 'F', 'AIDX', 'JEM', 'TMQ', 'GSM']));
    });

    it.each([
        ['an adjusted previous close', 'finnhub.io', () => quote(4.4, { pc: 0.4382, t: Date.now() })],
        ['a listed split', 'query1.finance.yahoo.com', () => chart(4.4, Date.now(), [{ at: at('14:30:00') }])],
        ['an opening price with volume', 'query1.finance.yahoo.com', () => chart(4.4, Date.now(), [{ at: at('14:30:00'), volume: 0 }], { into: 1, from: 10 })],
    ])('keeps a split stock in its place at 15:30 while it lacks %s', async (_, source, body) => {
        const world = market({ change: ({ stock, host }) => (stock === 'DUO' && host === source ? new Response(body()) : null) });
        const { result } = await run(plan, world);
        expect(evaluate(result()).holders[1].slice(5, 9)).toEqual(['KO', 'DUO', 'AIDX', 'JEM']);
    });

    it('reads the 1-minute bars again 20 minutes later when one stock failed', async () => {
        const world = market({ change: ({ stock, address, at: now }) => (stock === 'KMAR' && address.includes('interval=1m') && now < at('16:10:00') ? new Response('', { status: 503 }) : null) });
        const { result } = await run(plan, world);
        expect(world.sent.filter(({ stock, address }) => stock === 'KMAR' && address.includes('interval=1m')).map(({ at: now }) => clock(now).slice(0, 5))).toEqual(['16:05', '16:25']);
        expect(evaluate(result()).a.rows.find(({ stock }) => stock === 'KMAR')!.verdict).toBe('yes');
    });

    it.each([['no such stock', 'query1.finance.yahoo.com', () => new Response('', { status: 404 })], ['a price of zero', 'finnhub.io', () => new Response(quote(0))], ['a price above $5', 'finnhub.io', () => new Response(quote(5.5))]])(
        'keeps a cheap stock and a halted one in their places after one stray answer with %s', async (_, source, body) => {
            const list = [{ symbol: 'HALA', from: at('15:00:00'), to: at('15:25:00') }];
            const world = market({ halts: list, change: ({ stock, host, at: now }) => (['TMQ', 'HALA'].includes(stock) && host === source && now >= at('15:10:00') && now < at('15:10:30') ? body() : null) });
            const { result } = await run(plan, world);
            expect(askedAt(world.sent, '15:12:00', '15:12:30')).toEqual(expect.arrayContaining(['TMQ', 'GSM', 'HALA']));
            expect(evaluate(result()).holders[1].slice(9)).toEqual(['TMQ', 'GSM']);
        });

    it.each([
        ['costs more than $5', { change: ({ stock, host }: Sent) => (stock === 'TMQ' && host === 'finnhub.io' ? new Response(quote(5.01)) : null) }],
        ['costs less than $1', { change: ({ stock, host }: Sent) => (stock === 'TMQ' && host === 'finnhub.io' ? new Response(quote(0.99)) : null) }],
        ['has a split that day', { change: ({ stock, address }: Sent) => (stock === 'TMQ' && address.includes('range=5d') ? new Response(chart(3, at('14:00:00'), [], { into: 1, from: 5 })) : null) }],
        ['is halted', { halts: [{ symbol: 'TMQ', from: at('13:00:00'), to: at('17:00:00') }] }],
    ])('gives the place of a cheap stock that %s to the next reserve', async (_, setting) => {
        const world = market(setting);
        const { result } = await run(plan, world);
        expect(askedAt(world.sent, '14:05:00', '14:06:00').slice(-2)).toEqual(['GSM', 'CYH']);
        expect(askedAt(world.sent, '14:25:00', '14:25:30').slice(9, 11)).toEqual(['GSM', 'CYH']);
        expect(evaluate(result()).holders[0].slice(9)).toEqual(['GSM', 'CYH']);
    });

    it('lets a stock halted for longer and the other splits take turns in place 10', async () => {
        const world = market({ halts: [{ symbol: 'LONG', from: at('01:00:00'), to: at('23:00:00') }] });
        await run(plan, world);
        const tenth = world.sent.filter(({ host, at: now }) => host === 'finnhub.io' && now >= at('14:25:00') && now < at('14:36:00')).map(({ stock }) => stock).filter((_, i) => i % 12 === 11);
        expect(tenth.slice(0, 13)).toEqual(['LONG', 'FFAI', 'MIRA', 'KTTA', 'SES', 'SEGG', 'AVAZ', 'CRDX', 'SUIL', 'HOWL', 'XRPI', 'LONG', 'FFAI']);
    });

    it('gives place 10 to a halt that began before 14:25, and passes over one whose stock no source knows', async () => {
        const world = market({
            halts: [{ symbol: 'NONE', from: at('14:09:00'), to: at('23:00:00') }, { symbol: 'HALX', from: at('14:10:00'), to: at('23:00:00') }],
            change: ({ stock, host }) => (stock === 'NONE' && host === 'finnhub.io' ? new Response(quote(0)) : null),
        });
        await run(plan, world);
        const tenth = askedAt(world.sent, '14:25:00', '14:40:00').filter((stock) => ['NONE', 'HALX', 'FFAI'].includes(stock));
        expect(tenth).toEqual(['NONE', 'HALX']);
    });

    it('AC-6 never writes the key, not even when a request fails with it in the message', async () => {
        const world = market({ change: ({ host }) => (host === 'finnhub.io' ? new TypeError('"secret-key" is not a legal header value') : null) });
        const { lines, said } = await run(planOfTrial(plan, Date.now(), 2), world);
        expect(lines.filter((line) => JSON.parse(line).failure === 'unreachable').length).toBeGreaterThan(20);
        expect([...lines, ...said].join('\n')).not.toContain('secret-key');
        for (const { host, address, key } of world.sent) {
            expect(address).not.toContain('secret-key');
            expect(key).toBe(host === 'finnhub.io' ? 'secret-key' : null);
        }
    });

    it('asks the 12 closing stocks every minute from 20:58 to 21:45 and once at 23:00, and no halt list', async () => {
        vi.setSystemTime(at('20:57:00'));
        const closing = planOfClosing(DAY);
        const world = market({ change: ({ stock }) => (stock === 'JPM' ? new TypeError('fetch failed') : null) });
        const { lines, result } = await run(closing, world);
        const finnhub = world.sent.filter(({ host }) => host === 'finnhub.io');
        expect(most(finnhub.map(({ at: now }) => now), MINUTE)).toBeLessThanOrEqual(24);
        expect(finnhub).toHaveLength(12 * 49);
        expect(finnhub.filter(({ stock }) => stock === 'AAPL').map(({ at: now }) => clock(now))).toEqual([...Array.from({ length: 48 }, (_, i) => clock(at('20:58:00') + i * MINUTE)), '23:00:00']);
        expect(timesOf(world.sent, 'www.nasdaqtrader.com')).toEqual([]);
        const { rows } = evaluateClosing(result());
        expect(rows.find(({ stock }: { stock: string }) => stock === 'JPM')).toMatchObject({ verdict: 'not seen', sides: [{ asked: 49, read: [] }, { asked: 49, read: [] }] });
        expect(rows.find(({ stock }: { stock: string }) => stock === 'BRK.A')!.verdict).toBe('yes');

        vi.setSystemTime(at('23:10:00'));
        const late = await run(closing, market(), lines.filter((line) => Date.parse(JSON.parse(line).slot) < at('22:00:00')));
        expect(JSON.parse(late.lines.at(-1)!).asked.slice(11, 16)).toBe('23:10');
        expect(evaluateClosing(late.result()).rows[0]).toMatchObject({ stock: 'AAPL', verdict: 'yes' });
    });
});

describe('AC-1 evaluation', () => {
    const plan = planOfDay(DAY, { splits: readStocks('BOXL=1:20') });
    type Line = { source: string; stock?: string; slot: string; asked: string; received: string; status: number; raw?: string; failure?: string };
    const line = (source: string, stock: string | undefined, time: string | number, raw: string): Line => {
        const asked = typeof time === 'number' ? time : at(time);
        return { source, stock, slot: new Date(asked).toISOString(), asked: new Date(asked).toISOString(), received: new Date(asked + 200).toISOString(), status: 200, raw };
    };
    const judge = (lines: Line[], changed = {}) => evaluate(readRun([{ plan: { ...plan, ...changed } }, ...lines].map((one) => JSON.stringify(one)).join('\n')));

    it('turns nothing into a yes when nothing was seen', () => {
        const result = judge([]);
        expect([result.a, result.b, result.c, result.d, result.e].map(({ answer }) => answer)).toEqual(Array(5).fill('not seen'));
        const { text } = report(result);
        expect(text).toContain('Cheap, $1 to $5: no pair, so nothing is said about the 1%.');
        expect(text).toContain('None of the other stocks qualifies.');
    });

    const pair = (stock: string, time: string | number, ours: number, theirs: number, t = (typeof time === 'number' ? time : at(time)) - 10 * SECOND) =>
        [line('finnhub', stock, time, quote(ours, { t })), line('yahoo', stock, time, chart(theirs, t, [{ at: at('14:30:00'), open: theirs }]))];

    describe('previous close on a split day', () => {
        const quotes = (...closes: Array<[string, number]>) => judge(closes.map(([time, pc]) => line('finnhub', 'BOXL', time, quote(3.1, { pc })))).c;

        it('tells not moved on yet, the last close and adjusted apart', () => {
            const ratio = { into: 1, from: 20 };
            expect([0.1346, 0.1552, 3.104, 0.5].map((pc) => closeShown('BOXL', pc, ratio))).toEqual(['before', 'last', 'adjusted', 'other']);
            expect(closeShown('BOXL', 3.104, undefined)).toBe('other');
            expect(closeShown('BOXL', 3.104 * 1.021, ratio)).toBe('other');
        });

        const [byOpening, inTheMorning, never] = ['`pc` is adjusted for today’s splits by the opening', '`pc` is adjusted only later in the morning', '`pc` cannot be trusted at all'];

        it('names the row of the table in 5.6', () => {
            expect(quotes(['14:05:00', 0.1346], ['14:20:00', 0.1552], ['14:30:05', 3.104])).toMatchObject({ row: byOpening, answer: 'yes', splits: [{ pc: { before: { shows: 'last' }, after: { shows: 'adjusted' } } }] });
            expect(quotes(['14:20:00', 0.1552], ['14:30:05', 0.1552], ['14:50:00', 3.104])).toMatchObject({ row: inTheMorning, answer: 'no' });
            expect(quotes(['14:20:00', 0.1346], ['14:30:05', 0.1552], ['15:50:00', 0.1552])).toMatchObject({ row: never, answer: 'no' });
            expect(quotes(['14:30:05', 3.104], ['14:31:05', 0.1552])).toMatchObject({ row: never, answer: 'no' });
            expect(quotes(['14:20:00', 3.104])).toMatchObject({ row: null, answer: 'not seen' });
        });

        it('gives no row for what was not seen at the opening or cannot be compared', () => {
            const late = judge([line('finnhub', 'BOXL', '14:20:00', quote(3.1, { pc: 0.1552 })), line('finnhub', 'BOXL', '14:32:00', quote(3.1, { pc: 3.104 }))]);
            expect(late.c).toMatchObject({ row: null, answer: 'not seen' });
            expect(report(late).text).toContain('| no row: first asked again more than 2 minutes after the opening, already adjusted |');
            expect(quotes(['14:20:00', 3.104], ['14:50:00', 3.104])).toMatchObject({ row: byOpening });
            expect(quotes(['14:20:00', 3.104], ['14:30:05', 3.104], ['14:31:05', 0])).toMatchObject({ row: byOpening });
            const other = [line('finnhub', 'ABCD', '14:20:00', quote(5, { pc: 5 })), line('finnhub', 'ABCD', '14:30:05', quote(5, { pc: 50 }))];
            expect(judge(other, { splits: readStocks('ABCD=1:10') }).c).toMatchObject({ row: null, answer: 'not seen' });
        });

        it('takes the ratio from Yahoo when none was given', () => {
            const lines = [line('finnhub', 'BOXL', '14:31:00', quote(3.1, { pc: 3.104 })), line('yahoo', 'BOXL', '14:40:00', chart(3.1, at('14:39:00'), [], { into: 1, from: 20 }))];
            expect(judge(lines, { splits: readStocks('BOXL') }).c).toMatchObject({ row: byOpening, splits: [{ ratio: { into: 1, from: 20 } }] });
            expect(judge(lines.slice(0, 1), { splits: readStocks('BOXL') }).c).toMatchObject({ row: null, answer: 'not seen' });
        });
    });

    describe('trade times', () => {
        const moving = [['14:32:00', '14:31:50'], ['14:42:00', '14:41:50']].map(([time, t]) => line('finnhub', 'KMAR', time, quote(30.72, { t: at(t) })));
        const bars = (...list: Trades[]) => line('minutes', 'KMAR', '16:05:30', chart(30.72, at('16:00:00'), list));
        const kmar = (lines: Line[]) => judge(lines).a.rows.find(({ stock }) => stock === 'KMAR')!;

        it('says no when a time moves although nothing was traded', () => {
            expect(kmar([...moving, bars({ at: at('14:31:00') })])).toMatchObject({ verdict: 'no', unmatched: [{ small: false }] });
            expect(kmar([...moving, bars({ at: at('14:31:00') }, { at: at('14:41:00') })])).toMatchObject({ verdict: 'yes', unmatched: [] });
            expect(kmar([...moving, bars({ at: at('14:31:00') }, { at: at('14:41:00'), volume: 0 })])).toMatchObject({ verdict: 'no', unmatched: [{ small: true }] });
            expect(kmar(moving).verdict).toBe('not seen');
        });

        it('gives the answer without the marked times too when a no rests only on them', () => {
            const others = [
                ...['AAPL', 'SPY'].map((stock) => line('finnhub', stock, '14:45:00', quote(300, { t: at('14:44:50') }))),
                line('nasdaq', undefined, '14:41:00', feed([{ symbol: 'HALA', from: at('14:40:00') }])), line('finnhub', 'HALA', '14:45:00', quote(5, { t: at('14:40:00') })),
            ];
            const marked = judge([...others, ...moving, bars({ at: at('14:31:00') }, { at: at('14:41:00'), volume: 0 })]);
            expect(marked.a).toMatchObject({ quiet: 'no', answer: 'no', without: 'yes' });
            expect(report(marked).text).toContain('Finnhub’s `t` **no**, only because of times whose 1-minute bar shows no volume; without them **yes**.');
            const both = judge([...others, ...moving, bars({ at: at('14:41:00'), volume: 0 })]);
            expect(both.a).toMatchObject({ answer: 'no', without: 'no' });
            expect(report(both).text).not.toContain('only because of');
        });

        it('takes a time within a minute of a minute with trades, and lets BRK.A alone decide nothing', () => {
            const verdict = (t: string) => kmar([line('finnhub', 'KMAR', '14:50:00', quote(30.72, { t: at(t) })), bars({ at: at('14:41:00') })]).verdict;
            expect(['14:39:59', '14:40:00', '14:43:00', '14:43:01'].map(verdict)).toEqual(['no', 'yes', 'yes', 'no']);
            const alone = judge([line('finnhub', 'BRK.A', '14:50:00', quote(884805, { t: at('14:49:00') })), line('minutes', 'BRK.A', '16:05:30', chart(884805, at('16:00:00'), []))]).a;
            expect(alone.rows.find(({ stock }) => stock === 'BRK.A')!.verdict).toBe('no');
            expect(alone).toMatchObject({ quiet: 'not seen', answer: 'not seen' });
        });

        it('names the row of the table in 5.6 for both times together', () => {
            const seen = (source: string, halted: string) => [
                ...['AAPL', 'SPY'].map((stock) => [stock, '14:44:50']), ['KMAR', '14:41:30'], ['HALA', halted],
            ].map(([stock, t]) => line(source, stock, '14:45:00', source === 'finnhub' ? quote(5, { t: at(t) }) : chart(5, at(t))));
            const rows = (finnhub: string, yahoo: string) => judge([
                line('nasdaq', undefined, '14:41:00', feed([{ symbol: 'HALA', from: at('14:40:00') }])), ...seen('finnhub', finnhub), ...seen('yahoo', yahoo),
                ...['KMAR', 'HALA'].map((stock) => line('minutes', stock, '16:05:30', chart(5, at('16:00:00'), [{ at: at('14:41:00') }, { at: at('14:39:00') }]))),
            ]).rows;
            const [follows, moves, neither] = ['Finnhub’s `t` follows real trades and stands still during a halt', 'Finnhub’s `t` moves without trades, Yahoo’s is right', 'Neither is right'];
            expect(rows('14:40:00', '14:40:00')).toMatchObject({ a: [follows], b: [] });
            expect(rows('14:41:30', '14:40:00')).toMatchObject({ a: [moves], b: [moves] });
            expect(rows('14:41:30', '14:41:30')).toMatchObject({ a: [neither], b: [neither] });
        });

        it('wants 95% of the answers of busy stocks to be at most 60 seconds old', () => {
            const busy = (late: number) => ['AAPL', 'SPY'].flatMap((stock) => Array.from({ length: 100 }, (_, i) =>
                line('yahoo', stock, at('14:31:00') + i * 30 * SECOND, chart(300, at('14:31:00') + i * 30 * SECOND - (i < late ? 61 : 10) * SECOND))));
            expect(judge(busy(5)).b).toMatchObject({ busy: 'yes', answer: 'not seen' });
            expect(judge(busy(6))).toMatchObject({ b: { busy: 'no', answer: 'no', rows: [{ stock: 'AAPL', median: 10_200, late: 61_200 }, {}, {}, {}, {}, {}, {}, {}] }, rows: { a: [], b: ['Yahoo’s time is late by more than 1 minute for busy stocks'] } });
        });

        it('wants the time of a halted stock to stand still until trading resumes', () => {
            const list = [line('nasdaq', undefined, '14:41:00', feed([{ symbol: 'HALA', from: at('14:40:00') }])), line('nasdaq', undefined, '14:50:00', feed([{ symbol: 'HALA', from: at('14:40:00'), to: at('14:55:00') }]))];
            const halted = (...times: Array<[string, string]>) => judge([...list, ...times.map(([time, t]) => line('finnhub', 'HALA', time, quote(5, { t: at(t) })))]).a;
            expect(halted(['14:45:00', '14:40:15'], ['14:56:00', '14:55:01'])).toMatchObject({ halted: 'yes', halts: [{ symbol: 'HALA', during: [{}], moved: [] }] });
            expect(halted(['14:45:00', '14:40:16'])).toMatchObject({ halted: 'no' });
            expect(halted(['14:56:00', '14:52:00'])).toMatchObject({ halted: 'no' });
            expect(halted(['14:56:00', '14:55:01'])).toMatchObject({ halted: 'not seen' });
            const open = judge([list[0], line('finnhub', 'HALA', '15:50:00', quote(5, { t: at('14:40:00') }))]).a;
            expect(open).toMatchObject({ halted: 'yes', halts: [{ resumesAt: null }] });
            const since = line('nasdaq', undefined, '14:26:00', feed([{ symbol: 'LONG', from: at('14:30:00') - 5 * 24 * 60 * MINUTE }]));
            expect(judge([since, line('finnhub', 'LONG', '14:40:00', quote(5, { t: at('14:30:00') }))]).a.halted).toBe('no');
        });
    });

    describe('opening prices', () => {
        const yahoo = (time: string, open: number | null, volume = 10) => line('yahoo', 'KOOL', time, chart(13, at(time), [{ at: at('14:30:00'), open, volume }]));
        const kool = (...lines: Line[]) => judge(lines).d.openings.find(({ stock }) => stock === 'KOOL')!;

        it('holds when what Yahoo gives from 14:32 never changes', () => {
            expect(kool(yahoo('14:31:30', 13.1), yahoo('14:32:00', 13.2), yahoo('15:32:00', 13.2))).toMatchObject({ verdict: 'yes', yahoo: { changes: [{ was: 13.1, open: 13.2 }] } });
            expect(kool(yahoo('14:32:00', 13.2), yahoo('15:32:00', 13.3)).verdict).toBe('no');
            expect(kool(yahoo('14:32:00', 13.2, 0), yahoo('15:32:00', 13.2)).verdict).toBe('not seen');
            expect(kool(yahoo('15:32:00', 13.2)).verdict).toBe('not seen');
            expect(kool(yahoo('14:32:00', 13.2)).verdict).toBe('not seen');
        });

        it('shows the size of a change', () => {
            expect(report(judge([yahoo('14:31:30', 13.1), yahoo('14:32:00', 13.1001), yahoo('15:32:00', 13.2311)])).text)
                .toContain('| 13.1 → 13.1001 (0.001%) at 14:32:00 [3], 13.1001 → 13.2311 (1.000%) at 15:32:00 [4] |');
        });

        it('gives the first time from which both openings are within 2% and stay so', () => {
            const { d, rows } = judge([
                ...pair('AAPL', '14:32:00', 100, 102), ...pair('AAPL', '14:33:00', 100, 102),
                ...pair('TMQ', '14:32:00', 2, 2.05), ...pair('TMQ', '14:33:00', 2, 2.04), ...pair('TMQ', '14:34:00', 2, 2.05), ...pair('TMQ', '14:35:00', 2, 2), ...pair('TMQ', '14:36:00', 2, 2),
                ...pair('GSM', '14:32:00', 2, 2, at('14:29:59')), ...pair('GSM', '14:33:00', 2, 2),
                ...pair('KOOL', '14:32:00', 13, 13), ...pair('KOOL', '14:33:00', 13, 14),
            ]);
            const agreed = (stock: string) => d.openings.find((one) => one.stock === stock)!;
            expect(['AAPL', 'TMQ', 'GSM', 'KOOL'].map((stock) => agreed(stock).agreed?.at)).toEqual(['14:32:00', '14:35:00', '14:33:00'].map(at).concat(undefined as never));
            expect(['AAPL', 'TMQ', 'GSM', 'KOOL'].map((stock) => agreed(stock).isApart)).toEqual([false, true, false, false]);
            expect(rows.d).toEqual(['The two openings differ by more than 2% at 9:32 but not later']);
            expect(judge([...pair('TMQ', '14:32:00', 2, 2.05), ...pair('TMQ', '14:33:00', 2, 2.05)]).rows.d).toEqual([]);
        });
    });

    describe('Finnhub and Yahoo side by side', () => {
        const pairs = (stock: string, count: number, above: number, [ours, theirs]: [number, number]) =>
            Array.from({ length: count }, (_, i) => pair(stock, at('14:35:00') + i * 15 * SECOND, ours, i < above ? theirs : ours)).flat();

        it('lets a price exactly at the limit pass and not one just above it', () => {
            expect([[101, 100, 1], [99, 100, 1], [102, 100, 2], [98, 100, 2]].map(([price, base, limit]) => isBeyond(price, base, limit))).toEqual([false, false, false, false]);
            expect([[101.0001, 100, 1], [98.9999, 100, 1], [102.0001, 100, 2], [97.9999, 100, 2]].map(([price, base, limit]) => isBeyond(price, base, limit))).toEqual([true, true, true, true]);
            expect(judge([...pair('AAPL', '14:40:00', 100, 101), ...pair('AAPL', '14:41:00', 100, 101.0001)]).e.groups[0]).toMatchObject({ count: 2, above: 1, verdict: 'no' });
        });

        it('compares the openings of 14:32, 14:45 and 15:00, and of a later stock at its first answer, with 2%', () => {
            const { openings } = judge([
                ...pair('AAPL', '14:29:00', 90, 90), ...pair('AAPL', '14:32:00', 100, 102), ...pair('AAPL', '14:45:00', 100, 102.0001),
                ...pair('TMQ', '14:32:00', 2, 2.05), ...pair('KO', '15:30:00', 70, 70), ...pair('KO', '15:31:00', 70, 80),
            ]).e;
            const verdicts = (stock: string) => openings.filter((one) => one.stock === stock).map(({ verdict }) => verdict);
            expect([verdicts('AAPL'), verdicts('TMQ'), verdicts('KO')]).toEqual([['yes', 'no', 'not seen'], ['no', 'not seen', 'not seen'], ['yes']]);
        });

        describe('takes Finnhub’s `o` for the opening of the day only when it is', () => {
            const both = (time: string, open: number, theirs: number, t = at(time) - 10 * SECOND) =>
                [line('finnhub', 'TMQ', time, quote(1.35, { o: open, t })), line('yahoo', 'TMQ', time, chart(1.35, t, [{ at: at('14:30:00'), open: theirs }]))];
            const yesterday = line('finnhub', 'TMQ', '14:25:00', quote(1.31, { o: 1.3, t: at('21:00:00') - 24 * 60 * MINUTE }));
            const tmq = (...lines: Line[]) => {
                const result = judge([yesterday, ...lines]);
                const { finnhub, agreed, isApart } = result.d.openings.find(({ stock }) => stock === 'TMQ')!;
                return {
                    seen: finnhub.first && clock(finnhub.first.entry.asked), agreed: agreed && clock(agreed.at), isApart,
                    verdicts: result.e.openings.filter(({ stock }) => stock === 'TMQ').map(({ verdict }) => verdict), text: report(result).text,
                };
            };

            it('not while it is still the one of the day before, although the trade time is new', () => {
                expect(tmq(...both('14:32:00', 1.3, 1.36), ...both('14:45:00', 1.36, 1.36), ...both('15:00:00', 1.36, 1.36)))
                    .toMatchObject({ seen: '14:45:00', agreed: '14:45:00', isApart: false, verdicts: ['not seen', 'yes', 'yes'] });
            });
            it('also when the stock opens exactly as the day before and Yahoo says so', () => {
                const same = tmq(...both('14:32:00', 1.3, 1.3), ...both('14:45:00', 1.3, 1.3));
                expect(same).toMatchObject({ seen: '14:32:00', agreed: '14:32:00', verdicts: ['yes', 'yes', 'not seen'] });
                expect(same.text).toContain('| 1.3 at 14:32:00 [3] (same as the day before) |');
                expect(same.text).toContain('| TMQ | 14:32:00 | 1.3 | 1.3 (same as the day before) | 0.000%');
                expect(same.text).not.toContain('kept the value of before');
            });
            it('never when it keeps the value of before while Yahoo shows another one, which is said with both prices', () => {
                const kept = tmq(...both('14:32:00', 1.3, 1.31), ...both('14:45:00', 1.3, 1.31), ...both('15:00:00', 1.3, 1.31));
                expect(kept).toMatchObject({ seen: undefined, agreed: undefined, verdicts: ['not seen', 'not seen', 'not seen'] });
                expect(kept.text).toContain('TMQ: Finnhub’s `o` kept the value of before the opening for the whole run, 1.3, while Yahoo’s opening is 1.31 [7] [8].');
            });
            it('never with a trade time from before the opening', () => {
                expect(tmq(...both('14:32:00', 1.36, 1.36, at('14:29:59')), ...both('14:45:00', 1.36, 1.36, at('14:30:00'))))
                    .toMatchObject({ seen: '14:45:00', verdicts: ['not seen', 'yes', 'not seen'] });
            });
        });

        it('pairs only answers asked within a second of each other, also when a restart gave two moments the same slot', () => {
            const slot = `${DAY}T14:40:00.000Z`;
            const [first, second] = [['14:40:00', 100], ['14:40:20', 105]].map(([time, price]) => pair('AAPL', time, Number(price), Number(price)).map((one) => ({ ...one, slot })));
            expect(judge([...first, ...second]).e.groups[0]).toMatchObject({ count: 2, above: 0 });
            const apart = (ms: number) => judge([first[0], line('yahoo', 'AAPL', at('14:40:00') + ms, chart(100, at('14:39:50')))]).e.groups[0].count;
            expect([1000, 1001].map(apart)).toEqual([1, 0]);
        });

        it('lets a cheap group fail while the often traded group passes', () => {
            const often = pairs('AAPL', 360, 1, [343.76, 350]);
            const cheap = (above: number) => pairs('TMQ', 360, above, [1.5, 1.52]);
            const failed = judge([...often, ...cheap(2)]);
            expect(failed.rows.e).toEqual(['Often traded: At least 99.5% of the readings of healthy stocks are within 1%', 'Cheap, $1 to $5: Fewer are']);
            expect(failed.e).toMatchObject({ answer: 'no', groups: [{ count: 360, above: 1, verdict: 'yes' }, { count: 360, above: 2, cents: 2, verdict: 'no', within3: true }] });
            expect(judge([...often, ...cheap(1)]).e.answer).toBe('yes');
            expect(judge(often).e.answer).toBe('not seen');
            expect([1.03, 1.0301].map((price) => judge(pairs('TMQ', 360, 3, [1, price])).e.groups[1].within3)).toEqual([true, false]);
            const { text } = report(failed);
            expect(text).toContain('Cheap, $1 to $5: 2 of 360 pairs above 1%. With 360 pairs, at most 1 may be above it. The 1% does not hold for this group; the smallest limit that lets 99.5% pass is 1.334%');
            expect(text).toContain('quieter stocks above $5 were not measured');
        });

        it('keeps the first five minutes apart and says how many pairs fell out', () => {
            const { first, groups } = judge([
                ...pair('AAPL', '14:30:00', 100, 105, at('14:29:59')), ...pair('AAPL', '14:30:30', 100, 105), ...pair('AAPL', '14:34:59', 100, 100),
                ...pair('AAPL', '14:35:00', 100, 100), ...pair('AAPL', '14:40:00', 100, 105, at('14:34:59')),
            ]).e;
            expect(first[0]).toMatchObject({ count: 2, old: 1, above: 1, cents: 500 });
            expect(groups[0]).toMatchObject({ count: 1, old: 1, above: 0 });
        });

        it('shows the other stocks people can buy without letting them decide', () => {
            const days = (stock: string, volume: number, price = 13, count = 25) => line('days', stock, '16:05:10', chart(price, at('16:00:00'),
                [...Array.from({ length: count }, (_, i) => ({ at: at('14:30:00') - (count - i) * 24 * 60 * MINUTE, volume: i < count - 20 ? 1e9 : volume })), { at: at('14:30:00'), volume: 1e9 }]));
            const list = line('nasdaq', undefined, '14:41:00', feed([{ symbol: 'HALA', from: at('14:40:00'), to: at('14:45:00') }]));
            const { others, groups, answer } = judge([
                list, ...pair('KOOL', '14:40:00', 13, 13.5), days('KOOL', 100_000), ...pair('KMAR', '14:40:00', 30, 30), days('KMAR', 76_900),
                ...pair('BOXL', '14:40:00', 3, 3), days('BOXL', 1e6), ...pair('HALA', '14:42:00', 5, 6), ...pair('HALA', '14:46:00', 5, 5), days('HALA', 1e6, 5),
                ...pair('TMQ', '14:42:00', 1.5, 2), line('nasdaq', undefined, '14:51:00', feed([{ symbol: 'TMQ', from: at('14:41:00'), to: at('14:46:00') }])),
                ...pair('PENY', '14:40:00', 0.9, 0.9), days('PENY', 1e9, 0.9), ...pair('NEWL', '14:40:00', 9, 9), days('NEWL', 1e6, 9, 4),
            ]).e;
            expect(Object.fromEntries(others.map(({ stock, why, count }) => [stock, why ?? count]))).toEqual({
                KOOL: 1, KMAR: 'trades less than $1 million a day', BOXL: 'split that day', HALA: 1, PENY: 'below $1', NEWL: 'daily trade not known',
            });
            expect(others[0]).toMatchObject({ stock: 'KOOL', traded: 1_300_000, above: 1 });
            expect(groups[1]).toMatchObject({ count: 0, old: 1, above: 0 }); // the cheap stock was halted at that moment
            expect(answer).toBe('not seen');
        });
    });

    it('goes on past a line that was cut off when the script was stopped', () => {
        const whole = JSON.stringify(line('finnhub', 'AAPL', '14:31:00', quote(343.76)));
        expect(readRun(`${JSON.stringify({ plan })}\n${whole}\n${whole.slice(0, 40)}\n{"plan":{"splits":[]}}\n`)).toMatchObject({ plan: { day: DAY, splits: [] }, entries: [{ n: 2, reading: { price: 343.76 } }], broken: 1 });
    });

    it('reads the stocks named on the command line', () => {
        expect(readStocks('BOXL=1:20, BRK.A')).toEqual([{ symbol: 'BOXL', into: 1, from: 20 }, { symbol: 'BRK.A' }]);
        for (const text of ['boxl', 'BOXL=1', 'BOXL=0:5', 'BOXL,DUO,BOXL']) expect(() => readStocks(text), text).toThrow();
    });
});

describe('AC-1 closing prices', () => {
    const plan = { ...planOfClosing(DAY), stocks: ['AAPL'] };
    const judge = (finnhub: Record<string, number>, yahoo: Record<string, number | null> = finnhub) => {
        const lines = [['finnhub', finnhub], ['yahoo', yahoo]].flatMap(([source, prices]) => Object.entries(prices).map(([time, price]) => {
            const moment = new Date(at(`${time}:00`)).toISOString();
            const raw = source === 'finnhub' ? quote(price, { t: at('20:59:00') }) : chart(1, at('20:59:00'), [{ at: at('14:30:00'), close: price, volume: price === null ? 0 : 5 }]);
            return { source, stock: 'AAPL', slot: moment, asked: moment, received: moment, status: 200, raw };
        }));
        return evaluateClosing(readRun([{ plan }, ...lines].map((one) => JSON.stringify(one)).join('\n')));
    };

    it('holds when both sources give their last price from 21:20 on', () => {
        const result = judge({ '20:58': 100, '21:05': 102, '21:20': 102, '21:45': 102, '23:00': 102 });
        expect(result).toMatchObject({ answer: 'yes', from: at('21:05:00') });
        expect(reportClosing(result).text).toContain('**(f) The closing price is final from 21:20:00 UTC: yes.** All prices are final from 21:05:00 on.');
    });

    it('names the minute from which a later change is over, and every change after the first match', () => {
        const result = judge({ '20:58': 102, '21:20': 100, '21:30': 102, '23:00': 102 }, { '20:58': null, '21:20': 104.0401, '23:00': 104.04 });
        expect(result).toMatchObject({ answer: 'no', from: at('23:00:00') });
        expect(result.rows[0].sides[0].changes).toMatchObject([{ was: 102, close: 100 }, { was: 100, close: 102 }]);
        expect(result.rows[0].apart.map(({ verdict }: { verdict: string }) => verdict)).toEqual(['no', 'yes']); // 104.04 is exactly 2% above 102
    });

    it('never takes the price of another day, or of one without trades, for the closing price', () => {
        const { rows } = judge({ '21:20': 102, '23:00': 102 });
        expect(rows[0].verdict).toBe('yes');
        const stale = [
            ['finnhub', quote(102, { t: at('21:00:00') - 24 * 60 * MINUTE })], ['yahoo', chart(102, at('21:00:00'), [{ at: at('14:30:00'), volume: 0 }])],
        ].map(([source, raw]) => ({ source, stock: 'AAPL', slot: `${DAY}T23:00:00Z`, asked: `${DAY}T23:00:00Z`, received: `${DAY}T23:00:00Z`, status: 200, raw }));
        const { sides } = evaluateClosing(readRun([{ plan }, ...stale].map((one) => JSON.stringify(one)).join('\n'))).rows[0];
        expect(sides).toMatchObject([{ final: { close: null }, verdict: 'not seen' }, { final: { close: null }, verdict: 'not seen' }]);
    });

    it('says not seen without an answer at 23:00 or at 21:20', () => {
        expect(judge({ '21:20': 102, '21:45': 102 })).toMatchObject({ answer: 'not seen', from: null });
        expect(judge({ '21:25': 102, '23:00': 102 }).answer).toBe('not seen');
    });

    it('never shows a later answer as the price at 21:20', () => {
        const result = judge({ '21:20': 100, '23:00': 100 }, { '21:45': 104.05, '23:00': 100 });
        expect(result.rows[0]).toMatchObject({ sides: [{ due: { close: 100 } }, { due: undefined, verdict: 'not seen' }], apart: [{ verdict: 'not seen' }, { verdict: 'yes' }] });
        expect(reportClosing(result).text).toContain('| AAPL | – | not seen | 0.000%');
    });
});

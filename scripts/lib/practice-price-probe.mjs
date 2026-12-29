// The parts of scripts/practice-price-probe.mjs that need no key, no file and no command line: whom to ask when, the
// run itself, and the evaluation of what it wrote down.
import { ask } from '../../lib/practice/market/ask.ts';
import { HALTS_URL, readHalts } from '../../lib/practice/market/halts.ts';
import { CHART_HEADERS, barOf, daysUrl, minutesUrl, newYorkDay, readChart, splitOf } from '../../lib/practice/market/history.ts';
import { quoteHeaders, quoteUrl, readQuote } from '../../lib/practice/market/price.ts';
import { yahooChartSymbol } from '../../lib/sma.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const TIME_LIMIT = 5 * SECOND;
const FINNHUB_A_MINUTE = 24;
const PLACES = 12;
const GAP = (30 * SECOND) / PLACES;
const HALTS_EVERY = 61 * SECOND;

const BUSY = ['AAPL', 'SPY'];
const FIXED = [...BUSY, 'BRK.A', 'KOOL', 'KMAR'];
const LATER = ['KO', 'F', 'IBKR', 'GME'];
const OFTEN = [...BUSY, 'BRK.A', ...LATER];
const CHEAP = ['TMQ', 'GSM', 'CYH', 'DSX', 'GAU', 'HDSN']; // the first two that fit are watched, the others are reserves
const CLOSING = ['AAPL', 'SPY', 'KO', 'F', 'IBKR', 'GME', 'BRK.A', 'JPM', 'TMQ', 'GSM', 'CYH', 'DSX'];

// Finnhub's `c` and `pc` on 28 December 2026 at 22:21 UTC: the last close, and the close of the trading day before it
const CLOSES = {
    AAPL: [343.76, 345.67], SPY: [738.58, 740.23], 'BRK.A': [884805, 882000], KOOL: [13.8335, 13.86], KMAR: [30.7229, 30.7905],
    AIDX: [0.1107, 0.1131], JEM: [0.2476, 0.4098], BOXL: [0.1552, 0.1346], DUO: [0.4382, 0.3975], FFAI: [0.0484, 0.055],
    MIRA: [0.0486, 0.051], KTTA: [0.3409, 0.3636], SES: [0.356, 0.3699], SEGG: [0.3684, 0.345], AVAZ: [3.6777, 4.3459],
    CRDX: [2.5299, 2.9991], SUIL: [2.2548, 2.6413], HOWL: [0.9869, 0.9689], XRPI: [4.02, 4.31],
};

const iso = (ms) => new Date(ms).toISOString();
const unique = (list) => [...new Set(list)];

// ---- The plan of a run ----

const timeOn = (day) => (time) => Date.parse(`${day}T${time}Z`);

export function planOfDay(day, { splits = [], cheap = CHEAP } = {}) {
    const at = timeOn(day);
    return { day, start: at('14:00'), live: at('14:25'), open: at('14:30'), swap: at('15:30'), end: at('16:05'), splits, cheap };
}

/** Around the close: every minute until `pause`, and once more at `last`, when the prices are taken as final. */
export function planOfClosing(day) {
    const at = timeOn(day);
    return { day, stocks: CLOSING, start: at('20:58'), due: at('21:20'), pause: at('21:46'), last: at('23:00'), end: at('23:59') };
}

/** The same steps in a few minutes. */
export function planOfTrial(plan, now, minutes) {
    const end = now + minutes * MINUTE;
    return plan.stocks
        ? { ...plan, start: now, due: now + MINUTE, pause: end - MINUTE, last: end - MINUTE, end }
        : { ...plan, start: now, live: now + MINUTE, swap: now + (minutes * MINUTE) / 2, end };
}

const every = (from, to, step) => Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => from + i * step);
const roundsOf = (plan) => (plan.stocks
    ? [...every(plan.start, plan.pause, MINUTE), plan.last]
    : [...every(plan.start, plan.live, 5 * MINUTE), ...every(plan.live, plan.end, 30 * SECOND)]);

/** "BOXL=1:20,DUO": a split is the new shares and the old ones they replace, as Yahoo and the companies write it. */
export function readStocks(text) {
    const stocks = text.split(',').filter(Boolean).map((part) => {
        const match = /^([A-Z][A-Z.]{0,9})(?:=(\d+(?:\.\d+)?):(\d+(?:\.\d+)?))?$/.exec(part.trim());
        if (!match || Number(match[2]) === 0 || Number(match[3]) === 0) throw new Error(`Expected SYMBOL or SYMBOL=NEW:OLD, got "${part}"`);
        return match[2] ? { symbol: match[1], into: Number(match[2]), from: Number(match[3]) } : { symbol: match[1] };
    });
    if (new Set(stocks.map(({ symbol }) => symbol)).size < stocks.length) throw new Error(`A stock is named twice in "${text}"`);
    return stocks;
}

// ---- Reading what was written down ----

const READERS = { finnhub: readQuote, yahoo: readChart, minutes: readChart, days: readChart, nasdaq: readHalts };

function entryOf({ raw, ...line }, n) {
    const reading = raw === undefined ? { ok: false, why: line.failure } : READERS[line.source](raw);
    return { ...line, n, slot: Date.parse(line.slot), asked: Date.parse(line.asked), received: Date.parse(line.received), reading };
}

export function readRun(text) {
    /** @type {any} */
    let plan = null;
    let broken = 0;
    const entries = [];
    text.split('\n').forEach((written, i) => {
        if (!written) return;
        try {
            const line = JSON.parse(written);
            if (line.plan) plan = { ...plan, ...line.plan };
            else entries.push(entryOf(line, i + 1));
        } catch {
            broken += 1; // a line cut off when the script was stopped
        }
    });
    return { plan, entries, broken };
}

// ---- Prices side by side ----

const units = (price) => Math.round(price * 10_000);
/** Whether two prices are more than so many percent of the second one apart. Exactly at the limit is not. */
export const isBeyond = (price, base, percent) => Math.abs(units(price) - units(base)) * 100 > units(base) * percent;
const centsApart = (price, base) => Math.abs(units(price) - units(base)) / 100;
const percentApart = (price, base) => (Math.abs(units(price) - units(base)) / units(base)) * 100;

/** Which close Finnhub's previous close is: the one before the last, the last, or the last one after the split. */
export function closeShown(symbol, previousClose, ratio) {
    if (previousClose === null || !CLOSES[symbol]) return 'other';
    const [last, before] = CLOSES[symbol];
    const known = [['last', last], ['before', before], ...(ratio ? [['adjusted', (last * ratio.from) / ratio.into]] : [])];
    const [name, close] = known.sort((a, b) => percentApart(previousClose, a[1]) - percentApart(previousClose, b[1]))[0];
    return isBeyond(previousClose, close, 2) ? 'other' : name;
}

const openingOf = (chart, day) => {
    const bar = barOf(chart, day);
    return bar?.volume ? bar.open : null;
};

// ---- Whom to ask ----

/** What the schedule has to remember. It is filled from the lines, so a run that starts again knows it too. */
const newMemory = () => ({ finnhubAsked: [], haltsAsked: 0, lastAsked: new Map(), pausedUntil: 0, halts: new Map(), known: new Set(), unknown: new Set(), unfit: new Set(), shown: new Map() });

function noteAsked(memory, { source, stock, asked, failure }) {
    if (source === 'nasdaq') memory.haltsAsked = asked;
    if (source === 'finnhub' && failure !== 'paused') memory.finnhubAsked = [...memory.finnhubAsked, asked].slice(-FINNHUB_A_MINUTE);
    if (source === 'finnhub' || source === 'yahoo') memory.lastAsked.set(stock, asked);
}

function inOrderOfListing(known, halts) {
    const listed = new Map(halts.toSorted((a, b) => a.haltedAt - b.haltedAt).map((halt) => [`${halt.symbol} ${halt.haltedAt}`, halt]));
    return new Map([...known.keys(), ...listed.keys()].filter((name) => listed.has(name)).map((name) => [name, listed.get(name)]));
}

function noteAnswer(memory, plan, { source, stock, status, received, resets, reading }) {
    if (source === 'finnhub' && status === 429) memory.pausedUntil = resets ? Date.parse(resets) : received + MINUTE;
    if (plan.stocks) return;
    if (reading.ok) memory.known.add(`${source} ${stock}`);
    if ((reading.why === 'no price' || (source === 'yahoo' && status === 404)) && !memory.known.has(`${source} ${stock}`)) {
        memory.unknown.add(stock);
        if (received < plan.live) memory.unfit.add(stock);
    }
    if (!reading.ok) return;
    if (source === 'nasdaq') memory.halts = inOrderOfListing(memory.halts, reading.halts);
    if (received < plan.live) {
        if (source === 'finnhub' && (reading.price < 1 || reading.price > 5)) memory.unfit.add(stock);
        if (source === 'yahoo' && splitOf(reading, plan.day)) memory.unfit.add(stock);
        if (source === 'nasdaq') for (const { symbol, resumesAt } of reading.halts) if (resumesAt === null || resumesAt > received) memory.unfit.add(symbol);
    }

    const split = plan.splits.find(({ symbol }) => symbol === stock);
    if (!split || received >= plan.swap) return;
    const shown = memory.shown.get(stock) ?? {};
    if (source === 'yahoo') {
        shown.listed ??= splitOf(reading, plan.day);
        shown.opened ||= openingOf(reading, plan.day) !== null;
    }
    if (source === 'finnhub') shown.adjusted ||= closeShown(stock, reading.previousClose, split.from ? split : shown.listed) === 'adjusted';
    memory.shown.set(stock, shown);
}

/** The cheap stocks of places 11 and 12: $1 to $5, not halted and without a split when places are given at 14:25. */
const cheapHolders = (plan, memory) => plan.cheap
    .filter((stock) => !memory.unfit.has(stock) && !plan.splits.some(({ symbol }) => symbol === stock)).slice(0, 2);

/** Places 1 to 9, 11 and 12. At the change of places a split stock that has shown everything makes room for an often traded one. */
function placeHolders(plan, memory, now) {
    const later = [...LATER];
    const splits = plan.splits.slice(0, 4).map(({ symbol }) => {
        const { listed, opened, adjusted } = memory.shown.get(symbol) ?? {};
        return now >= plan.swap && listed && opened && adjusted ? later.shift() : symbol;
    });
    return [...FIXED, ...splits, ...cheapHolders(plan, memory)];
}

/** Place 10 goes to the halts of the day, one after the other; without one, a longer halt and the other splits take turns. */
function stocksOfRound(plan, memory, now) {
    const held = placeHolders(plan, memory, now);
    const halts = [...memory.halts.values()].filter(({ symbol }) => yahooChartSymbol(symbol) && !memory.unknown.has(symbol) && !held.includes(symbol));
    const fresh = halts.find(({ haltedAt, resumesAt }) => haltedAt >= plan.start && (resumesAt === null || now < resumesAt + 5 * MINUTE));
    const long = halts.findLast(({ haltedAt, resumesAt }) => haltedAt < plan.start && resumesAt === null);
    const turns = [...(long ? [long] : []), ...plan.splits].map(({ symbol }) => symbol).filter((symbol) => !held.includes(symbol))
        .sort((a, b) => (memory.lastAsked.get(a) ?? 0) - (memory.lastAsked.get(b) ?? 0));
    return [...held, fresh?.symbol ?? turns[0]].filter(Boolean);
}

const listedStocks = (plan, memory) => plan.stocks ?? unique([...FIXED, ...plan.splits.map(({ symbol }) => symbol), ...cheapHolders(plan, memory)]);

// ---- The run ----

async function until(ms) {
    while (Date.now() < ms) await new Promise((resolve) => setTimeout(resolve, ms - Date.now()));
}

/**
 * Runs the plan to its end. `before` are the entries of an earlier start, `write` takes one line of the raw file.
 * @param {{ plan: any, before?: any[], key: string, fetch: typeof globalThis.fetch, write: (line: string) => void, log?: (line: string) => void, timeLimitMs?: number }} options
 */
export async function runProbe({ plan, before = [], key, fetch, write, log = () => {}, timeLimitMs = TIME_LIMIT }) {
    const memory = newMemory();
    for (const entry of before.toSorted((a, b) => a.asked - b.asked)) noteAsked(memory, entry);
    for (const entry of before) noteAnswer(memory, plan, entry);
    if (before.length) {
        // Requests under way when the script was stopped left no line: they count as sent now
        const now = Date.now();
        memory.finnhubAsked = [...memory.finnhubAsked, ...Array(Math.ceil(timeLimitMs / GAP) + 1).fill(now)].slice(-FINNHUB_A_MINUTE);
        memory.haltsAsked = now;
    }
    const pending = new Set();
    const count = {};

    function record(line) {
        write(JSON.stringify(line));
        const entry = entryOf(line);
        noteAnswer(memory, plan, entry);
        const result = `${line.source} ${entry.reading.ok ? 'ok' : entry.reading.why}`;
        count[result] = (count[result] ?? 0) + 1;
        return entry;
    }
    async function request(source, stock, slot, address, headers) {
        const asked = Date.now();
        noteAsked(memory, { source, stock, asked });
        const { ok, text, why, status, headers: sent } = await ask(address, { fetch, timeLimitMs, headers });
        const resets = Number(sent?.get('x-ratelimit-reset')) * SECOND;
        return record({
            stock, source, slot: iso(slot), asked: iso(asked), received: iso(Date.now()), date: sent?.get('date') ?? undefined, status,
            ...(status === 429 && resets > 0 && { resets: iso(resets) }),
            ...(ok ? { raw: text } : { failure: why }),
        });
    }
    function send(...args) {
        const sending = request(...args).finally(() => pending.delete(sending));
        pending.add(sending);
    }

    async function askStocks() {
        const rounds = roundsOf(plan);
        for (const [n, round] of rounds.entries()) {
            if (Date.now() >= (rounds[n + 1] ?? plan.end)) continue;
            await until(round);
            const live = round >= plan.live;
            const stocks = live ? stocksOfRound(plan, memory, round) : listedStocks(plan, memory).filter((stock) => !(memory.lastAsked.get(stock) >= round));
            // An interrupted round is finished, except those every 30 seconds, where a missed turn comes again at once
            const from = live ? round : Math.max(round, Date.now());
            for (const [i, stock] of stocks.entries()) {
                const slot = from + i * GAP;
                if (live && slot + GAP < Date.now()) continue;
                await until(Math.max(slot, memory.finnhubAsked.length < FINNHUB_A_MINUTE ? 0 : memory.finnhubAsked[0] + MINUTE + 1));
                if (Date.now() < memory.pausedUntil) {
                    const now = iso(Date.now());
                    record({ stock, source: 'finnhub', slot: iso(slot), asked: now, received: now, failure: 'paused' });
                } else send('finnhub', stock, slot, quoteUrl(stock), quoteHeaders(key));
                send('yahoo', stock, slot, daysUrl(yahooChartSymbol(stock)), CHART_HEADERS);
            }
            if (stocks.length) log(`${iso(Date.now()).slice(11, 19)} asked ${stocks.join(' ')} | ${Object.entries(count).map(([what, n]) => `${what} ${n}`).join(', ')}`);
        }
    }
    async function askHalts() {
        for (;;) {
            await until(Math.max(plan.start, memory.haltsAsked + HALTS_EVERY));
            if (Date.now() >= plan.end) return;
            await request('nasdaq', undefined, Date.now(), HALTS_URL);
        }
    }
    /** Reads the 1-minute bars of every stock; false when some could not be read or the busy ones lack the last minute. */
    async function askMinutes() {
        let complete = true;
        for (const stock of memory.lastAsked.keys()) {
            const { reading, status } = await request('minutes', stock, Date.now(), minutesUrl(yahooChartSymbol(stock)), CHART_HEADERS);
            if (!reading.ok) complete &&= status === 404;
            else if (BUSY.includes(stock)) complete &&= reading.bars.some(({ at, volume }) => volume && at >= plan.end - MINUTE);
        }
        return complete;
    }
    /** Reads 3 months of daily bars: what a stock trades a day. */
    async function askDays() {
        for (const stock of memory.lastAsked.keys()) await request('days', stock, Date.now(), daysUrl(yahooChartSymbol(stock), '3mo'), CHART_HEADERS);
    }

    await Promise.all([askStocks(), plan.stocks ? null : askHalts()]);
    if (!plan.stocks) await until(plan.end);
    await Promise.all(pending);
    if (plan.stocks) return;
    await askDays();
    if (!(await askMinutes()) && plan.open < plan.end) {
        log('1-minute bars are missing; they are read again 20 minutes after the end');
        await until(plan.end + 20 * MINUTE);
        await askMinutes();
    }
}

// ---- The evaluation ----

const YES = 'yes', NO = 'no', NOT_SEEN = 'not seen';
const allOf = (parts) => (parts.includes(NO) ? NO : parts.length && parts.every((part) => part === YES) ? YES : NOT_SEEN);
const anyOf = (parts) => (parts.includes(NO) ? NO : parts.includes(YES) ? YES : NOT_SEEN);
const atRank = (sorted, perMille) => sorted[Math.max(0, Math.ceil((perMille * sorted.length) / 1000) - 1)];
const sum = (numbers) => numbers.reduce((a, b) => a + b, 0);
const changesIn = (list, name) => list.flatMap((one, i) => (i && one[name] !== list[i - 1][name] ? [{ ...one, was: list[i - 1][name] }] : []));

// The table in section 5.6 of the technical design
const ROWS = {
    follows: 'Finnhub’s `t` follows real trades and stands still during a halt',
    moves: 'Finnhub’s `t` moves without trades, Yahoo’s is right',
    late: 'Yahoo’s time is late by more than 1 minute for busy stocks',
    neither: 'Neither is right',
    within: 'At least 99.5% of the readings of healthy stocks are within 1%',
    fewer: 'Fewer are',
    byOpening: '`pc` is adjusted for today’s splits by the opening',
    inTheMorning: '`pc` is adjusted only later in the morning',
    never: '`pc` cannot be trusted at all',
    apart: 'The two openings differ by more than 2% at 9:32 but not later',
};

export function evaluate({ plan, entries, broken = 0 }) {
    const memory = newMemory();
    for (const entry of entries) noteAnswer(memory, plan, entry);
    const answers = (source, stock) => entries.filter((entry) => entry.source === source && entry.stock === stock && entry.reading.ok);
    const listed = listedStocks(plan, memory);
    const stocks = unique([...listed, ...entries.map(({ stock }) => stock)]).filter(Boolean);
    const sources = ['finnhub', 'yahoo'];

    const cause = (source, stock, from, to) => {
        const within = entries.filter(({ asked }) => asked >= from && asked < to);
        const failed = within.filter((entry) => entry.source === source && entry.stock === stock && !entry.reading.ok).map(({ reading }) => reading.why);
        if (failed.length) return unique(failed).map((why) => `${why} ×${failed.filter((other) => other === why).length}`).join(', ');
        const moments = [from, ...within.map(({ asked }) => asked).sort((a, b) => a - b), to];
        return moments.some((at, i) => at - moments[i - 1] > 1.5 * MINUTE) ? 'the script was not running' : 'not asked';
    };

    // Criterion 4: every 5-minute round, then no silence above 2 minutes for whoever holds a place that is not shared
    const missedRounds = [];
    const rounds = roundsOf(plan);
    for (const [i, round] of rounds.entries()) {
        if (round >= plan.live) break;
        const end = rounds[i + 1];
        for (const stock of listed) for (const source of sources) {
            if (!answers(source, stock).some(({ slot }) => slot >= round && slot < end)) missedRounds.push({ round, stock, source, cause: cause(source, stock, round, end) });
        }
    }
    const holders = [placeHolders(plan, memory, plan.live), placeHolders(plan, memory, plan.swap)];
    const gaps = [];
    const coverage = stocks.map((stock) => {
        const [early, late] = holders.map((held) => held.includes(stock));
        const [finnhub, yahoo] = sources.map((source) => {
            const good = answers(source, stock);
            const asked = entries.filter((entry) => entry.source === source && entry.stock === stock).length;
            const row = { asked, ok: good.length, first: good[0]?.received, last: good.at(-1)?.received, longest: 0 };
            if (!early && !late) return row;
            const [from, to] = [early ? plan.live : plan.swap, late ? plan.end : plan.swap];
            const times = [from, ...good.map(({ received }) => received).filter((at) => at > from && at < to), to];
            const silences = times.slice(1).map((at, i) => ({ stock, source, from: times[i], to: at }));
            gaps.push(...silences.filter((silence) => silence.to - silence.from > 2 * MINUTE).map((silence) => ({ ...silence, cause: cause(source, stock, silence.from, silence.to) })));
            return { ...row, longest: Math.max(...silences.map((silence) => silence.to - silence.from)) };
        });
        return { stock, finnhub, yahoo };
    });
    const readHaltLists = entries.filter(({ source, reading }) => source === 'nasdaq' && reading.ok);
    const clock = entries.filter(({ date }) => date).map(({ date, received }) => Date.parse(date) - received).sort((a, b) => a - b);

    // When trades really happened
    const minutes = new Map();
    for (const { source, stock, reading } of entries) {
        if (source === 'minutes' && reading.ok) minutes.set(stock, reading.bars.filter(({ at, open }) => open !== null && newYorkDay(at) === plan.day));
    }
    const isNear = (bars, at) => bars.some((bar) => at >= bar.at - MINUTE && at <= bar.at + 2 * MINUTE);

    const halts = new Map();
    for (const { reading } of readHaltLists) for (const halt of reading.halts) halts.set(`${halt.symbol} ${halt.haltedAt}`, halt);
    const haltsAsked = [...halts.values()].filter(({ symbol, haltedAt, resumesAt }) => stocks.includes(symbol) && haltedAt < plan.end && (resumesAt ?? Infinity) > plan.open);

    // Questions (a) and (b)
    const tradeTimes = (source) => {
        const rows = stocks.map((stock) => {
            const open = answers(source, stock).filter(({ received }) => received >= plan.open);
            const ages = open.map(({ received, reading }) => received - (reading.tradedAt ?? 0)).sort((a, b) => a - b);
            const row = { stock, count: open.length, median: atRank(ages, 500), late: atRank(ages, 950), verdict: NOT_SEEN, without: NOT_SEEN, moved: [], unmatched: [], behind: 0 };
            if (!open.length) return row;
            row.first = open[0];
            row.last = open.at(-1);
            row.oldest = open.reduce((one, other) => (other.received - other.reading.tradedAt > one.received - one.reading.tradedAt ? other : one));
            if (BUSY.includes(stock)) {
                const fresh = ages.filter((age) => age <= MINUTE).length;
                const verdict = fresh * 100 >= open.length * 95 ? YES : NO;
                return { ...row, fresh, verdict, without: verdict };
            }
            const bars = minutes.get(stock);
            if (!bars) return row;
            const traded = bars.filter(({ volume }) => volume);
            row.moved = open.filter(({ reading }, i) => reading.tradedAt >= plan.open && reading.tradedAt !== open[i - 1]?.reading.tradedAt);
            row.unmatched = row.moved.filter(({ reading }) => !isNear(traded, reading.tradedAt)).map((entry) => ({ ...entry, small: isNear(bars, entry.reading.tradedAt) }));
            // Answers that still show an older trade a full minute after a minute with trades was over
            row.behind = open.filter(({ received, reading }) => traded.some(({ at }) => at + 2 * MINUTE <= received && at > reading.tradedAt)).length;
            const isWrong = !row.moved.length && row.behind;
            row.verdict = isWrong || row.unmatched.length ? NO : YES;
            row.without = isWrong || row.unmatched.some(({ small }) => !small) ? NO : YES;
            return row;
        });
        const halted = haltsAsked.map((halt) => {
            const [from, to] = [halt.haltedAt + 15 * SECOND, halt.resumesAt ?? Infinity];
            const open = answers(source, halt.symbol).filter(({ received }) => received >= plan.open);
            const during = open.filter(({ received }) => received > from && received < to);
            const moved = open.filter(({ reading }) => reading.tradedAt >= plan.open && reading.tradedAt > from && reading.tradedAt < to);
            return { ...halt, during, moved, verdict: moved.length ? NO : during.length ? YES : NOT_SEEN };
        });
        const judge = (name) => {
            const parts = {
                busy: allOf(rows.filter(({ stock }) => BUSY.includes(stock)).map((row) => row[name])),
                quiet: anyOf(rows.filter(({ stock }) => ![...BUSY, 'BRK.A'].includes(stock)).map((row) => row[name])),
                halted: anyOf(halted.map(({ verdict }) => verdict)),
            };
            return { ...parts, answer: allOf(Object.values(parts)) };
        };
        // `without`: the answer when times whose 1-minute bar shows no volume do not count against the source
        return { rows, halts: halted, ...judge('verdict'), without: judge('without').answer, count: sum(rows.map(({ count }) => count)) };
    };
    const a = tradeTimes('finnhub');
    const b = tradeTimes('yahoo');

    // Question (c)
    const splits = plan.splits.map((split) => {
        const listings = answers('yahoo', split.symbol).map((entry) => ({ entry, listed: splitOf(entry.reading, plan.day) }));
        const ratio = split.from ? split : listings.find(({ listed }) => listed)?.listed;
        const closes = answers('finnhub', split.symbol).filter(({ reading }) => reading.previousClose !== null).map((entry) => ({ entry, shows: closeShown(split.symbol, entry.reading.previousClose, ratio) }));
        const around = (list) => ({ before: list.findLast(({ entry }) => entry.asked < plan.open), after: list.find(({ entry }) => entry.asked >= plan.open) });
        const adjusted = closes.find(({ shows }) => shows === 'adjusted');
        const [pc, list] = [around(closes), around(listings)];
        const lost = adjusted && closes.some(({ entry, shows }) => entry.asked > adjusted.entry.asked && shows !== 'adjusted');
        const isEarly = pc.before?.shows === 'adjusted' || pc.after?.entry.asked < plan.open + 2 * MINUTE;
        const why = !ratio ? 'the ratio is not known' : !CLOSES[split.symbol] ? 'its last close is not known' : !pc.after ? 'no answer after the opening'
            : adjusted === pc.after && !lost && !isEarly ? 'first asked again more than 2 minutes after the opening, already adjusted' : null;
        const row = why ? null : lost || !adjusted ? ROWS.never : pc.after.shows !== 'adjusted' ? ROWS.inTheMorning : ROWS.byOpening;
        return { symbol: split.symbol, ratio, adjusted, listed: listings.find(({ listed }) => listed), pc, list, row, why, count: closes.length + listings.length };
    });
    const judged = splits.filter(({ row }) => row);
    const worst = [ROWS.never, ROWS.inTheMorning, ROWS.byOpening].find((name) => judged.some(({ row }) => row === name)) ?? null;
    const c = { splits, row: worst, answer: worst ? (worst === ROWS.byOpening ? YES : NO) : NOT_SEEN, count: sum(judged.map(({ count }) => count)) };

    // Finnhub's `o` carries no date, and a new trade time can come while it is still yesterday's
    const opened = new Map(stocks.map((stock) => {
        const yahoo = answers('yahoo', stock).map((entry) => ({ entry, open: openingOf(entry.reading, plan.day) }));
        const shown = yahoo.findLast(({ open }) => open !== null);
        const good = answers('finnhub', stock);
        const before = good.findLast(({ received, reading }) => received < plan.open && reading.open !== null)?.reading.open;
        const isNew = ({ reading }) => reading.tradedAt >= plan.open && reading.open !== null;
        const first = good.findIndex((entry) => isNew(entry) && (entry.reading.open !== before || before === shown?.open));
        const finnhub = good.map((entry, i) => ({ entry, open: first >= 0 && i >= first && isNew(entry) ? entry.reading.open : null }));
        const after = good.filter(({ received }) => received >= plan.open);
        const isKept = after.length && shown && shown.open !== before && after.every(({ reading }) => reading.open === before);
        return [stock, { finnhub, yahoo, before, kept: isKept ? [after.at(-1), shown.entry] : null }];
    }));

    // Both sources at the same moment, always in percent of Finnhub's price
    const isRecent = ({ received, reading }) => reading.tradedAt >= plan.open && received - reading.tradedAt <= 5 * MINUTE;
    const isHalted = (stock, at) => haltsAsked.some(({ symbol, haltedAt, resumesAt }) => symbol === stock && at >= haltedAt && at < (resumesAt ?? Infinity));
    const pairs = stocks.flatMap((stock) => {
        const { finnhub: ours, yahoo: theirs, before } = opened.get(stock);
        const priced = theirs.filter(({ entry }) => entry.reading.price !== null);
        return ours.flatMap(({ entry: finnhub, open }) => {
            const other = priced.find(({ entry }) => Math.abs(entry.asked - finnhub.asked) <= SECOND);
            if (!other) return [];
            const yahoo = other.entry;
            const [price, base] = [yahoo.reading.price, finnhub.reading.price];
            const opening = open === null || other.open === null ? null
                : { finnhub: open, yahoo: other.open, same: open === before, apart: percentApart(other.open, open), verdict: isBeyond(other.open, open, 2) ? NO : YES };
            return [{ stock, at: finnhub.asked, finnhub, yahoo, halted: isHalted(stock, finnhub.asked), recent: isRecent(finnhub) && isRecent(yahoo), apart: percentApart(price, base), cents: centsApart(price, base), above: isBeyond(price, base, 1), opening }];
        });
    });

    // Question (d)
    const settle = plan.open + 2 * MINUTE;
    const openings = stocks.map((stock) => {
        const { before, kept, ...sides } = opened.get(stock);
        const [finnhub, yahoo] = [sides.finnhub, sides.yahoo].map((read) => {
            const seen = read.filter(({ open }) => open !== null);
            return { read, first: seen[0], changes: changesIn(seen, 'open') };
        });
        const { read, changes } = yahoo;
        const settled = read.find(({ entry }) => entry.asked >= settle && entry.asked < settle + 5 * MINUTE);
        const traded = minutes.get(stock)?.some(({ at, volume }) => volume && at < plan.open + MINUTE);
        const verdict = !settled || settled === read.at(-1) || (settled.open === null && !traded) ? NOT_SEEN
            : settled.open === null || changes.some(({ entry }) => entry.asked > settled.entry.asked) ? NO : YES;
        const both = pairs.filter((pair) => pair.stock === stock && pair.opening);
        const agreed = both[both.findLastIndex(({ opening }) => opening.verdict === NO) + 1];
        const isApart = both.find(({ at }) => at >= settle && at < settle + 2 * MINUTE)?.opening.verdict === NO;
        return { stock, finnhub, yahoo, settled, count: read.filter(({ entry }) => entry.asked >= settle).length, verdict, before, kept, compared: both.length, agreed, isApart };
    });
    const d = { openings, answer: anyOf(openings.map(({ verdict }) => verdict)), count: sum(openings.filter(({ verdict }) => verdict !== NOT_SEEN).map(({ count }) => count)) };

    // Question (e)
    const cheap = cheapHolders(plan, memory);
    const settledFrom = plan.open + 5 * MINUTE;
    const figuresOf = (own) => {
        const counted = own.filter(({ recent, halted }) => recent && !halted).sort((one, other) => one.apart - other.apart);
        const above = counted.filter((pair) => pair.above).length;
        const limit = atRank(counted, 995);
        return {
            count: counted.length, old: own.length - counted.length, above, largest: counted.at(-1), cents: counted.toSorted((one, other) => one.cents - other.cents).at(-1)?.cents, limit,
            verdict: !counted.length ? NOT_SEEN : above * 200 <= counted.length ? YES : NO,
            within3: limit && !isBeyond(limit.yahoo.reading.price, limit.finnhub.reading.price, 3),
        };
    };
    const groupsOf = (inTime) => [['Often traded', OFTEN], ['Cheap, $1 to $5', cheap]].map(([name, members]) => {
        const own = pairs.filter((pair) => members.includes(pair.stock) && inTime(pair));
        return { name, ...figuresOf(own), rows: members.map((stock) => ({ stock, ...figuresOf(own.filter((pair) => pair.stock === stock)) })) };
    });
    const groups = groupsOf(({ at }) => at >= settledFrom);

    // The other stocks count while people can buy them (requirements, REQ-003 and REQ-006)
    const others = stocks.filter((stock) => ![...OFTEN, ...cheap].includes(stock)).map((stock) => {
        const daily = entries.findLast((entry) => entry.source === 'days' && entry.stock === stock && entry.reading.ok);
        const days = daily?.reading.bars.filter(({ at }) => newYorkDay(at) < plan.day).slice(-20) ?? [];
        const traded = days.length < 5 ? null : sum(days.map(({ close, volume }) => close * volume)) / days.length;
        const own = pairs.filter((pair) => pair.stock === stock && pair.at >= settledFrom);
        const priced = own.filter(({ finnhub }) => finnhub.reading.price >= 1);
        const split = splits.some(({ symbol, ratio }) => symbol === stock && ratio) || answers('yahoo', stock).some(({ reading }) => splitOf(reading, plan.day));
        const why = split ? 'split that day' : traded === null ? 'daily trade not known' : traded < 1e6 ? 'trades less than $1 million a day'
            : !own.length ? 'no pair' : !priced.length ? 'below $1' : priced.every(({ halted }) => halted) ? 'halted' : null;
        return { stock, daily, traded, why, ...figuresOf(priced) };
    });
    const openingPairs = [...OFTEN, ...cheap].flatMap((stock) => {
        const own = pairs.filter((pair) => pair.stock === stock && pair.at >= plan.open);
        const marks = LATER.includes(stock) ? own.slice(0, 1).map(({ at }) => at) : [2, 15, 30].map((after) => plan.open + after * MINUTE);
        return marks.map((mark) => {
            const pair = own.find(({ at }) => at >= mark && at < mark + 2 * MINUTE);
            return { stock, mark, pair, ...(pair?.opening ?? { verdict: NOT_SEEN }) };
        });
    });
    const e = { answer: allOf(groups.map(({ verdict }) => verdict)), groups, first: groupsOf(({ at }) => at >= plan.open && at < settledFrom), others, openings: openingPairs };

    const shared = a.answer !== NO ? [] : b.answer === YES ? [ROWS.moves] : b.quiet === NO || b.halted === NO ? [ROWS.neither] : [];
    const rows = {
        a: a.answer === YES ? [ROWS.follows] : shared,
        b: [...shared, ...(b.busy === NO ? [ROWS.late] : [])],
        c: worst ? [worst] : [],
        d: openings.some(({ isApart, agreed }) => isApart && agreed) ? [ROWS.apart] : [],
        e: groups.filter(({ count }) => count).map(({ name, verdict }) => `${name}: ${verdict === YES ? ROWS.within : ROWS.fewer}`),
    };
    return { plan, broken, coverage, missedRounds, gaps, holders, haltLists: readHaltLists.length, clock: atRank(clock, 500), haltsAsked, a, b, c, d, e, rows };
}

/** Question (f): from when each source's price of the day is the one it still gives at the last round. */
export function evaluateClosing({ plan, entries, broken = 0 }) {
    const closeOf = ({ source, reading }) => {
        if (source === 'finnhub') return newYorkDay(reading.tradedAt ?? 0) === plan.day ? reading.price : null;
        const bar = barOf(reading, plan.day);
        return bar?.volume ? bar.close : null;
    };
    const rows = plan.stocks.map((stock) => {
        const [finnhub, yahoo] = ['finnhub', 'yahoo'].map((source) => {
            const asked = entries.filter((entry) => entry.source === source && entry.stock === stock);
            const read = asked.filter(({ reading }) => reading.ok).map((entry) => ({ entry, close: closeOf(entry) }));
            const final = read.findLast(({ entry }) => entry.slot >= plan.last);
            const isFinal = ({ close }) => Boolean(final?.close) && close === final.close;
            const first = read.find(isFinal);
            const changes = first ? changesIn(read.slice(read.indexOf(first)), 'close') : [];
            const from = read.filter(({ entry }) => entry.slot >= plan.due);
            const due = from.find(({ entry }) => entry.slot < plan.due + MINUTE);
            return { source, asked: asked.length, read, final, first, changes, settled: read[read.findLastIndex((one) => !isFinal(one)) + 1], due, verdict: !final?.close || !due ? NOT_SEEN : from.every(isFinal) ? YES : NO };
        });
        const apart = [[finnhub.due, yahoo.due], [finnhub.final, yahoo.final]].map(([ours, theirs]) => (ours?.close && theirs?.close
            ? { apart: percentApart(theirs.close, ours.close), entries: [ours.entry, theirs.entry], verdict: isBeyond(theirs.close, ours.close, 2) ? NO : YES } : { verdict: NOT_SEEN }));
        return { stock, sides: [finnhub, yahoo], apart, verdict: allOf([finnhub.verdict, yahoo.verdict]) };
    });
    const settled = rows.flatMap(({ sides }) => sides.map((side) => side.settled));
    return { plan, broken, rows, answer: allOf(rows.map(({ verdict }) => verdict)), from: settled.every(Boolean) ? Math.max(...settled.map(({ entry }) => entry.slot)) : null };
}

// ---- The table ----

const clockTime = (ms) => (ms === undefined || ms === null ? '–' : iso(ms).slice(11, 19));
const span = (ms) => (ms === undefined || ms === null ? '–' : ms >= 60 * MINUTE ? `${(ms / MINUTE / 60).toFixed(1)} h` : `${(ms / SECOND).toFixed(1)} s`);
const dollars = (value) => `$${Math.round(value).toLocaleString('en-US')}`;
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((row) => `| ${row.join(' | ')} |`), ''];
// Rounded up, so that a limit written here lets through what it was measured on
const percent = (value) => `${(Math.ceil(value * 1000 - 1e-6) / 1000).toFixed(3)}%`;

function citations() {
    const cited = new Set();
    return { cite: (...entries) => entries.filter(Boolean).map(({ n }) => (cited.add(n), `[${n}]`)).join(' '), sorted: () => [...cited].sort((one, other) => one - other) };
}
const few = (list, write) => (list.length ? list.slice(0, 5).map(write).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '') : '–');

/** The evaluation in words. `cited` holds the numbers of the raw lines it points to. */
export function report(result) {
    const { plan, coverage, missedRounds, gaps, haltsAsked, a, b, c, d, e } = result;
    const { cite, sorted } = citations();
    const rowOf = (texts) => texts.join('; ') || '–';
    const without = (times) => (times.without === times.answer ? '' : `, only because of times whose 1-minute bar shows no volume; without them **${times.without}**`);
    const notStill = haltsAsked.filter(({ haltedAt }) => haltedAt >= plan.start).length;

    const out = [
        `# Price probe of ${plan.day}, ${clockTime(plan.start)} to ${clockTime(plan.end)} UTC`, '',
        `**${a.answer === NO && b.answer === NO ? 'Neither trade time can be trusted.' : 'Trade times that can be trusted:'}** Finnhub’s \`t\` **${a.answer}**${without(a)}. Yahoo’s \`regularMarketTime\` **${b.answer}**${without(b)}.`, '',
        'Times are UTC. Numbers in brackets are lines of the raw file. The rows are those of the table in section 5.6 of the technical design.', '',
        ...table(['Question', 'Answer', 'Answers behind it', 'Row of 5.6'], [
            ['(a) Finnhub’s `t` follows trades and stands still in a halt', `**${a.answer}** (busy ${a.busy}, quiet ${a.quiet}, halted ${a.halted})${without(a)}`, a.count, rowOf(result.rows.a)],
            ['(b) Yahoo’s `regularMarketTime` does', `**${b.answer}** (busy ${b.busy}, quiet ${b.quiet}, halted ${b.halted})${without(b)}`, b.count, rowOf(result.rows.b)],
            ['(c) `pc` is adjusted for a split by the opening', `**${c.answer}**`, c.count, rowOf(result.rows.c)],
            ['(d) Reading the opening from 9:32 New York time holds', `**${d.answer}**`, d.count, rowOf(result.rows.d)],
            ['(e) Live prices at most 1% apart, in each group by itself', `**${e.answer}** (${e.groups.map(({ name, verdict }) => `${name}: ${verdict}`).join('; ')})`, `${e.groups.map(({ count }) => count).join(' and ')} pairs`, rowOf(result.rows.e)],
        ]),

        '## What was asked', '',
        `Halt lists read: ${result.haltLists}. Lines cut off: ${result.broken}. The sources’ clock minus ours: ${span(result.clock)} (sources send whole seconds).`, '',
        ...table(['Stock', 'Finnhub complete / asked', 'Yahoo complete / asked', 'First answer', 'Last answer', 'Longest silence, Finnhub', 'Longest silence, Yahoo'], coverage.map(({ stock, finnhub, yahoo }) =>
            [stock, `${finnhub.ok} / ${finnhub.asked}`, `${yahoo.ok} / ${yahoo.asked}`, clockTime(finnhub.first), clockTime(finnhub.last), span(finnhub.longest || null), span(yahoo.longest || null)])),
        `Places 1 to 9, 11 and 12 from ${clockTime(plan.live)}: ${result.holders[0].join(', ')}. From ${clockTime(plan.swap)}: ${result.holders[1].join(', ')}.`, '',
        `5-minute rounds without an answer: ${missedRounds.length ? missedRounds.map(({ round, stock, source, cause }) => `${clockTime(round)} ${stock} ${source} (${cause})`).join(', ') : 'none'}.`, '',
        `Silences above 2 minutes in these places: ${gaps.length ? gaps.map(({ stock, source, from, to, cause }) => `${stock} ${source} ${clockTime(from)} to ${clockTime(to)} (${cause})`).join(', ') : 'none'}.`, '',
    ];

    for (const [name, title, times] of [['a', 'Finnhub’s `t`', a], ['b', 'Yahoo’s `regularMarketTime`', b]]) {
        out.push(`## (${name}) ${title}`, '', ...table(
            ['Stock', 'Answers while open', 'Age, median', 'Age, 95%', 'Result', 'New times', 'Without a trade nearby', 'Answers behind a known trade'],
            times.rows.filter(({ count }) => count).map((row) => [
                row.stock, row.count, span(row.median), span(row.late), row.fresh === undefined ? `${row.verdict}${without({ ...row, answer: row.verdict })}` : `${row.verdict}, ${row.fresh} within 60 s`,
                row.fresh === undefined ? row.moved.length : '–',
                row.fresh === undefined ? few(row.unmatched, (entry) => `${clockTime(entry.reading.tradedAt)} ${cite(entry)}${entry.small ? ' (a bar without volume is there)' : ''}`) : '–', row.fresh === undefined ? row.behind : '–',
            ]),
        ));
        out.push(...table(['Halted stock', 'Reason', 'From', 'Trading resumed', 'Answers during the halt', 'Times inside the halt', 'Stood still'], times.halts.map((halt) => [
            halt.symbol, halt.reason, iso(halt.haltedAt).slice(0, 19), halt.resumesAt ? clockTime(halt.resumesAt) : 'not yet', `${halt.during.length} ${cite(halt.during[0], halt.during.at(-1))}`,
            few(halt.moved, (entry) => `${clockTime(entry.reading.tradedAt)} ${cite(entry)}`), halt.verdict,
        ])));
        out.push(`Raw lines of the busy stocks: ${BUSY.map((stock) => {
            const row = times.rows.find((one) => one.stock === stock);
            return `${stock} ${row?.count ? cite(row.first, row.oldest, row.last) : 'none'}`;
        }).join('; ')} (first, oldest time, last).`, '');
    }
    out.push(`Halts that began during the run among the stocks asked: ${notStill}.`, '');

    const shown = (one) => (one ? `${one.entry.reading.previousClose} (${one.shows}) ${cite(one.entry)}` : '–');
    const listed = (one) => (one ? `${one.listed ? `${one.listed.into}:${one.listed.from}` : 'nothing'} ${cite(one.entry)}` : '–');
    out.push('## (c) Splits', '', ...table(
        ['Stock', 'Ratio', '`pc` last before 14:30', '`pc` first after', '`pc` adjusted from', 'Yahoo lists, last before 14:30', 'Yahoo lists, first after', 'Yahoo lists it from', 'Row of 5.6'],
        c.splits.map(({ symbol, ratio, adjusted, listed: from, pc, list, row, why }) => [
            symbol, ratio ? `${ratio.into}:${ratio.from}` : 'not known', shown(pc.before), shown(pc.after), adjusted ? `${clockTime(adjusted.entry.received)} ${cite(adjusted.entry)}` : 'never',
            listed(list.before), listed(list.after), from ? `${clockTime(from.entry.received)} ${cite(from.entry)}` : 'never', row ?? `no row: ${why}`,
        ]),
    ));

    const SAME = ' (same as the day before)';
    const opening = ({ first }) => (first ? `${first.open} at ${clockTime(first.entry.received)} ${cite(first.entry)}` : 'never');
    const changes = (side) => few(side.changes, ({ entry, open, was }) => `${was} → ${open} (${percent(percentApart(open, was))}) at ${clockTime(entry.received)} ${cite(entry)}`);
    out.push('## (d) Opening prices', '', ...table(
        ['Stock', 'Yahoo’s opening with volume', 'Changes', 'Finnhub’s `o` is the day’s', 'Changes', 'Yahoo from 14:32', 'Final from then on', 'Both within 2% from'],
        d.openings.filter(({ yahoo, finnhub }) => yahoo.read.length || finnhub.read.length).map(({ stock, yahoo, finnhub, settled, verdict, before, compared, agreed }) =>
            [stock, opening(yahoo), changes(yahoo), `${opening(finnhub)}${finnhub.first && finnhub.first.open === before ? SAME : ''}`, changes(finnhub), settled ? `${settled.open ?? 'nothing yet'} ${cite(settled.entry)}` : 'not asked', verdict,
                agreed ? `${clockTime(agreed.at)} ${cite(agreed.finnhub, agreed.yahoo)}` : compared ? 'never' : 'not seen']),
    ));
    for (const { stock, kept } of d.openings.filter((one) => one.kept)) {
        out.push(`${stock}: Finnhub’s \`o\` kept the value of before the opening for the whole run, ${kept[0].reading.open}, while Yahoo’s opening is ${openingOf(kept[1].reading, plan.day)} ${cite(...kept)}. Finnhub may not renew the opening price.`, '');
    }
    const differed = d.openings.filter(({ isApart }) => isApart);
    out.push(`Openings more than 2% apart at 14:32: ${differed.length ? differed.map(({ stock, agreed }) => `${stock} (${agreed ? `within 2% from ${clockTime(agreed.at)}` : 'never within 2% for good'})`).join(', ') : 'none seen'}.`, '');

    const both = (pair) => (pair ? `Yahoo ${pair.yahoo.reading.price}, Finnhub ${pair.finnhub.reading.price} ${cite(pair.finnhub, pair.yahoo)}` : '–');
    const figures = ({ count, old, above, largest, cents, limit }) =>
        [count, old, above, largest ? percent(largest.apart) : '–', cents === undefined ? '–' : cents.toFixed(2), limit ? percent(limit.apart) : '–', both(largest)];
    const headOf = (first) => [first, 'Pairs', 'Left out: a trade time too old or from before the opening, or a halt', 'Above 1%', 'Largest, percent', 'Largest, cents', 'Smallest limit that lets 99.5% pass', 'The two prices furthest apart'];
    const groupTable = (groups) => table(headOf('Stock'), groups.flatMap(({ name, rows, ...all }) => [[`**${name}**`, ...figures(all)], ...rows.map(({ stock, ...own }) => [stock, ...figures(own)])]));
    out.push('## (e) Finnhub and Yahoo at the same moment', '', 'All differences are in percent of Finnhub’s price.', '', `### Live prices from ${clockTime(plan.open + 5 * MINUTE)}`, '', ...groupTable(e.groups));
    for (const { name, count, above, limit, verdict, within3 } of e.groups) {
        out.push(!count ? `${name}: no pair, so nothing is said about the 1%.` : `${name}: ${above} of ${count} pairs above 1%. With ${count} pairs, at most ${Math.floor(count / 200)} may be above it. `
            + (verdict === YES ? 'The 1% holds for this group.' : `The 1% does not hold for this group; the smallest limit that lets 99.5% pass is ${percent(limit.apart)} ${cite(limit.finnhub, limit.yahoo)}, ${within3 ? 'at most' : 'above'} 3%.`), '');
    }
    out.push(`### The first five minutes, ${clockTime(plan.open)} to ${clockTime(plan.open + 5 * MINUTE - SECOND)}`, '', 'These pairs do not decide the 1%.', '', ...groupTable(e.first));

    const buyable = e.others.filter(({ why }) => !why);
    const quiet = buyable.filter(({ count, largest }) => count && largest.finnhub.reading.price > 5);
    out.push('### Other stocks people can buy', '', `Further information that does not decide the 1%, from ${clockTime(plan.open + 5 * MINUTE)}.`, '');
    if (buyable.length) out.push(...table([...headOf('Stock'), 'Traded a day'], buyable.map(({ stock, daily, traded, ...own }) => [stock, ...figures(own), `${dollars(traded)} ${cite(daily)}`])));
    else out.push('None of the other stocks qualifies.', '');
    out.push(`Left out: ${e.others.filter(({ why }) => why).map(({ stock, traded, why }) => `${stock} (${why}${traded === null ? '' : `, ${dollars(traded)}`})`).join(', ') || 'none'}.`, '');
    out.push(`**What this covers:** ${e.groups.map(({ name, count, rows }) => `${count} pairs of the group “${name}” (${rows.filter((row) => row.count).map(({ stock }) => stock).join(', ') || 'none'})`).join(' and ')} `
        + `from ${clockTime(plan.open + 5 * MINUTE)} to ${clockTime(plan.end)} UTC on one day; quieter stocks above $5 were ${quiet.length ? `measured only with ${quiet.map(({ stock, count }) => `${stock} (${count} pairs)`).join(', ')}` : 'not measured'}.`, '');

    out.push('### Opening prices', '');
    out.push(...table(['Stock', 'Asked at', 'Yahoo’s opening', 'Finnhub’s `o`', 'Difference', 'Within 2%'], e.openings.map((one) =>
        [one.stock, clockTime(one.pair?.slot ?? one.mark), one.yahoo ?? '–', one.finnhub ? `${one.finnhub}${one.same ? SAME : ''}` : '–', one.apart === undefined ? '–' : `${percent(one.apart)} ${cite(one.pair.finnhub, one.pair.yahoo)}`, one.verdict])));
    const apart = e.openings.filter(({ verdict }) => verdict === NO);
    out.push(`Openings more than 2% apart: ${apart.length ? apart.map(({ stock, mark }) => `${stock} at ${clockTime(mark)}`).join(', ') : `none of ${e.openings.filter(({ verdict }) => verdict === YES).length} seen`}.`, '');
    return { text: out.join('\n'), cited: sorted() };
}

export function reportClosing({ plan, broken, rows, answer, from }) {
    const { cite, sorted } = citations();
    const price = (one) => (one ? `${one.close ?? 'none'} ${cite(one.entry)}` : '–');
    const seen = (one) => (one ? `${clockTime(one.entry.slot)} ${cite(one.entry)}` : 'never');
    const out = [
        `# Closing prices of ${plan.day}, ${clockTime(plan.start)} to ${clockTime(plan.last)} UTC`, '',
        `**(f) The closing price is final from ${clockTime(plan.due)} UTC: ${answer}.** ${from === null ? 'Not every price has a last value.' : `All prices are final from ${clockTime(from)} on.`}`, '',
        `Final means equal to the source’s own price at ${clockTime(plan.last)}. Numbers in brackets are lines of the raw file. Lines cut off: ${broken}.`, '',
        ...table(['Stock', 'Source', 'Complete / asked', `At ${clockTime(plan.last)}`, 'First seen', 'Later changes', 'Final from', `At ${clockTime(plan.due)}`, `Final from ${clockTime(plan.due)}`], rows.flatMap(({ stock, sides }) =>
            sides.map(({ source, asked, read, final, first, changes, settled, due, verdict }) => [stock, source, `${read.length} / ${asked}`, price(final), seen(first),
                few(changes, ({ entry, close, was }) => `${was ?? 'none'} → ${close ?? 'none'} at ${clockTime(entry.slot)} ${cite(entry)}`), seen(settled), price(due), verdict]))),
        '## Finnhub and Yahoo side by side, in percent of Finnhub’s price', '',
        ...table(['Stock', `Apart at ${clockTime(plan.due)}`, 'Within 2%', `Apart at ${clockTime(plan.last)}`, 'Within 2%'], rows.map(({ stock, apart }) =>
            [stock, ...apart.flatMap((one) => [one.entries ? `${percent(one.apart)} ${cite(...one.entries)}` : '–', one.verdict])])),
    ];
    return { text: out.join('\n'), cited: sorted() };
}

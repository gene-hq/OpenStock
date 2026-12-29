// Yahoo's chart of one stock: the last price with the time of its trade, daily or 1-minute bars, and listed splits.

const chartUrl = (symbol: string, query: string) => `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
export const daysUrl = (symbol: string, range = '5d') => chartUrl(symbol, `interval=1d&range=${range}&events=div%2Csplits`);
export const minutesUrl = (symbol: string) => chartUrl(symbol, 'interval=1m&range=1d');
export const CHART_HEADERS = { 'User-Agent': 'Mozilla/5.0' };

export type Bar = {
    at: number; // ms
    open: number | null; // null when nothing was traded
    high: number | null;
    low: number | null;
    close: number | null;
    volume: number | null;
};
/** `from` old shares become `into` new ones. */
export type Split = { at: number; from: number; into: number };
export type Chart = { ok: true; price: number | null; tradedAt: number | null; bars: Bar[]; splits: Split[] };
export type UnreadChart = { ok: false; why: 'empty' | 'cut' | 'wrong shape' };

type ChartJson = {
    chart?: {
        result?: Array<{
            meta?: { regularMarketPrice?: unknown; regularMarketTime?: unknown };
            timestamp?: unknown;
            events?: { splits?: Record<string, { date?: unknown; numerator?: unknown; denominator?: unknown } | null> };
            indicators?: { quote?: Array<Record<string, unknown> | null> };
        } | null> | null;
    };
} | null;

const positive = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);
// Unix seconds as ms, null beyond the last moment a Date can hold
const moment = (value: unknown) => ((positive(value) ?? Infinity) <= 8.64e12 ? (value as number) * 1000 : null);

// Yahoo sends 32-bit prices: 138.65499877929688 stands for 138.655, the shortest number that rounds to the same 32 bits
function price(value: unknown): number | null {
    const sent = positive(value);
    if (sent === null) return null;
    for (let places = 0; places < 4; places++) {
        const short = Number(sent.toFixed(places));
        if (Math.fround(short) === Math.fround(sent)) return short;
    }
    return positive(Number(sent.toFixed(4)));
}

export function readChart(text: string): Chart | UnreadChart {
    if (!text.trim()) return { ok: false, why: 'empty' };
    let json: ChartJson;
    try {
        json = JSON.parse(text);
    } catch {
        return { ok: false, why: text.trimStart().startsWith('{') ? 'cut' : 'wrong shape' };
    }
    const results = json?.chart?.result;
    if (results === null || (Array.isArray(results) && results.length === 0)) return { ok: false, why: 'empty' };
    const result = Array.isArray(results) ? results[0] : null;
    const times = result?.timestamp ?? [];
    if (!result?.meta || typeof result.meta !== 'object' || !Array.isArray(times) || !times.every(moment)) return { ok: false, why: 'wrong shape' };

    const columns = result.indicators?.quote?.[0];
    const cell = (name: string, i: number): unknown => (columns?.[name] as unknown[] | undefined)?.[i];
    const bars = times.map((seconds, i): Bar => {
        const volume = cell('volume', i);
        return {
            at: moment(seconds)!,
            open: price(cell('open', i)),
            high: price(cell('high', i)),
            low: price(cell('low', i)),
            close: price(cell('close', i)),
            volume: typeof volume === 'number' && volume >= 0 ? volume : null,
        };
    });
    const splits = Object.values(result.events?.splits ?? {}).flatMap((split): Split[] => {
        const [at, from, into] = [moment(split?.date), positive(split?.denominator), positive(split?.numerator)];
        return at && from && into ? [{ at, from, into }] : [];
    });
    return { ok: true, price: price(result.meta.regularMarketPrice), tradedAt: moment(result.meta.regularMarketTime), bars, splits };
}

const newYorkDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The New York date of a moment, as YYYY-MM-DD. */
export const newYorkDay = (ms: number) => newYorkDate.format(ms);

// Yahoo stamps today's bar with the opening for some stocks and with the last trade for others, so the date finds it
export const barOf = (chart: Chart, day: string) => chart.bars.findLast((bar) => newYorkDay(bar.at) === day) ?? null;
export const splitOf = (chart: Chart, day: string) => chart.splits.find((split) => newYorkDay(split.at) === day) ?? null;

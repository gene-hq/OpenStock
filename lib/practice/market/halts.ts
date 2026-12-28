// Nasdaq Trader's list of trade halts on all US exchanges. Its terms allow one request a minute.

export const HALTS_URL = 'https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts';

export type Halt = {
    symbol: string; // in the feed's own spelling
    market: string;
    reason: string; // LUDP is a volatility pause, MWC… stops the whole market
    haltedAt: number; // ms
    resumesAt: number | null; // ms, null while no time of resuming is given
};
export type Halts = { ok: true; halts: Halt[] };
export type UnreadHalts = { ok: false; why: 'empty' | 'cut' | 'wrong shape' };

const newYorkClock = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});

function newYorkOffset(ms: number) {
    const shown = Object.fromEntries(newYorkClock.formatToParts(ms).map((part) => [part.type, Number(part.value)]));
    return Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second) - Math.floor(ms / 1000) * 1000;
}

/** The moment New York's clock shows this date (MM/DD/YYYY) and time (HH:MM:SS, with or without fractions). */
export function newYorkMoment(date: string, time: string): number | null {
    const day = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date);
    if (!day || !/^\d{2}:\d{2}:\d{2}(\.\d{1,3})?$/.test(time)) return null;
    const iso = `${day[3]}-${day[1]}-${day[2]}`;
    const wall = Date.parse(`${iso}T${time}Z`);
    // Date.parse reads 30 February as 2 March
    if (Number.isNaN(wall) || !new Date(wall).toISOString().startsWith(iso)) return null;
    return wall - newYorkOffset(wall - newYorkOffset(wall));
}

export function readHalts(text: string): Halts | UnreadHalts {
    if (!text.trim()) return { ok: false, why: 'empty' };
    const [head, ...items] = text.split('<item>');
    if (!head.includes('<rss')) return { ok: false, why: 'wrong shape' };
    const announced = /<ndaq:numItems>\s*(\d+)\s*</.exec(head);
    if (!text.trimEnd().endsWith('</rss>') || (announced && Number(announced[1]) !== items.length)) return { ok: false, why: 'cut' };

    const halts: Halt[] = [];
    for (const item of items) {
        const field = (name: string) => new RegExp(`<ndaq:${name}>([^<]*)<`).exec(item)?.[1].trim() ?? '';
        const symbol = field('IssueSymbol');
        const haltedAt = newYorkMoment(field('HaltDate'), field('HaltTime'));
        // One halt that cannot be read makes the list unsafe to rely on
        if (!symbol || haltedAt === null) return { ok: false, why: 'wrong shape' };
        halts.push({ symbol, market: field('Market'), reason: field('ReasonCode'), haltedAt, resumesAt: newYorkMoment(field('ResumptionDate'), field('ResumptionTradeTime')) });
    }
    return { ok: true, halts };
}

#!/usr/bin/env node

// Watches Finnhub, Yahoo and Nasdaq's halt list side by side around the opening in New York (29 December 2026), and
// says whether practice trading may rely on their times, previous closes and opening prices.
//
//   node --env-file=.env scripts/practice-price-probe.mjs --splits BOXL=1:20,DUO [--cheap TMQ,GSM,CYH] [--name …] [--trial <minutes>]
//   node --env-file=.env scripts/practice-price-probe.mjs --closing [--name …] [--trial <minutes>]    when the closing prices are final
//   node scripts/practice-price-probe.mjs --evaluate [--closing] [--name …] [--splits …]
//
// Needs FINNHUB_API_KEY to ask, nothing to evaluate. Everything is written to coverage/practice-price-probe/, which git
// ignores. Started again with the same name, a run goes on where it stopped.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { newYorkDay } from '../lib/practice/market/history.ts';
import { evaluate, evaluateClosing, planOfClosing, planOfDay, planOfTrial, readRun, readStocks, report, reportClosing, runProbe } from './lib/practice-price-probe.mjs';

const DAY = '2026-12-29';
const FOLDER = fileURLToPath(new URL('../coverage/practice-price-probe/', import.meta.url));

function writeReport(name) {
    const raw = readFileSync(`${FOLDER}${name}.jsonl`, 'utf8');
    const run = readRun(raw);
    const { text, cited } = run.plan.stocks ? reportClosing(evaluateClosing(run)) : report(evaluate(run));
    const lines = raw.split('\n');
    writeFileSync(`${FOLDER}${name}.md`, text);
    writeFileSync(`${FOLDER}${name}-proof.txt`, cited.map((n) => `[${n}] ${lines[n - 1]}\n`).join(''));
    console.log(text);
}

function isRunning(pid) {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
}

/** Two starts at once would ask twice as often as the sources allow. */
function holdAlone(file) {
    const other = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
    if (other && isRunning(other)) throw new Error(`Process ${other} still asks. Stop it first, or remove ${file} if that process is another program`);
    writeFileSync(file, String(process.pid));
}

async function main() {
    const { values } = parseArgs({
        options: { splits: { type: 'string' }, cheap: { type: 'string' }, name: { type: 'string' }, trial: { type: 'string' }, closing: { type: 'boolean' }, evaluate: { type: 'boolean' } },
    });
    const { closing, trial, name = [DAY, closing && 'closing', trial && 'trial'].filter(Boolean).join('-') } = values;
    if (!/^[\w-]+$/.test(name)) throw new Error('--name takes letters, digits, - and _');
    const minutes = trial === undefined ? null : Number(trial);
    if (minutes !== null && !(minutes >= 2)) throw new Error('--trial takes a number of minutes, 2 or more');
    const given = {
        ...(values.splits !== undefined && { splits: readStocks(values.splits) }),
        ...(values.cheap !== undefined && { cheap: readStocks(values.cheap).map(({ symbol }) => symbol) }),
    };
    const file = `${FOLDER}${name}.jsonl`;
    const written = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const earlier = readRun(written);

    mkdirSync(FOLDER, { recursive: true });
    if (written && !written.endsWith('\n')) appendFileSync(file, '\n');
    const write = (line) => appendFileSync(file, `${line}\n`);
    if (values.evaluate) {
        if (!earlier.plan) throw new Error(`No run in ${file}`);
        if (Object.keys(given).length) write(JSON.stringify({ plan: given }));
        return writeReport(name);
    }
    const key = process.env.FINNHUB_API_KEY;
    if (!key) throw new Error('Set FINNHUB_API_KEY');
    holdAlone(`${FOLDER}asking.pid`);
    const now = Date.now();
    const planned = closing ? planOfClosing(minutes ? newYorkDay(now) : DAY) : planOfDay(DAY, given);
    // Only what is new is written, so a run that goes on keeps its times and can still be given a ratio
    const fresh = earlier.plan ? given : minutes ? planOfTrial(planned, now, minutes) : planned;
    if (Object.keys(fresh).length) write(JSON.stringify({ plan: fresh }));
    const plan = { ...earlier.plan, ...fresh };
    console.log(`${earlier.plan ? `Going on after ${earlier.entries.length} lines` : 'Starting'}: ${file}`);
    await runProbe({ plan, before: earlier.entries, key, fetch, write, log: console.log });
    writeReport(name);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});

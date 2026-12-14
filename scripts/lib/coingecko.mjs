// Coingecko client for the endpoints Undertow depends on, with a disk cache.
//
// Two rules shape this file:
//
//   1. The key is read only from .env, never from a literal, never from an argument. A leaked
//      key disqualifies the entry, so there is exactly one place it can come from.
//   2. Every response is cached to data/coingecko/. The cache is committed, so `npm run pools`
//      and anything built on it rerun offline, with no key, the same way `npm run verify` does.
//      Pass { refresh: true } to go to the network even when a cached copy exists.
//
// Analyst access for the hackathon is a Pro key: the root is pro-api.coingecko.com and the header
// is x-cg-pro-api-key. The same key against api.coingecko.com returns error_code 10010.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CACHE_DIR = join(ROOT, 'data', 'coingecko');
const BASE = 'https://pro-api.coingecko.com/api/v3';

/**
 * @typedef {object} Pool
 * @property {string} address        Pool account on Solana.
 * @property {string} name           Coingecko's pair name, e.g. "TSLAx / USDC".
 * @property {string} dex            Coingecko DEX id, e.g. "raydium-clmm".
 * @property {number} liquidityUsd   Reserve in USD.
 * @property {number} volume24hUsd   24h volume in USD.
 * @property {number} basePriceUsd   Base token price in USD.
 */

/**
 * @typedef {object} Candle
 * @property {number} t   Unix seconds at the start of the period.
 * @property {number} o
 * @property {number} h
 * @property {number} l
 * @property {number} c
 * @property {number} v
 */

// The key lives in .env and nowhere else. Parsed by hand so the repo needs no dotenv dependency.
// Returns null rather than throwing: a caller with a warm cache does not need a key at all.
export function readKey() {
  const file = join(ROOT, '.env');
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*COINGECKO_API_KEY\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[1].trim().replace(/^["']|["']$/g, '');
    return value === '' ? null : value;
  }
  return null;
}

const cachePath = (path) => join(CACHE_DIR, `${createHash('sha256').update(path).digest('hex').slice(0, 16)}.json`);

// GET a path under the Pro root, through the disk cache.
// The cached file records the path it came from, so the cache stays readable by a human.
export async function get(path, { refresh = false } = {}) {
  const file = cachePath(path);
  if (!refresh && existsSync(file)) {
    return JSON.parse(readFileSync(file, 'utf8')).body;
  }

  const key = readKey();
  if (!key) {
    throw new Error(
      `no cached response for ${path} and COINGECKO_API_KEY is not set in .env. ` +
        `Copy .env.example to .env and fill in the key, or run against the committed cache.`,
    );
  }

  const res = await fetch(`${BASE}${path}`, { headers: { 'x-cg-pro-api-key': key, accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) {
    // Never include the key or the headers in an error: these messages end up in logs.
    throw new Error(`coingecko ${res.status} for ${path}: ${text.slice(0, 300)}`);
  }

  const body = JSON.parse(text);
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ path, fetchedAt: new Date().toISOString(), body }, null, 2)}\n`);
  return body;
}

// Every pool Coingecko knows for a token, deepest first.
// This is how Undertow picks the pool a liquidator would sell into, instead of asserting one.
/** @returns {Promise<Pool[]>} */
export async function tokenPools(mint, { network = 'solana', refresh = false } = {}) {
  const body = await get(`/onchain/networks/${network}/tokens/${mint}/pools`, { refresh });
  return (body.data ?? [])
    .map((p) => ({
      address: p.attributes.address,
      name: p.attributes.name,
      dex: p.relationships?.dex?.data?.id ?? 'unknown',
      liquidityUsd: Number(p.attributes.reserve_in_usd ?? 0),
      volume24hUsd: Number(p.attributes.volume_usd?.h24 ?? 0),
      basePriceUsd: Number(p.attributes.base_token_price_usd ?? 0),
    }))
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd);
}

// Price history for one pool. `limit` is capped by how far back the pool goes, not by the plan.
/** @returns {Promise<Candle[]>} */
export async function poolOhlcv(pool, { network = 'solana', timeframe = 'day', limit = 1000, refresh = false } = {}) {
  const body = await get(`/onchain/networks/${network}/pools/${pool}/ohlcv/${timeframe}?limit=${limit}`, { refresh });
  return (body.data?.attributes?.ohlcv_list ?? [])
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }))
    .sort((a, b) => a.t - b.t);
}

// Friday close to the following Monday close, which is the window a weekend gap opens in.
// The tokenized price trades through the weekend, so this is a proxy for the stock's gap, not the
// gap itself: it already includes whatever the on-chain market priced in before Monday's open.
// Pairs are dropped when the Monday candle is missing or more than four days after the Friday.
export function weekendMoves(candles) {
  const out = [];
  for (let i = 0; i < candles.length; i++) {
    const fri = candles[i];
    if (new Date(fri.t * 1000).getUTCDay() !== 5) continue;
    const mon = candles.find((r) => r.t > fri.t && new Date(r.t * 1000).getUTCDay() === 1 && r.t - fri.t <= 4 * 86400);
    if (!mon) continue;
    out.push({
      friday: new Date(fri.t * 1000).toISOString().slice(0, 10),
      monday: new Date(mon.t * 1000).toISOString().slice(0, 10),
      fridayClose: fri.c,
      mondayClose: mon.c,
      movePct: ((mon.c - fri.c) / fri.c) * 100,
    });
  }
  return out;
}

// Conservative favourites bot for predicted-predictions-week-01
// ==========================================================
// Environment variables (never commit keys):
//   CT_API_KEY                          Required: predicted.gg API key
//   RACE_COMMIT8                        Required: first 8 hex chars of submitted git commit SHA
//   PREDICTED_API_URL or CT_API_URL     Base URL of predicted.gg API (default: "https://api.predicted.gg")
//   TRADE_SYMBOLS                       Comma-separated symbol list (default: picks from market daily)
//   PRICE_FEED_URL                      External price endpoint supporting {symbol} placeholder
//   REFERENCE_PRICES                    JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                     Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                   Seconds between strategy ticks (default 300, min 60)
//   ONCE                                Set to "1" to run a single evaluation cycle and exit
//   DRY_RUN                             Set to "1" to log intended orders without POSTing
//   BOT_STATE_FILE                      Path to persisted state JSON (default: .bot-state.json next to bot.mjs)
//   MAX_PER_CONTRACT_FRAC               Max equity fraction per contract (default 0.02, clamped above)
//   MAX_TOTAL_FRAC                      Max total prediction exposure (default 0.08, clamped above)
//   ORDER_SLICE_FRAC                    Fraction of equity per buy slice (default 0.004)
//   MIN_ORDER_USD                       Minimum order notional in USD (default 1)
//   SYMBOL_COOLDOWN_SEC                 Per-symbol cooldown in seconds between buys (default 21600 = 6h)
//   ORDER_MIN_INTERVAL_SEC              Min seconds between any two orders (default 60)
//   MAX_ORDERS_PER_DAY                  Max orders per UTC day (default 40, 0 = disabled)
//   BACKOFF_BASE_SEC                    Base backoff wait after failed cycle (default 30, min 1)
//   BACKOFF_MAX_SEC                     Max backoff wait after consecutive failures (default 1800 = 30m)
//   nextLookup                            Module variable tracking last lookup timestamp (ms epoch)
//================================================================================

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Safe JSON.parse: returns parsed object/array, or [] on any error (never throws)
function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

const ASSET_CLASS = 'prediction';
const TIME_IN_FORCE = 'gtc';
const TRADED_SUFFIX = '_YES.POLYMARKET';
const QTY_DECIMALS = 2;
const UNIT_MULTIPLIER = 1;
const MIN_DAYS_TO_END = 8;
const DAY_MS = 86_400_000;
const MARKETS_READ = 500;
const LOOKUP_MS = 900_000;
const DEFAULT_POLL_INTERVAL = 300;
const DEFAULT_MIN_ORDER_USD = 1;
const DEFAULT_MAX_PER_CONTRACT_FRAC = 0.02;
const DEFAULT_MAX_TOTAL_FRAC = 0.08;
const DEFAULT_ORDER_SLICE_FRAC = 0.004;
const DEFAULT_SYMBOL_COOLDOWN_SEC = 21600;
const DEFAULT_ORDER_MIN_INTERVAL_SEC = 60;
const DEFAULT_MAX_ORDERS_PER_DAY = 40;
const DEFAULT_BACKOFF_BASE_SEC = 30;
const DEFAULT_BACKOFF_MAX_SEC = 1800;

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function clampFraction(val, max) {
  const n = Number(val);
  if (Number.isFinite(n) && n > max) return max;
  return n;
}

function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += 'abcdefghijklmnopqrstuvwxyz234567'[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += 'abcdefghijklmnopqrstuvwxyz234567'[(buffer << (5 - bits)) & 31];
  }
  return out;
}

function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token || side}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

// ===== API helpers =====

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ===== Bot state persistence =====

class BotState {
  constructor(filePath) {
    this.filePath = filePath;
    this.seq = 0;
    this.lastOrderAtBySymbol = {};
    this.lastPrices = {};
    this.dailyOrderCount = 0;
    this.lastDailyDate = '';
    this.consecutiveErrors = 0;
    this.picks = [];
    this.nextPick = 0;
    this.lastOrderAt = 0;
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.seq = Number(parsed.seq) || 0;
      this.lastOrderAtBySymbol = parsed.lastOrderAtBySymbol || {};
      this.lastPrices = parsed.lastPrices || {};
      this.dailyOrderCount = Number(parsed.dailyOrderCount) || 0;
      this.lastDailyDate = String(parsed.lastDailyDate) || '';
      this.consecutiveErrors = Number(parsed.consecutiveErrors) || 0;
      this.picks = Array.isArray(parsed.picks) ? parsed.picks : [];
      this.nextPick = Number(parsed.nextPick) || 0;
      this.lastOrderAt = Number(parsed.lastOrderAt) || 0;
    } catch (e) {
      this.seq = 0;
      this.lastOrderAtBySymbol = {};
      this.lastPrices = {};
      this.dailyOrderCount = 0;
      this.lastDailyDate = '';
      this.consecutiveErrors = 0;
    }
  }

  save() {
    const dir = pathDirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpPath = this.filePath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify({
      seq: this.seq,
      lastOrderAtBySymbol: this.lastOrderAtBySymbol,
      lastPrices: this.lastPrices,
      dailyOrderCount: this.dailyOrderCount,
      lastDailyDate: this.lastDailyDate,
      consecutiveErrors: this.consecutiveErrors,
      picks: this.picks,
      nextPick: this.nextPick,
      lastOrderAt: this.lastOrderAt,
    }, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }
}

// ===== Environment parsing =====

const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
const apiKey = requiredEnv(['CT_API_KEY']);
const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
if (!COMMIT8_RE.test(commit8)) {
  throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
}

const tradeSymbolsRaw = process.env.TRADE_SYMBOLS;
const tradeSymbols = tradeSymbolsRaw ? tradeSymbolsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];

const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || DEFAULT_POLL_INTERVAL);
const maxPosFrac = Math.min(DEFAULT_MAX_PER_CONTRACT_FRAC, Math.max(0.01, Number(process.env.MAX_PER_CONTRACT_FRAC || DEFAULT_MAX_PER_CONTRACT_FRAC)));
const maxTotalFrac = Math.min(DEFAULT_MAX_TOTAL_FRAC, Math.max(0.01, Number(process.env.MAX_TOTAL_FRAC || DEFAULT_MAX_TOTAL_FRAC)));
const orderSliceFrac = Number(process.env.ORDER_SLICE_FRAC || DEFAULT_ORDER_SLICE_FRAC);
const minOrderUsd = Number(process.env.MIN_ORDER_USD || DEFAULT_MIN_ORDER_USD);
const symbolCooldownSec = Number(process.env.SYMBOL_COOLDOWN_SEC || DEFAULT_SYMBOL_COOLDOWN_SEC);
const orderMinIntervalSec = Number(process.env.ORDER_MIN_INTERVAL_SEC || DEFAULT_ORDER_MIN_INTERVAL_SEC);
const maxOrdersPerDay = Number(process.env.MAX_ORDERS_PER_DAY || DEFAULT_MAX_ORDERS_PER_DAY);
const backoffBaseSec = Math.max(1, Number(process.env.BACKOFF_BASE_SEC || DEFAULT_BACKOFF_BASE_SEC));
const backoffMaxSec = Math.max(backoffBaseSec, Number(process.env.BACKOFF_MAX_SEC || DEFAULT_BACKOFF_MAX_SEC));

const dryRun = process.env.DRY_RUN === '1';

// Price feed config
const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
let nextLookup = 0;
const referencePricesRaw = process.env.REFERENCE_PRICES?.trim();
const referencePriceSingle = Number(process.env.REFERENCE_PRICE || '');

function parseReferencePrices() {
  const out = new Map();
  if (!referencePricesRaw) return out;
  if (referencePricesRaw.startsWith('{')) {
    try {
      const parsed = JSON.parse(referencePricesRaw);
      for (const [k, v] of Object.entries(parsed)) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
      }
    } catch {}
    return out;
  }
  for (const pair of referencePricesRaw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

const referencePrices = parseReferencePrices();
const refSingle = Number.isFinite(referencePriceSingle) && referencePriceSingle > 0 ? referencePriceSingle : null;
const usePublicPrices = !priceFeedUrl && referencePrices.size === 0 && refSingle === null;

// ===== Price fetching =====

let knownTokenIds = new Map(); // symbol -> token_id

async function fetchOwnPrice(symbol) {
  if (priceFeedUrl) {
    try {
      const url = priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol));
      const doc = await fetchJson(url);
      const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
      if (Number.isFinite(candidate) && candidate > 0) return candidate;
    } catch {}
  }
  if (referencePrices.has(symbol)) return referencePrices.get(symbol);
  if (Number.isFinite(refSingle) && refSingle > 0) return refSingle;
  return null;
}

async function findContractsBySymbols(wanted) {
  const found = new Map();
  let offset = 0;
  while (offset < MARKETS_READ && found.size < wanted.size) {
    const markets = await fetchJson(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    if (markets.length === 0) break;
    for (const m of markets) {
      const tokens = m.version === 'v2' ? (typeof m.positionIds === 'string' ? safeJsonParse(m.positionIds) : (m.positionIds || [])) : (typeof m.clobTokenIds === 'string' ? safeJsonParse(m.clobTokenIds) : (m.clobTokenIds || []));
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol) && !found.has(symbol)) {
          found.set(symbol, { symbol, token: tokens[i], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
        }
      }
    }
    offset += 100;
    if (markets.length < 100) break;
  }
  return found;
}

async function fetchBooksByTokens(tokenIds) {
  if (tokenIds.length === 0) return new Map();
  const body = JSON.stringify(tokenIds.map(t => ({ token_id: t })));
  const res = await fetch('https://clob.polymarket.com/books', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`CLob ${res.status}`);
  const docs = await res.json();
  const books = new Map();
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map(l => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map(l => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask)) {
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
    }
  }
  return books;
}

// ===== Market selection =====

function endsAtLeastEightDaysFromNow(endsAt) {
  return new Date(endsAt).getTime() > Date.now() + MIN_DAYS_TO_END * DAY_MS;
}

async function pickContractsFromMarket(baseUrl, apiKey) {
  const listed = [];
  let cursor = '';
  do {
    const page = await apiJson(baseUrl, apiKey, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items) {
      if (i.tradable && !i.close_only && i.symbol.endsWith(TRADED_SUFFIX)) listed.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);

  if (listed.length === 0) return [];

  const wanted = new Set(listed);
  const found = await findContractsBySymbols(wanted);

  const contracts = [...found.values()]
    .filter(c => endsAtLeastEightDaysFromNow(c.endsAt))
    .sort((a, b) => b.volume - a.volume);

  const books = await fetchBooksByTokens(contracts.map(c => c.token));

  const picks = contracts
    .filter(c => {
      const book = books.get(c.token);
      return book && book.mid >= 0.55 && book.mid <= 0.85 && book.ask - book.bid <= 0.05;
    })
    .slice(0, 8);

  for (const c of picks) knownTokenIds.set(c.symbol, c.token);
  return picks.map(c => c.symbol);
}

// ===== Main cycle =====

async function step(state, apiKey, baseUrl) {
  // Daily order cap rollover (UTC date)
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (state.lastDailyDate !== todayUtc) {
    state.dailyOrderCount = 0;
    state.lastDailyDate = todayUtc;
  }

  const [account, posList] = await Promise.all([
    apiJson(baseUrl, apiKey, '/v1/account'),
    apiJson(baseUrl, apiKey, '/v1/positions'),
  ]);

  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    console.error(`[${new Date().toISOString()}] Account equity unavailable or non-positive: ${equity}`);
    return;
  }

  // Build positions map
  const positions = new Map();
  for (const p of (posList.items ?? [])) {
    positions.set(String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') });
  }

  // Determine symbols to trade
  let symbols = tradeSymbols.length > 0 ? tradeSymbols : [];

  // Refresh picks daily if TRADE_SYMBOLS not set
  if (symbols.length === 0) {
    if (Date.now() >= state.nextPick) {
      try {
        const picks = await pickContractsFromMarket(baseUrl, apiKey);
        state.picks = picks;
        state.nextPick = Date.now() + DAY_MS;
        console.log(`[${new Date().toISOString()}] picked ${picks.length} contracts: ${picks.join(', ')}`);
      } catch (err) {
        console.error(`[${new Date().toISOString()}] picking contracts failed: ${err.message}`);
      }
    }
    // Build symbol list: held positions + today's picks
    const held = [...positions.entries()].filter(([symbol, pos]) => {
      return pos.qty > 0 && symbol.endsWith(TRADED_SUFFIX);
    }).map(([symbol]) => symbol);
    symbols = [...new Set([...held, ...(state.picks || [])])];
  }

  // Fetch prices
  let publicPrices = null;
  if (usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  let ordersThisCycle = 0;
  const now = Date.now();

  for (const symbol of symbols) {
    if (state.dailyOrderCount >= maxOrdersPerDay && maxOrdersPerDay > 0) {
      console.log(`[${new Date().toISOString()}] daily order cap reached (${maxOrdersPerDay} orders), skipping remaining symbols`);
      break;
    }

    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };

    let price;
    try {
      price = publicPrices ? publicPrices.get(symbol) : await getPrice(symbol);
    } catch (err) {
      console.warn(`[${new Date().toISOString()}] ${symbol} price fetch failed, skipping: ${err.message}`);
      continue;
    }
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: no price available`);
      continue;
    }
    if (price <= 0 || price >= 1) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: invalid price ${price}`);
      continue;
    }

    // Track price history
    const last = state.lastPrices[symbol];
    const hist = last && now - last.at <= pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > 32) hist.shift();
    state.lastPrices[symbol] = { at: now, prices: hist };


    const unitValue = price * UNIT_MULTIPLIER;
    const currentValue = pos.qty * unitValue;

    // SELL logic: price >= 0.92 (take profit) or price <= 0.45 (stop loss)
    if (price >= 0.92) {
      if (dryRun) {
        console.log(`[${new Date().toISOString()}] DRY_RUN sell TP would post if not dry run`);
        ordersThisCycle++;
        continue;
      }
      // Take profit: sell whole position
      const sellQty = pos.qtyText;
      if (Number(sellQty) > 0) {
        state.seq += 1;
        state.save();
        const clientOrderId = `mf1.${commit8}.${state.seq}`;
        const orderRequest = {
          client_order_id: clientOrderId,
          symbol,
          asset_class: ASSET_CLASS,
          side: 'sell',
          type: 'market',
          qty: sellQty,
          time_in_force: TIME_IN_FORCE,
        };
        try {
          const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
            method: 'POST', body: JSON.stringify(orderRequest),
          });
          const orderStatus = accepted.order?.status ?? 'accepted';
          const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
          console.log(`[${new Date().toISOString()}] sell TP ${sellQty} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
          state.lastOrderAtBySymbol[symbol] = now;
          state.dailyOrderCount++;
          state.save();
          ordersThisCycle++;
          // Reset backoff on success
          state.consecutiveErrors = 0;
        } catch (err) {
          console.error(`[${new Date().toISOString()}] ${symbol} take profit order refused: ${err.message}`);
          state.consecutiveErrors++;
          const waitSec = Math.min(backoffMaxSec, backoffBaseSec * Math.pow(2, state.consecutiveErrors));
          console.log(`[${new Date().toISOString()}] backoff: waiting ${waitSec}s before next cycle`);
          // Skip remaining orders this cycle due to backoff
          return;
        }
      } else {
        console.log(`[${new Date().toISOString()}] ${symbol} no position to sell (TP)`);
      }
      continue;
    }

    if (price <= 0.45) {
      if (dryRun) {
        console.log(`[${new Date().toISOString()}] DRY_RUN sell SL would post if not dry run`);
        ordersThisCycle++;
        continue;
      }
      // Cut loss: sell whole position
      const sellQty = pos.qtyText;
      if (Number(sellQty) > 0) {
        state.seq += 1;
        state.save();
        const clientOrderId = `mf1.${commit8}.${state.seq}`;
        const orderRequest = {
          client_order_id: clientOrderId,
          symbol,
          asset_class: ASSET_CLASS,
          side: 'sell',
          type: 'market',
          qty: sellQty,
          time_in_force: TIME_IN_FORCE,
        };
        try {
          const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
            method: 'POST', body: JSON.stringify(orderRequest),
          });
          const orderStatus = accepted.order?.status ?? 'accepted';
          const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
          console.log(`[${new Date().toISOString()}] sell SL ${sellQty} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
          state.lastOrderAtBySymbol[symbol] = now;
          state.dailyOrderCount++;
          state.save();
          ordersThisCycle++;
          state.consecutiveErrors = 0;
        } catch (err) {
          console.error(`[${new Date().toISOString()}] ${symbol} stop loss order refused: ${err.message}`);
          state.consecutiveErrors++;
          const waitSec = Math.min(backoffMaxSec, backoffBaseSec * Math.pow(2, state.consecutiveErrors));
          console.log(`[${new Date().toISOString()}] backoff: waiting ${waitSec}s before next cycle`);
          return;
        }
      } else {
        console.log(`[${new Date().toISOString()}] ${symbol} no position to sell (SL)`);
      }
      continue;
    }
    // Check cooldown: only gates buys (sells always allowed), applies regardless of qty
    const lastOrderAt = state.lastOrderAtBySymbol[symbol] || 0;
    if (now - lastOrderAt < symbolCooldownSec * 1000) {
      console.log(`[${new Date().toISOString()}] ${symbol} skipped this cycle: cooldown active`);
      continue;
    }
    // Price in [0.55, 0.85] - evaluate buy (favourites band)
    if (price < 0.55 || price > 0.85) {
      console.log(`[${new Date().toISOString()}] ${symbol} skipped: price $${price.toFixed(2)} outside favourites band [0.55, 0.85]`);
      continue;
    }
    // Price in [0.55, 0.85] - evaluate buy
    // Check per-contract cap: after buy, per-contract value <= maxPosFrac * equity
    const maxPerContractValue = equity * maxPosFrac;
    if (currentValue >= equity * maxPosFrac) {
      console.log(`[${new Date().toISOString()}] ${symbol} skipped: already at per-contract cap of ${maxPosFrac*100}% equity`);
      continue;
    }

    // Compute total exposure across all held YES.POLYMARKET positions
    let totalExposureValue = 0;
    for (const [sym, p] of positions) {
      if (!sym.endsWith(TRADED_SUFFIX)) continue;
      let pPrice = 0;
      if (publicPrices && publicPrices.has(sym)) {
        pPrice = publicPrices.get(sym);
      } else {
        try { pPrice = await getPrice(sym); } catch {}
      }
      if (pPrice && pPrice > 0 && pPrice < 1) {
        totalExposureValue += p.qty * pPrice * UNIT_MULTIPLIER;
      }
    }
    const maxTotalValue = equity * maxTotalFrac;

    // Determine slice size: ORDER_SLICE_FRAC of equity, capped by per-contract and total exposure
    const desiredNotional = equity * orderSliceFrac;
    const maxAdditionalNotional = maxPerContractValue - currentValue;
    const maxTotalAdditionalNotional = maxTotalValue - totalExposureValue;
    const sliceNotional = Math.min(desiredNotional, maxAdditionalNotional, maxTotalAdditionalNotional);
    if (sliceNotional < minOrderUsd) {
      console.log(`[${new Date().toISOString()}] ${symbol} skipped: slice notional $${sliceNotional.toFixed(2)} below minimum $${minOrderUsd}`);
      continue;
    }

    const sliceQty = (sliceNotional / price).toFixed(QTY_DECIMALS);
    if (Number(sliceQty) <= 0) {
      console.log(`[${new Date().toISOString()}] ${symbol} skipped: computed qty <= 0`);
      continue;
    }

    state.seq += 1;
    state.save();
    const clientOrderId = `mf1.${commit8}.${state.seq}`;

    const orderRequest = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: ASSET_CLASS,
      side: 'buy',
      type: 'market',
      notional: sliceNotional.toFixed(2),
      time_in_force: TIME_IN_FORCE,
    };

    if (dryRun) {
      console.log(`[${new Date().toISOString()}] DRY_RUN buy ${sliceNotional.toFixed(2)} ${symbol} id=${clientOrderId}`);
    } else {
      // Enforce ORDER_MIN_INTERVAL_SEC: wait if last order was too recent
      const intervalMs = orderMinIntervalSec * 1000;
      if (state.lastOrderAt > 0 && now - state.lastOrderAt < intervalMs) {
        const remainder = intervalMs - (now - state.lastOrderAt);
        console.log(`[${new Date().toISOString()}] ${symbol} waiting ${Math.ceil(remainder / 1000)}s min interval`);
        await new Promise(r => setTimeout(r, remainder));
      }
      try {
        const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
          method: 'POST', body: JSON.stringify(orderRequest),
        });
        const orderStatus = accepted.order?.status ?? 'accepted';
        const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
        console.log(`[${new Date().toISOString()}] buy ${sliceNotional.toFixed(2)} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
        state.lastOrderAtBySymbol[symbol] = now;
        state.lastOrderAt = now;
      } catch (err) {
        console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
        if (String(err.message).includes('close_only')) {
          // Venue delisted this contract: it only takes position-reducing
          // orders now. Evict it from picks, force a fresh pick next cycle,
          // and cool down buys on it (held position can still be sold:
          // cooldown gates buys only). Continue with other symbols instead
          // of backing off the whole cycle and retrying the dead symbol.
          state.picks = (state.picks || []).filter(s => s !== symbol);
          state.nextPick = 0;
          state.lastOrderAtBySymbol[symbol] = now;
          state.save();
          console.log(`[${new Date().toISOString()}] ${symbol} close_only: evicted from picks, repick next cycle`);
          continue;
        }
        state.consecutiveErrors++;
        const waitSec = Math.min(backoffMaxSec, backoffBaseSec * Math.pow(2, state.consecutiveErrors));
        console.log(`[${new Date().toISOString()}] backoff: waiting ${waitSec}s before next cycle`);
        return;
      }
    }
    state.dailyOrderCount++;
    state.save();
    ordersThisCycle++;
  }
}

// ===== Main =====

async function main() {
  console.log(`Starting predicted-predictions-week-01 conservative favourites bot`);
  console.log(`  asset_class=${ASSET_CLASS}, commit8=${commit8}, maxPosFrac=${(maxPosFrac*100).toFixed(1)}%, maxTotalFrac=${(maxTotalFrac*100).toFixed(1)}%,`);
  console.log(`  orderSliceFrac=${(orderSliceFrac*100).toFixed(1)}%, minOrderUsd=$${minOrderUsd}, symbolCooldownSec=${symbolCooldownSec}s,`);
  console.log(`  pollSec=${pollSec}s, ONCE=${process.env.ONCE}, DRY_RUN=${process.env.DRY_RUN}, MAX_ORDERS_PER_DAY=${maxOrdersPerDay}`);

  // Initialize state
  const stateFile = process.env.BOT_STATE_FILE || pathJoin(pathDirname(resolve(process.argv[1])), '.bot-state.json');
  const state = new BotState(stateFile);
  state.load();

  // Check daily order cap reset
  const today = new Date().toISOString().slice(0, 10);
  if (state.lastDailyDate !== today) {
    state.dailyOrderCount = 0;
    state.lastDailyDate = today;
  }

  // Exponential backoff state
  let lastCycleError = 0;
  let backoffWait = 0;

  while (true) {
    try {
      // Apply backoff wait if needed
      if (backoffWait > 0) {
        console.log(`[${new Date().toISOString()}] waiting ${backoffWait}s backoff before next cycle`);
        await new Promise(r => setTimeout(r, backoffWait * 1000));
        backoffWait = 0;
      }
      await step(state, apiKey, baseUrl);
      // Reset backoff on successful cycle
      if (state.consecutiveErrors > 0) {
        state.consecutiveErrors = 0;
        state.save();
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      state.consecutiveErrors++;
      backoffWait = Math.min(backoffMaxSec, backoffBaseSec * Math.pow(2, state.consecutiveErrors));
      console.log(`[${new Date().toISOString()}] backoff: waiting ${backoffWait}s before next cycle (error #${state.consecutiveErrors})`);
      // Save state with updated backoff counter
      state.save();
    }
    if (process.env.ONCE === '1') break;
    await new Promise(r => setTimeout(r, pollSec * 1000));
  }
}

function pathJoin(...paths) { return paths.join('/'); }
function pathDirname(p) { return p.lastIndexOf('/') >= 0 ? p.slice(0, p.lastIndexOf('/')) : '.'; }

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
/**
 * Fetch public mid prices for the given symbols.
 * Resolves unknown symbols via findContractsBySymbols at most once per LOOKUP_MS.
 * Fetches books by token ID for known tokens.
 * Returns a Map of symbol -> midprice.
 */
async function fetchPublicPrices(symbols) {
  const unknown = symbols.filter(s => !knownTokenIds.has(s));
  if (unknown.length > 0 && Date.now() >= nextLookup) {
    const found = await findContractsBySymbols(new Set(unknown));
    for (const [symbol, info] of found) knownTokenIds.set(symbol, info.token);
    nextLookup = Date.now() + LOOKUP_MS;
  }
  const known = symbols.filter(s => knownTokenIds.has(s));
  const books = await fetchBooksByTokens(known.map(s => knownTokenIds.get(s)));
  const prices = new Map();
  for (const symbol of known) { const book = books.get(knownTokenIds.get(symbol)); if (book) prices.set(symbol, book.mid); }
  return prices;
}

/**
 * getPrice - alias for fetchOwnPrice, kept for compatibility with external callers.
 */
async function getPrice(symbol) {
  return fetchOwnPrice(symbol);
}

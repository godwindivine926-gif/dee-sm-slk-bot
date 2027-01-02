const fs=require("fs");
function formatChangedSinceLastListLine(item){if(!item)return "";const parts=[];if(item.wBias)parts.push("W:"+item.wBias);if(item.dBias)parts.push("D:"+item.dBias);if(item.h4Bias)parts.push("H4:"+item.h4Bias);return parts.length?(" ("+parts.join(" ")+")"):"";}
function getMostRecentBreakBias(candles,struct){if(Array.isArray(candles)&&candles.length>=5&&typeof candleBodyTop==="function"&&typeof candleBodyBottom==="function"){const last=candles[candles.length-1];const lc=Number(last?.close);const prior=candles.slice(-9,-1);if(Number.isFinite(lc)&&prior.length>=3){const hi=Math.max(...prior.map(candleBodyTop));const lo=Math.min(...prior.map(candleBodyBottom));if(lc>hi)return"BULLISH";if(lc<lo)return"BEARISH";}}const raw=struct?.direction||struct?.bias||"";const u=String(raw).toUpperCase();if(u.includes("BULL"))return"BULLISH";if(u.includes("BEAR"))return"BEARISH";return"NEUTRAL";}
const {GoogleGenAI}=require("@google/genai");const aiChatSessions=new Map();function getAiClient(){const k=process.env.GEMINI_API_KEY;return k?new GoogleGenAI({apiKey:k}):null;}async function askGeminiFallback(chatId,text){const ai=getAiClient();if(!ai)return null;const k=String(chatId);let c=aiChatSessions.get(k);if(!c){c=ai.chats.create({model:"gemini-3.5-flash-lite",config:{systemInstruction:"You are DEE SM SLK BOT AI. Be concise, direct, helpful."}});aiChatSessions.set(k,c);}const r=await c.sendMessage({message:text});return r&&r.text?String(r.text).trim():null;}
require("dotenv").config();

const express = require("express");
const axios = require("axios");

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT) || 3000;

const BOT_TOKEN = process.env.BOT_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;
const TD_CREDITS_PER_MIN = Math.max(1, Number(process.env.TD_CREDITS_PER_MIN || 8));
const TD_MIN_INTERVAL_MS = Math.ceil(60000 / Math.max(1, TD_CREDITS_PER_MIN - 1));

for (const [name, value] of [
  ["BOT_TOKEN", BOT_TOKEN],
  ["SUPABASE_URL", SUPABASE_URL],
  ["SUPABASE_SERVICE_ROLE_KEY", SUPABASE_KEY],
  ["TWELVE_DATA_API_KEY", TWELVE_DATA_API_KEY]
]) {
  if (!value) {
    console.warn(`Warning: Missing environment variable ${name}.`);
  }
}

const TELEGRAM_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const WAT_OFFSET_MS = 60 * 60 * 1000;

const supabaseHeaders = {
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  "Content-Type": "application/json"
};

const activeChecks = new Set();
let d1Candles;

// =====================================
// GENERAL HELPERS
// =====================================
let lastTdCallAt = 0;
let tdCooldownUntil = 0;
let tdCallChain = Promise.resolve();

const ADMIN_IDS = new Set([7041812602]);

function isAdminUser(msgOrCtx) {
  const senderId =
    msgOrCtx?.from?.id ??
    msgOrCtx?.chat?.id ??
    msgOrCtx?.senderId ??
    msgOrCtx?.userId;
  return ADMIN_IDS.has(Number(senderId)) || ADMIN_IDS.has(String(senderId));
}

const BIAS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes — serve cached report for 0 credits
const BIAS_COOLDOWN_MS = 60 * 1000;      // 1 minute between live uncached lookups per user
const NON_ADMIN_DAILY_LIVE_CAP = 25;     // Max fresh live lookups/day per non-admin user

const biasReportCache = new Map();       // key: symbol -> { report, fetchedAt }
const lastLiveBiasAt = new Map();        // key: userId -> timestamp
const dailyLiveBiasCount = new Map();    // key: `${userId}:${utcDate}` -> count

function getUtcDateKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function getCachedBiasReport(symbol) {
  const entry = biasReportCache.get(symbol);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt > BIAS_CACHE_TTL_MS) return null;
  return entry.report;
}

function setCachedBiasReport(symbol, report) {
  if (!report) return;
  biasReportCache.set(symbol, { report, fetchedAt: Date.now() });
}

function checkNonAdminLiveBiasQuota(userId) {
  if (isAdminUser({ from: { id: userId } })) {
    return { allowed: true };
  }

  const now = Date.now();
  const lastAt = lastLiveBiasAt.get(userId) || 0;
  const elapsed = now - lastAt;
  if (elapsed < BIAS_COOLDOWN_MS) {
    const waitSec = Math.ceil((BIAS_COOLDOWN_MS - elapsed) / 1000);
    return { allowed: false, reason: `Please wait ${waitSec}s before running another live pair check.` };
  }

  const dateKey = `${userId}:${getUtcDateKey(now)}`;
  const usedToday = dailyLiveBiasCount.get(dateKey) || 0;
  if (usedToday >= NON_ADMIN_DAILY_LIVE_CAP) {
    return { allowed: false, reason: `Daily live pair-check limit (${NON_ADMIN_DAILY_LIVE_CAP}) reached for today.` };
  }

  lastLiveBiasAt.set(userId, now);
  dailyLiveBiasCount.set(dateKey, usedToday + 1);
  return { allowed: true };
}

function triggerTwelveDataCooldown(cooldownMs = 65000) {
  const until = Date.now() + cooldownMs;
  if (until > tdCooldownUntil) {
    tdCooldownUntil = until;
  }
}

function paceTwelveDataCredit(fn) {
  const exec = async () => {
    const now = Date.now();
    const cooldownWait = Math.max(0, tdCooldownUntil - now);
    const intervalWait = Math.max(0, lastTdCallAt + TD_MIN_INTERVAL_MS - (now + cooldownWait));
    const totalWait = cooldownWait + intervalWait;

    if (totalWait > 0) {
      await new Promise((r) => setTimeout(r, totalWait));
    }

    lastTdCallAt = Date.now();
    return fn();
  };

  const next = tdCallChain.then(exec, exec);
  tdCallChain = next.catch(() => {});
  return next;
}

async function fetchTwelveDataSeries(displaySymbol, interval, outputsize = 60) {
  const tdSymbol = normalizeSymbol(displaySymbol);
  if (!tdSymbol || !TWELVE_DATA_API_KEY) return [];

  return paceTwelveDataCredit(async () => {
    const url = new URL("https://api.twelvedata.com/time_series");
    url.searchParams.set("symbol", tdSymbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("outputsize", String(outputsize));
    url.searchParams.set("apikey", TWELVE_DATA_API_KEY);

    const res = await fetch(url.toString());
    if (res.status === 429) {
      const err = new Error(`Twelve Data 429 on ${tdSymbol} (${interval})`);
      err.response = { status: 429 };
      throw err;
    }

    const json = await res.json();
    if (json?.status === "error" || !Array.isArray(json?.values)) {
      if (json?.code === 429) {
        const err = new Error(json?.message || `Twelve Data rate limit on ${tdSymbol}`);
        err.response = { status: 429 };
        throw err;
      }
      return [];
    }

    return json.values
      .slice()
      .reverse()
      .map((c) => ({
        datetime: c.datetime,
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close)
      }));
  });
}
const DEFAULT_MARKET_SYMBOLS = [
  // Majors & Crosses
  "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD", "NZDUSD",
  "EURGBP", "EURJPY", "EURCHF", "EURAUD", "EURCAD", "EURNZD",
  "GBPJPY", "GBPCHF", "GBPAUD", "GBPCAD", "GBPNZD",
  "AUDJPY", "AUDCHF", "AUDCAD", "AUDNZD",
  "NZDJPY", "NZDCHF", "NZDCAD",
  "CADJPY", "CADCHF", "CHFJPY",
  // Metals, Energies & Indices
  "XAUUSD", "XAGUSD", "USOIL",
  "US30", "NAS100", "SPX500", "GER40", "UK100", "JP225",
  // Crypto
  "BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "BNBUSDT", "LINKUSDT"
];

function getScannerSymbols(extraSymbols = []) {
  const combined = [...DEFAULT_MARKET_SYMBOLS, ...(Array.isArray(extraSymbols) ? extraSymbols : [])];
  return [...new Set(combined.map((s) => String(s || "").trim().toUpperCase()).filter(Boolean))];
}

const SCAN_CONCURRENCY = 1;
const SCAN_STAGGER_MS = 10000;
const TELEGRAM_SAFE_MAX_CHARS = 3600;

function isRetryableScanError(err) {
  const status = err?.response?.status;
  const code = err?.code;
  const msg = String(err?.message || "").toLowerCase();
  return (
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    code === "ECONNABORTED" ||
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("timeout")
  );
}

async function analyzeSymbolWithRetry(symbol, analyzeSymbolFn, maxRetries = 3) {
  let attempt = 0;
  while (true) {
    try {
      return await analyzeSymbolFn(symbol);
    } catch (err) {
      attempt += 1;
      if (attempt > maxRetries || !isRetryableScanError(err)) {
        console.warn(`Scanner skipped ${symbol}:`, err?.message || err);
        return null;
      }
      const backoffMs = Math.min(15000, 1000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 400);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
}

function detectCisdOrSwingBreakout(candles, { swingLookback = 5, cisdLookback = 6 } = {}) {
  const list = typeof closedOnlyCandles === "function" ? closedOnlyCandles(candles) : (Array.isArray(candles) ? candles : []);
  if (!Array.isArray(list) || list.length < 3) return "NEUTRAL";
  const look = Math.min(3, list.length - 1);
  let bullScore = 0, bearScore = 0;
  for (let idx = list.length - look; idx < list.length; idx++) {
    const c = list[idx];
    const closeVal = Number(c?.close);
    if (!Number.isFinite(closeVal)) continue;
    const sw = list.slice(Math.max(0, idx - Math.max(2, swingLookback)), idx);
    const swingHigh = Math.max(...sw.map((x) => Number(x?.high)).filter(Number.isFinite));
    const swingLow = Math.min(...sw.map((x) => Number(x?.low)).filter(Number.isFinite));
    if (Number.isFinite(swingHigh) && closeVal > swingHigh) bullScore += 2;
    if (Number.isFinite(swingLow) && closeVal < swingLow) bearScore += 2;
    const win = list.slice(Math.max(0, idx - Math.max(2, cisdLookback)), idx);
    let lastBearOpen = null, lastBullOpen = null;
    for (let i = win.length - 1; i >= 0; i--) {
      const o = Number(win[i]?.open), cl = Number(win[i]?.close);
      if (!Number.isFinite(o) || !Number.isFinite(cl)) continue;
      if (lastBearOpen === null && cl < o) lastBearOpen = o;
      if (lastBullOpen === null && cl > o) lastBullOpen = o;
      if (lastBearOpen !== null && lastBullOpen !== null) break;
    }
    if (lastBearOpen !== null && closeVal > lastBearOpen) bullScore += 1;
    if (lastBullOpen !== null && closeVal < lastBullOpen) bearScore += 1;
  }
  if (bullScore > bearScore) return "BULLISH";
  if (bearScore > bullScore) return "BEARISH";
  return "NEUTRAL";
}
function detectAnyTimeframeBreakout(candles, { lookback = 1, includeWicks = false } = {}) {
  const list = typeof closedOnlyCandles === "function" ? closedOnlyCandles(candles) : (Array.isArray(candles) ? candles : []);
  if (!Array.isArray(list) || list.length < 2) return "NEUTRAL";
  const last = list[list.length - 1];
  const closePrice = Number(last?.close);
  if (!Number.isFinite(closePrice)) return "NEUTRAL";
  const n = Math.max(1, Number(lookback) || 1);
  const prior = list.slice(-(n + 1), -1);
  if (!prior.length) return "NEUTRAL";
  const topFn = includeWicks ? (c) => Math.max(Number(c?.high ?? c?.close ?? -Infinity), Number(c?.open ?? c?.close ?? -Infinity)) : candleBodyTop;
  const botFn = includeWicks ? (c) => Math.min(Number(c?.low ?? c?.close ?? Infinity), Number(c?.open ?? c?.close ?? Infinity)) : candleBodyBottom;
  const prevHigh = Math.max(...prior.map(topFn).filter(Number.isFinite));
  const prevLow = Math.min(...prior.map(botFn).filter(Number.isFinite));
  if (Number.isFinite(prevHigh) && closePrice > prevHigh) return "BULLISH";
  if (Number.isFinite(prevLow) && closePrice < prevLow) return "BEARISH";
  return "NEUTRAL";
}
function resolveLatestD1Break(data, { swingLookback = 5, cisdLookback = 6 } = {}) {
  if (!data || typeof data !== "object") return null;
  const candidates = [
    data.d1Candles,
    data.d1,
    data.dailyCandles,
    data.candles && data.candles.d1,
    data.ohlc && data.ohlc.d1
  ];
  const d1Candles = candidates.find((c) => Array.isArray(c) && c.length >= 3);
  if (!d1Candles) return null;
  let dir = typeof detectBodyBreakBias === "function" ? detectBodyBreakBias(d1Candles, 8) : "NEUTRAL";
  if (dir !== "BULLISH" && dir !== "BEARISH" && typeof detectCisdOrSwingBreakout === "function") {
    dir = detectCisdOrSwingBreakout(d1Candles, { swingLookback, cisdLookback });
  }
  if (dir === "BULLISH" || dir === "BEARISH") {
    return { dir, source: "d1_cisd_swing_break" };
  }
  return null;
}
 function resolveLatestH4Break(data, lookback = 8) {   if (!data || typeof data !== "object") return null;   const candidates = [     data.h4Candles,     data.h4,     data.candles && data.candles.h4,     data.ohlc && data.ohlc.h4   ];   const h4Candles = candidates.find((c) => Array.isArray(c) && c.length >= 2);   if (!h4Candles) return null;   let dir = "NEUTRAL";   if (typeof detectBodyBreakBias === "function") {     dir = detectBodyBreakBias(h4Candles, lookback);   }   if ((dir !== "BULLISH" && dir !== "BEARISH") && typeof getMostRecentBreakBias === "function") {     const closed = typeof closedOnlyCandles === "function" ? closedOnlyCandles(h4Candles) : h4Candles.slice(0, -1);     dir = getMostRecentBreakBias(closed, null);   }   if (dir === "BULLISH" || dir === "BEARISH") {     return { dir, source: "h4_closed_body_break" };   }   return null; } 
 const dailyHtfScanCache = new Map(); function getCurrentWatDayKey() {   if (typeof getWatDateString === "function") return getWatDateString(0);   const parts = new Intl.DateTimeFormat("en-CA", {     timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit"   }).formatToParts(new Date());   const y = parts.find(x => x.type === "year")?.value || "";   const m = parts.find(x => x.type === "month")?.value || "";   const d = parts.find(x => x.type === "day")?.value || "";   return `${y}-${m}-${d}`; }  
async function runFullMarketScan(symbols, analyzeSymbolFn, { concurrency = SCAN_CONCURRENCY, staggerMs = SCAN_STAGGER_MS } = {}) {
  const results = [];
  let index = 0;

  async function worker() {
    while (index < symbols.length) {
      const currentIdx = index++;
      const sym = symbols[currentIdx];
      if (currentIdx > 0 && staggerMs > 0) {
        await new Promise((r) => setTimeout(r, staggerMs));
      }
      const data = await analyzeSymbolWithRetry(sym, analyzeSymbolFn);
      if (data && data.symbol) {         const dayKey = getCurrentWatDayKey();         const cacheKey = `${dayKey}:${String(data.symbol).toUpperCase()}`;         const cachedHtf = dailyHtfScanCache.get(cacheKey);         if (cachedHtf && cachedHtf.dayKey === dayKey) {           if (cachedHtf.wBias) data.wBias = cachedHtf.wBias;           if (cachedHtf.dBias) data.dBias = cachedHtf.dBias;           if (cachedHtf.wCandles && !data.wCandles) data.wCandles = cachedHtf.wCandles;           if (cachedHtf.dCandles && !data.dCandles) data.dCandles = cachedHtf.dCandles;           data.htfCacheHit = true;         } else {           dailyHtfScanCache.set(cacheKey, {             dayKey,             wBias: data.wBias,             dBias: data.dBias,             wCandles: data.wCandles,             dCandles: data.dCandles           });           data.htfCacheHit = false;         }         const d1Break = typeof resolveLatestD1Break === "function" ? resolveLatestD1Break(data) : null;
         if (d1Break) { data.dBias = d1Break.dir; data.d1BreakDir = d1Break.dir; }
         const h4Break = resolveLatestH4Break(data, 8);         if (h4Break) {           data.h4Bias = h4Break.dir;           data.h4BreakDir = h4Break.dir;           data.h4BreakDetected = true;         } else {           data.h4BreakDetected = false;         }         results.push(data);
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, symbols.length) }, () => worker());
  await Promise.all(workers);

  const orderMap = new Map(symbols.map((s, i) => [s, i]));
  results.sort((a, b) => (orderMap.get(a.symbol) ?? 9999) - (orderMap.get(b.symbol) ?? 9999));

  return results;
}

function arrowForBias(bias) {
  if (bias === "BULLISH") return "↑";
  if (bias === "BEARISH") return "↓";
  return "•";
}

function labelForState(bucket, bias) {
  const dir = bias === "BULLISH" ? "buys" : bias === "BEARISH" ? "sells" : "neutral";
  if (bucket === "ALIGNED" && dir !== "NEUTRAL") return `aligned ${dir}`;
  if (bucket === "PULLBACK") return `pullback in ${dir}`;
  if (bucket === "CONSOLIDATION") return `consolidation in ${dir}`;
  return "not aligned";
}

 function detectRecentH4Breakout(h4Candles, htfBias, lookback = 6) {   if (!Array.isArray(h4Candles) || h4Candles.length < lookback + 2) return null;   const closed = h4Candles.slice(0, -1);   const latest = closed[closed.length - 1];   const windowCandles = closed.slice(-(lookback + 1), -1);   const closePrice = Number(latest?.close);   if (!Number.isFinite(closePrice)) return null;    if (htfBias === "BEARISH") {     const swingLow = Math.min(...windowCandles.map(c => Number(c.low)).filter(Number.isFinite));     if (Number.isFinite(swingLow) && closePrice < swingLow) {       return { direction: "BEARISH", level: swingLow, closePrice, time: latest.datetime || latest.date || "" };     }   } else if (htfBias === "BULLISH") {     const swingHigh = Math.max(...windowCandles.map(c => Number(c.high)).filter(Number.isFinite));     if (Number.isFinite(swingHigh) && closePrice > swingHigh) {       return { direction: "BULLISH", level: swingHigh, closePrice, time: latest.datetime || latest.date || "" };     }   }   return null; } 
function isWeekendWat(d = new Date()) {
  const w = new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Lagos", weekday: "short" }).format(d);
  return w === "Sat" || w === "Sun";
}
function isCryptoSymbol(sym) {
  const u = String(sym || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^(BTC|ETH|SOL|XRP|ADA|DOT|LINK|AVAX|DOGE|BNB|LTC|XLM|TRX|SUI|NEAR|ATOM)/.test(u) || u.endsWith("USDT") || u.endsWith("USDC");
}
function formatH4CloseHeaderWat(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos", weekday: "short", year: "numeric", month: "short", day: "2-digit",
    hour: "numeric", minute: "2-digit", hour12: true
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  return `H4 close ${get("hour")}:${get("minute").padStart(2, "0")} ${get("dayPeriod").toUpperCase()} WAT (${get("weekday")} ${get("day")} ${get("month")})`;
}
 function candleBodyTop(c) {   return Math.max(Number(c?.open ?? c?.close ?? 0), Number(c?.close ?? c?.open ?? 0)); } function candleBodyBottom(c) {   return Math.min(Number(c?.open ?? c?.close ?? 0), Number(c?.close ?? c?.open ?? 0)); } function detectBodyBreakBias(candles, lookback = 8) { const __c = closedOnlyCandles(candles); if (!Array.isArray(__c) || __c.length < 2) return "NEUTRAL"; const last = __c[__c.length - 1]; const candlesRef = __c; const lastClose = Number(last?.close); if (!Number.isFinite(lastClose)) return "NEUTRAL"; const prior = candlesRef.slice(-(lookback + 1), -1); if (!prior.length) return "NEUTRAL"; const prevBodyHigh = Math.max(...prior.map(candleBodyTop)); const prevBodyLow = Math.min(...prior.map(candleBodyBottom)); if (lastClose > prevBodyHigh) return "BULLISH"; if (lastClose < prevBodyLow) return "BEARISH"; return "NEUTRAL"; }
function buildConsolidatedScanReport(scanItems, previousStateMap = {}, headerLabel = "", nextStateOut = null) {
  const __seenSym = new Set();
  const __dedupedScanItems = (Array.isArray(scanItems) ? scanItems : []).filter((it) => { const k = String(it?.symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); if (!k || __seenSym.has(k)) return false; __seenSym.add(k); return true; });
  scanItems = __dedupedScanItems;
  const alignedSells = [];
  const alignedBuys = [];
  const justAligned = [];
  const pullbacks = [];
  const consolidations = [];
  const notAligned = [];
  const noHtfBias = [];
  const changes = [];

  for (const item of scanItems) {
    const {
      symbol,
      wBias = "NEUTRAL",
      dBias = "NEUTRAL",
      h4Bias = "NEUTRAL",
      isConsolidation = false,
      boxRange = "",
      justRealigned = false,
      closePrice = null,
      closeTimeLabel = ""
    } = item;

    const wArrow = arrowForBias(wBias);
    const dArrow = arrowForBias(dBias);
    const h4Arrow = arrowForBias(h4Bias);

    const isBearAligned = wBias === "BEARISH" && dBias === "BEARISH" && h4Bias === "BEARISH";
    const isBullAligned = wBias === "BULLISH" && dBias === "BULLISH" && h4Bias === "BULLISH";
    const wdDisagree =
      (wBias === "BULLISH" && dBias === "BEARISH") ||
      (wBias === "BEARISH" && dBias === "BULLISH");

    let bucket = "NOT_ALIGNED";
    let bias = "NEUTRAL";

    if (isConsolidation) {
      bucket = "CONSOLIDATION";
      bias = dBias !== "NEUTRAL" ? dBias : wBias;
      const boxText = boxRange ? ` box ${boxRange}` : "";
      const intTag=(item&&(item.h4InternalTag||(item.h4BreakKind==="INTERNAL_BO"&&item.h4BreakBias?`${item.h4BreakBias} INT BO — wait for external BO to confirm bias`:"")))||""; consolidations.push(`${symbol} (W${wArrow} D${dArrow})${boxText}${intTag?` [${intTag}]`:""}`);
    } else if (isBearAligned) {
      bucket = "ALIGNED";
      bias = "BEARISH";
      const prevBucket = previousStateMap && previousStateMap[symbol] && previousStateMap[symbol].bucket;       const promotedFromPullback = (prevBucket === "PULLBACK" || item?.pullbackEnded || item?.bucket === "PULLBACK_ENDED") && !item?.__h4Conflict;       if (promotedFromPullback || justRealigned) {         bucket = "PULLBACK_ENDED";         const pricePart = closePrice != null ? ` · closed ${closePrice}` : "";         const timePart = closeTimeLabel ? ` at ${closeTimeLabel}` : "";         justAligned.push(`${symbol} · sell${pricePart}${timePart}`);       } else {         alignedSells.push(symbol);       }     } else if (isBullAligned) {       bucket = "ALIGNED";       bias = "BULLISH";       const prevBucket = previousStateMap && previousStateMap[symbol] && previousStateMap[symbol].bucket;       const promotedFromPullback = (prevBucket === "PULLBACK" || item?.pullbackEnded || item?.bucket === "PULLBACK_ENDED") && !item?.__h4Conflict;       if (promotedFromPullback || justRealigned) {         bucket = "PULLBACK_ENDED";         const pricePart = closePrice != null ? ` · closed ${closePrice}` : "";         const timePart = closeTimeLabel ? ` at ${closeTimeLabel}` : "";         justAligned.push(`${symbol} · buy${pricePart}${timePart}`);       } else {         alignedBuys.push(symbol);       }
    } else if (wdDisagree) {
      bucket = "NOT_ALIGNED";
      notAligned.push(`${symbol} W${wArrow} D${dArrow}`);
    } else {
      bucket = "PULLBACK";
      const __wdAligned = wBias !== "NEUTRAL" && wBias === dBias;
      if (__wdAligned && (h4Bias === "NEUTRAL" || h4Bias !== dBias)) { bucket = "PULLBACK"; bias = dBias; pullbacks.push(`${symbol} W${wArrow} D${dArrow} H4${h4Arrow}`); } else { bucket = "NOT_ALIGNED"; bias = "NEUTRAL"; notAligned.push(`${symbol} W${wArrow} D${dArrow} H4${h4Arrow}`); }
    }

    const prev = previousStateMap && previousStateMap[symbol]; const curSig = `${bucket}|${bias}|${wBias}|${dBias}|${h4Bias}`; const prevSig = prev ? `${prev.bucket}|${prev.bias}|${prev.wBias||""}|${prev.dBias||""}|${prev.h4Bias||""}` : null;
    if (prev && prev.bucket !== bucket) {       const prevLbl = String(labelForState(prev.bucket, prev.bias) || prev.bucket || "").toLowerCase();       const curLbl = bucket === "PULLBACK_ENDED" ? "pullback just ended" : String(labelForState(bucket, bias) || bucket || "").toLowerCase();       changes.push(`${symbol} ${prevLbl} → ${curLbl}`);     }

    const entry = { bucket, bias, wBias, dBias, h4Bias }; if(nextStateOut){nextStateOut[symbol]=entry;}else if(previousStateMap){previousStateMap[symbol]=entry;}try{const __sf="/home/container/.last_scan_state.json";if(nextStateOut&&Object.keys(nextStateOut).length)require("fs").writeFileSync(__sf,JSON.stringify(nextStateOut),"utf8");}catch(_){}
  }

  const parts = [];
  if (headerLabel) parts.push(headerLabel);

  parts.push(["Aligned sells (W↓ D↓ H4↓)", ...(alignedSells.length ? alignedSells : ["None"])].join("\n"));
  parts.push(["Aligned buys (W↑ D↑ H4↑)", ...(alignedBuys.length ? alignedBuys : ["None"])].join("\n"));

  parts.push(["Pullback just ended, price now back in HTF trend (aligned again)", ...(justAligned.length ? justAligned : ["None"])].join("\n"));

  parts.push(["Pullback, wait (no buy, no sell)", ...(pullbacks.length ? pullbacks : ["None"])].join("\n"));
  if (Array.isArray(noHtfBias) && noHtfBias.length) { for (const x of noHtfBias) if (!notAligned.includes(x)) notAligned.push(x); }
  parts.push(`Not aligned (W and D disagree): ${notAligned.length ? notAligned.join(", ") : "None"}`);
  let baseMap=previousStateMap;if(!baseMap||!Object.keys(baseMap).length){try{const raw=fs.readFileSync("/home/container/.last_scan_state.json","utf8");const parsed=JSON.parse(raw);if(parsed&&typeof parsed==="object")baseMap=parsed;}catch(_){}}const __chgLines=changes.map((c)=>{try{return typeof formatChangedSinceLastListLine==="function"?formatChangedSinceLastListLine(c):c;}catch(_){return c;}}).filter(Boolean);parts.push(`Changed since last list: ${__chgLines.length?__chgLines.join("; "):(baseMap&&Object.keys(baseMap).length?"No bucket transitions":"No prior baseline")}`);

  return parts.join("\n\n");
}

function splitTelegramReport(text, maxChars = TELEGRAM_SAFE_MAX_CHARS) {
  if (!text || text.length <= maxChars) return [text || ""];

  const blocks = text.split("\n\n");
  const chunks = [];
  let current = "";

  for (const block of blocks) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    if (block.length <= maxChars) {
      current = block;
    } else {
      for (const line of block.split("\n")) {
        const lineCandidate = current ? `${current}\n${line}` : line;
        if (lineCandidate.length <= maxChars) {
          current = lineCandidate;
        } else {
          if (current) chunks.push(current);
          current = line;
        }
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function sendCompiledMarketReport(sendTextFn, symbols, analyzeSymbolFn, previousStateMap, headerLabel) {
  const scanItems = await runFullMarketScan(symbols, analyzeSymbolFn);
  const reportText = buildConsolidatedScanReport(scanItems, previousStateMap, headerLabel);
  const parts = splitTelegramReport(reportText);

  for (let i = 0; i < parts.length; i++) {
    await sendTextFn(parts[i]);
    if (i < parts.length - 1) {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}
  
function normalizeSymbol(input) {
  let symbol = String(input || "EUR/USD")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");

  if (symbol === "BTCUSDT") {
    return "BTC/USD";
  }

  if (/^[A-Z]{3,5}USDT$/.test(symbol)) {
    const base = symbol.slice(0, -4);
    return `${base}/USD`;
  }

  if (/^[A-Z]{3,5}USD$/.test(symbol)) { return symbol.slice(0,-3) + "/USD"; }

  if (/^[A-Z]{6}$/.test(symbol)) {
    symbol = `${symbol.slice(0, 3)}/${symbol.slice(3)}`;
  }

  return symbol;
}

function parseChatId(chatId) {
  const numeric = Number(chatId);
  if (!Number.isSafeInteger(numeric) || numeric === 0) {
    throw new Error("Invalid Telegram chat ID.");
  }
  return numeric;
}
function getWatNow(referenceDate = new Date()) {
  const base = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  if (Number.isNaN(base.getTime())) return new Date(NaN);
  return new Date(base.getTime() + WAT_OFFSET_MS);
}

const WAT_PARTS_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Lagos",
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});

function getWatParts(referenceDate = new Date()) {
  const dateObj = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  if (Number.isNaN(dateObj.getTime())) return null;

  const map = {};
  for (const part of WAT_PARTS_FORMATTER.formatToParts(dateObj)) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }

  const hours24 = Number(map.hour);
  const minutes = Number(map.minute);
  if (!map.year || !map.month || !map.day || Number.isNaN(hours24) || Number.isNaN(minutes)) {
    return null;
  }

  return {
    weekday: map.weekday,
    year: map.year,
    month: map.month,
    day: map.day,
    hours24,
    minutes: String(minutes).padStart(2, "0")
  };
}

function formatWatTimestamp(watInput = null) {
  const wat = watInput || (typeof getWatParts === "function" ? getWatParts() : null);
  if (!wat) return "WAT";

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dayLabel =
    typeof wat.weekday === "string"
      ? wat.weekday
      : Number.isInteger(wat.dayOfWeek)
        ? dayNames[wat.dayOfWeek] || ""
        : "";

  const datePart =
    wat.dateKey ||
    (wat.year && wat.month && wat.day ? `${wat.year}-${wat.month}-${wat.day}` : "");

  const rawHour = Number.isFinite(Number(wat.hour))
    ? Number(wat.hour)
    : Number.isFinite(Number(wat.hours24))
      ? Number(wat.hours24)
      : 0;

  const rawMinute = Number.isFinite(Number(wat.minute))
    ? Number(wat.minute)
    : Number.isFinite(Number(wat.minutes))
      ? Number(wat.minutes)
      : 0;

  const period = rawHour >= 12 ? "PM" : "AM";
  const hour12 = rawHour % 12 === 0 ? 12 : rawHour % 12;
  const minutePadded = String(rawMinute).padStart(2, "0");

  return [dayLabel, datePart, `${hour12}:${minutePadded} ${period} WAT`]
    .filter(Boolean)
    .join(" ");
}

function getWatWeekRange(){const now=new Date(new Date().toLocaleString("en-US",{timeZone:"Africa/Lagos"}));const day=now.getDay();const diffToMon=(day+6)%7;const start=new Date(now);start.setHours(0,0,0,0);start.setDate(now.getDate()-diffToMon);const end=new Date(start);end.setDate(start.getDate()+6);const fmt=d=>d.toISOString().slice(0,10);return{start:fmt(start),end:fmt(end)};}
const HOLIDAY_RESUME_WAT_MS = Date.parse("2027-01-02T00:00:00+01:00"); function isHolidayPausedWat(nowMs = Date.now()) { return nowMs < HOLIDAY_RESUME_WAT_MS; }
let __newsTickInFlight = false;
const lastNewsDigestSlot={morning:"",evening:""}; function getWatDateString(offsetDays=0){const base=new Date(Date.now()+offsetDays*86400000);const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Lagos",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(base);const y=parts.find(x=>x.type==="year").value,m=parts.find(x=>x.type==="month").value,d=parts.find(x=>x.type==="day").value;return y+"-"+m+"-"+d;} function getWatHourMinute(){const parts=new Intl.DateTimeFormat("en-GB",{timeZone:"Africa/Lagos",hour:"2-digit",minute:"2-digit",hour12:false}).formatToParts(new Date());return{hour:Number(parts.find(x=>x.type==="hour").value),minute:Number(parts.find(x=>x.type==="minute").value)};} async function sendMessageWithRetry(chatId,text,opts={},retries=3){let lastErr;for(let i=0;i<retries;i++){try{return await sendMessage(chatId,text,opts)}catch(e){lastErr=e;const msg=String(e?.message||e?.code||"");if(!/timeout|ETIMEDOUT|ECONNABORTED|EAI_AGAIN|429|2000/i.test(msg)||i===retries-1)throw e;await new Promise(r=>setTimeout(r,1000*(i+1)))}}throw lastErr}
async function broadcastToActiveRecipients(text,opts={},paceMs=60){if(typeof getActiveTargetChatIds!=="function"||typeof sendMessage!=="function")return;const rawIds=await getActiveTargetChatIds();const ids=[...new Set((Array.isArray(rawIds)?rawIds:[]).map(String).filter(Boolean))];const sendFn=typeof sendMessageWithRetry==="function"?sendMessageWithRetry:sendMessage;let ok=0,blocked=0;for(const id of ids){try{await sendFn(id,text,opts);ok++;}catch(e){const code=e?.response?.status||e?.status||e?.code;if(code===403||/403|blocked|kicked|deactivated/i.test(String(e?.message||""))){blocked++;console.warn("[NEWS BROADCAST] Skipping inactive/403 chat",id);}else{const ra=Number(e?.response?.data?.parameters?.retry_after||0);if(ra>0)await new Promise(r=>setTimeout(r,(ra+1)*1000));console.error("[NEWS BROADCAST] Failed chat",id,code||"",e?.message||e);}}if(paceMs>0)await new Promise(r=>setTimeout(r,paceMs));}console.log("[NEWS BROADCAST] Done:",{sent:ok,skipped403:blocked,total:ids.length});}
async function sendMessage(chatId, text, replyMarkup = null){   const rawText = String(text ?? "");   const hasHtml = /<\/?(b|i|u|s|code|pre|a|blockquote)(\s|>)/i.test(rawText);   let attempt = 0;   let useHtml = hasHtml;   while (true) {     try {       const payload = { chat_id: chatId, text: rawText };       if (useHtml) payload.parse_mode = "HTML";       if (replyMarkup) payload.reply_markup = replyMarkup;       const res = await axios.post(`${TELEGRAM_API}/sendMessage`, payload);       return res.data;     } catch (err) {       const status = err?.response?.status;       const desc = String(err?.response?.data?.description || "");       if (useHtml && status === 400 && /parse entities/i.test(desc)) {         useHtml = false;         continue;       }       attempt += 1;       if (attempt >= 3) throw err;       await new Promise(r => setTimeout(r, 400 * attempt));     }   } }

async function databaseRequest(path, method = "GET", body = null) {
  const dbKey = SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY; if (!SUPABASE_URL || !dbKey) {
    throw new Error("Supabase configuration is missing.");
  }

  const response = await axios({
    method,
    url: `${SUPABASE_URL.replace(/\/+$/, "")}/rest/v1/${path}`,
    headers: {
      ...supabaseHeaders,
      apikey: dbKey,
      Authorization: `Bearer ${dbKey}`,
      Prefer: "resolution=merge-duplicates,return=representation"
    },
    data: body,
    timeout: 30000
  });

  return response.data;
}

const SECONDARY_FEED_SYMBOLS = new Set((process.env.SECONDARY_FEED_SYMBOLS || "XAUUSD,XAGUSD").split(",").map(s=>normalizeSymbol(s)).filter(Boolean)); function mapIntervalToOanda(interval){const k=String(interval||"").toLowerCase();if(k==="4h"||k==="h4")return"H4";if(k==="1day"||k==="1d"||k==="d1")return"D";if(k==="1week"||k==="1w"||k==="w1")return"W";return"H4";} async function fetchFcsCandles(sym,iv,n){const k=process.env.FCS_API_KEY;if(!k)return null;const p=sym.length===6?sym.slice(0,3)+"/"+sym.slice(3):sym;const r=await axios.get("https://api-v4.fcsapi.com/forex/history",{params:{symbol:p,period:iv,length:Math.min(300,Number(n)||150),access_key:k},timeout:15000});const rows=Array.isArray(r.data?.response)?r.data.response:Object.values(r.data?.response||{});const m=rows.filter(x=>x&&x.o!=null).map(x=>({datetime:String(x.tm||x.t||""),open:String(x.o),high:String(x.h),low:String(x.l),close:String(x.c)}));return m.length>=10?m:null;}
async function fetchSecondaryBrokerCandles(symbol, interval, outputsize = 150){   const norm = normalizeSymbol(symbol);   if(process.env.FCS_API_KEY&&String(interval).toLowerCase()==="4h"){const f=await fetchFcsCandles(norm,interval,outputsize);if(f)return f;}
  if (process.env.SECONDARY_CANDLE_URL) {     const u = new URL(process.env.SECONDARY_CANDLE_URL);     u.searchParams.set("symbol", norm);     u.searchParams.set("interval", String(interval));     u.searchParams.set("limit", String(outputsize));     const r = await axios.get(u.toString(), { timeout: 15000 });     const rows = Array.isArray(r.data?.candles) ? r.data.candles : (Array.isArray(r.data) ? r.data : []);     if (rows.length >= 10) return rows;   }   const token = process.env.OANDA_API_TOKEN;   if (!token) return null;   const host = String(process.env.OANDA_ENV || "practice").toLowerCase() === "live" ? "https://api-fxtrade.oanda.com" : "https://api-fxpractice.oanda.com";   const inst = norm.length === 6 ? `${norm.slice(0,3)}_${norm.slice(3)}` : norm.replace("/","_");   const gran = mapIntervalToOanda(interval);   const resp = await axios.get(`${host}/v3/instruments/${encodeURIComponent(inst)}/candles`, {     params: { count: Math.min(500, Math.max(20, Number(outputsize) || 150)), granularity: gran, price: "M" },     headers: { Authorization: `Bearer ${token}` },     timeout: 15000   });   const list = Array.isArray(resp.data?.candles) ? resp.data.candles : [];   const mapped = list.filter(x => x && x.mid).map(x => ({     datetime: String(x.time || "").replace("T"," ").replace(/\.\d+Z$/,""),     open: String(x.mid.o), high: String(x.mid.h), low: String(x.mid.l), close: String(x.mid.c)   }));   return mapped.length >= 10 ? mapped : null; } const __candleCache = new Map();
async function getMarketCandles(symbol, interval, outputsize = 150, retries = 2) {
  if (!TWELVE_DATA_API_KEY) {
    throw new Error("TWELVE_DATA_API_KEY is missing.");
  }

  const normalizedSym = normalizeSymbol(symbol);
  const __h4Bucket=String(interval)==="4h"?Math.floor(Date.now()/14400000):"raw";const __ck=`${normalizedSym}|${interval}|${outputsize}|${__h4Bucket}`;const __ttl=String(interval).includes("week")||String(interval)==="1w"?120000:300000;const __hit=__candleCache.get(__ck);if(__hit&&(Date.now()-__hit.ts)<__ttl)return __hit.rows;
  if (SECONDARY_FEED_SYMBOLS.has(normalizedSym) && (process.env.FCS_API_KEY||process.env.OANDA_API_TOKEN||process.env.SECONDARY_CANDLE_URL)) {
    try {
      const secRows = await fetchSecondaryBrokerCandles(normalizedSym, interval, outputsize);
      if (Array.isArray(secRows) && secRows.length >= 10) {
        __candleCache.set(__ck, { rows: secRows, ts: Date.now() });
        return secRows;
      }
    } catch (e) {
      console.warn("[SECONDARY_FEED_WARN]", normalizedSym, interval, e?.message || e);
    }
  }


  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await paceTwelveDataCredit(() =>
        axios.get("https://api.twelvedata.com/time_series", { params: { timezone: "UTC",
            symbol: normalizedSym,
            interval,
            outputsize,
            apikey: TWELVE_DATA_API_KEY
          },
          timeout: 15000
        })
      );

      const data = response?.data;
      if (!data || data.status === "error" || !Array.isArray(data.values)) {
        const msg = data?.message || "Market data unavailable.";
        const code = data?.code;
        const isRateLimitBody =
          code === 429 ||
          String(msg).includes("429") ||
          String(msg).toLowerCase().includes("run out of api credits") ||
          String(msg).toLowerCase().includes("rate limit");

        if (isRateLimitBody) {
          triggerTwelveDataCooldown(65000);
          if (attempt < retries) {
            continue;
          }
        }
        throw new Error(msg);
      }

      __candleCache.set(__ck,{ts:Date.now(),rows:data.values});return data.values;
    } catch (error) {
      const status = error?.response?.status;
      const bodyCode = error?.response?.data?.code;
      const bodyMsg = String(error?.response?.data?.message || "");
      const errMsg = String(error?.message || "");

      const isRateLimit =
        status === 429 ||
        bodyCode === 429 ||
        errMsg.includes("429") ||
        bodyMsg.includes("429") ||
        errMsg.toLowerCase().includes("rate limit") ||
        bodyMsg.toLowerCase().includes("rate limit") ||
        bodyMsg.toLowerCase().includes("run out of api credits");

      if (isRateLimit) {
        triggerTwelveDataCooldown(65000);
        if (attempt < retries) {
          continue;
        }
      }

      if(__hit&&Array.isArray(__hit.rows)&&__hit.rows.length)return __hit.rows;throw error;
    }
  }
}

function isValidOhlcCandle(candle) {
  if (!candle || !candle.datetime) return false;
  const values = [
    Number(candle.open),
    Number(candle.high),
    Number(candle.low),
    Number(candle.close)
  ];
  return values.every(Number.isFinite);
}

function bodyTop(candle) {
  return Math.max(Number(candle.open), Number(candle.close));
}

function bodyBottom(candle) {
  return Math.min(Number(candle.open), Number(candle.close));
}

function candleColor(candle) {
  const open = Number(candle.open);
  const close = Number(candle.close);

  if (close > open) return "BULLISH";
  if (close < open) return "BEARISH";
  return "DOJI";
}
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
  
function formatPrice(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "Not formed";
  }
  return Number(value).toString();
}

function toTimestampMs(datetimeStr, endOfDay = false) {
  const raw = String(datetimeStr).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return Date.parse(endOfDay ? `${raw}T23:59:59Z` : `${raw}T00:00:00Z`);
  }
  return Date.parse(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
}

// =====================================
// MARKET DATA VALIDATION
// =====================================

function filterCompletedDailyCandles(rawCandles) {
  const watNow = getWatNow();
  const todayWAT = watNow.toISOString().slice(0, 10);

  const candles = [];
  const excludedWeekend = [];
  const excludedUnfinished = [];

  for (const candle of rawCandles) {
    if (!candle || !candle.datetime) continue;

    const date = String(candle.datetime).slice(0, 10);
    const day = new Date(`${date}T00:00:00Z`).getUTCDay();

    if (day === 0 || day === 6) {
      excludedWeekend.push(candle.datetime);
      continue;
    }

    if (date >= todayWAT) {
      excludedUnfinished.push(candle.datetime);
      continue;
    }

    if (!isValidOhlcCandle(candle)) continue;

    candles.push(candle);
  }

  candles.sort((a, b) => a.datetime.localeCompare(b.datetime));

  return {
    candles,
    excludedWeekend,
    excludedUnfinished
  };
          }

  // =====================================
// COMPLETED WEEKLY CANDLE FILTER
// =====================================
function getMondayUtcDate(dateStr) {
  const dt = new Date(`${String(dateStr).slice(0, 10)}T00:00:00Z`);
  const day = dt.getUTCDay();
  const diffToMonday = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + diffToMonday);
  return dt.toISOString().slice(0, 10);
}

function filterCompletedWeeklyCandles(rawCandles) {
  const watNow = getWatNow();
  const todayWatStr = watNow.toISOString().slice(0, 10);
  const watDay = watNow.getUTCDay(); // 0 = Sun, 1 = Mon ... 5 = Fri, 6 = Sat

  // Current trading week started on Monday of this week
  const currentWeekMonday = getMondayUtcDate(todayWatStr);

  // If today is Mon (1) through Fri (5), the current Mon-Fri week is still developing.
  // Once Sat (6) or Sun (0) arrives, the Mon-Fri week has closed.
  const isCurrentWeekClosed = watDay === 0 || watDay === 6;

  const validCandles = (Array.isArray(rawCandles) ? rawCandles : [])
    .filter(isValidOhlcCandle)
    .sort((a, b) => String(a.datetime).localeCompare(String(b.datetime)));

  const candles = validCandles.filter(candle => {
    const candleDate = String(candle.datetime).slice(0, 10);
    const candleWeekMonday = getMondayUtcDate(candleDate);

    if (candleWeekMonday < currentWeekMonday) return true;
    if (candleWeekMonday === currentWeekMonday && isCurrentWeekClosed) return true;
    return false;
  });

  const developing = validCandles.filter(candle => !candles.includes(candle));

  return {
    candles,
    developing,
    excludedUnfinished: developing.map(candle => candle.datetime)
  };
}

function buildWeeklyCandlesFromDaily(d1Candles = []) {
  if (!Array.isArray(d1Candles) || d1Candles.length === 0) return [];

  const groups = new Map();
  for (const candle of d1Candles) {
        if (
      !candle ||
      !candle.datetime ||
      ![candle.open, candle.high, candle.low, candle.close].every((v) =>
        Number.isFinite(Number(v))
      )
    ) {
      continue;
        }
        const dateStr = String(candle.datetime).slice(0, 10);
    const dayOfWeek = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) continue;

    const weekStart = getMondayUtcDate(dateStr);

    if (!groups.has(weekStart)) {
      groups.set(weekStart, []);
    }
    groups.get(weekStart).push(candle);
  }

  const weekly = [];
  for (const [weekStart, days] of groups.entries()) {
    const sortedDays = [...days].sort((a, b) =>
      String(a.datetime).localeCompare(String(b.datetime))
    );
    const first = sortedDays[0];
    const last = sortedDays[sortedDays.length - 1];

    let high = -Infinity;
    let low = Infinity;
    for (const d of sortedDays) {
      high = Math.max(high, Number(d.high));
      low = Math.min(low, Number(d.low));
    }

    weekly.push({
      datetime: weekStart,
      open: String(first.open),
      high: String(high),
      low: String(low),
      close: String(last.close),
      source: "d1-fallback"
    });
  }

  return weekly.sort((a, b) => a.datetime.localeCompare(b.datetime));
}

function mergeWeeklyCandlesWithDailyFallback(w1Candles = [], d1Candles = []) {
  const base = Array.isArray(w1Candles) ? [...w1Candles] : [];
  const fallbackWeekly = buildWeeklyCandlesFromDaily(d1Candles);
  if (fallbackWeekly.length === 0) return base;

  const watNow = getWatNow();
  const todayWatStr = watNow.toISOString().slice(0, 10);
  const watDay = watNow.getUTCDay();
  const currentWeekMonday = getMondayUtcDate(todayWatStr);
  const isCurrentWeekClosed = watDay === 0 || watDay === 6;

  const lastW1Date = base.length > 0
    ? String(base[base.length - 1].datetime).slice(0, 10)
    : "";

  for (const weekCandle of fallbackWeekly) {
    const weekMonday = getMondayUtcDate(weekCandle.datetime);
    const isClosedWeek =
      weekMonday < currentWeekMonday ||
      (weekMonday === currentWeekMonday && isCurrentWeekClosed);

    if (isClosedWeek && weekCandle.datetime > lastW1Date) {
      base.push(weekCandle);
    }
  }

  return base.sort((a, b) =>
    String(a.datetime).localeCompare(String(b.datetime))
  );
}

function filterCompletedH4Candles(rawCandles, options = {}) {
  const allowWeekend = Boolean(options && options.allowWeekend);
  // Compare against true UTC now so H4 candle cutoffs aren't shifted by +1h
  const nowUtcIsoPrefix = new Date().toISOString().replace("T", " ").slice(0, 16);

  return (Array.isArray(rawCandles) ? rawCandles : [])
    .filter(candle => {
      if (!isValidOhlcCandle(candle)) return false;

      const dtStr = String(candle.datetime).trim();
      const datePart = dtStr.slice(0, 10);
      const day = new Date(`${datePart}T00:00:00Z`).getUTCDay();
      if (!allowWeekend && (day === 0 || day === 6)) return false;

      const comparable = dtStr.replace("T", " ").slice(0, 16);
      // Twelve Data timestamps are in UTC; only keep candles that have finished
      return comparable < nowUtcIsoPrefix;
    })
    .sort((a, b) => a.datetime.localeCompare(b.datetime));
}

function formatBreakDate12h(rawDate, offsetHours = 0) {   if (rawDate === null || rawDate === undefined || rawDate === "") return "N/A";   if (typeof rawDate === "string" && /\bWAT\b/i.test(rawDate)) return rawDate.trim();    let parsedDate;   if (typeof rawDate === "number" || /^\d{10,13}$/.test(String(rawDate).trim())) {     const n = Number(rawDate);     parsedDate = new Date(n < 1e12 ? n * 1000 : n);   } else {     const str = String(rawDate).trim();     if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;     const hasTz = /(Z|[+-]\d{2}:?\d{2})$/i.test(str);     const normalizedIso = str.includes("T")       ? (hasTz ? str : `${str}Z`)       : `${str.replace(" ", "T")}${hasTz ? "" : "Z"}`;     parsedDate = new Date(normalizedIso);     if (Number.isNaN(parsedDate.getTime())) return str;   }    if (Number.isNaN(parsedDate.getTime())) return String(rawDate);   if (Number(offsetHours)) {     parsedDate = new Date(parsedDate.getTime() + Number(offsetHours) * 3600 * 1000);   }    const formatted = new Intl.DateTimeFormat("en-US", {     timeZone: "Africa/Lagos",     year: "numeric",     month: "2-digit",     day: "2-digit",     hour: "2-digit",     minute: "2-digit",     hour12: true   }).format(parsedDate);    return `${formatted.replace(",", "")} WAT`; }

// =====================================
// W1 STORYLINE & WEEKLY KEY LEVELS
// =====================================

function detectWeeklyStoryline(candles) {
  if (!Array.isArray(candles) || candles.length < 2) {
    return {
      status: "INSUFFICIENT DATA",
      bias: "NONE",
      reason: "Not enough completed weekly candles."
    };
  }

  const previous = candles[candles.length - 2];
  const latest = candles[candles.length - 1];

  const previousHigh = Number(previous.high);
  const previousLow = Number(previous.low);
  const latestHigh = Number(latest.high);
  const latestLow = Number(latest.low);
  const latestClose = Number(latest.close);

  const latestOpen = Number(latest.open);
    const previousColor = candleColor(previous);
  const latestColor = candleColor(latest);

  if (previousColor === "BULLISH" && latestColor === "BEARISH") {
    return {
      status: "DEVELOPING",
      bias: "BEARISH",
      formation: "A-SHAPE",
      reason: "Weekly A-shape formation detected.",
      key_level: Math.max(bodyTop(previous), bodyTop(latest)),
      first_candle: previous.datetime,
      reaction_date: latest.datetime
    };
  }

  if (previousColor === "BEARISH" && latestColor === "BULLISH") {
    return {
      status: "DEVELOPING",
      bias: "BULLISH",
      formation: "V-SHAPE",
      reason: "Weekly V-shape formation detected.",
      key_level: Math.min(bodyBottom(previous), bodyBottom(latest)),
      first_candle: previous.datetime,
      reaction_date: latest.datetime
    };
  }

  const firstClose = Number(previous.close);
  const secondOpen = Number(latest.open);

  if (
    firstClose !== secondOpen &&
    previousColor === "BULLISH" &&
    latestColor === "BULLISH"
  ) {
    return {
      status: "DEVELOPING",
      bias: "BULLISH",
      formation: "BULLISH-OPEN-CLOSE",
      reason: "Two consecutive bullish weekly candles formed an Open/Close gap.",
      key_level: {
        low: Math.min(firstClose, secondOpen),
        high: Math.max(firstClose, secondOpen)
      },
      first_candle: previous.datetime,
      reaction_date: latest.datetime
    };
  }

  if (
    firstClose !== secondOpen &&
    previousColor === "BEARISH" &&
    latestColor === "BEARISH"
  ) {
    return {
      status: "DEVELOPING",
      bias: "BEARISH",
      formation: "BEARISH-OPEN-CLOSE",
      reason: "Two consecutive bearish weekly candles formed an Open/Close gap.",
      key_level: {
        low: Math.min(firstClose, secondOpen),
        high: Math.max(firstClose, secondOpen)
      },
      first_candle: previous.datetime,
      reaction_date: latest.datetime
    };
  }

  return {
    status: "NO STORYLINE",
    bias: "NONE",
    reason: "No qualifying weekly reaction detected on the latest completed candle pair."
  };
    }

function detectWeeklyKeyLevelTapStoryline(w1Candles) {
  if (!Array.isArray(w1Candles) || w1Candles.length < 3) return null;

  const levels = detectWeeklyKeyLevels(w1Candles);
  const latestIndex = w1Candles.length - 1;
  const latest = w1Candles[latestIndex];
  const latestHigh = Number(latest.high);
  const latestLow = Number(latest.low);
  const latestClose = Number(latest.close);

  if (![latestHigh, latestLow, latestClose].every(Number.isFinite)) return null;

  for (let i = levels.length - 1; i >= 0; i--) {
    const lvl = levels[i];
    if (lvl.formation_index >= latestIndex) continue;

    let priorInvalidated = false;
    for (let j = lvl.formation_index + 1; j < latestIndex; j++) {
      const cClose = Number(w1Candles[j].close);
      if (
        (lvl.bias === "BEARISH" && cClose > lvl.high) ||
        (lvl.bias === "BULLISH" && cClose < lvl.low)
      ) {
        priorInvalidated = true;
        break;
      }
    }
    if (priorInvalidated) continue;

    const tapped = latestHigh >= lvl.low && latestLow <= lvl.high;
    if (!tapped) continue;

    const closedAbove = latestClose > lvl.high;
    const closedBelow = latestClose < lvl.low;

    if (closedAbove || closedBelow) {
      const direction = closedAbove ? "BULLISH" : "BEARISH";
      const closeRel = closedAbove ? "closed above" : "closed below";
      const levelDesc =
        lvl.type === "OPEN-CLOSE"
          ? "Open-Close"
          : lvl.type === "A-SHAPE"
            ? "A-shape"
            : "V-shape";

      return {
        status: "DEVELOPING",
        bias: direction,
        formation: `W1-${lvl.type}-TAP-${direction}`,
        reason: `W1 tapped ${levelDesc} key level (${formatPrice(lvl.low)}–${formatPrice(lvl.high)}) and ${closeRel} it`,
        key_level: { low: lvl.low, high: lvl.high },
        first_candle: lvl.second_candle,
        reaction_date: latest.datetime
      };
    }
  }

  return null;
}

    function detectWeeklyKeyLevels(w1Candles) {
  const levels = [];

  for (let i = 1; i < w1Candles.length; i++) {
    const first = w1Candles[i - 1];
    const second = w1Candles[i];

    const firstColor = candleColor(first);
    const secondColor = candleColor(second);

    if (firstColor === "BULLISH" && secondColor === "BEARISH") {
      levels.push({
        type: "A-SHAPE",
        bias: "BEARISH",
        first_candle: first.datetime,
        second_candle: second.datetime,
        formation_index: i,
        low: Math.min(bodyTop(first), bodyTop(second)),
        high: Math.max(bodyTop(first), bodyTop(second))
      });
    }

    if (firstColor === "BEARISH" && secondColor === "BULLISH") {
      levels.push({
        type: "V-SHAPE",
        bias: "BULLISH",
        first_candle: first.datetime,
        second_candle: second.datetime,
        formation_index: i,
        low: Math.min(bodyBottom(first), bodyBottom(second)),
        high: Math.max(bodyBottom(first), bodyBottom(second))
      });
    }

    if (firstColor === secondColor && firstColor !== "DOJI") {
      const firstClose = Number(first.close);
      const secondOpen = Number(second.open);

      if (firstClose !== secondOpen) {
        levels.push({
          type: "OPEN-CLOSE",
          bias: firstColor === "BULLISH" ? "BULLISH" : "BEARISH",
          first_candle: first.datetime,
          second_candle: second.datetime,
          formation_index: i,
          low: Math.min(firstClose, secondOpen),
          high: Math.max(firstClose, secondOpen)
        });
      }
    }
  }

  return levels;
}

function detectWeeklyKeyLevelContacts(w1Candles, w1Levels) {
  const contacts = [];

  for (const level of w1Levels) {
    for (let i = level.formation_index + 1; i < w1Candles.length; i++) {
      const candle = w1Candles[i];
      const high = Number(candle.high);
      const low = Number(candle.low);
      const close = Number(candle.close);

      if (
        (level.bias === "BEARISH" && close > level.high) ||
        (level.bias === "BULLISH" && close < level.low)
      ) {
        break;
      }

      if (high >= level.low && low <= level.high) {
        contacts.push({
          type:
            level.bias === "BEARISH"
              ? "BEARISH_WEEKLY_KEY_LEVEL_CONTACT"
              : "BULLISH_WEEKLY_KEY_LEVEL_CONTACT",
          bias: level.bias,
          level_type: level.type,
          level_formed: level.second_candle,
          contact_date: candle.datetime,
          level_low: level.low,
          level_high: level.high
        });
        break;
      }
    }
  }

  return contacts.sort((a, b) => a.contact_date.localeCompare(b.contact_date));
}

// =====================================
// TWO-CANDLE SWING DETECTOR
// =====================================

function identifySwings(candles) {
  const swings = [];

  for (let i = 1; i < candles.length; i++) {
    const first = candles[i - 1];
    const second = candles[i];

    const firstColor = candleColor(first);
    const secondColor = candleColor(second);

    if (firstColor === "BULLISH" && secondColor === "BEARISH") {
      swings.push({
        type: "SWING_HIGH",
        date: second.datetime,
        first_candle: first.datetime,
        second_candle: second.datetime,
        index: i,
        level: Math.max(bodyTop(first), bodyTop(second))
      });
    }

    if (firstColor === "BEARISH" && secondColor === "BULLISH") {
      swings.push({
        type: "SWING_LOW",
        date: second.datetime,
        first_candle: first.datetime,
        second_candle: second.datetime,
        index: i,
        level: Math.min(bodyBottom(first), bodyBottom(second))
      });
    }
  }

  return swings;
}

// =====================================
// DAILY KEY-LEVEL DETECTOR & TRACKER
// =====================================

function detectDailyKeyLevels(candles) {
  const levels = [];

  for (let i = 1; i < candles.length; i++) {
    const first = candles[i - 1];
    const second = candles[i];

    const firstColor = candleColor(first);
    const secondColor = candleColor(second);

    if (firstColor === "BULLISH" && secondColor === "BEARISH") {
      levels.push({
        type: "A-SHAPE",
        bias: "BEARISH",
        first_candle: first.datetime,
        second_candle: second.datetime,
        formation_index: i,
        low: Math.min(bodyTop(first), bodyTop(second)),
        high: Math.max(bodyTop(first), bodyTop(second)),
        status: "FORMED"
      });
    }

    if (firstColor === "BEARISH" && secondColor === "BULLISH") {
      levels.push({
        type: "V-SHAPE",
        bias: "BULLISH",
        first_candle: first.datetime,
        second_candle: second.datetime,
        formation_index: i,
        low: Math.min(bodyBottom(first), bodyBottom(second)),
        high: Math.max(bodyBottom(first), bodyBottom(second)),
        status: "FORMED"
      });
    }

    if (firstColor === secondColor && firstColor !== "DOJI") {
      const firstClose = Number(first.close);
      const secondOpen = Number(second.open);

      if (firstClose !== secondOpen) {
        levels.push({
          type: "OPEN-CLOSE",
          bias: firstColor === "BULLISH" ? "BULLISH" : "BEARISH",
          first_candle: first.datetime,
          second_candle: second.datetime,
          formation_index: i,
          low: Math.min(firstClose, secondOpen),
          high: Math.max(firstClose, secondOpen),
          status: "FORMED"
        });
      }
    }
  }

  return levels;
}
function isFreshKeyLevel(candles, level, beforeIndex) {
  if (!Array.isArray(candles) || !level) return false;
  const startIdx = Number(level.formation_index) + 1;
  const endIdx = Math.min(candles.length - 1, Number(beforeIndex));
  if (!Number.isFinite(startIdx) || !Number.isFinite(endIdx) || startIdx >= endIdx) {
    return true;
  }

  for (let i = startIdx; i < endIdx; i++) {
    const high = Number(candles[i].high);
    const low = Number(candles[i].low);
    if (!Number.isFinite(high) || !Number.isFinite(low)) continue;
    if (high >= Number(level.low) && low <= Number(level.high)) {
      return false;
    }
  }
  return true;
}

function detectErlTakenBeforeBreakClose(candles, bias, breakCandle) {
  if (!Array.isArray(candles) || candles.length < 3 || !breakCandle) return null;
  if (bias !== "BULLISH" && bias !== "BEARISH") return null;

  const breakTime = breakCandle.datetime || breakCandle.date;
  const breakIdx = breakTime
    ? candles.findIndex(c => String(c.datetime || c.date) === String(breakTime))
    : candles.length - 1;
  const effectiveIdx = breakIdx > 1 ? breakIdx : candles.length - 1;

  const pullbackSlice = candles.slice(Math.max(0, effectiveIdx - 6), effectiveIdx);
  if (!pullbackSlice.length) return null;

  const breakClose = Number(breakCandle.close);
  if (!Number.isFinite(breakClose)) return null;

  if (bias === "BULLISH") {
    const erlHigh = Math.max(...pullbackSlice.map(c => Number(c.high)).filter(Number.isFinite));
    if (Number.isFinite(erlHigh) && breakClose >= erlHigh) {
      return { price: erlHigh, side: "HIGH" };
    }
  } else {
    const erlLow = Math.min(...pullbackSlice.map(c => Number(c.low)).filter(Number.isFinite));
    if (Number.isFinite(erlLow) && breakClose <= erlLow) {
      return { price: erlLow, side: "LOW" };
    }
  }

  return null;
}
function evaluateNextDayRule(rejectOrTapCandle, breakoutCandle) {
  if (!rejectOrTapCandle || !breakoutCandle) return null;

  const tapStart = rejectOrTapCandle.datetime || rejectOrTapCandle.date;
  const boStart = breakoutCandle.datetime || breakoutCandle.date;
  if (!tapStart || !boStart) return null;

  const tapMs = toTimestampMs(tapStart, false);
  const boMs = toTimestampMs(boStart, false);
  if (!Number.isFinite(tapMs) || !Number.isFinite(boMs)) return null;

  // Daily candle closes ~24h after open; H4 closes ~4h after open
  const isDaily = /^\d{4}-\d{2}-\d{2}$/.test(String(tapStart).trim());
  const estimatedCloseMs = tapMs + (isDaily ? 24 * 60 * 60 * 1000 : 4 * 60 * 60 * 1000);

  return boMs >= estimatedCloseMs;
}
function detectDailyKeyLevelReactions(candles, levels) {
  const reactions = [];
  const seen = new Set();

  for (const level of levels) {
    for (let i = level.formation_index + 1; i < candles.length; i++) {
      const candle = candles[i];
      const high = Number(candle.high);
      const low = Number(candle.low);
      const close = Number(candle.close);

      const touched = high >= level.low && low <= level.high;
      if (!touched) continue;

      let reaction = null;

      if (level.bias === "BEARISH" && close < level.low) {
        reaction = "BEARISH_KEY_LEVEL_REACTION";
      } else if (level.bias === "BULLISH" && close > level.high) {
        reaction = "BULLISH_KEY_LEVEL_REACTION";
      }

      if (!reaction) continue;

      const uniqueKey = `${level.type}-${level.first_candle}-${level.second_candle}-${candle.datetime}`;
      if (!seen.has(uniqueKey)) {
        seen.add(uniqueKey);
        reactions.push({
          type: reaction,
          level_type: level.type,
          level_formed: level.second_candle,
          date: candle.datetime,
          level_low: level.low,
          level_high: level.high,
          close
        });
      }

      break;
    }
  }

  return reactions.sort((a, b) => b.date.localeCompare(a.date));
        }

function trackDailyKeyLevels(candles, levels) {
  return levels.map(level => {
    let status = "ACTIVE";
    let reaction = null;
    let invalidation = null;

    for (let i = level.formation_index + 1; i < candles.length; i++) {
      const candle = candles[i];
      const close = Number(candle.close);
      const high = Number(candle.high);
      const low = Number(candle.low);

      const touched = high >= level.low && low <= level.high;

      const invalidated =
        (level.bias === "BEARISH" && close > level.high) ||
        (level.bias === "BULLISH" && close < level.low);

      if (invalidated) {
        status = "INVALIDATED";
        invalidation = {
          date: candle.datetime,
          close
        };
        continue;
      }

      if (touched) {
        const bearishReaction = level.bias === "BEARISH" && close < level.low;
        const bullishReaction = level.bias === "BULLISH" && close > level.high;

        if (bearishReaction || bullishReaction) {
          status = "REACTED";
          reaction = {
            date: candle.datetime,
            close
          };
        }
      }
    }

    return {
      ...level,
      status,
      reaction,
      invalidation
    };
  });
}

// =====================================
// D1 STRUCTURE DETECTOR
// =====================================

function closedOnlyCandles(c){return Array.isArray(c)&&c.length>3?c.slice(0,-1):c;}
function detectDailyStructure(candles) {
  const swings = identifySwings(candles);
  const keyLevels = detectDailyKeyLevels(candles);
  const trackedKeyLevels = trackDailyKeyLevels(candles, keyLevels);
  const keyLevelReactions = detectDailyKeyLevelReactions(candles, keyLevels);

  let latestSwingHigh = null;
  let latestSwingLow = null;

  let bearishLL = null;
  let bullishHH = null;

  let pendingLH = null;
  let pendingHL = null;

  let protectedLH = null;
  let protectedHL = null;

  let direction = "UNCONFIRMED";

  let bearishKeyLevelReached = false;
  let bullishKeyLevelReached = false;

  let bearishKeyLevelContact = null;
  let bullishKeyLevelContact = null;
  let bearishContactIndex = null;
  let lockedPreContactLH = null;

  const events = [];

  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i];
    const close = Number(candle.close);
    const high = Number(candle.high);
    const low = Number(candle.low);

    if (direction === "BULLISH" && !bullishKeyLevelReached) {
      const touchedLevel = keyLevels
        .filter(
          level =>
            level.bias === "BULLISH" &&
            level.formation_index < i &&
            high >= level.low &&
            low <= level.high
        )
        .sort((a, b) => b.formation_index - a.formation_index)[0];

      if (touchedLevel) {
        bullishKeyLevelReached = true;
        bullishKeyLevelContact = {
          date: candle.datetime,
          level_type: touchedLevel.type,
          level_formed: touchedLevel.second_candle,
          level_low: touchedLevel.low,
          level_high: touchedLevel.high,
          protected_hl: protectedHL ? { ...protectedHL } : null
        };

        events.push({
          type: "BULLISH_DAILY_KEY_LEVEL_CONTACT",
          ...bullishKeyLevelContact
        });
      }
    }

    if (direction === "BEARISH" && !bearishKeyLevelReached) {
      const touchedLevel = keyLevels
        .filter(
          level =>
            level.bias === "BEARISH" &&
            level.formation_index < i &&
            high >= level.low &&
            low <= level.high
        )
        .sort((a, b) => b.formation_index - a.formation_index)[0];

      if (touchedLevel) {
        bearishKeyLevelReached = true;
        bearishContactIndex = i;
        lockedPreContactLH = protectedLH ? { ...protectedLH } : null;

        bearishKeyLevelContact = {
          date: candle.datetime,
          level_type: touchedLevel.type,
          level_formed: touchedLevel.second_candle,
          level_low: touchedLevel.low,
          level_high: touchedLevel.high,
          protected_lh: lockedPreContactLH ? { ...lockedPreContactLH } : null
        };

        events.push({
          type: "BEARISH_DAILY_KEY_LEVEL_CONTACT",
          ...bearishKeyLevelContact
        });
      }
    }

    const formedSwings = swings.filter(swing => swing.index === i);

    for (const swing of formedSwings) {
      if (swing.type === "SWING_HIGH") {
        latestSwingHigh = swing;
        const afterBearishContact =
          bearishContactIndex !== null && swing.index > bearishContactIndex;

        if (direction === "BEARISH" && bearishLL && !afterBearishContact) {
          pendingLH = swing;
        }
      }

      if (swing.type === "SWING_LOW") {
        latestSwingLow = swing;
        if (direction === "BULLISH" && bullishHH) {
          pendingHL = swing;
        }
      }
    }

    const activeProtectedLH = lockedPreContactLH || bearishKeyLevelContact?.protected_lh || protectedLH;

    if (
      activeProtectedLH &&
      i > activeProtectedLH.index &&
      close > activeProtectedLH.level
    ) {
      events.push({
        type: "BEARISH_EBO",
        date: candle.datetime,
        close,
        broken_level: activeProtectedLH.level,
        protected_lh_date: activeProtectedLH.date
      });

      bearishKeyLevelReached = false;
      bearishKeyLevelContact = null;
      bearishContactIndex = null;
      lockedPreContactLH = null;
      protectedLH = null;
      pendingLH = null;
      protectedHL = null;
      pendingHL = null;
    }

    if (
      bullishKeyLevelReached &&
      bullishKeyLevelContact?.protected_hl &&
      i > bullishKeyLevelContact.protected_hl.index &&
      close < bullishKeyLevelContact.protected_hl.level
    ) {
      const targetHL = bullishKeyLevelContact.protected_hl;

      events.push({
        type: "BULLISH_EBO",
        date: candle.datetime,
        close,
        broken_level: targetHL.level,
        protected_hl_date: targetHL.date
      });

      bullishKeyLevelReached = false;
      bullishKeyLevelContact = null;
      protectedLH = null;
      pendingLH = null;
    }

    const canConfirmPostContactLH =
      bearishContactIndex === null || i <= bearishContactIndex;

    if (
      direction === "BEARISH" &&
      !bearishKeyLevelReached &&
      canConfirmPostContactLH &&
      bearishLL &&
      pendingLH &&
      i > pendingLH.index &&
      close < bearishLL.level
    ) {
      protectedLH = {
        date: pendingLH.date,
        index: pendingLH.index,
        level: pendingLH.level,
        confirmation_date: candle.datetime
      };

      pendingLH = null;

      events.push({
        type: "PROTECTED_LH_CONFIRMED",
        date: protectedLH.date,
        level: protectedLH.level,
        continuation_date: candle.datetime
      });
    }

    if (
      direction === "BULLISH" &&
      !bullishKeyLevelReached &&
      bullishHH &&
      pendingHL &&
      i > pendingHL.index &&
      close > bullishHH.level
    ) {
      protectedHL = {
        date: pendingHL.date,
        index: pendingHL.index,
        level: pendingHL.level,
        confirmation_date: candle.datetime
      };

      pendingHL = null;

      events.push({
        type: "PROTECTED_HL_CONFIRMED",
        date: protectedHL.date,
        level: protectedHL.level,
        continuation_date: candle.datetime
      });
    }

    if (
      latestSwingLow &&
      i > latestSwingLow.index &&
      close < latestSwingLow.level &&
      (!bearishLL || bearishLL.broken_swing_low !== latestSwingLow.level)
    ) {
      bearishLL = {
        date: candle.datetime,
        index: i,
        level: bodyBottom(candle),
        broken_swing_low: latestSwingLow.level
      };

      direction = "BEARISH";

      bullishHH = null;
      pendingHL = null;
      protectedHL = null;

      bullishKeyLevelReached = false;
      bullishKeyLevelContact = null;

      if (lockedPreContactLH) {
        protectedLH = { ...lockedPreContactLH };
        if (bearishKeyLevelContact) {
          bearishKeyLevelContact.protected_lh = { ...lockedPreContactLH };
        }
      } else {
        bearishKeyLevelReached = false;
        bearishKeyLevelContact = null;
      }

      events.push({
        type: "LL_CONFIRMED",
        date: candle.datetime,
        broken_swing_low: latestSwingLow.level,
        LL_body_bottom: bearishLL.level
      });
    }

    if (
      latestSwingHigh &&
      i > latestSwingHigh.index &&
      close > latestSwingHigh.level &&
      (!bullishHH || bullishHH.broken_swing_high !== latestSwingHigh.level)
    ) {
      bullishHH = {
        date: candle.datetime,
        index: i,
        level: bodyTop(candle),
        broken_swing_high: latestSwingHigh.level
      };

      direction = "BULLISH";

      bearishLL = null;
      pendingLH = null;
      protectedLH = null;
      lockedPreContactLH = null;
      bearishContactIndex = null;

      bearishKeyLevelReached = false;
      bearishKeyLevelContact = null;

      bullishKeyLevelReached = false;
      bullishKeyLevelContact = null;

      events.push({
        type: "HH_CONFIRMED",
        date: candle.datetime,
        broken_swing_high: latestSwingHigh.level,
        HH_body_top: bullishHH.level
      });
    }
  }

  return {
    direction,
    latestSwingHigh,
    latestSwingLow,
    bearishLL,
    bullishHH,
    pendingLH,
    pendingHL,
    protectedLH,
    protectedHL,
    bearishKeyLevelReached,
    bullishKeyLevelReached,
    bearishKeyLevelContact,
    bullishKeyLevelContact,
    swings,
    events,
    keyLevels,
    keyLevelReactions,
    trackedKeyLevels
  };
          }

// =====================================
// STANDALONE H4 STRUCTURE & EBO DETECTOR
// =====================================

function detectH4Structure(h4Candles) {
  const swings = identifySwings(h4Candles);

  let latestSwingHigh = null;
  let latestSwingLow = null;

  let bullishHH = null;
  let bearishLL = null;

  let pendingHL = null;
  let pendingLH = null;

  let protectedHL = null;
  let protectedLH = null;

  let direction = "UNCONFIRMED";

  const events = [];

  for (let i = 0; i < h4Candles.length; i++) {
    const candle = h4Candles[i];
    const close = Number(candle.close);

    if (
      protectedLH &&
      i > protectedLH.index &&
      close > protectedLH.level
    ) {
      events.push({
        timeframe: "H4",
        type: "BULLISH_EBO",
        date: candle.datetime,
        close,
        broken_level: protectedLH.level,
        protected_lh_date: protectedLH.date
      });

      protectedLH = null;
      pendingLH = null;
    }

    if (
      protectedHL &&
      i > protectedHL.index &&
      close < protectedHL.level
    ) {
      events.push({
        timeframe: "H4",
        type: "BEARISH_EBO",
        date: candle.datetime,
        close,
        broken_level: protectedHL.level,
        protected_hl_date: protectedHL.date
      });

      protectedHL = null;
      pendingHL = null;
    }

    if (
      latestSwingLow &&
      i > latestSwingLow.index &&
      close < latestSwingLow.level &&
      (!bearishLL || bearishLL.broken_swing_low !== latestSwingLow.level)
    ) {
      if (direction === "BEARISH" && pendingLH && i > pendingLH.index) {
        protectedLH = {
          ...pendingLH,
          confirmation_date: candle.datetime
        };
        pendingLH = null;

        events.push({
          timeframe: "H4",
          type: "PROTECTED_LH_CONFIRMED",
          date: protectedLH.date,
          level: protectedLH.level,
          confirmation_date: candle.datetime
        });
      }

      bearishLL = {
        date: candle.datetime,
        index: i,
        level: bodyBottom(candle),
        broken_swing_low: latestSwingLow.level
      };

      direction = "BEARISH";
      bullishHH = null;
      pendingHL = null;

      events.push({
        timeframe: "H4",
        type: "LL_CONFIRMED",
        date: candle.datetime,
        level: bearishLL.level,
        broken_swing_low: latestSwingLow.level
      });
    }

    if (
      latestSwingHigh &&
      i > latestSwingHigh.index &&
      close > latestSwingHigh.level &&
      (!bullishHH || bullishHH.broken_swing_high !== latestSwingHigh.level)
    ) {
      if (direction === "BULLISH" && pendingHL && i > pendingHL.index) {
        protectedHL = {
          ...pendingHL,
          confirmation_date: candle.datetime
        };
        pendingHL = null;

        events.push({
          timeframe: "H4",
          type: "PROTECTED_HL_CONFIRMED",
          date: protectedHL.date,
          level: protectedHL.level,
          confirmation_date: candle.datetime
        });
      }

      bullishHH = {
        date: candle.datetime,
        index: i,
        level: bodyTop(candle),
        broken_swing_high: latestSwingHigh.level
      };

      direction = "BULLISH";
      bearishLL = null;
      pendingLH = null;

      events.push({
        timeframe: "H4",
        type: "HH_CONFIRMED",
        date: candle.datetime,
        level: bullishHH.level,
        broken_swing_high: latestSwingHigh.level
      });
    }

    const formedSwings = swings.filter(swing => swing.index === i);

    for (const swing of formedSwings) {
      if (swing.type === "SWING_HIGH") {
        latestSwingHigh = swing;
        if (direction === "BEARISH" && bearishLL) {
          pendingLH = swing;
        }
      }

      if (swing.type === "SWING_LOW") {
        latestSwingLow = swing;
        if (direction === "BULLISH" && bullishHH) {
          pendingHL = swing;
        }
      }
    }
  }

  return {
    timeframe: "H4",
    direction,
    latestSwingHigh,
    latestSwingLow,
    bullishHH,
    bearishLL,
    pendingHL,
    pendingLH,
    protectedHL,
    protectedLH,
    events
  };
}

// =====================================
// MULTI-TIMEFRAME PULLBACK-BREAK EBO ENGINE
// (W1 -> D1 and D1 -> H4)
// =====================================

function detectLowerTimeframePullbackBreak({
  higherTimeframe,
  lowerTimeframe,
  contactEvent,
  lowerCandles
}) {
    
  const lowerSwings = identifySwings(lowerCandles);
  const contactCutoffMs = toTimestampMs(contactEvent.contact_date, true);

  const requiredPullbackType =
    contactEvent.bias === "BEARISH" ? "SWING_LOW" : "SWING_HIGH";

  const postContactPullbacks = lowerSwings.filter(
    swing =>
      swing.type === requiredPullbackType &&
      toTimestampMs(swing.date, false) >= contactCutoffMs
  );

  const fallbackPullbacks = lowerSwings.filter(
    swing =>
      swing.type === requiredPullbackType &&
      toTimestampMs(swing.date, false) <= contactCutoffMs
  );

  const candidatePullbacks =
    postContactPullbacks.length > 0 ? postContactPullbacks : fallbackPullbacks;

  if (!candidatePullbacks.length) {
    return {
      higher_timeframe: higherTimeframe,
      lower_timeframe: lowerTimeframe,
      htf_bias: contactEvent.bias,
      htf_level_type: contactEvent.level_type,
      htf_level_formed: contactEvent.level_formed,
      htf_contact_date: contactEvent.contact_date,
      htf_zone: {
        low: contactEvent.level_low,
        high: contactEvent.level_high
      },
      status: "NO_PULLBACK_FOUND",
      pullback: null,
      ebo: null
    };
  }

  let confirmedEbo = null;
  let activePullback = candidatePullbacks[candidatePullbacks.length - 1];

  for (let p = candidatePullbacks.length - 1; p >= 0; p--) {
    const pullback = candidatePullbacks[p];
    let matchedEbo = null;

    for (let i = pullback.index + 1; i < lowerCandles.length; i++) {
      const candle = lowerCandles[i];
      const close = Number(candle.close);

      if (contactEvent.bias === "BEARISH" && close < pullback.level) {
        matchedEbo = {
          type: `BEARISH_${lowerTimeframe}_EBO`,
          date: candle.datetime,
          close,
          broken_pullback_level: pullback.level,
          pullback_date: pullback.date
        };
        break;
      }

      if (contactEvent.bias === "BULLISH" && close > pullback.level) {
        matchedEbo = {
          type: `BULLISH_${lowerTimeframe}_EBO`,
          date: candle.datetime,
          close,
          broken_pullback_level: pullback.level,
          pullback_date: pullback.date
        };
        break;
      }
    }

    if (matchedEbo) {
      confirmedEbo = matchedEbo;
      activePullback = pullback;
      break;
    }
  }
  return {
    higher_timeframe: higherTimeframe,
    lower_timeframe: lowerTimeframe,
    htf_bias: contactEvent.bias,
    htf_level_type: contactEvent.level_type,
    htf_level_formed: contactEvent.level_formed,
    htf_contact_date: contactEvent.contact_date,
    htf_zone: {
      low: contactEvent.level_low,
      high: contactEvent.level_high
    },
    status: confirmedEbo ? "EBO_CONFIRMED" : "WAITING_FOR_PULLBACK_BREAK",
    pullback: {
        type: activePullback.type,
        date: activePullback.date,
        level: activePullback.level
      },
      ebo: confirmedEbo
    };
}

function detectWeeklyToDailyEbo(w1Candles, d1Candles) {
  const w1Levels = detectWeeklyKeyLevels(w1Candles);
  const w1Contacts = detectWeeklyKeyLevelContacts(w1Candles, w1Levels);

  if (!w1Contacts.length) {
    return {
      status: "NO_WEEKLY_KEY_LEVEL_CONTACT",
      latest_contact: null,
      all_setups: []
    };
  }

  const setups = w1Contacts.map(contact =>
    detectLowerTimeframePullbackBreak({
      higherTimeframe: "W1",
      lowerTimeframe: "D1",
      contactEvent: contact,
      lowerCandles: d1Candles
    })
  );

  return {
    status: "OK",
    latest_setup: setups[setups.length - 1],
    all_setups: setups
  };
}

function detectDailyToH4Ebo(d1Candles, h4Candles) {
  const d1Levels = detectDailyKeyLevels(d1Candles);
  const d1Contacts = [];

  for (const level of d1Levels) {
    for (let i = level.formation_index + 1; i < d1Candles.length; i++) {
      const candle = d1Candles[i];
      const high = Number(candle.high);
      const low = Number(candle.low);
      const close = Number(candle.close);

      if (
        (level.bias === "BEARISH" && close > level.high) ||
        (level.bias === "BULLISH" && close < level.low)
      ) {
        break;
      }

      if (high >= level.low && low <= level.high) {
        d1Contacts.push({
          bias: level.bias,
          level_type: level.type,
          level_formed: level.second_candle,
          contact_date: candle.datetime,
          level_low: level.low,
          level_high: level.high
        });
        break;
      }
    }
  }

  d1Contacts.sort((a, b) => a.contact_date.localeCompare(b.contact_date));

  if (!d1Contacts.length) {
    return {
      status: "NO_DAILY_KEY_LEVEL_CONTACT",
      latest_setup: null,
      all_setups: []
    };
  }

  const setups = d1Contacts.map(contact =>
    detectLowerTimeframePullbackBreak({
      higherTimeframe: "D1",
      lowerTimeframe: "H4",
      contactEvent: contact,
      lowerCandles: h4Candles
    })
  );

  return {
    status: "OK",
    latest_setup: setups[setups.length - 1],
    all_setups: setups
  };
  }

function prepareStorylineCandles(rawCandles, { excludeWeekends = true } = {}) {
  if (!Array.isArray(rawCandles)) return [];

  return rawCandles
    .filter(candle => {
      if (!isValidOhlcCandle(candle)) return false;
      if (!excludeWeekends) return true;

      const datePart = String(candle.datetime).trim().slice(0, 10);
      const day = new Date(`${datePart}T00:00:00Z`).getUTCDay();
      return day !== 0 && day !== 6;
    })
    .sort((a, b) => String(a.datetime).localeCompare(String(b.datetime)));
}

function detectH4TapAndM30Breakout(
  h4Candles,
  m30Candles,
  bias = "BULLISH",
  { isH4Active = false, d1TapDatetime = null, maxH4AgeCandles = 20 } = {}
) {
  const normalizedBias = bias === "BULLISH" || bias === "BEARISH" ? bias : null;

  if (!isH4Active || !normalizedBias) {
    return {
      h4Ebo: null,
      h4Tap: null,
      m30Breakout: null,
      status: "H4_NOT_ACTIVE"
    };
  }

  const safeH4 = prepareStorylineCandles(h4Candles, { excludeWeekends: true });
  const safeM30 = prepareStorylineCandles(m30Candles, { excludeWeekends: true });

  if (safeH4.length < 3) {
    return {
      h4Ebo: null,
      h4Tap: null,
      m30Breakout: null,
      status: "INSUFFICIENT_H4_DATA"
    };
  }

  const isBull = normalizedBias === "BULLISH";
  const d1TapTs = d1TapDatetime ? toTimestampMs(d1TapDatetime, false) : null;
  const minAllowedH4Index = Math.max(0, safeH4.length - maxH4AgeCandles);

  // 1. Find H4 external body breakout at or after D1 tap
  const h4BodySwings = [];
  for (let i = 1; i < safeH4.length - 1; i++) {
    const prevTop = bodyTop(safeH4[i - 1]);
    const currTop = bodyTop(safeH4[i]);
    const nextTop = bodyTop(safeH4[i + 1]);

    const prevBot = bodyBottom(safeH4[i - 1]);
    const currBot = bodyBottom(safeH4[i]);
    const nextBot = bodyBottom(safeH4[i + 1]);

    if (isBull && currTop >= prevTop && currTop >= nextTop) {
      h4BodySwings.push({ type: "BODY_HIGH", index: i, level: currTop, date: safeH4[i].datetime });
    }
    if (!isBull && currBot <= prevBot && currBot <= nextBot) {
      h4BodySwings.push({ type: "BODY_LOW", index: i, level: currBot, date: safeH4[i].datetime });
    }
  }

  let h4Ebo = null;
  let h4EboIndex = -1;

  for (let i = minAllowedH4Index; i < safeH4.length; i++) {
    const c = safeH4[i];
    const cTs = toTimestampMs(c.datetime, false);
    if (Number.isFinite(d1TapTs) && Number.isFinite(cTs) && cTs < d1TapTs) {
      continue;
    }

    const priorSwings = h4BodySwings.filter(sw => sw.index < i);
    if (!priorSwings.length) continue;

    const targetSwing = priorSwings[priorSwings.length - 1];
    const close = Number(c.close);
    const brokeExternal = isBull ? close > targetSwing.level : close < targetSwing.level;

    if (brokeExternal) {
      h4Ebo = {
        type: `${normalizedBias}_H4_EBO`,
        broken_level: targetSwing.level,
        close,
        date: c.datetime
      };
      h4EboIndex = i;
      break;
    }
  }

  if (!h4Ebo || h4EboIndex < 0) {
    return {
      h4Ebo: null,
      h4Tap: null,
      m30Breakout: null,
      status: "WAITING_H4_EBO"
    };
  }

  // 2. Find H4 tap into the broken external body level or H4 key level at/after H4 EBO
  const h4KeyLevels = detectDailyKeyLevels(safeH4);
  const candidateH4Levels = [
    {
      label: "H4 EBO BODY LEVEL",
      low: Number(h4Ebo.broken_level),
      high: Number(h4Ebo.broken_level),
      price: Number(h4Ebo.broken_level)
    },
    {
      label: "H4 BREAK CLOSE",
      low: Number(h4Ebo.close),
      high: Number(h4Ebo.close),
      price: Number(h4Ebo.close)
    }
  ];

  for (const kl of h4KeyLevels) {
    if (kl.formation_index <= h4EboIndex && kl.bias === normalizedBias) {
      const low = Math.min(Number(kl.low), Number(kl.high));
      const high = Math.max(Number(kl.low), Number(kl.high));
      if (Number.isFinite(low) && Number.isFinite(high)) {
        candidateH4Levels.push({
          label: `${kl.type} KEY LEVEL`,
          low,
          high,
          price: isBull ? low : high
        });
      }
    }
  }

  let h4Tap = null;
  for (let i = h4EboIndex; i < safeH4.length; i++) {
    const c = safeH4[i];
    const high = Number(c.high);
    const low = Number(c.low);
    const matched = candidateH4Levels.find(kl => low <= kl.high && high >= kl.low);
    if (matched) {
      h4Tap = {
        label: matched.label,
        price: matched.price,
        datetime: c.datetime,
        index: i
      };
      break;
    }
  }

  if (!h4Tap) {
    return {
      h4Ebo,
      h4Tap: null,
      m30Breakout: null,
      status: "WAITING_H4_KEY_LEVEL_TAP"
    };
  }

  // 3. Find 30M body-close breakout after H4 tap in the storyline bias
  const tapTs = toTimestampMs(h4Tap.datetime, false);
  const postTapM30 = safeM30.filter(c => toTimestampMs(c.datetime, false) >= tapTs);

  let m30Breakout = null;
  if (postTapM30.length >= 3) {
    const m30BodySwings = [];
    for (let i = 1; i < postTapM30.length - 1; i++) {
      const prevTop = bodyTop(postTapM30[i - 1]);
      const currTop = bodyTop(postTapM30[i]);
      const nextTop = bodyTop(postTapM30[i + 1]);

      const prevBot = bodyBottom(postTapM30[i - 1]);
      const currBot = bodyBottom(postTapM30[i]);
      const nextBot = bodyBottom(postTapM30[i + 1]);

      if (isBull && currTop >= prevTop && currTop >= nextTop) {
        m30BodySwings.push({ index: i, level: currTop });
      }
      if (!isBull && currBot <= prevBot && currBot <= nextBot) {
        m30BodySwings.push({ index: i, level: currBot });
      }
    }

    for (let i = 1; i < postTapM30.length; i++) {
      const prior = m30BodySwings.filter(sw => sw.index < i);
      if (!prior.length) continue;

      const refLevel = prior[prior.length - 1].level;
      const close = Number(postTapM30[i].close);
      const broke30m = isBull ? close > refLevel : close < refLevel;

      if (broke30m) {
        m30Breakout = {
          direction: normalizedBias,
          level: refLevel,
          close,
          datetime: postTapM30[i].datetime
        };
        break;
      }
    }
  }

  return {
    h4Ebo,
    h4Tap,
    m30Breakout,
    status: m30Breakout ? "M30_BREAKOUT_CONFIRMED" : "WAITING_M30_BREAKOUT"
  };
    }
                            
function evaluateTfStoryline(candles, opts = {}) {
  if (!Array.isArray(candles) || candles.length === 0) {
    return { ebo: null, ibo: null, retestTap: null, latestBreak: null, hasBreak: false };
  }

  const { bias, preTapSwing, pullbackSwing, keyLevels = [] } = opts;
  let ebo = null;
  let ibo = null;
  let retestTap = null;

  if (preTapSwing && Number.isFinite(Number(preTapSwing.level))) {
    const startIdx = Math.max(0, Number(preTapSwing.index ?? 0) + 1);
    const lvl = Number(preTapSwing.level);

    for (let i = startIdx; i < candles.length; i++) {
      const close = Number(candles[i].close);
      if (Number.isNaN(close)) continue;

      const broke = (bias === "BULLISH" && close < lvl) || (bias === "BEARISH" && close > lvl);
      if (broke) {
        ebo = {
          type: "EBO",
          level: lvl,
          close,
          datetime: candles[i].datetime || candles[i].date,
          index: i
        };
        break;
      }
    }
  }

    if (!ibo && (bias === "BULLISH" || bias === "BEARISH") && candles.length >= 3) {
    const swings = identifySwings(candles);
    const requiredSwingType = bias === "BEARISH" ? "SWING_LOW" : "SWING_HIGH";
    const minIndex = ebo ? ebo.index + 1 : 1;

    const candidateSwings = swings.filter(
      sw => sw.type === requiredSwingType && sw.index < candles.length - 1
    );

    for (let p = candidateSwings.length - 1; p >= 0; p--) {
      const sw = candidateSwings[p];
      const startIdx = Math.max(minIndex, sw.index + 1);
      let matchedIbo = null;

      for (let i = startIdx; i < candles.length; i++) {
        const close = Number(candles[i].close);
        if (Number.isNaN(close)) continue;

        const broke =
          (bias === "BULLISH" && close > sw.level) ||
          (bias === "BEARISH" && close < sw.level);

        if (broke) {
          matchedIbo = {
            type: "IBO",
            level: sw.level,
            close,
            datetime: candles[i].datetime || candles[i].date,
            index: i
          };
          break;
        }
      }

      if (matchedIbo) {
        ibo = matchedIbo;
        break;
      }
    }
    }
  
  const latestBreak =
    ebo && ibo ? (ibo.index >= ebo.index ? ibo : ebo) : ibo || ebo || null;

  const candidateLevels = [];
  if (Array.isArray(keyLevels)) {
    for (const kl of keyLevels) {
      if (!kl) continue;
      const low = Number(kl.low ?? kl.level);
      const high = Number(kl.high ?? kl.level);
      if (!Number.isFinite(low) || !Number.isFinite(high)) continue;
            candidateLevels.push({
        label: kl.type || "KEY LEVEL",
        bias: kl.bias || null,
        low: Math.min(low, high),
        high: Math.max(low, high),
        price: Number(kl.level ?? kl.high ?? kl.low),
        formedIndex: Number.isFinite(Number(kl.formation_index)) ? Number(kl.formation_index) : -1
      });
    }
  }

  if (ebo && Number.isFinite(Number(ebo.level))) {
    candidateLevels.push({
      label: "EXTERNAL BO",
      low: Number(ebo.level),
      high: Number(ebo.level),
      price: Number(ebo.level),
      formedIndex: ebo.index
    });
  }

  if (ibo && Number.isFinite(Number(ibo.level))) {
    candidateLevels.push({
      label: "INTERNAL BO",
      low: Number(ibo.level),
      high: Number(ibo.level),
      price: Number(ibo.level),
      formedIndex: ibo.index
    });
  }

  if (latestBreak && candidateLevels.length > 0) {
    for (let i = latestBreak.index + 1; i < candles.length; i++) {
      const high = Number(candles[i].high);
      const low = Number(candles[i].low);
      if (!Number.isFinite(high) || !Number.isFinite(low)) continue;

            const matchingLevels = candidateLevels.filter(
        kl =>
          kl.formedIndex < i &&
          low <= kl.high &&
          high >= kl.low &&
          (!kl.bias || !bias || bias === "NEUTRAL" || kl.bias === bias)
      );

      const tappedLevel = matchingLevels[matchingLevels.length - 1] || null;
      
  if (tappedLevel) {
        retestTap = {
          label: tappedLevel.label,
          level: tappedLevel.price,
          datetime: candles[i].datetime || candles[i].date,
          index: i
        };
        break;
      }
    }
  }

  return {
    ebo,
    ibo,
    retestTap,
    latestBreak,
    hasBreak: Boolean(latestBreak)
  };
}

const reportCache = new Map(); function clearReportCache(){reportCache.clear();}
const REPORT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function getCachedStorylineReport(rawSymbol) {
  const symbol = normalizeSymbol(rawSymbol || "GBPUSD");
  const cached = reportCache.get(symbol);

  if (cached && Date.now() - cached.timestamp < REPORT_CACHE_TTL_MS) {
    return cached.report;
  }

  const report = await buildStorylineReport(symbol);
  reportCache.set(symbol, { report, timestamp: Date.now() });
  return report;
}

function computeWeeklyTarget(w1Candles, direction, currentPrice) {
  if (!Array.isArray(w1Candles) || w1Candles.length < 3 || !direction || direction === "NONE" || direction === "UNCLEAR") {
    return null;
  }

  const completed = w1Candles.slice(0, -1);
  const price = Number(currentPrice ?? w1Candles[w1Candles.length - 1]?.close);

  if (direction === "BULLISH") {
    let bestHigh = null;
    for (let i = 1; i < completed.length - 1; i++) {
      const prev = completed[i - 1];
      const curr = completed[i];
      const next = completed[i + 1];
      const isSwingHigh = curr.high >= prev.high && curr.high >= next.high;
      if (isSwingHigh && (!Number.isFinite(price) || curr.high > price)) {
        bestHigh = {
          price: curr.high,
          date: curr.datetime || curr.date || null,
          label: "W1 ERL High"
        };
      }
    }
    if (bestHigh) return bestHigh;

    const prevWeek = completed[completed.length - 1];
    return prevWeek ? {
      price: prevWeek.high,
      date: prevWeek.datetime || prevWeek.date || null,
      label: "Prev W1 High"
    } : null;
  }

  if (direction === "BEARISH") {
    let bestLow = null;
    for (let i = 1; i < completed.length - 1; i++) {
      const prev = completed[i - 1];
      const curr = completed[i];
      const next = completed[i + 1];
      const isSwingLow = curr.low <= prev.low && curr.low <= next.low;
      if (isSwingLow && (!Number.isFinite(price) || curr.low < price)) {
        bestLow = {
          price: curr.low,
          date: curr.datetime || curr.date || null,
          label: "W1 ERL Low"
        };
      }
    }
    if (bestLow) return bestLow;

    const prevWeek = completed[completed.length - 1];
    return prevWeek ? {
      price: prevWeek.low,
      date: prevWeek.datetime || prevWeek.date || null,
      label: "Prev W1 Low"
    } : null;
  }

  return null;
}

function computeDailyIntradayTarget(d1Candles, direction, currentPrice) {
  if (!Array.isArray(d1Candles) || d1Candles.length < 4 || !direction || direction === "NONE" || direction === "UNCLEAR") {
    return null;
  }

  const completed = d1Candles.slice(0, -1);
  const price = Number(currentPrice ?? d1Candles[d1Candles.length - 1]?.close);

  if (direction === "BEARISH") {
    for (let i = completed.length - 1; i >= 2; i--) {
      const curr = completed[i];
      const priorLow = Math.min(completed[i - 1].low, completed[i - 2].low);
      const brokeDownBody = curr.close < priorLow;
      if (brokeDownBody && (!Number.isFinite(price) || priorLow < price)) {
        return {
          price: priorLow,
          date: completed[i - 1].datetime || completed[i - 1].date || null,
          label: "Last D1 Breakout Low"
        };
      }
    }
    const fallbackLow = Math.min(...completed.slice(-3).map(c => c.low));
    return Number.isFinite(fallbackLow) ? {
      price: fallbackLow,
      date: null,
      label: "D1 Swing Low"
    } : null;
  }

  if (direction === "BULLISH") {
    for (let i = completed.length - 1; i >= 2; i--) {
      const curr = completed[i];
      const priorHigh = Math.max(completed[i - 1].high, completed[i - 2].high);
      const brokeUpBody = curr.close > priorHigh;
      if (brokeUpBody && (!Number.isFinite(price) || priorHigh > price)) {
        return {
          price: priorHigh,
          date: completed[i - 1].datetime || completed[i - 1].date || null,
          label: "Last D1 Breakout High"
        };
      }
    }
    const fallbackHigh = Math.max(...completed.slice(-3).map(c => c.high));
    return Number.isFinite(fallbackHigh) ? {
      price: fallbackHigh,
      date: null,
      label: "D1 Swing High"
    } : null;
  }

  return null;
}
function buildLiveD1CandlesWithDeveloping(rawD1, completedD1Candles) {
  const base = Array.isArray(completedD1Candles) ? [...completedD1Candles] : [];
  if (!Array.isArray(rawD1)) return base;

  const lastCompletedDt = base.length
    ? String(base[base.length - 1].datetime).slice(0, 10)
    : "";

  const extra = rawD1
    .filter(c => {
      if (!isValidOhlcCandle(c)) return false;
      const dateStr = String(c.datetime).slice(0, 10);
      const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
      if (day === 0 || day === 6) return false;
      return dateStr > lastCompletedDt;
    })
    .sort((a, b) => String(a.datetime).localeCompare(String(b.datetime)));

  return [...base, ...extra];
}

function detectDevelopingD1TapAfterBreak(liveD1Candles, d1State, bias) {
  if (!d1State?.latestBreak || !Array.isArray(liveD1Candles) || liveD1Candles.length < 2) {
    return null;
  }

  const latestBreak = d1State.latestBreak;
  const breakIdx = Number.isFinite(Number(latestBreak.index))
    ? Number(latestBreak.index)
    : -1;
  const breakLevel = Number(latestBreak.level ?? latestBreak.price);
  const breakClose = Number(latestBreak.close);
  const breakCandle =
    breakIdx >= 0 && breakIdx < liveD1Candles.length ? liveD1Candles[breakIdx] : null;

  // Focus specifically on the developing D1 candle (the last bar in liveD1Candles)
  const devIndex = liveD1Candles.length - 1;
  if (breakIdx >= 0 && devIndex <= breakIdx) return null;

  const devCandle = liveD1Candles[devIndex];
  const devHigh = Number(devCandle?.high);
  const devLow = Number(devCandle?.low);
  if (!Number.isFinite(devHigh) || !Number.isFinite(devLow)) return null;

  const candidateLevels = [];

  // 1. Most recent breakout level
  if (Number.isFinite(breakLevel)) {
    candidateLevels.push({
      label: latestBreak.type === "IBO" ? "INTERNAL BO" : "EXTERNAL BO",
      low: breakLevel,
      high: breakLevel,
      price: breakLevel,
      formedIndex: breakIdx
    });
  }

  // 2. Most recent breakout candle open / close levels
  if (Number.isFinite(breakClose)) {
    candidateLevels.push({
      label: "RECENT BO CLOSE",
      low: breakClose,
      high: breakClose,
      price: breakClose,
      formedIndex: breakIdx
    });
  }
  if (breakCandle) {
    const bOpen = Number(breakCandle.open);
    const bClose = Number(breakCandle.close);
    if (Number.isFinite(bOpen)) {
      candidateLevels.push({
        label: "RECENT BO OPEN",
        low: bOpen,
        high: bOpen,
        price: bOpen,
        formedIndex: breakIdx
      });
    }
    if (Number.isFinite(bClose)) {
      candidateLevels.push({
        label: "RECENT BO CLOSE",
        low: bClose,
        high: bClose,
        price: bClose,
        formedIndex: breakIdx
      });
    }
  }

  // 3. Most recent A-shape / V-shape / open-close key level tied to the latest move
  const recentKeyLevels = Array.isArray(d1State.keyLevels)
    ? d1State.keyLevels
        .filter(kl => {
          if (!kl) return false;
          const fIdx = Number(kl.formation_index);
          if (!Number.isFinite(fIdx) || fIdx >= devIndex) return false;
          const biasOk = !bias || bias === "NEUTRAL" || !kl.bias || kl.bias === bias;
          const nearLatestBreak = breakIdx < 0 || fIdx >= Math.max(0, breakIdx - 3);
          return biasOk && nearLatestBreak;
        })
        .slice(-2)
    : [];

  for (const kl of recentKeyLevels) {
    const kLow = Math.min(Number(kl.low), Number(kl.high));
    const kHigh = Math.max(Number(kl.low), Number(kl.high));
    if (Number.isFinite(kLow) && Number.isFinite(kHigh)) {
      candidateLevels.push({
        label: kl.type || "RECENT KEY LEVEL",
        low: kLow,
        high: kHigh,
        price: bias === "BEARISH" ? kHigh : kLow,
        formedIndex: Number(kl.formation_index)
      });
    }
  }

  // Check from most specific/recent level backward
  for (let k = candidateLevels.length - 1; k >= 0; k--) {
    const kl = candidateLevels[k];
    if (kl.formedIndex >= 0 && kl.formedIndex >= devIndex) continue;

    // Require actual physical reach into the level from the pullback side
    const physicalTouch =
      bias === "BULLISH"
        ? devLow <= kl.high && devHigh >= kl.low
        : bias === "BEARISH"
          ? devHigh >= kl.low && devLow <= kl.high
          : devLow <= kl.high && devHigh >= kl.low;

    const meaningPullback = bias === "BEARISH" ? devHigh > breakLevel : bias === "BULLISH" ? devLow < breakLevel : true;
    if (physicalTouch && meaningPullback) {
      return {
        label: kl.label,
        level: kl.price,
        price: kl.price,
        datetime: devCandle.datetime || devCandle.date,
        index: devIndex,
        isDeveloping: true
      };
    }
  }

  return null;
}

function findH4BreakAfterTap(h4Candles, bias = null, afterTs = null) {
  const afterMs = afterTs == null ? NaN : typeof afterTs === "number" ? afterTs : toTimestampMs(afterTs, false);
  if (!Number.isFinite(afterMs) || !Array.isArray(h4Candles) || h4Candles.length < 3) return null;
  const bodyHighs = [], bodyLows = [];
  for (let i = 1; i < h4Candles.length - 1; i++) {
    const [prev, curr, next] = [h4Candles[i - 1], h4Candles[i], h4Candles[i + 1]];
    const dt = curr.datetime || curr.date;
    if (bodyTop(curr) >= bodyTop(prev) && bodyTop(curr) >= bodyTop(next)) bodyHighs.push({ index: i, level: bodyTop(curr), date: dt });
    if (bodyBottom(curr) <= bodyBottom(prev) && bodyBottom(curr) <= bodyBottom(next)) bodyLows.push({ index: i, level: bodyBottom(curr), date: dt });
  }
  const dir = String(bias || "").toUpperCase();
  const allowBull = dir !== "BEARISH", allowBear = dir !== "BULLISH";
  const scan = (highs, lows, type, kind) => {
    let latest = null;
    for (let i = 1; i < h4Candles.length; i++) {
      const c = h4Candles[i], dt = c.datetime || c.date, cTs = dt ? toTimestampMs(dt, false) : NaN;
      if (!Number.isFinite(cTs) || cTs < afterMs) continue;
      const close = Number(c.close);
      if (!Number.isFinite(close)) continue;
      const bh = allowBull ? highs.filter(sw => sw.index < i).slice(-3).reverse().find(sw => close > sw.level) : null;
      const bl = allowBear ? lows.filter(sw => sw.index < i).slice(-3).reverse().find(sw => close < sw.level) : null;
      if (bh && (!bl || bh.index >= bl.index)) latest = { type, kind, bias: "BULLISH", price: close, level: bh.level, datetime: dt };
      else if (bl) latest = { type, kind, bias: "BEARISH", price: close, level: bl.level, datetime: dt };
    }
    return latest;
  };
  const ext = scan(bodyHighs, bodyLows, "H4 EBO", "EXTERNAL_BO");
  if (ext) return ext;
  const swings = identifySwings(h4Candles);
  return scan(swings.filter(sw => sw.type === "SWING_HIGH"), swings.filter(sw => sw.type === "SWING_LOW"), "H4 IBO", "INTERNAL_BO");
}
function deriveWeeklyBreakoutBias(w1,fb){
  if(!Array.isArray(w1)||w1.length<4)return "NEUTRAL";
  const closed=w1.slice(0,-1);
  const win=closed.slice(-20);
  if(typeof findLatestStructuralBreak==="function"){
    if(findLatestStructuralBreak(win,"BULLISH")&&!findLatestStructuralBreak(win,"BEARISH"))return "BULLISH";
    if(findLatestStructuralBreak(win,"BEARISH")&&!findLatestStructuralBreak(win,"BULLISH"))return "BEARISH";
  }
  const bb=typeof detectBodyBreakBias==="function"?detectBodyBreakBias(closed,20):"NEUTRAL";
  if(bb==="BULLISH"||bb==="BEARISH")return bb;
  const b=typeof getMostRecentBreakBias==="function"?getMostRecentBreakBias(closed,null):"NEUTRAL";
  if(b==="BULLISH"||b==="BEARISH")return b;
  return (fb==="BULLISH"||fb==="BEARISH")?fb:"NEUTRAL";
}
function findLatestBreakoutCandle(candles,lookback=8){if(!Array.isArray(candles)||candles.length<3)return null;const n=Math.min(lookback,candles.length-1);for(let i=candles.length-1;i>=Math.max(1,candles.length-n);i--){const c=candles[i],lc=Number(c?.close);if(!Number.isFinite(lc))continue;const prior=candles.slice(Math.max(0,i-8),i);if(!prior.length)continue;const hi=Math.max(...prior.map(candleBodyTop));const lo=Math.min(...prior.map(candleBodyBottom));if(lc>hi||lc<lo)return c;}return null;}
const findLatestD1Break20=(cs,bias)=>typeof findLatestStructuralBreak==="function"&&Array.isArray(cs)&&cs.length>=3?findLatestStructuralBreak(cs.slice(-21),bias)||findLatestBreakoutCandle(cs,20):null;
const findLatestStructuralBreak=(cs,bias)=>{if(!Array.isArray(cs)||cs.length<3)return null;const sws=identifySwings(cs);const want=bias==="BEARISH"?"SWING_LOW":bias==="BULLISH"?"SWING_HIGH":null;if(!want)return null;let hit=null;for(let i=1;i<cs.length;i++){const c=cs[i],cl=Number(c?.close);if(!Number.isFinite(cl))continue;const sw=sws.filter(x=>x.index<i&&x.type===want).slice(-1)[0];if(sw&&((want==="SWING_HIGH"&&cl>sw.level)||(want==="SWING_LOW"&&cl<sw.level)))hit=c;}return hit;};
async function buildStorylineReport(rawSymbol) {
  const symbol = normalizeSymbol(rawSymbol || "GBPUSD");
  
        const rawW1 = await getMarketCandles(symbol, "1week", 100);
  if (process.env.SCAN_FAST_STORYLINE !== "1") await new Promise(resolve => setTimeout(resolve, 11000));
  const rawD1 = await getMarketCandles(symbol, "1day", 150);
  if (process.env.SCAN_FAST_STORYLINE !== "1") await new Promise(resolve => setTimeout(resolve, 11000));
  const rawH4 = await getMarketCandles(symbol, "4h", 150);

    d1Candles = filterCompletedDailyCandles(rawD1).candles;
  const h4Candles = filterCompletedH4Candles(rawH4, { allowWeekend: typeof isCryptoWeekendSymbol === "function" ? isCryptoWeekendSymbol(symbol) : false });
  const mergedW1 = mergeWeeklyCandlesWithDailyFallback(
    filterCompletedWeeklyCandles(rawW1).candles,
    d1Candles
  );
  const w1Candles = prepareStorylineCandles(mergedW1, { excludeWeekends: false });
  
    const directW1 = w1Candles.length >= 2 ? detectWeeklyStoryline(w1Candles) : null;
  const tapW1 = w1Candles.length >= 3 ? detectWeeklyKeyLevelTapStoryline(w1Candles) : null;

  let effectiveW1Storyline =
    directW1 && directW1.bias !== "NONE"
      ? directW1
      : tapW1 && tapW1.bias !== "NONE"
        ? tapW1
        : directW1;

  if ((!effectiveW1Storyline || effectiveW1Storyline.bias === "NONE") && w1Candles.length >= 3) {
    const w1Levels = detectWeeklyKeyLevels(w1Candles);
    const w1Contacts = detectWeeklyKeyLevelContacts(w1Candles, w1Levels);
    const latestW1Contact = w1Contacts[w1Contacts.length - 1] || null;

    if (latestW1Contact && (latestW1Contact.bias === "BULLISH" || latestW1Contact.bias === "BEARISH")) {
      const levelDesc =
        latestW1Contact.level_type === "OPEN-CLOSE"
          ? "Open-Close"
          : latestW1Contact.level_type === "A-SHAPE"
            ? "A-shape"
            : "V-shape";

      effectiveW1Storyline = {
        status: "DEVELOPING",
        bias: latestW1Contact.bias,
        formation: `W1-${latestW1Contact.level_type}-CONTACT-${latestW1Contact.bias}`,
        reason: `W1 contacted ${levelDesc} key level (${formatPrice(latestW1Contact.level_low)}–${formatPrice(latestW1Contact.level_high)})`,
        key_level: { low: latestW1Contact.level_low, high: latestW1Contact.level_high },
        first_candle: latestW1Contact.level_formed,
        reaction_date: latestW1Contact.contact_date
      };
    }
  }

  const d1Structure = d1Candles.length >= 5 ? detectDailyStructure(d1Candles) : null;
  const h4Structure = h4Candles.length >= 5 ? detectH4Structure(h4Candles) : null;
  const w1ToD1 = w1Candles.length >= 3 && d1Candles.length >= 5
    ? detectWeeklyToDailyEbo(w1Candles, d1Candles)
    : null;
  const d1ToH4 = d1Candles.length >= 5 && h4Candles.length >= 5
    ? detectDailyToH4Ebo(d1Candles, h4Candles)
    : null;

    const w1Bias = deriveWeeklyBreakoutBias(w1Candles, effectiveW1Storyline?.bias);
  const d1CisdFallback = typeof detectCisdOrSwingBreakout === "function" ? detectCisdOrSwingBreakout(d1Candles) : "NEUTRAL";
  const h4CisdFallback = typeof detectCisdOrSwingBreakout === "function" ? detectCisdOrSwingBreakout(h4Candles) : "NEUTRAL";
  const d1Bias = d1Structure?.direction && d1Structure.direction !== "UNCONFIRMED" ? d1Structure.direction : (d1CisdFallback !== "NEUTRAL" ? d1CisdFallback : w1Bias);
  const h4Bias = h4Structure?.direction && h4Structure.direction !== "UNCONFIRMED" ? h4Structure.direction : (h4CisdFallback !== "NEUTRAL" ? h4CisdFallback : d1Bias);

    const activeBias = d1Bias || w1Bias;
const latestW1 = w1Candles?.[w1Candles.length - 1];
const latestPrice = h4Candles?.[h4Candles.length - 1]?.close
  ?? d1Candles?.[d1Candles.length - 1]?.close
  ?? latestW1?.close;
  
  const weeklyTarget = computeWeeklyTarget(w1Candles, activeBias, latestPrice);
  const dailyTarget = computeDailyIntradayTarget(d1Candles, activeBias, latestPrice);

  const weeklyTargetLine = weeklyTarget
    ? `🎯 <b>Weekly Target (${weeklyTarget.label}):</b> ${weeklyTarget.price}`
    : `🎯 <b>Weekly Target:</b> —`;

  const dailyTargetLine = dailyTarget
    ? `📍 <b>Daily Intraday Target (${dailyTarget.label}):</b> ${dailyTarget.price}`
    : `📍 <b>Daily Intraday Target:</b> —`;
  
    const __wBoCandle = (w1Bias === "BULLISH" || w1Bias === "BEARISH") ? (findLatestStructuralBreak(w1Candles, w1Bias) || findLatestBreakoutCandle(w1Candles, 20)) : null;
  const __wDateLabel = __wBoCandle?.datetime ? formatBreakDate12h(__wBoCandle.datetime) : "no active W1 break";
  const __wDetail = (w1Bias === "BULLISH" || w1Bias === "BEARISH") ? "breakout bias" : "no breakout";
  const w1Summary = `W1: ${w1Bias} — ${__wDetail} · ${__wDateLabel}`;
  
  const w1d1Setup = w1ToD1?.latest_setup || null;
  const d1h4Setup = d1ToH4?.latest_setup || null;

  const d1PreTapSwing =
    d1Bias === "BULLISH"
      ? d1Structure?.bullishKeyLevelContact?.protected_hl || d1Structure?.protectedHL || null
      : d1Structure?.bearishKeyLevelContact?.protected_lh || d1Structure?.protectedLH || null;

  const d1PullbackSwing =
    w1d1Setup?.pullback && Number.isFinite(Number(w1d1Setup.pullback.level))
      ? {
          level: Number(w1d1Setup.pullback.level),
          index: Math.max(
            0,
            d1Candles.findIndex(c => String(c.datetime) === String(w1d1Setup.pullback.date))
          )
        }
      : null;

  const d1State = evaluateTfStoryline(d1Candles, {
    bias: d1Bias,
    preTapSwing: d1PreTapSwing,
    pullbackSwing: d1PullbackSwing,
    keyLevels: d1Structure?.keyLevels || []
  });   
  const breakTs = d1State?.latestBreak?.datetime
    ? toTimestampMs(d1State.latestBreak.datetime, false)
    : null;
  const rawTapTs = d1State?.retestTap?.datetime
    ? toTimestampMs(d1State.retestTap.datetime, false)
    : null;
  const tapPrice = Number(d1State?.retestTap?.price);
  const breakLevel = Number(d1State?.latestBreak?.level ?? d1State?.latestBreak?.price);

  const tapMatchesBreakDirection = !d1State?.retestTap
    ? false
    : (Number.isFinite(breakTs) && Number.isFinite(rawTapTs) ? rawTapTs >= breakTs : true) &&
      (d1Bias === "BEARISH"
        ? (!Number.isFinite(tapPrice) || !Number.isFinite(breakLevel) || tapPrice >= breakLevel)
        : d1Bias === "BULLISH"
          ? (!Number.isFinite(tapPrice) || !Number.isFinite(breakLevel) || tapPrice <= breakLevel)
          : true);

  const validRetestTap = tapMatchesBreakDirection ? d1State.retestTap : null;
    const liveD1Candles = buildLiveD1CandlesWithDeveloping(rawD1, d1Candles);
  const developingTap = !validRetestTap
    ? detectDevelopingD1TapAfterBreak(liveD1Candles, d1State, d1Bias)
    : null;

  const activeRetestTap = validRetestTap || developingTap;
  const effectiveTapTs = activeRetestTap?.datetime
    ? toTimestampMs(activeRetestTap.datetime, false)
    : null;

   const tapTs = validRetestTap?.datetime
    ? toTimestampMs(validRetestTap.datetime, false)
    : null;
  
const isAtOrAfterTap = evDate => {
   if (!tapTs || !evDate) return true;
    const evTs = toTimestampMs(evDate, false);
    return Number.isFinite(evTs) ? evTs >= tapTs : true;
  };

    const bodyTapDateStr = validRetestTap?.datetime
    ? String(validRetestTap.datetime).slice(0, 10)
    : null;
  const bodyTapTs = validRetestTap?.datetime
    ? toTimestampMs(validRetestTap.datetime, false)
    : null;
  
  const isAfterBodyTap = evDate => {
    if (!bodyTapTs || !evDate) return true;
    const evTs = toTimestampMs(evDate, false);
    return Number.isFinite(evTs) ? evTs >= bodyTapTs : true;
  };
  
    const h4AnchorTs = Number.isFinite(effectiveTapTs) ? effectiveTapTs : breakTs;
    let h4Confirmed = null;
  if (d1State.hasBreak && Array.isArray(h4Candles) && Number.isFinite(h4AnchorTs)) {
    const afterTapBreak = findH4BreakAfterTap(h4Candles, d1Bias, h4AnchorTs);
    
    const fallbackH4Break =
      !afterTapBreak && typeof evaluateH4BreakoutInDirection === "function"
        ? evaluateH4BreakoutInDirection(h4Candles, d1Bias, h4AnchorTs)
        : null;

    const rawFallbackTime =
      fallbackH4Break?.datetime || fallbackH4Break?.time || fallbackH4Break?.timestamp;
    const fallbackTs = rawFallbackTime ? new Date(rawFallbackTime).getTime() : NaN;

    const tapMs =
      typeof h4AnchorTs === "number" && h4AnchorTs < 1e12
        ? h4AnchorTs * 1000
        : Number(h4AnchorTs);

    const validFallbackBreak =
      fallbackH4Break &&
      Number.isFinite(fallbackTs) &&
      Number.isFinite(tapMs) &&
      fallbackTs >= tapMs
        ? fallbackH4Break
        : null;

    h4Confirmed =
      afterTapBreak ||
      (validFallbackBreak
        ? {
            type: "H4 BO",
            bias: validFallbackBreak.bias || d1Bias,
            price: validFallbackBreak.close,
            datetime: validFallbackBreak.datetime || validFallbackBreak.time || validFallbackBreak.timestamp,
            label: validFallbackBreak.summary
          }
        : null);
              }
                             
  const h4BreakoutDirection =
    h4Confirmed?.bias === "BULLISH" || h4Confirmed?.bias === "BEARISH"
      ? h4Confirmed.bias
      : null;

  const hasD1AndH4Aligned =
  Boolean(h4BreakoutDirection) &&
  (d1Bias === "BULLISH" || d1Bias === "BEARISH") &&
  d1Bias === h4BreakoutDirection;


  
  const hasCisdH4Conflict = Boolean(h4BreakoutDirection && typeof h4CisdFallback === "string" && (h4CisdFallback === "BULLISH" || h4CisdFallback === "BEARISH") && h4CisdFallback !== h4BreakoutDirection);
  const isFullyAligned =
  hasD1AndH4Aligned &&
  (w1Bias === "BULLISH" || w1Bias === "BEARISH") &&
  w1Bias === d1Bias;
  
  const alignedBias = isFullyAligned ? h4BreakoutDirection : null;

  const storylineEmoji = isFullyAligned
    ? alignedBias === "BULLISH"
      ? "🟢"
      : "🔴"
    : "⚠️";

  const isD1H4OnlyAligned = !isFullyAligned && hasD1AndH4Aligned && w1Bias === "NEUTRAL";
  const effectiveAlignedBias = isFullyAligned ? alignedBias : (isD1H4OnlyAligned ? h4BreakoutDirection : null);
  const effectiveEmoji = (typeof hasCisdH4Conflict !== "undefined" && hasCisdH4Conflict) ? "⚠️" : (effectiveAlignedBias ? (effectiveAlignedBias === "BULLISH" ? "🟢" : "🔴") : "⚠️");
  const storylineDir = (typeof hasCisdH4Conflict !== "undefined" && hasCisdH4Conflict) ? `CONFLICTING (${h4CisdFallback} H4)` : (isFullyAligned ? `${alignedBias} ALIGNED` : (isD1H4OnlyAligned ? `${h4BreakoutDirection} ALIGNED (D1+H4)` : "NOT ALIGNED"));

    const structDir = typeof d1Structure !== "undefined" && (d1Structure?.direction === "BULLISH" || d1Structure?.direction === "BEARISH") ? d1Structure.direction : "";
    const d1BreakDir = d1State.latestBreak?.bias || structDir || (d1Bias === "BULLISH" || d1Bias === "BEARISH" ? d1Bias : "");

  const d1BreakLine = d1State.latestBreak
    ? `D1 ${d1BreakDir ? `${d1BreakDir} ` : ""}${d1State.latestBreak.type} @ <b>${formatPrice(d1State.latestBreak.close)}</b> · ${formatBreakDate12h(d1State.latestBreak.datetime)}`
    : `D1 break: <i>None confirmed yet</i>`;
  
  const rawTapDate =
    activeRetestTap?.date || activeRetestTap?.datetime || activeRetestTap?.time || null;
  const formattedTapDate = rawTapDate ? String(rawTapDate).slice(0, 10) : null;

  const d1TapLine = activeRetestTap
    ? `D1 tap (${activeRetestTap.label}) @ <b>${formatPrice(
        activeRetestTap.price ?? activeRetestTap.level
      )}</b>${formattedTapDate ? ` · ${formattedTapDate}` : ""}`
    : null;

    let h4BreakLine = `H4 break: <i>Locked until D1 breaks</i>`;
  if (d1State.hasBreak) {
    if (h4Confirmed) {
      const h4Dir = h4BreakoutDirection || d1Bias || "";
      const h4Label = h4Dir
        ? h4Confirmed.type.replace(/^H4\s+/, `H4 ${h4Dir} `)
        : h4Confirmed.type;
      const __effH4Dir = (typeof hasCisdH4Conflict !== "undefined" && hasCisdH4Conflict && (h4CisdFallback === "BULLISH" || h4CisdFallback === "BEARISH")) ? h4CisdFallback : h4Dir; const __effLabel = __effH4Dir ? h4Confirmed.type.replace(/^H4\s+/, `H4 ${__effH4Dir} `) : h4Label; const __conflictTag = (typeof hasCisdH4Conflict !== "undefined" && hasCisdH4Conflict) ? ` <i>(CISD/swing override from ${h4Dir || h4BreakoutDirection})</i>` : ""; h4BreakLine = `${__effLabel} @ <b>${formatPrice(h4Confirmed.price)}</b> · ${formatBreakDate12h(h4Confirmed.datetime)}${__conflictTag}`;
    } else {
      h4BreakLine = `H4 break: <i>Watching for ${d1Bias} H4 breakout (external BO preferred)</i>`;
    }
  }
  
    let sequenceStatus;
  if (hasCisdH4Conflict) {
    sequenceStatus = `<b>Status: CONFLICTING — H4 CISD/swing is ${h4CisdFallback}, overriding ${h4BreakoutDirection} EBO (not confirmed)</b>`;
  } else if (isFullyAligned) {
    sequenceStatus =
      w1Bias === d1Bias
        ? `<b>Status: CONFIRMED ALIGNED (${alignedBias} W1 + D1 + H4) — look for entries</b>`
        : `<b>Status: NOT ALIGNED (W1/D1 mismatch)</b>`;
  } else if (h4BreakoutDirection && h4BreakoutDirection !== d1Bias) {
    sequenceStatus = `<b>Status: CONFLICTING — H4 breakout is ${h4BreakoutDirection}, while D1 is ${d1Bias} / W1 is ${w1Bias || "NEUTRAL"} (not confirmed)</b>`;
  } else if ((w1Bias==="BULLISH"||w1Bias==="BEARISH")&&(d1Bias==="BULLISH"||d1Bias==="BEARISH")&&w1Bias!==d1Bias) {
    sequenceStatus = `<b>Status: NOT ALIGNED — W1 (${w1Bias}) and D1 (${d1Bias}) disagree</b>`;
  } else if (h4Confirmed) {
    sequenceStatus = `<b>Status: H4 breakout (${h4BreakoutDirection}) confirmed, waiting for ${d1Bias} alignment</b>`;
  } else if ((d1Bias === "BULLISH" || d1Bias === "BEARISH") && w1Bias === "NEUTRAL") {
    sequenceStatus = isD1H4OnlyAligned
      ? `<b>Status: ALIGNED (D1 + H4 ${h4BreakoutDirection}, no W1 breakout) — bias active</b>`
      : `<b>Status: W1 NEUTRAL — ${d1Bias} D1 bias active, waiting for H4 (24h) alignment in ${d1Bias} direction</b>`;
  } else {
    sequenceStatus = `<b>Status: Waiting on full W1 > D1 > H4 sequence</b>`;
  }

  const fullMessage = [
    `${effectiveEmoji} <b>${storylineDir} STORYLINE —</b>`,
    `<b>${symbol} · W1 > D1 > H4</b>`,
    "",
    w1Summary,
    d1BreakLine,
    d1TapLine,
    h4BreakLine,
    "",
    sequenceStatus,
    "",
    weeklyTargetLine,
    dailyTargetLine,
    "",
    `Sent ${formatWatTimestamp()}`,
    "",
    "Not an entry signal — bias context only."
  ]
    .filter(line => line !== null && line !== undefined)
    .join("\n");

  const stageText = isFullyAligned
    ? `${alignedBias} W1+D1+H4 aligned`
    : h4BreakoutDirection
      ? `H4 ${h4BreakoutDirection} (vs D1 ${d1Bias})`
      : activeRetestTap
        ? "D1 tapped · watching H4"
        : d1State.latestBreak
          ? `D1 ${d1State.latestBreak.type} · awaiting tap`
          : "Awaiting D1 break";

  const compactLine = `${storylineEmoji} <b>${symbol}</b> · W1: <code>${w1Bias}</code> · D1: <code>${d1Bias}</code> · H4: <code>${h4BreakoutDirection || "NONE"}</code> (${stageText})`;

  return {
    symbol,
    w1Bias,
    d1Bias,
    h4Bias: h4BreakoutDirection || "NONE",
    h4BreakoutDirection,
    isFullyAligned: Boolean(!hasCisdH4Conflict && (isFullyAligned || isD1H4OnlyAligned)),
    alignedBias: hasCisdH4Conflict ? null : effectiveAlignedBias,
    weeklyTarget,
    dailyTarget,
        fullMessage,
    compactLine
  };
}
  
function extractPairFromText(text = "") {
  const cleaned = String(text).toUpperCase();
  const slashed = cleaned.match(/\b([A-Z]{3,5})\s*\/\s*([A-Z]{3,5})\b/);
  if (slashed) {
    return normalizeSymbol(`${slashed[1]}/${slashed[2]}`);
  }

  const knownCompact = [
    "BTCUSDT", "BTCUSD", "ETHUSD", "XAUUSD", "EURUSD", "GBPUSD",
    "USDJPY", "USDCHF", "AUDUSD", "USDCAD", "NZDUSD", "EURGBP",
    "EURJPY", "EURCHF", "EURAUD", "EURCAD", "EURNZD", "GBPJPY",
    "GBPCHF", "GBPAUD", "GBPCAD", "GBPNZD", "AUDJPY", "AUDCHF",
    "AUDCAD", "AUDNZD", "NZDJPY", "NZDCHF", "NZDCAD", "CADJPY",
    "CADCHF", "CHFJPY", "NDX", "DAX", "N225"
  ];

  for (const sym of knownCompact) {
        if (new RegExp(`\\b${sym}\\b`).test(cleaned)) {
      return normalizeSymbol(sym);
    }
  }
  return null;
}
    
async function buildWatchlistAlignmentOverview(chatId, title = "WATCHLIST MTF OVERVIEW") {
  const rows = await databaseRequest(
    `watchlist?chat_id=eq.${chatId}&is_active=eq.true&select=symbol`
  );

  if (!Array.isArray(rows) || rows.length === 0) {
    return (
      `<b>${escapeHtml(title)}</b>\n\n` +
      `Your watchlist is empty. Add pairs with <code>/add EURNZD</code> and I'll track W1, D1, and H4 alignment for you.`
    );
  }
  if (rows.length > 1) {
    await sendMessage(
      chatId,
      `Checking W1, D1, and H4 alignment across <b>${rows.length}</b> watchlist pairs...`
    );
  }
    const h4Aligned = [];
  const w1d1BaseOnly = [];
  const otherPairs = [];
  const seenSymbols = new Set();

  for (const r of rows) {
    const sym = normalizeSymbol(r.symbol);
    if (!sym || seenSymbols.has(sym)) continue;
    seenSymbols.add(sym);
    try {
      const rep = await getCachedStorylineReport(sym);
      const hasAlignedW1D1 =
        rep.w1Bias &&
        rep.d1Bias &&
        rep.w1Bias !== "NEUTRAL" &&
        rep.d1Bias !== "NEUTRAL" &&
        rep.w1Bias === rep.d1Bias;

            const hasAlignedH4 = Boolean(rep.isFullyAligned && rep.alignedBias);

      if (hasAlignedH4) {
        const alignBadge = rep.alignedBias === "BULLISH" ? "🟢" : "🔴";
        h4Aligned.push(`• ${alignBadge} <b>${escapeHtml(sym)}</b> — <code>${rep.alignedBias}</code> (W1 + D1 + H4 aligned)`);
      } else if (hasAlignedW1D1) {
        w1d1BaseOnly.push(`• <b>${escapeHtml(sym)}</b> — <code>${rep.d1Bias}</code> (W1 + D1 base · watching H4)`);
      } else {
        otherPairs.push(rep.compactLine);
      }
    } catch (err) {
      otherPairs.push(`⚠️ <b>${escapeHtml(sym)}</b> · <i>Couldn't load right now</i>`);
    }
  }

  const sections = [`<b>${escapeHtml(title)}</b>`];

  if (h4Aligned.length > 0) {
    sections.push(`<b>✅ H4 Confirmed (Same Direction):</b>\n${h4Aligned.join("\n")}`);
  }
  if (w1d1BaseOnly.length > 0) {
    sections.push(`<b>📊 W1 + D1 Base (Watching H4):</b>\n${w1d1BaseOnly.join("\n")}`);
  }
  if (otherPairs.length > 0) {
    sections.push(`<b>Other Watchlist Pairs:</b>\n${otherPairs.join("\n")}`);
  }

  sections.push(`<i>Not an entry signal — bias & alignment context only.</i>`);
  return sections.join("\n\n");
}

let lastWeeklyRunKey = "";
let lastDailyFiveAmRunKey = "";
let lastDailyPmRunKey = "";
let notifiedWatchlistAligned = new Set();

function resetDailyAlignedState() {
  notifiedWatchlistAligned.clear();
}

async function runScheduledBotJobs(targetChatId) {
  const wat = getWatParts();
  if (!wat) return;

  const { weekday, year, month, day, hours24, minutes } = wat;
  const dateKey = `${year}-${month}-${day}`;
  const isWeekendWatDay = weekday === "Sat" || weekday === "Sun";

  // 1. Sunday 3:00 PM WAT: full 37-pair scan disabled (crypto-only on weekends)
  if (weekday === "Sun" && hours24 === 15) {
    const weeklyKey = `weekly-${dateKey}`;
    if (lastWeeklyRunKey !== weeklyKey) {
      lastWeeklyRunKey = weeklyKey;
      console.log(`Skipped Sunday W1+D1 full scan for ${dateKey} (WAT) — crypto-only weekend mode`);
    }
  }

  // 2a. Daily 7:00 AM WAT scan trigger disabled (handled by 4H-close consolidated scan)


void runTargetedH4PullbackCheck(async(sym)=>{const c=await getMarketCandles(sym,"4h",60);if(!Array.isArray(c)||c.length<10)return null;const st=detectDailyStructure(c);return{h4Bias:st&&st.direction||null,close:c[c.length-1].close,candles:c};});

  if (__newsTickInFlight || isHolidayPausedWat()) return;
__newsTickInFlight = true;
try{const hm=getWatHourMinute();const todayKey=getWatDateString(0);(async()=>{const list=[];if(process.env.NEWS_CHAT_ID)list.push(...String(process.env.NEWS_CHAT_ID).split(",").map(x=>x.trim()).filter(Boolean));if(typeof getActiveTargetChatIds==="function"){try{const r=await getActiveTargetChatIds();if(Array.isArray(r))list.push(...r);}catch(e){console.warn("[NEWS TARGETS] getActiveTargetChatIds err:",e?.message||e);}}if(!list.length&&typeof getAllBroadcastChatIds==="function"){try{const r=await getAllBroadcastChatIds();if(Array.isArray(r))list.push(...r);}catch(e){console.warn("[NEWS TARGETS] getAllBroadcastChatIds err:",e?.message||e);}}if(!list.length&&typeof BROADCAST_CHAT_ID!=="undefined"&&BROADCAST_CHAT_ID)list.push(BROADCAST_CHAT_ID);const targets=[...new Set(list.map(String).filter(id=>id&&id!=="-1002239723887"))];if(!targets.length){console.warn("[NEWS TICK] No target chat IDs resolved for",todayKey,hm);return;}const run=async(mode,tag,slotKey,slotVal)=>{let ok=0;for(const id of targets){try{if(typeof sendRedFolderDigest==="function"){await sendRedFolderDigest(mode,id);}else{console.error(tag,"missing sendRedFolderDigest helper; skipping Telegram fallback for",id);continue;}ok++;}catch(e){const d=e?.response?.data?.description||e?.message||e;console.error(tag,id,d);}await new Promise(r=>setTimeout(r,1500));}console.log(tag,"done:",{ok,total:targets.length,slotVal});if(ok>0&&slotKey)lastNewsDigestSlot[slotKey]=slotVal;};const __watNow=new Date(new Date().toLocaleString("en-US",{timeZone:"Africa/Lagos"})),__dow=__watNow.getDay(),__nextKey=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Lagos"}).format(new Date(Date.now()+86400000)),wr=getWatWeekRange();if(__dow===0&&hm.hour===18&&hm.minute<=15&&lastNewsDigestSlot.weekly!==wr.start){await run("week","[NEWS WEEKLY]","weekly",wr.start);}if(__dow>=1&&__dow<=5&&hm.hour===7&&hm.minute<=15&&lastNewsDigestSlot.morning!==todayKey){await run("today","[NEWS 07:00]","morning",todayKey);}if(__dow>=1&&__dow<=4&&hm.hour===18&&hm.minute<=15&&lastNewsDigestSlot.evening!==__nextKey){await run("tomorrow","[NEWS 18:00]","evening",__nextKey);}})().catch(e=>console.error("[NEWS TICK ASYNC]",e?.message||e)).finally(()=>{__newsTickInFlight=false;});}catch(e){__newsTickInFlight=false;console.error("[NEWS TICK]",e&&e.message||e);}
// 2b. Daily 7:00 PM WAT scan trigger disabled (handled by 4H-close consolidated scan)
}

 const sentNews30mReminders=new Set();function parseFfEventMs(ev){const raw=ev?.date??ev?.timestamp??ev?.time;if(typeof raw==="number"&&Number.isFinite(raw))return raw<1e12?raw*1000:raw;const ms=Date.parse(String(raw||"").trim());return Number.isFinite(ms)?ms:null;}async function refreshFfNewsCacheIfNeeded(){const now=Date.now();if(!__ffNewsCache.items.length||now-__ffNewsCache.ts>30*60*1000){const res=await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json",{headers:{"User-Agent":"Mozilla/5.0"}});if(!res.ok)throw new Error("FF calendar HTTP "+res.status);const data=await res.json();__ffNewsCache={ts:now,items:Array.isArray(data)?data:[]};}return __ffNewsCache.items;}async function checkAndSend30mNewsReminders(targets){const items=await refreshFfNewsCacheIfNeeded();const now=Date.now();for(const ev of items){if(!ev||String(ev.impact||"").toLowerCase()!=="high")continue;const eventMs=parseFfEventMs(ev);if(!eventMs)continue;const minsLeft=(eventMs-now)/60000;if(minsLeft>31||minsLeft<28)continue;const title=String(ev.title||"Economic News").trim();const ccy=String(ev.country||"").trim();const key=eventMs+"|"+ccy+"|"+title;if(sentNews30mReminders.has(key))continue;sentNews30mReminders.add(key);const watTime=new Intl.DateTimeFormat("en-NG",{timeZone:"Africa/Lagos",hour:"numeric",minute:"2-digit",hour12:true}).format(new Date(eventMs));const parts=["⏰ <b>NEWS IN 30 MINUTES</b>",ccy?"<b>Currency:</b> "+ccy:null,"<b>Event:</b> "+title,"<b>Time:</b> "+watTime+" WAT",(ev.forecast||ev.previous)?"<b>F/P:</b> "+(ev.forecast||"-")+" / "+(ev.previous||"-"):null].filter(Boolean).join("\n");const list=Array.isArray(targets)&&targets.length?targets:[];for(const id of list){try{await sendMessageWithRetry(id,parts,{},2);}catch(e){console.warn("[NEWS 30M]",id,e?.message||e);}await new Promise(r=>setTimeout(r,1200));}}}
let __ffNewsCache = { ts: 0, items: [] }; async function sendRedFolderDigest(mode, chatId) {   const now = Date.now();   if (!__ffNewsCache.items.length || now - __ffNewsCache.ts > 30 * 60 * 1000) {     const res = await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json", {       headers: { "User-Agent": "Mozilla/5.0" }     });     if (!res.ok) { if (__ffNewsCache.items.length) { console.warn("FF calendar HTTP " + res.status + ", using cached items"); return __ffNewsCache.items; } throw new Error("FF calendar HTTP " + res.status); }     const data = await res.json();     __ffNewsCache = { ts: now, items: Array.isArray(data) ? data : [] };   }    const fmtDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(d);   const fmtTime = (d) => new Intl.DateTimeFormat("en-NG", {     timeZone: "Africa/Lagos", hour: "numeric", minute: "2-digit", hour12: true   }).format(d);   const fmtDay = (d) => new Intl.DateTimeFormat("en-NG", {     timeZone: "Africa/Lagos", weekday: "short", month: "short", day: "numeric"   }).format(d);    const todayKey = fmtDate(new Date());   const tomorrowKey = fmtDate(new Date(Date.now() + 86400000));    const red = __ffNewsCache.items.filter((ev) => {     if (!ev || String(ev.impact || "").toLowerCase() !== "high") return false;     const d = new Date(ev.date);     if (Number.isNaN(d.getTime())) return false;     const key = fmtDate(d);     if (mode === "today") return key === todayKey;     if (mode === "tomorrow") return key === tomorrowKey;     return true;   });    const title = mode === "week"     ? "Red Folder News — This Week (" + fmtDay(new Date()) + ", WAT)"     : mode === "tomorrow"       ? "Red Folder News — Tomorrow (" + fmtDay(new Date(Date.now() + 86400000)) + ", WAT)"       : "Red Folder News — Today (" + fmtDay(new Date()) + ", WAT)";    const lines = red.map((ev) => {     const d = new Date(ev.date);     const when = mode === "week" ? fmtDay(d) + " " + fmtTime(d) : fmtTime(d);     const fcast = ev.forecast ? " | F: " + ev.forecast : "";     const prev = ev.previous ? " | P: " + ev.previous : "";     return "• " + when + " — " + ev.country + " " + ev.title + fcast + prev;   });    const msg = [title, "", ...(lines.length ? lines : ["No high-impact economic releases scheduled.\nMarket status: New Year's Day — global bank & exchange holidays (AUD, CAD, CHF, CNY, EUR, GBP, JPY, NZD, USD)."])].join("\n");   if (typeof sendMessageWithRetry === "function") {     await sendMessageWithRetry(chatId, msg, {}, 2);   } else {     throw new Error("sendMessageWithRetry missing");   } } 
function resetAiSession(chatId){if(typeof aiChatSessions!=="undefined")aiChatSessions.delete(String(chatId));}


let __runtimeBotUsername=process.env.BOT_USERNAME||"",__runtimeBotUserId=process.env.BOT_USER_ID?Number(process.env.BOT_USER_ID):null;
async function ensureBotIdentity(){if(__runtimeBotUsername&&__runtimeBotUserId)return{username:__runtimeBotUsername,id:__runtimeBotUserId};try{const t=typeof BOT_TOKEN!=="undefined"?BOT_TOKEN:"";if(t){const r=await fetch("https://api.telegram.org/bot"+t+"/getMe"),d=await r.json();if(d&&d.ok&&d.result){__runtimeBotUsername=d.result.username||__runtimeBotUsername;__runtimeBotUserId=d.result.id||__runtimeBotUserId;}}}catch(_){}return{username:__runtimeBotUsername,id:__runtimeBotUserId};}
function isBotMentionedInMessage(msg,u="",id=null){const cu=String(u||"").replace(/^@/,"").toLowerCase(),txt=String(msg?.text||msg?.caption||""),ents=Array.isArray(msg?.entities)?msg.entities:Array.isArray(msg?.caption_entities)?msg.caption_entities:[];for(const e of ents){if(e.type==="mention"&&cu&&txt.slice(e.offset,e.offset+e.length).toLowerCase()==="@"+cu)return true;if(e.type==="text_mention"&&id&&e.user?.id===id)return true;if(e.type==="bot_command"&&cu&&txt.slice(e.offset,e.offset+e.length).toLowerCase().endsWith("@"+cu))return true;}if(cu&&txt.toLowerCase().includes("@"+cu))return true;if(id&&msg?.reply_to_message?.from?.id===id)return true;return false;}
function buildStorylineInlineKeyboard(symbol){const u=encodeURIComponent(String(symbol||"GBPUSD"));return{inline_keyboard:[[{text:"D1 Struct",callback_data:"x:struct:"+u},{text:"30M Entry",callback_data:"x:entry:"+u}]]};}
function sanitizeStorylineTargets(bias,w,d){return{w:w||null,d:d||null};}
async function handleNaturalConversation(chatId, rawText) {
  const text = String(rawText || "").trim();
  const lower = text.toLowerCase();

  if (text === "/reset" || lower === "reset chat" || lower === "clear ai") { resetAiSession(chatId); await sendMessage(chatId, "🧹 AI chat memory cleared. Fresh context started."); return true; }


  const mentionedPair = extractPairFromText(text);
  if (mentionedPair) {
    await sendMessage(
      chatId,
      `Checking <b>${escapeHtml(mentionedPair)}</b> across W1, D1, and H4 for you...`
    );
    const report = await getCachedStorylineReport(mentionedPair);
    await sendMessage(chatId, report.fullMessage, buildStorylineInlineKeyboard(mentionedPair));
    return true;
  }
  if (
    lower.includes("trading today") ||
    lower.includes("trading this day") ||
    lower.includes("what are we trading today") ||
    lower.includes("what pair are we trading today") ||
    lower.includes("which pair are we trading today") ||
    lower.includes("which pair are we trading this day")
  ) {
    const todayPlan = await buildTradingPlanByScope(chatId, "today");
    await sendMessage(chatId, todayPlan);
    return true;
  }

  if (
    lower.includes("trading for the week") ||
    lower.includes("trading this week") ||
    lower.includes("setups for the week") ||
    lower.includes("weekly setup") ||
    lower.includes("what are we trading") ||
    lower.includes("which pair are we trading this week")
  ) {
    const weekPlan = await buildTradingPlanByScope(chatId, "week");
    await sendMessage(chatId, weekPlan);

    if (!isMarketScannerRunning) {
      await sendMessage(
        chatId,
        `I'm also scanning broader pairs now for clean <b>W1 + D1 breakout</b> setups in the same direction.`
      );
      runPacedMarketScan({
        targetCount: MARKET_SCAN_TARGET_COUNT,
        paceMs: MARKET_SCAN_PAIR_DELAY_MS,
        chatIds: [chatId],
        triggerLabel: "WEEKLY MARKET SCAN",
        allowWeekend: true
      }).catch(err => console.error("Chat weekly scan error:", err.message));
    }
    return true;
  }
  
  if (
    lower.includes("4h") ||
    lower.includes("h4") ||
    lower.includes("breakout") ||
    lower.includes("confirmed") ||
    lower.includes("summary")
  ) {
    const overview = await buildWatchlistAlignmentOverview(chatId, "H4 & ALIGNMENT SUMMARY");
    await sendMessage(chatId, overview);
    return true;
  }

  if (
    /^(yo|hey|hi|hello|bro|boss|man|sup|good morning|good afternoon|good evening)\b/i.test(lower) ||
    lower.includes("how are you") ||
    lower.includes("what can you do") ||
    lower.includes("help")
  ) {
    try{const aiReply=await askGeminiFallback(chatId,text);if(aiReply){await sendMessage(chatId,typeof escapeHtml==="function"?escapeHtml(aiReply):aiReply);return true;}}catch(err){console.error("[AI CHAT]",err&&err.message||err);}
    await sendMessage(
      chatId,
      `I'm locked in, bro. Ask me things like <i>"what are we trading for the week?"</i>, <i>"any 4h breakout yet?"</i>, or <i>"check eurnzd"</i>, and I'll break down the W1, D1, and H4 picture for you.`
    );
    return true;
  }

  if (lower.includes("watchlist")) {
    const pairs = await databaseRequest(
      `watchlist?chat_id=eq.${chatId}&select=symbol,is_active`
    );

    if (!pairs.length) {
      await sendMessage(chatId, "Your watchlist is empty. Add pairs with <code>/add EURUSD</code>.");
      return true;
    }

    const list = pairs
      .map(pair => `${pair.is_active ? "🟢" : "⏸"} ${pair.symbol}`)
      .join("\n");

    await sendMessage(chatId, `<b>YOUR WATCHLIST</b>\n\n${list}`);
    return true;
  }

  if (lower.includes("status")) {
    const uptimeMins = Math.floor(process.uptime() / 60);
    const monitorState = isMonitorRunning || isCycleRunning ? "Scanning" : "Idle";
    await sendMessage(
      chatId,
      `🟢 <b>DEE SM SLK BOT — ONLINE</b>\n\n` +
        `• Uptime: <code>${uptimeMins} mins</code>\n` +
        `• Monitor: <code>${monitorState}</code>`
    );
    return true;
  }

  try{const reply=await askGeminiFallback(chatId,text);if(reply){await sendMessage(chatId,typeof escapeHtml==="function"?escapeHtml(reply):reply);return true;}}catch(err){console.error("[AI CHAT]",err&&err.message||err);}
    await sendMessage(
    chatId,
    `I'm on deck—send a pair like <code>EURUSD</code>, ask <i>"which pair are we trading today?"</i> or <i>"which pair are we trading this week?"</i>, or use <code>/help</code>.`
  );
  return true;
}

async function buildTradingPlanByScope(chatId, scope = "today") {
  const rows = await databaseRequest(
    `watchlist?chat_id=eq.${chatId}&is_active=eq.true&select=symbol`
  );

  if (!Array.isArray(rows) || rows.length === 0) {
    return `Your watchlist is empty. Add pairs with <code>/add EURUSD</code>.`;
  }

  if (rows.length > 1) {
    await sendMessage(
      chatId,
      scope === "week"
        ? `Checking weekly + daily breakout pairs across <b>${rows.length}</b> watchlist pairs...`
        : `Checking daily breakout + H4 confirmation across <b>${rows.length}</b> watchlist pairs...`
    );
  }

  const matched = [];

  for (const r of rows) {
    const sym = normalizeSymbol(r.symbol);
    try {
      const rep = await getCachedStorylineReport(sym);
      const hasAlignedW1D1 =
        (rep.w1Bias === "BULLISH" || rep.w1Bias === "BEARISH") &&
        rep.w1Bias === rep.d1Bias;

      const h4ConfirmsD1 =
        (rep.d1Bias === "BULLISH" || rep.d1Bias === "BEARISH") &&
        rep.h4BreakoutDirection === rep.d1Bias;

      if (scope === "week") {
        if (hasAlignedW1D1) {
          const tag = rep.isFullyAligned
            ? `✅ W1 + D1 + H4 ${rep.d1Bias}`
            : `📊 W1 + D1 ${rep.d1Bias} (H4: ${rep.h4BreakoutDirection || "waiting"})`;
          matched.push(`• <b>${escapeHtml(sym)}</b> — ${tag}`);
        }
      } else {
        if (h4ConfirmsD1) {
          const tag = rep.isFullyAligned
            ? `✅ CONFIRMED (${rep.d1Bias} W1 + D1 + H4)`
            : `⚡ H4 confirmed ${rep.d1Bias} D1 breakout (W1: ${rep.w1Bias})`;
          matched.push(`• <b>${escapeHtml(sym)}</b> — ${tag}`);
        }
      }
    } catch (err) {
      matched.push(`⚠️ <b>${escapeHtml(sym)}</b> · <i>Couldn't load right now</i>`);
    }
  }

  if (scope === "week") {
    return matched.length
      ? `<b>THIS WEEK'S PAIRS (W1 + D1 BREAKOUT)</b>\n\n${matched.join("\n")}\n\n<i>Bias & structure context only.</i>`
      : `<b>THIS WEEK'S PAIRS (W1 + D1 BREAKOUT)</b>\n\nNo watchlist pairs currently show aligned W1 + D1 breakout bias.`;
  }

  return matched.length
    ? `<b>TODAY'S PAIRS (H4 CONFIRMED D1 BREAKOUT)</b>\n\n${matched.join("\n")}\n\n<i>Only showing pairs where H4 confirmed the D1 breakout direction.</i>`
    : `<b>TODAY'S PAIRS (H4 CONFIRMED D1 BREAKOUT)</b>\n\nNo watchlist pairs currently have H4 confirming the D1 breakout direction.`;
}

function formatRiskCalculationReply(parts = []) {
  const balance = Number(parts[1]);
  const riskPct = Number(parts[2]);
  const stopPips = Number(parts[3]);
  const pipValuePerStandardLot = Number(parts[4]) > 0 ? Number(parts[4]) : 10;

  if (
    !Number.isFinite(balance) || balance <= 0 ||
    !Number.isFinite(riskPct) || riskPct <= 0 ||
    !Number.isFinite(stopPips) || stopPips <= 0
  ) {
    return (
      `<b>⚖️ RISK & POSITION SIZE HELPER</b>\n\n` +
      `Usage: <code>/risk [balance] [risk%] [stopPips]</code>\n` +
      `Example: <code>/risk 1000 1 25</code>\n` +
      `<i>Optional 4th value: USD per pip for 1.00 lot (defaults to $10).</i>`
    );
  }

  const riskAmount = (balance * riskPct) / 100;
  const standardLots = riskAmount / (stopPips * pipValuePerStandardLot);
  const miniLots = standardLots * 10;
  const microLots = standardLots * 100;

  return (
    `<b>⚖️ RISK & POSITION SIZE PLAN</b>\n\n` +
    `• Account: <code>$${balance.toFixed(2)}</code>\n` +
    `• Max Risk (<code>${riskPct}%</code>): <b><code>$${riskAmount.toFixed(2)}</code></b>\n` +
    `• Stop Distance: <code>${stopPips} pips</code>\n\n` +
    `<b>Suggested Size (at ~$${pipValuePerStandardLot}/pip per 1.00 lot):</b>\n` +
    `• Standard Lots: <b><code>${standardLots.toFixed(2)}</code></b>\n` +
    `• Mini Lots: <code>${miniLots.toFixed(2)}</code>\n` +
    `• Micro Lots: <code>${microLots.toFixed(2)}</code>\n\n` +
    `<i>Verify exact pair pip value & spread on your chart before placing orders.</i>`
  );
}

function getAlignmentGuidanceLine({ w1Bias, d1Bias, hasConfirmation }) {
  const w = String(w1Bias || "NEUTRAL").toUpperCase();
  const d = String(d1Bias || "NEUTRAL").toUpperCase();

  if (hasConfirmation && w !== "NEUTRAL" && w === d) {
    return `✅ <b>Alignment:</b> W1 & D1 aligned (${w}) with confirmation — stay calm, verify candle close & risk.`;
  }
  if (w === "NEUTRAL" || d === "NEUTRAL" || w !== d) {
    return `🛑 <b>Sit-On-Hands Mode:</b> Mixed/unaligned structure (W1: ${w}, D1: ${d}) — no rush to force a trade.`;
  }
  return `⏳ <b>Waiting Mode:</b> Bias is ${d}, waiting for clean level tap & confirmed close.`;
}

// =====================================
// HOME & TELEGRAM WEBHOOK (PART 1)
// =====================================

app.get("/", (req, res) => {
  res.send("DEE SM SLK BOT is running.");
});

async function getAllBroadcastChatIds() {
  const ids = new Set();

  for (const table of ["bot_users", "watchlist"]) {
    try {
      const rows = await databaseRequest(`${table}?select=chat_id`);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const parsed = Number(r.chat_id);
          if (Number.isSafeInteger(parsed) && parsed !== 0) {
            ids.add(parsed);
          }
        }
      }
    } catch (err) {
      // Safe fallback if an optional table is absent
    }
  }

  return [...ids];
}
app.post("/webhook", async (req, res) => {
  res.sendStatus(200);

  let chatId = null;

  try {
            const callbackQuery = req.body?.callback_query;
    if (callbackQuery && callbackQuery.data) {
      chatId = parseChatId(callbackQuery.message.chat.id);
      rememberChatId(chatId);
      
      if (String(callbackQuery.data).startsWith("cfg:")) {
        const [, toggleKey] = String(callbackQuery.data).split(":");
        const current = await getAlertSettings(chatId);

        if (toggleKey in current) {
          const updated = await saveAlertSettings(chatId, {
            ...current,
            [toggleKey]: !current[toggleKey]
          });
          await answerCallbackQuery(
            callbackQuery.id,
            `${toggleKey}: ${updated[toggleKey] ? "ON" : "OFF"}`
          );
          await sendMessage(
            chatId,
            formatAlertsMenuText(updated),
            buildAlertsKeyboard(updated)
          );
        }
        return;
      }

      const [, action, rawSym] = String(callbackQuery.data).split(":");
      const symbol = normalizeSymbol(rawSym);
      
      if (action === "struct") {
        const rawD1 = await getMarketCandles(symbol, "1day", 150);
        d1Candles = filterCompletedDailyCandles(rawD1).candles;
        const d1 = detectDailyStructure(d1Candles);
        await sendMessage(
          chatId,
          `<b>${symbol} — D1 STRUCTURE SNAPSHOT</b>\n` +
            `Bias: <b>${d1.direction}</b>\n` +
            `LL: ${d1.bearishLL ? `${d1.bearishLL.date} @ ${formatPrice(d1.bearishLL.level)}` : "Not confirmed"}\n` +
            `Protected LH: ${d1.protectedLH ? `${d1.protectedLH.date} @ ${formatPrice(d1.protectedLH.level)}` : "Not formed"}`
        );
        return;
      }

       if (action === "entry") {
  const [storylineReport, rawH4, rawM30] = await Promise.all([
    getCachedStorylineReport(symbol),
    getMarketCandles(symbol, "4h", 150),
    getMarketCandles(symbol, "30min", 150)
  ]);

  const activeBias =
    storylineReport?.d1Bias && storylineReport.d1Bias !== "NEUTRAL"
      ? storylineReport.d1Bias
      : storylineReport?.w1Bias && storylineReport.w1Bias !== "NEUTRAL"
      ? storylineReport.w1Bias
      : null;

  const fullMsg = storylineReport?.fullMessage || "";
  const hasD1Tap = fullMsg.includes("D1 tap (");

  const tapMatch = fullMsg.match(/D1 tap \([^)]+\) @ .*? · ([^\n<]+)/);
  let d1TapDate = null;
  if (tapMatch) {
    const rawTapStr = tapMatch[1].replace(/\(developing D1\)/i, "").trim();
    const dateOnlyMatch = rawTapStr.match(/^(\d{4}-\d{2}-\d{2})/);
    d1TapDate = dateOnlyMatch ? dateOnlyMatch[1] : rawTapStr;
  }

  const entryCheck = detectH4TapAndM30Breakout(rawH4, rawM30, activeBias, {
    isH4Active: hasD1Tap,
    d1TapDatetime: d1TapDate,
    maxH4AgeCandles: 40
  });

  if (entryCheck.status === "H4_NOT_ACTIVE") {
    await sendMessage(
      chatId,
      `<b>${symbol} — CONFIRMATION ENTRY (30M)</b>\n\n` +
        `🔒 <i>H4 is not active yet — waiting for D1 break & key-level tap first.</i>`
    );
    return;
  }

  const h4EboText = entryCheck.h4Ebo
    ? `✅ H4 External BO (${activeBias}) @ <b>${formatPrice(entryCheck.h4Ebo.close)}</b> · ${formatBreakDate12h(entryCheck.h4Ebo.date)}`
    : `⏳ H4 External BO (${activeBias}): <i>Waiting for H4 body close beyond prior swing after D1 tap</i>`;

  const h4TapText = entryCheck.h4Tap
    ? `✅ H4 Tap (${entryCheck.h4Tap.label}) @ <b>${formatPrice(entryCheck.h4Tap.price)}</b> · ${formatBreakDate12h(entryCheck.h4Tap.datetime)}`
    : entryCheck.h4Ebo
    ? `⏳ H4 Tap: <i>Waiting for tap into H4 EBO / key level</i>`
    : `🔒 H4 Tap: <i>Locked until H4 external BO</i>`;

  const m30Text = entryCheck.m30Breakout
    ? `✅ <b>30M Breakout (${entryCheck.m30Breakout.direction})</b> broke <b>${formatPrice(entryCheck.m30Breakout.level)}</b> · closed <b>${formatPrice(entryCheck.m30Breakout.close)}</b> (${formatBreakDate12h(entryCheck.m30Breakout.datetime)})`
    : entryCheck.h4Tap
    ? `⏳ <b>30M Breakout (${activeBias}):</b> <i>Watching 30m body closes after H4 tap</i>`
    : `🔒 <b>30M Breakout:</b> <i>Available once H4 external BO & H4 tap occur</i>`;

  const _targets = sanitizeStorylineTargets(storylineReport?.bias, storylineReport?.weeklyTarget, storylineReport?.dailyTarget);
  const targetSummaryLines = [
    _targets.w
      ? `🎯 <b>Weekly Target (${_targets.w.label}):</b> ${formatPrice(_targets.w.price)}`
      : null,
    _targets.d
      ? `📍 <b>Daily Intraday Target (${_targets.d.label}):</b> ${formatPrice(_targets.d.price)}`
      : null
  ].filter(Boolean);

  const targetBlock = targetSummaryLines.length
    ? `\n\n${targetSummaryLines.join("\n")}`
    : "";

  await sendMessage(
    chatId,
    `<b>${symbol} - CONFIRMATION ENTRY (30M)</b>\n\n` +
      `${h4EboText}\n` +
      `${h4TapText}\n` +
      `${m30Text}${targetBlock}\n\n` +
      `<i>Not an entry signal - verify candle close & risk on chart.</i>`
  );
          return;
      }
    }
    
        const message = req.body?.message;
    if (!message || !message.text) return;

    chatId = parseChatId(message.chat.id);
    rememberChatId(chatId);
    console.log("[WEBHOOK_CHAT]", chatId, message.from?.username || "");

const __chatType=message?.chat?.type,__isGroupChat=__chatType==="group"||__chatType==="supergroup",__msgText=String(message?.text||message?.caption||"").trim(),__isSlashCmd=__msgText.startsWith("/");if(__isGroupChat&&!__isSlashCmd){const __bi=await ensureBotIdentity();if(!isBotMentionedInMessage(message,__bi.username,__bi.id))return;}

    const parts = message.text.trim().split(/\s+/);
      
    let command = parts[0].split("@")[0].toLowerCase();
let argument = parts[1];
    
            if (command === "/start") {
      await sendMessage(
        chatId,
        `<b>Welcome to DEE SM SLK BOT — what's on your radar?</b>\n\n` +
          `- <b>Weekly focus</b> – use <code>/weekly</code> to see last week's saved events.\n` +
          `- <b>Market reads</b> – use <code>/check GBPUSD</code> for W1, D1 & H4 structure, key levels, and EBOs.\n` +
          `- <b>Watchlist</b> – use <code>/add</code>, <code>/remove</code>, or <code>/watchlist</code> to manage your pairs.\n` +
          `- <b>Monitor control</b> – use <code>/pause</code> or <code>/resume</code> to toggle automated scans.\n\n` +
        `- <b>Find pairs now</b> – use <code>/scan</code> to scan markets for W1 + D1 breakout setups.\n` +
          `<i>BIAS ≠ ENTRY — market context only, not an entry signal.</i>\n\n` +
        `Type <code>/help</code> anytime to see all commands or run <code>/check GBPUSD</code> to start.`
      );
      return;
            }
    
    if (command === "/help") {
  await sendMessage(
    chatId,
    `<b>BOT COMMANDS</b>\n\n` +
      `/add GBPUSD EURUSD - Add one or more pairs\n` +
      `/remove GBPUSD - Remove a pair\n` +
      `/clearwatchlist - Delete full watchlist\n` +
      `/watchlist - View pairs\n` +
      `/check GBPUSD - Check W1/D1/H4 & EBOs\n` +
      `/bias [PAIR] - Check W1, D1 & H4 bias\n` +
      `/alerts - Toggle alert filters\n` +
      `/pause - Pause monitoring\n` +
      `/resume - Resume monitoring\n` +
      `/weekly - Previous week's events\n` +
      `/scan - Scan pairs for W1 + D1 setups\n` +
      `/risk [bal] [risk%] [pips] - Position size helper\n` +
      `/status - Bot status`
  );
  return;
    }
    
    if (command === "/alerts") {
  const settings = await getAlertSettings(chatId);
  await sendMessage(chatId, formatAlertsMenuText(settings), buildAlertsKeyboard(settings));
  return;
    }
    
    if (command === "/status") {
  const uptimeMins = Math.floor(process.uptime() / 60);
  await sendMessage(
    chatId,
    `🟢 <b>DEE SM SLK BOT — ONLINE</b>\n\n` +
      `• Uptime: <code>${uptimeMins} mins</code>`
  );
  return;
}
    if (command === "/broadcast") {
  const textToSend = message.text.trim().replace(/^\/broadcast(?:@\S+)?\s*/i, "");
  if (!textToSend) {
    await sendMessage(chatId, "Usage: <code>/broadcast Your message here</code>");
    return;
  }

  const recipients = await getAllBroadcastChatIds();
  if (!recipients.length) {
    await sendMessage(chatId, "No recipients found.");
    return;
  }

  let sentCount = 0;
  let failedCount = 0;

  for (const targetId of recipients) {
    try {
      await sendMessage(targetId, escapeHtml(textToSend));
      sentCount += 1;
    } catch (err) {
      failedCount += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  await sendMessage(chatId, `Sent: <b>${sentCount}</b> · Failed: <b>${failedCount}</b>`);
  return;
    }
    
        if (command === "/risk") {
      await sendMessage(chatId, formatRiskCalculationReply(parts));
      return;
        }
    
      if (command === "/scan") {
    const scanActor = message;
    if (!isAdminUser(scanActor)) {
      await sendMessage(chatId, "Manual full scans are restricted to admin only.");
      return;
    }
          
      if (isMarketScannerRunning) {
        await sendMessage(
          chatId,
          "⏳ A market scan is already in progress. Please wait a moment for the results."
        );
        return;
      }

      await sendMessage(
        chatId,
        `🔍 <b>Starting Market Scan...</b>\n` +
          `Scanning for W1 close/key-level setups with aligned D1 breakouts.\n` +
          `<i>This runs paced to protect API limits—matching pairs will arrive one by one.</i>`
      );

      runPacedMarketScan({
        targetCount: MARKET_SCAN_TARGET_COUNT,
        paceMs: MARKET_SCAN_PAIR_DELAY_MS,
        chatIds: [chatId],
        triggerLabel: "MARKET SCAN",
        allowWeekend: true
      }).catch(err => {
        console.error("Manual /scan error:", err.message);
      });

      return;
    }
    
        if (command === "/bias" || command === "/bais") {
  if (argument) {
    const symbol = normalizeSymbol(argument);
    const actorId = message?.from?.id ?? chatId;
    
    let report = getCachedBiasReport(symbol);
    if (!report) {
      const quota = checkNonAdminLiveBiasQuota(actorId);
      if (!quota.allowed) {
        await sendMessage(chatId, quota.reason);
        return;
      }
      await sendMessage(chatId, `Checking <b>${symbol}</b> W1, D1 & H4 structure...`);
      report = await getCachedStorylineReport(symbol);
      setCachedBiasReport(symbol, report);
    }

    biasReportCache.delete(symbol); if (typeof reportCache !== "undefined") reportCache.delete(symbol); report = await buildStorylineReport(symbol); setCachedBiasReport(symbol, report);
    const guidance = getAlignmentGuidanceLine({
      w1Bias: report?.w1Bias,
      d1Bias: report?.d1Bias,
      hasConfirmation: Boolean(report?.fullMessage && report.fullMessage.length > 0),
    });
          await sendMessage(
        chatId,
        `${report.fullMessage}\n\n${guidance}`,
        buildStorylineInlineKeyboard(symbol)
      );
      return;
  }
    const activePairs = await databaseRequest(
  `watchlist?chat_id=eq.${chatId}&is_active=eq.true`
);
if (!activePairs || activePairs.length === 0) {
  await sendMessage(chatId, "Your watchlist is empty. Add a pair first.");
  return;
}
      await sendMessage(
        chatId,
        `📊 <b>Scanning Bias (${activePairs.length} active pair${activePairs.length > 1 ? "s" : ""})...</b>`
      );

      const lines = [];
      for (const item of activePairs) {
        const sym = normalizeSymbol(item.symbol);
        try {
          const report = await getCachedStorylineReport(sym);
          lines.push(report.compactLine);
        } catch (err) {
          lines.push(`⚠️ <b>${sym}</b> · <i>Data error (${err.message})</i>`);
        }
      }

      await sendMessage(
        chatId,
        `<b>WATCHLIST BIAS SUMMARY</b>\n\n` +
          `${lines.join("\n")}\n\n` +
          `<i>Not an entry signal — bias context only.</i>`
      );
      return;
    }
    
        if (command === "/add") {
  const rawList = message.text.trim().replace(/^\/\w+(?:@\S+)?\s*/i, "");
  const rawTokens = rawList
    .split(/[\s,;\n]+/)
    .map(t => t.trim())
    .filter(Boolean);

  if (!rawTokens.length) {
    await sendMessage(chatId, "Example: <code>/add EURUSD GBPUSD XAUUSD</code> or <code>/add EUR/USD, BTC/USD</code>");
    return;
  }

  const symbols = [...new Set(rawTokens.map(normalizeSymbol).filter(Boolean))];
  const existing = await databaseRequest(
    `watchlist?chat_id=eq.${chatId}&select=symbol,is_active`
  );
  const existingMap = new Map(
    (Array.isArray(existing) ? existing : []).map(r => [normalizeSymbol(r.symbol), r])
  );

  const added = [];
  const reactivated = [];
  const alreadyPresent = [];

  for (const sym of symbols) {
    const prev = existingMap.get(sym);
    if (!prev) {
      await databaseRequest("watchlist", "POST", {
        chat_id: chatId,
        symbol: sym,
        is_active: true
      });
      added.push(sym);
    } else if (!prev.is_active) {
      await databaseRequest(
        `watchlist?chat_id=eq.${chatId}&symbol=eq.${encodeURIComponent(sym)}`,
        "PATCH",
        { is_active: true }
      );
      reactivated.push(sym);
    } else {
      alreadyPresent.push(sym);
    }
  }

  const lines = [];
  if (added.length) lines.push(`✅ <b>Added:</b> ${added.map(escapeHtml).join(", ")}`);
  if (reactivated.length) lines.push(`🟢 <b>Reactivated:</b> ${reactivated.map(escapeHtml).join(", ")}`);
  if (alreadyPresent.length) lines.push(`ℹ️ <b>Already on watchlist:</b> ${alreadyPresent.map(escapeHtml).join(", ")}`);

  await sendMessage(chatId, lines.join("\n"));
  return;
        }
    if (command === "/clearwatchlist" || command === "/clear") {
  await databaseRequest(
    `watchlist?chat_id=eq.${chatId}`,
    "DELETE"
  );
  await sendMessage(
    chatId,
    `🗑 <b>Watchlist cleared.</b> All pairs for this chat have been removed.`
  );
  return;
    }
  
    if (command === "/remove") {
      if (!argument) {
        await sendMessage(chatId, "Example: /remove GBPUSD");
        return;
      }

      const symbol = normalizeSymbol(argument);

      await databaseRequest(
        `watchlist?chat_id=eq.${chatId}&symbol=eq.${encodeURIComponent(symbol)}`,
        "DELETE"
      );

      await sendMessage(chatId, `${symbol} removed.`);
      return;
    }

        if (command === "/watchlist") {
      const pairs = await databaseRequest(
        `watchlist?chat_id=eq.${chatId}&select=symbol,is_active`
      );

      if (!pairs.length) {
        await sendMessage(chatId, "Your watchlist is empty.");
        return;
      }

      const list = pairs
        .map(pair => `${pair.is_active ? "🟢" : "⏸"} ${pair.symbol}`)
        .join("\n");

      await sendMessage(chatId, `<b>YOUR WATCHLIST</b>\n\n${list}`);
      return;
        }

        if (command === "/pause" || command === "/resume") {
      const is_active = command === "/resume";

      await databaseRequest(
        `watchlist?chat_id=eq.${chatId}`,
        "PATCH",
        { is_active }
      );

      await sendMessage(
        chatId,
        is_active ? "Monitoring resumed." : "Monitoring paused."
      );
      return;
        }
    
if (command === "/check") {
  const symbol = normalizeSymbol(argument || "GBPUSD");
  const actorId = message?.from?.id ?? chatId;
  
  let report = getCachedBiasReport(symbol);
  let fromCache = Boolean(report);
  if (!report) {
    const quota = checkNonAdminLiveBiasQuota(actorId);
    if (!quota.allowed) {
      await sendMessage(chatId, quota.reason);
      return;
    }
    await sendMessage(chatId, `Checking <b>${escapeHtml(symbol)}</b> W1, D1 & H4 structure...`);
  }

  try {
    if (!report) {
      report = await getCachedStorylineReport(symbol);
      if (!fromCache) {
        setCachedBiasReport(symbol, report);
      }
    }
    biasReportCache.delete(symbol); if (typeof reportCache !== "undefined") reportCache.delete(symbol); report = await buildStorylineReport(symbol); setCachedBiasReport(symbol, report);
    const guidance = getAlignmentGuidanceLine({
      w1Bias: report?.w1Bias,
      d1Bias: report?.d1Bias,
      hasConfirmation: Boolean(report?.fullMessage && report.fullMessage.length > 0),
    });
    await sendMessage(
      chatId,
      `${report.fullMessage}\n\n${guidance}`,
      buildStorylineInlineKeyboard(symbol)
    );
  } catch (err) {
    console.error(`/check failed for ${symbol}:`, err?.stack || err);
    await sendMessage(
      chatId,
      `⚠️ Couldn't load <b>${escapeHtml(symbol)}</b> right now: <code>${escapeHtml(err?.message || "API limit or network error")}</code>`
    );
  }
  return;
}
    
    if (command === "/weekly") {
  const now = new Date();
  const watNow = typeof getWatNow === "function" ? (getWatNow(now) || now) : now;
  const watDay = watNow.getUTCDay(); // 0 = Sun, 1 = Mon ... 5 = Fri, 6 = Sat

  // Monday of the current week in WAT (00:00:00 WAT)
  const currentWeekMondayWat = new Date(watNow);
  const diffToMonday = watDay === 0 ? -6 : 1 - watDay;
  currentWeekMondayWat.setUTCDate(watNow.getUTCDate() + diffToMonday);
  currentWeekMondayWat.setUTCHours(0, 0, 0, 0);

  // If today is Saturday (6) or Sunday (0), the most recently completed Mon-Fri week
  // is this week's Mon-Fri. Otherwise (Mon-Fri), it is the prior week's Mon-Fri.
  const targetWeekMondayWat = new Date(currentWeekMondayWat);
  if (watDay !== 0 && watDay !== 6) {
    targetWeekMondayWat.setUTCDate(targetWeekMondayWat.getUTCDate() - 7);
  }

  // Friday 23:59:59.999 WAT of that target week (Monday + 4 days)
  const targetWeekFridayEndWat = new Date(targetWeekMondayWat);
  targetWeekFridayEndWat.setUTCDate(targetWeekMondayWat.getUTCDate() + 4);
  targetWeekFridayEndWat.setUTCHours(23, 59, 59, 999);

  const offsetMs = typeof WAT_OFFSET_MS === "number" ? WAT_OFFSET_MS : 0;

  // Convert WAT boundaries back to UTC ISO strings for Supabase created_at
  const from = new Date(targetWeekMondayWat.getTime() - offsetMs).toISOString();
  const to = new Date(targetWeekFridayEndWat.getTime() - offsetMs).toISOString();

  const events = await databaseRequest(
    `storyline_events?chat_id=eq.${chatId}` +
      `&created_at=gte.${encodeURIComponent(from)}` +
      `&created_at=lte.${encodeURIComponent(to)}` +
      `&order=created_at.asc`
  );

  if (!events.length) {
    await sendMessage(chatId, "No saved events found for last week (Mon–Fri).");
    return;
  }

  const report = events
    .map(
      event =>
        `• ${event.symbol || "Market"} — ${event.event_type || event.event || "Event"}`
    )
    .join("\n");

  await sendMessage(chatId, `<b>LAST WEEK'S EVENTS (MON–FRI)</b>\n\n${report}`);
  return;
    }
    
        const lowerText = String(message?.text || req.body?.message?.text || "")
      .trim()
      .toLowerCase();

    if (
      !lowerText.startsWith("/") &&
      (lowerText.includes("new week") || lowerText.includes("ready for the week"))
    ) {
      const newWeekMsg =
        `<b>🔥 New-week active — what’s on your radar?</b>\n\n` +
        `- <b>Weekly focus</b> – use <code>/weekly</code> to see confirmed setups.\n` +
        `- <b>Watchlist</b> – use <code>/add</code>, <code>/remove</code>, or <code>/watchlist</code> to manage monitored markets.\n` +
        `- <b>Market reads</b> – use <code>/check [PAIR]</code> for snapshot, bias, and breakout status.\n\n` +
        `Let me know which pair you’d like a read on, or add more pairs to your watchlist.`;

      await sendMessage(chatId, newWeekMsg, buildStorylineInlineKeyboard("GBPUSD"));
      return;
    }
    
    if (lowerText === "/reset" || lowerText === "reset chat" || lowerText === "clear ai") {
      resetAiSession(chatId);
      await sendMessage(chatId, "🧹 AI chat memory cleared. Fresh context started.");
      return;
    }

    if (!lowerText.startsWith("/")) {
    const handled = await handleNaturalConversation(chatId, message.text);
    if (handled) return;
  }
  } catch (err) {
    console.error("Webhook error:", err && err.stack ? err.stack : err);
  }
});

  // =====================================
// TEST ENDPOINTS
// =====================================

app.get("/test-market-data", async (req, res) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol);
    const data = {};

    for (const timeframe of ["1week", "1day", "4h"]) {
      data[timeframe] = await getMarketCandles(symbol, timeframe, 10);
    }

    res.json({
      success: true,
      symbol,
      data
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

app.get("/test-w1-storyline", async (req, res) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol);
    const raw = await getMarketCandles(symbol, "1week", 100);
    const filtered = filterCompletedWeeklyCandles(raw);
    const storyline = detectWeeklyStoryline(filtered.candles);

    res.json({
      success: true,
      symbol,
      timeframe: "W1",
      storyline,
      latest_completed_candle: filtered.candles[filtered.candles.length - 1] || null,
      developing: filtered.developing
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

app.get("/test-w1-d1-ebo", async (req, res) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol || "GBPUSD");

    const [rawW1, rawD1] = await Promise.all([
      getMarketCandles(symbol, "1week", 100),
      getMarketCandles(symbol, "1day", 150)
    ]);

    const w1Candles = filterCompletedWeeklyCandles(rawW1).candles;
    d1Candles = filterCompletedDailyCandles(rawD1).candles;

    const cascade = detectWeeklyToDailyEbo(w1Candles, d1Candles);

    res.json({
      success: true,
      symbol,
      cascade: "W1 -> D1",
      ...cascade
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

app.get("/test-d1-ebo", async (req, res) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol);
    const raw = await getMarketCandles(symbol, "1day", 150);
    const filtered = filterCompletedDailyCandles(raw);
    const candles = filtered.candles;

    if (candles.length < 5) {
      return res.json({
        success: false,
        symbol,
        message: "Not enough completed D1 candles."
      });
    }

    const result = detectDailyStructure(candles);

    res.json({
      success: true,
      symbol,
      timeframe: "D1",
      latest_completed_candle: candles[candles.length - 1].datetime,
      latest_swing_high: result.latestSwingHigh,
      latest_swing_low: result.latestSwingLow,
      bearish_structure: {
        LL: result.bearishLL,
        pending_LH: result.pendingLH,
        protected_LH: result.protectedLH
      },
      bullish_structure: {
        HH: result.bullishHH,
        pending_HL: result.pendingHL,
        protected_HL: result.protectedHL
      },
      events: result.events
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

app.get("/test-d1-h4-ebo", async (req, res) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol || "GBPUSD");

    const [rawD1, rawH4] = await Promise.all([
      getMarketCandles(symbol, "1day", 150),
      getMarketCandles(symbol, "4h", 150)
    ]);

    d1Candles = filterCompletedDailyCandles(rawD1).candles;
    const h4Candles = filterCompletedH4Candles(rawH4);

    const cascade = detectDailyToH4Ebo(d1Candles, h4Candles);

    res.json({
      success: true,
      symbol,
      cascade: "D1 -> H4",
      ...cascade
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

app.get("/test-h4-ebo", async (req, res) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol || "GBPUSD");
    const raw = await getMarketCandles(symbol, "4h", 150);
    const candles = filterCompletedH4Candles(raw);
    const result = detectH4Structure(candles);

    res.json({
      success: true,
      symbol,
      timeframe: "H4",
      latestCandle: candles[candles.length - 1] || null,
      ...result
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// =====================================
// AUTOMATIC WATCHLIST MONITOR (EVERY 4H CLOSE)
// =====================================

const H4_CLOSE_HOURS_UTC = new Set([2, 6, 10, 14, 18, 22]);
const H4_RUN_MINUTE_UTC = 5; // 5 mins past FOREX.com/NY 5pm H4 close (03:05, 07:05, 11:05, 15:05, 19:05, 23:05 WAT)
let lastH4WatchlistSlotRun = "";
let lastH4ScanSlotRun = "";

function getCurrentH4CloseSlot(now = new Date()) {
  const hour = now.getUTCHours();
  const minute = now.getUTCMinutes();
  if (!H4_CLOSE_HOURS_UTC.has(hour) || minute < H4_RUN_MINUTE_UTC || minute > H4_RUN_MINUTE_UTC + 15) {
    return null;
  }
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const h = String(hour).padStart(2, "0");
  return `${y}-${m}-${d}T${h}:00Z`;
}

const knownChatIds = new Set();

const persistedBotUserIds = new Set();

async function persistBotUserChatId(parsedChatId) {
  if (!parsedChatId || persistedBotUserIds.has(parsedChatId)) return;
  persistedBotUserIds.add(parsedChatId);
  try {
    await databaseRequest("bot_users?on_conflict=chat_id", "POST", {
      chat_id: parsedChatId
    });
  } catch (err) {
    persistedBotUserIds.delete(parsedChatId);
    console.warn("[BOT_USERS] persist failed:", err?.response?.status || "", err?.response?.data || err?.message || err);
  }
}

function rememberChatId(chatId) {
  try {
    const parsed = parseChatId(chatId);
    if (parsed) {
      knownChatIds.add(parsed);
      void persistBotUserChatId(parsed);
    }
  } catch (_) {}
}

const sentAlertKeys = new Set();
let isMonitorRunning = false;
let hasCompletedInitialSeed = false;

function isCryptoWeekendSymbol(sym){const u=String(sym||"").toUpperCase();const base=u.split("/")[0].replace(/(USDT|USDC|USD|PERP)$/i,"");return ["BTC","ETH","SOL","XRP","BNB","ADA","DOGE","AVAX","LINK","DOT","LTC","TRX","TON","SUI","NEAR","APT","ATOM","UNI","XLM","BCH","ETC","FIL","ARB","OP","PEPE","SHIB"].includes(base)||u.endsWith("USDT")||u.endsWith("USDC");}function isWeekendWatFlag(){return !isWeekdayInWat();}
function isWeekdayInWat(referenceDate = new Date()) {
  const wat = getWatParts(referenceDate);
  if (!wat) return true;
  return wat.weekday !== "Sun" && wat.weekday !== "Sat";
}
  const DEFAULT_ALERT_SETTINGS = Object.freeze({
  internalBo: false,
  againstTrend: false,
  weeklyBoAligned: true
});

const alertSettingsByChat = new Map();

function normalizeAlertSettings(raw = {}) {
  return {
    internalBo: Boolean(raw.internalBo ?? raw.internal_bo ?? DEFAULT_ALERT_SETTINGS.internalBo),
    againstTrend: Boolean(raw.againstTrend ?? raw.against_trend ?? DEFAULT_ALERT_SETTINGS.againstTrend),
    weeklyBoAligned:
      raw.weeklyBoAligned !== undefined
        ? Boolean(raw.weeklyBoAligned)
        : raw.weekly_bo_aligned !== undefined
          ? Boolean(raw.weekly_bo_aligned)
          : DEFAULT_ALERT_SETTINGS.weeklyBoAligned
  };
}

async function getAlertSettings(chatId) {
  const key = String(chatId);
  if (alertSettingsByChat.has(key)) {
    return alertSettingsByChat.get(key);
  }

  try {
    const rows = await databaseRequest(
      `bot_alert_settings?chat_id=eq.${parseChatId(chatId)}&limit=1`
    );
    if (Array.isArray(rows) && rows.length > 0) {
      const normalized = normalizeAlertSettings(rows[0]);
      alertSettingsByChat.set(key, normalized);
      return normalized;
    }
  } catch (err) {
    // Table may not exist yet; keep in-memory defaults
  }

  const fallback = { ...DEFAULT_ALERT_SETTINGS };
  alertSettingsByChat.set(key, fallback);
  return fallback;
}

async function saveAlertSettings(chatId, nextSettings) {
  const normalized = normalizeAlertSettings(nextSettings);
  alertSettingsByChat.set(String(chatId), normalized);

  try {
    await databaseRequest("bot_alert_settings?on_conflict=chat_id", "POST", {
      chat_id: parseChatId(chatId),
      internal_bo: normalized.internalBo,
      against_trend: normalized.againstTrend,
      weekly_bo_aligned: normalized.weeklyBoAligned
    });
  } catch (err) {
    // Safe fallback if optional table is absent
  }

  return normalized;
}

function buildAlertsKeyboard(settings) {
  return {
    inline_keyboard: [
      [
        {
          text: `${settings.internalBo ? "✅" : "⬜"} Internal BO`,
          callback_data: "cfg:internalBo"
        }
      ],
      [
        {
          text: `${settings.againstTrend ? "✅" : "⬜"} Against-Trend Alerts`,
          callback_data: "cfg:againstTrend"
        }
      ],
      [
        {
          text: `${settings.weeklyBoAligned ? "✅" : "⬜"} Weekly BO Aligned Only`,
          callback_data: "cfg:weeklyBoAligned"
        }
      ]
    ]
  };
}

function formatAlertsMenuText(settings) {
  return (
    `<b>🔔 ALERT FILTERS (/alerts)</b>\n\n` +
    `• <b>Internal BO:</b> <code>${settings.internalBo ? "ON" : "OFF"}</code> <i>(earlier turning-point break after KL)</i>\n` +
    `• <b>Against-Trend Alerts:</b> <code>${settings.againstTrend ? "ON" : "OFF"}</code> <i>(alerts opposing confirmed HTF trend)</i>\n` +
    `• <b>Weekly BO Aligned Only:</b> <code>${settings.weeklyBoAligned ? "ON" : "OFF"}</code> <i>(for D1→H4, require W1 & D1 same direction)</i>\n\n` +
    `<i>Tap a button below to toggle.</i>`
  );
}

function shouldDeliverSetupForSettings(setup, cascadeLabel, context = {}, settings = DEFAULT_ALERT_SETTINGS) {
  const isBullish = String(setup?.ebo?.type || "").startsWith("BULLISH");
  const setupBias = isBullish ? "BULLISH" : "BEARISH";
  const isInternal =
    String(setup?.ebo?.type || "").includes("INT") ||
    String(setup?.breakout_kind || "").toUpperCase().includes("INTERNAL");

  if (isInternal && !settings.internalBo) {
    return false;
  }

  if (
    !settings.againstTrend &&
    context.d1Bias &&
    context.d1Bias !== "NEUTRAL" &&
    setupBias !== context.d1Bias
  ) {
    return false;
  }

  const arrowCascade = String(cascadeLabel || "").replace(/\s*>\s*/g, "→");
  if (
    arrowCascade === "D1→H4" &&
    settings.weeklyBoAligned &&
    context.w1Bias &&
    context.d1Bias &&
    context.w1Bias !== "NEUTRAL" &&
    context.d1Bias !== "NEUTRAL" &&
    context.w1Bias !== context.d1Bias
  ) {
    return false;
  }

  return true;
      }
function parseSetupTimestampMs(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const raw = String(value).trim();
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? `${raw}T00:00:00Z`
    : /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(raw)
      ? `${raw.replace(" ", "T")}Z`
      : raw;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function isSetupFresh(setup, maxAgeDays = 90) {
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const nowMs = Date.now();

  const contactMs = parseSetupTimestampMs(setup?.htf_contact_date);
  const formedMs = parseSetupTimestampMs(setup?.htf_level_formed);
  const eboMs = parseSetupTimestampMs(setup?.ebo?.date);

  if (contactMs !== null && nowMs - contactMs > maxAgeMs) return false;
  if (contactMs === null && formedMs !== null && nowMs - formedMs > maxAgeMs) return false;
  if (eboMs !== null && nowMs - eboMs > maxAgeMs) return false;

  return true;
}

function selectDominantFreshSetups(setups = [], maxAgeDays = 90) {
  const fresh = setups.filter(s => s && s.ebo && isSetupFresh(s, maxAgeDays));
  if (fresh.length <= 1) return fresh;

  fresh.sort((a, b) => {
    const aMs = parseSetupTimestampMs(a?.ebo?.date) ?? parseSetupTimestampMs(a?.htf_contact_date) ?? 0;
    const bMs = parseSetupTimestampMs(b?.ebo?.date) ?? parseSetupTimestampMs(b?.htf_contact_date) ?? 0;
    return bMs - aMs;
  });

  return [fresh[0]];
}

  function buildCascadeAlertMessage(symbol, cascadeLabel, setup, context = {}) {
  const isBullish = String(setup?.ebo?.type || "").startsWith("BULLISH");
  const sideLabel = isBullish ? "BUY" : "SELL";
  const badge = isBullish ? "🟢" : "🔴";
  const arrowCascade = String(cascadeLabel || "D1>H4").replace(/\s*>\s*/g, "→");

  const isInternal =
    String(setup?.ebo?.type || "").includes("INT") ||
    String(setup?.breakout_kind || "").toUpperCase().includes("INTERNAL");
  const boLabel = isInternal ? "Internal BO" : "External BO";
  const boPrice = setup?.ebo?.broken_pullback_level ?? setup?.ebo?.level ?? setup?.ebo?.close;

  const tfParts = arrowCascade.split("→");
  const firstTf = tfParts[0]?.trim() || "D1";
  const secondTf = tfParts[1]?.trim() || "H4";

  const klPrice =
    setup?.rejection_price ??
    (setup?.htf_zone ? (isBullish ? setup.htf_zone.low : setup.htf_zone.high) : null);
  const klTypeText = setup?.htf_level_type
    ? `${String(setup.htf_level_type).toLowerCase()} KL`
    : "KL";

    const rejectedLine =
    klPrice !== null && klPrice !== undefined
      ? `Rejected at ${klTypeText} [${firstTf}] @ <b>${formatPrice(klPrice)}</b>`
      : null;

  const rejectedOnLine = setup?.htf_contact_date
    ? `Rejected on [${firstTf}]: <b>${formatBreakDate12h(setup.htf_contact_date)}</b>`
    : null;

  const keyLevelLine = setup?.htf_level_formed
    ? `Key level [${firstTf}]: formed <b>${formatBreakDate12h(setup.htf_level_formed)}</b>${setup?.is_fresh_kl ? " (fresh)" : ""}`
    : null;

  const boLine =
    setup?.ebo
      ? `${boLabel} [${secondTf}] confirmed: <b>${boLabel} @ ${formatPrice(boPrice)}</b> (${secondTf} open: <b>${formatBreakDate12h(setup.ebo.date)}</b>)`
      : null;
    
  const trendLine =
    context.d1Bias && context.d1Bias !== "NEUTRAL"
      ? `Trend (${firstTf}): <b>${
          (isBullish ? "BULLISH" : "BEARISH") === context.d1Bias
            ? `aligned with ${firstTf}`
            : `against the ${firstTf} trend`
        }</b>`
      : `Trend (${firstTf}): <b>no ${firstTf} trend confirmed yet</b>`;

  const weeklyBoLine =
    arrowCascade === "D1→H4"
      ? context.w1Bias && context.d1Bias && context.w1Bias !== "NEUTRAL" && context.d1Bias !== "NEUTRAL"
        ? `Weekly BO: <b>${
            context.w1Bias === context.d1Bias
              ? "aligned in the same direction as the Daily BO"
              : "not aligned in same direction as the Daily BO"
          }</b>`
        : `Weekly BO: <b>no W1 or D1 BO yet</b>`
      : null;

  const nextDayLine =
    context.nextDayRulePassed === true
      ? `✅ Next Day Rule`
      : null;

  const erlLine =
    context.erlTaken
      ? `⚠️ ERL taken @ <b>${formatPrice(context.erlTaken.price)}</b>`
      : null;

  return [
    `<b>${badge} ${sideLabel} — ${symbol} · ${arrowCascade}</b>`,
    "",
    rejectedLine,
    rejectedOnLine,
    keyLevelLine,
    boLine,
    "",
    trendLine,
    weeklyBoLine,
    nextDayLine,
    erlLine,
    "",
    `Sent ${formatWatTimestamp()}`,
    "",
    `<i>⚠️ Not an entry signal. Bias only — wait for your entry model.</i>`
  ]
    .filter(line => line !== null && line !== undefined)
    .join("\n");
}
  
async function recordStorylineEvent(chatId, symbol, cascade, ebo, { suppressAlert = false } = {}) {
  const eventKey = `${chatId}:${symbol}:${cascade}:${ebo.type}:${ebo.date}`;
  if (sentAlertKeys.has(eventKey)) {
    return false;
  }

  try {
    const existing = await databaseRequest(
      `storyline_events?chat_id=eq.${chatId}` +
        `&symbol=eq.${encodeURIComponent(symbol)}` +
        `&event_type=eq.${encodeURIComponent(ebo.type)}` +
        `&limit=5`
    );

    if (
      Array.isArray(existing) &&
      existing.some(row => String(row.event_date || row.date || "") === String(ebo.date))
    ) {
      sentAlertKeys.add(eventKey);
      return false;
    }
  } catch (err) {
    // Fallback gracefully if table/columns differ
  }

    sentAlertKeys.add(eventKey);

const upperType = String(ebo.type || "").toUpperCase();
  const direction =
    ebo.direction ||
    (upperType.includes("BULLISH")
      ? "BULLISH"
      : upperType.includes("BEARISH")
        ? "BEARISH"
        : "UNKNOWN");

  const timeframe =
    ebo.timeframe ||
    (upperType.includes("W1")
      ? "W1"
      : upperType.includes("D1")
        ? "D1"
        : upperType.includes("H4")
          ? "H4"
          : String(cascade || "UNKNOWN"));

    const status = ebo.status || "ACTIVE";

  try {
    await databaseRequest("storyline_events", "POST", {
      chat_id: chatId,
      symbol,
      event_type: ebo.type,
      direction,
      timeframe,
      event_date: ebo.date || null
    });
  } catch (err) {
    console.warn("storyline_events insert skipped:", err.response?.data || err.message);
  }
  return !suppressAlert;
}

function createCycleCandleFetcher(cycleCache = new Map()) {
  return async function getCycleCandles(symbol, interval, outputsize) {
    const key = `${normalizeSymbol(symbol)}:${interval}:${outputsize}`;
    if (cycleCache.has(key)) {
      return cycleCache.get(key);
    }
    const promise = getMarketCandles(symbol, interval, outputsize);
    cycleCache.set(key, promise);
    return promise;
  };
}

async function scanWatchlistOnce(cycleCache = new Map()) {
  if (isMonitorRunning) return;
  if (!isWeekdayInWat()) return;

  isMonitorRunning = true;
  const isInitialSeedRun = !hasCompletedInitialSeed;
  const getCycleCandles = createCycleCandleFetcher(cycleCache);

  try {
    const activeRows = await databaseRequest(
      "watchlist?is_active=eq.true&select=chat_id,symbol"
    );

    if (!Array.isArray(activeRows) || !activeRows.length) {
      hasCompletedInitialSeed = true;
      return;
    }

    const symbols = [...new Set(activeRows.map(r => normalizeSymbol(r.symbol)))];
    const marketCache = new Map();

    for (const symbol of symbols) {
      try {
        const rawW1 = await getCycleCandles(symbol, "1week", 100);
        const rawD1 = await getCycleCandles(symbol, "1day", 150);
        const rawH4 = await getCycleCandles(symbol, "4h", 150);
        // ... keep the rest of your existing scanWatchlistOnce body intact

        const w1Candles = filterCompletedWeeklyCandles(rawW1).candles;
        d1Candles = filterCompletedDailyCandles(rawD1).candles;
        const h4Candles = filterCompletedH4Candles(rawH4);

        const w1ToD1 =
          w1Candles.length >= 3 && d1Candles.length >= 5
            ? detectWeeklyToDailyEbo(w1Candles, d1Candles)
            : null;

        const d1ToH4 =
          d1Candles.length >= 5 && h4Candles.length >= 5
            ? detectDailyToH4Ebo(d1Candles, h4Candles)
            : null;
        const w1Storyline = w1Candles.length >= 2 ? detectWeeklyStoryline(w1Candles) : null;
        const d1Structure = d1Candles.length >= 5 ? detectDailyStructure(d1Candles) : null;

        const w1Bias =
          w1Storyline && w1Storyline.bias && w1Storyline.bias !== "NONE"
            ? w1Storyline.bias
            : null;

        const d1Bias =
          d1Structure && d1Structure.direction && d1Structure.direction !== "UNCONFIRMED"
            ? d1Structure.direction
            : null;

        const latestD1Date = d1Candles.length
          ? String(d1Candles[d1Candles.length - 1].datetime).slice(0, 10)
          : null;
        const todayWatDate = getWatNow().toISOString().slice(0, 10);
        const nextDayRule =
          latestD1Date && latestD1Date < todayWatDate ? "✅" : "⏳";
        const activeBias = d1Bias || w1Bias || null;
        const d1StateForMonitor =
  d1Candles.length >= 5 && activeBias
    ? evaluateTfStoryline(d1Candles, {
        bias: activeBias,
        keyLevels: d1Structure && d1Structure.keyLevels ? d1Structure.keyLevels : []
      })
    : null;

const d1BreakForMonitor =
  d1StateForMonitor && d1StateForMonitor.latestBreak
    ? d1StateForMonitor.latestBreak
    : null;

const liveD1Candles = buildLiveD1CandlesWithDeveloping(rawD1, d1Candles);
const activeTapForMonitor = d1BreakForMonitor
  ? (d1StateForMonitor && d1StateForMonitor.retestTap) ||
    detectDevelopingD1TapAfterBreak(liveD1Candles, d1StateForMonitor, activeBias)
  : null;

const activeTapTs =
  activeTapForMonitor && activeTapForMonitor.datetime
    ? toTimestampMs(activeTapForMonitor.datetime, false)
    : null;
        
        const liveTapH4Break =
          d1BreakForMonitor &&
          activeTapForMonitor &&
          activeBias &&
          Number.isFinite(activeTapTs)
            ? findH4BreakAfterTap(h4Candles, activeBias, activeTapTs)
            : null;
        
          marketCache.set(symbol, {
          w1ToD1,
          d1ToH4,
          w1Bias,
          d1Bias,
          nextDayRule,
          activeBias,
          d1Break: d1BreakForMonitor,
          activeTap: activeTapForMonitor,
          liveTapH4Break,
          d1Candles,
          h4Candles
        });
      } catch (err) {
        console.error(`Monitor fetch error for ${symbol}:`, err.message);
                if (err && (err.response?.status === 429 || String(err.message).includes("429"))) {
                   await new Promise(resolve => setTimeout(resolve, 65000));
        }
      }

      await new Promise(resolve => setTimeout(resolve, 12000));
    }
    
        for (const row of activeRows) {
      const chatId = parseChatId(row.chat_id);
      const symbol = normalizeSymbol(row.symbol);
      const data = marketCache.get(symbol);
      if (!data) continue;
      const userSettings = await getAlertSettings(chatId);
          
            const w1D1Confirmed = selectDominantFreshSetups(data.w1ToD1?.all_setups || [], 90);
      for (const setup of w1D1Confirmed) {
        const nextDayRulePassed = evaluateNextDayRule(
          { datetime: setup.htf_contact_date },
          setup.ebo ? { datetime: setup.ebo.date } : null
        );
        const erlTaken = detectErlTakenBeforeBreakClose(
          data.d1Candles || [],
          setup.ebo?.type?.startsWith("BULLISH") ? "BULLISH" : "BEARISH",
          setup.ebo ? { datetime: setup.ebo.date, close: setup.ebo.close } : null
        );
        const alertContext = {
          w1Bias: data.w1Bias,
          d1Bias: data.d1Bias,
          nextDayRule: data.nextDayRule,
          nextDayRulePassed,
          erlTaken
        };

        if (!shouldDeliverSetupForSettings(setup, "W1 > D1", alertContext, userSettings)) {
          continue;
        }

        const shouldAlert = await recordStorylineEvent(
          chatId,
          symbol,
          "W1 > D1",
          setup.ebo,
          { suppressAlert: isInitialSeedRun }
        );

        if (shouldAlert) {
          await sendMessage(
            chatId,
            buildCascadeAlertMessage(symbol, "W1 > D1", setup, alertContext),
            buildStorylineInlineKeyboard(symbol)
          );
        }
      }
      
            const d1H4Confirmed = selectDominantFreshSetups(data.d1ToH4?.all_setups || [], 90);
      for (const setup of d1H4Confirmed) {
        const userSettings = await getAlertSettings(chatId);
        const nextDayRulePassed = evaluateNextDayRule(
          { datetime: setup.htf_contact_date },
          setup.ebo ? { datetime: setup.ebo.date } : null
        );
        const erlTaken = detectErlTakenBeforeBreakClose(
          data.h4Candles || [],
          setup.ebo?.type?.startsWith("BULLISH") ? "BULLISH" : "BEARISH",
          setup.ebo ? { datetime: setup.ebo.date, close: setup.ebo.close } : null
        );
        const alertContext = {
          w1Bias: data.w1Bias,
          d1Bias: data.d1Bias,
          nextDayRule: data.nextDayRule,
          nextDayRulePassed,
          erlTaken
        };

        if (!shouldDeliverSetupForSettings(setup, "D1 > H4", alertContext, userSettings)) {
          continue;
        }

        const shouldAlert = await recordStorylineEvent(
          chatId,
          symbol,
          "D1 > H4",
          setup.ebo,
          { suppressAlert: isInitialSeedRun }
        );

        if (shouldAlert) {
          await sendMessage(
            chatId,
            buildCascadeAlertMessage(symbol, "D1 > H4", setup, alertContext),
            buildStorylineInlineKeyboard(symbol)
          );
        }
      }
      
      if (data.liveTapH4Break && data.d1Break && data.activeTap && data.activeBias) {
        const liveKey = `${chatId}:${symbol}:LIVE_D1_TAP_H4_BO:${data.d1Break.datetime}:${data.activeTap.datetime}:${data.liveTapH4Break.datetime}`;
        if (!sentAlertKeys.has(liveKey)) {
          sentAlertKeys.add(liveKey);
          if (!isInitialSeedRun) {
            const badge = data.activeBias === "BULLISH" ? "🟢" : "🔴";
            await sendMessage(
              chatId,
              `<b>${badge} ${escapeHtml(data.activeBias)} H4 BREAKOUT AFTER D1 TAP — ${escapeHtml(symbol)}</b>\n` +
                `<b>${data.liveTapH4Break.kind === "INTERNAL_BO" ? "INTERNAL BREAKOUT" : "EXTERNAL BREAKOUT"}</b>\n\n` +
                `D1 ${escapeHtml(data.d1Break.type)} @ <b>${formatPrice(data.d1Break.close)}</b> · ${formatBreakDate12h(data.d1Break.datetime)}\n` +
                `D1 tap (${escapeHtml(data.activeTap.label)}) @ <b>${formatPrice(data.activeTap.price)}</b> · ${formatBreakDate12h(data.activeTap.datetime)}${data.activeTap.isDeveloping ? " <i>(developing D1)</i>" : ""}\n` +
                `<b>${escapeHtml(data.liveTapH4Break.type)}</b> @ <b>${formatPrice(data.liveTapH4Break.price)}</b> · ${formatBreakDate12h(data.liveTapH4Break.datetime)}\n\n` +
                `Sent ${formatWatTimestamp()}\n\n` +
                `<i>Not an entry signal — bias context only.</i>`,
              buildStorylineInlineKeyboard(symbol)
            );
          }
        }
      }
         } // <-- closes for (const row of activeRows)

    hasCompletedInitialSeed = true;
  } finally {
    isMonitorRunning = false;
  }
}

  const BASE_MARKET_UNIVERSE = [
  // Crypto
  "BTC/USD", "ETH/USD", "SOL/USD", "XRP/USD", "ADA/USD", "LINK/USD", "DOT/USD", "AVAX/USD",

  // Metals
  "XAU/USD",

  // Forex Majors (7)
  "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "AUD/USD", "USD/CAD", "NZD/USD",

  // Forex Minors / Crosses (21)
  "EUR/GBP", "EUR/JPY", "EUR/CHF", "EUR/AUD", "EUR/CAD", "EUR/NZD",
  "GBP/JPY", "GBP/CHF", "GBP/AUD", "GBP/CAD", "GBP/NZD",
  "AUD/JPY", "AUD/CHF", "AUD/CAD", "AUD/NZD",
  "NZD/JPY", "NZD/CHF", "NZD/CAD",
  "CAD/JPY", "CAD/CHF",
  "CHF/JPY"
];


function shuffleMarketUniverse(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const MARKET_SCAN_TARGET_COUNT = 37;
const MARKET_SCAN_PAIR_DELAY_MS = Math.max(500, Number(process.env.MARKET_SCAN_PAIR_DELAY_MS || 2500) || 2500);

let isMarketScannerRunning = false;
let lastWeeklyAutoScanKey = null;
const deliveredWeeklySetups = new Set();

function evaluateLastWeekCloseSetup(w1Candles, d1KeyLevels = []) {
  if (!Array.isArray(w1Candles) || w1Candles.length < 3) return null;

  const prevWeek = w1Candles[w1Candles.length - 2];
  const lastWeek = w1Candles[w1Candles.length - 1];

  const prevHigh = Number(prevWeek.high);
  const prevLow = Number(prevWeek.low);
  const lastOpen = Number(lastWeek.open);
  const lastHigh = Number(lastWeek.high);
  const lastLow = Number(lastWeek.low);
  const lastClose = Number(lastWeek.close);

  if (![prevHigh, prevLow, lastOpen, lastHigh, lastLow, lastClose].every(Number.isFinite)) {
    return null;
  }

    // Check if last week's close respected/reacted at a relevant key level
  const matchingKeyLevel = Array.isArray(d1KeyLevels)
    ? [...d1KeyLevels]
        .reverse()
        .find(kl => {
          if (!kl) return false;
          const kLow = Math.min(Number(kl.low), Number(kl.high));
          const kHigh = Math.max(Number(kl.low), Number(kl.high));
          if (!Number.isFinite(kLow) || !Number.isFinite(kHigh)) return false;
          const pad = Math.max((kHigh - kLow) * 0.15, kHigh * 0.0005);
          return lastClose >= kLow - pad && lastClose <= kHigh + pad;
        })
    : null;

  if (matchingKeyLevel) {
    const inferredBias =
      matchingKeyLevel.bias === "BULLISH" || matchingKeyLevel.bias === "BEARISH"
        ? matchingKeyLevel.bias
        : lastClose >= lastOpen
          ? "BULLISH"
          : "BEARISH";

    return {
      bias: inferredBias,
      reason: `Last Week Reacted @key level (${formatPrice(lastClose)})`,
      weekDate: lastWeek.datetime,
      lastWeek
    };
  }

  return null;
}

function isBreakInsideLastWeekCandle(latestBreak, lastWeek, d1Candles) {
  if (!latestBreak || !lastWeek) return false;

  const breakDateStr = latestBreak.datetime ? String(latestBreak.datetime).slice(0, 10) : "";
  const lastWeekDateStr = lastWeek.datetime ? String(lastWeek.datetime).slice(0, 10) : "";

  if (!breakDateStr || !lastWeekDateStr) return false;

  const breakMs = Date.parse(`${breakDateStr}T00:00:00Z`);
  const weekStartMs = Date.parse(`${lastWeekDateStr}T00:00:00Z`);
  // Standard weekly candle spans 7 days from its weekly open date
  const weekEndMs = weekStartMs + 7 * 24 * 60 * 60 * 1000;

  if (!Number.isFinite(breakMs) || !Number.isFinite(weekStartMs)) return false;

  const inWeekWindow = breakMs >= weekStartMs && breakMs <= weekEndMs;
  if (!inWeekWindow) return false;

  // Also ensure the breakout price itself stays within last week's high/low range
  const breakLevel = Number(latestBreak.level ?? latestBreak.price);
  const breakClose = Number(latestBreak.close);
  const wHigh = Number(lastWeek.high);
  const wLow = Number(lastWeek.low);

  if (Number.isFinite(wHigh) && Number.isFinite(wLow)) {
    const pad = (wHigh - wLow) * 0.02;
    if (Number.isFinite(breakClose) && (breakClose > wHigh + pad || breakClose < wLow - pad)) {
      return false;
    }
    if (Number.isFinite(breakLevel) && (breakLevel > wHigh + pad || breakLevel < wLow - pad)) {
      return false;
    }
  }

  return Array.isArray(d1Candles) && d1Candles.length >= 2;
                 }

function resolveReportRecipients(existingIds = []) {
  const reportIds = String(process.env.TELEGRAM_REPORT_CHAT_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  const reportOnly = String(process.env.TELEGRAM_REPORT_ONLY || "").toLowerCase() === "true";
  if (reportOnly && reportIds.length > 0) return [...new Set(reportIds)];
  return [...new Set([...(Array.isArray(existingIds) ? existingIds : []), ...reportIds])];
}
async function __origGetActiveTargetChatIds() {
  const ids = new Set(knownChatIds);
  const envChannel = String(process.env.TELEGRAM_CHANNEL_ID || "").trim();
  if (envChannel) ids.add(envChannel);

  if (typeof getAllBroadcastChatIds === "function") {
    try {
      const dbIds = await getAllBroadcastChatIds();
      for (const id of dbIds) {
        const parsed = Number(id);
        if (Number.isSafeInteger(parsed) && parsed !== 0) {
          ids.add(parsed);
        }
      }
    } catch (_) {}
  }

  if (ids.size === 0) {
    try {
      const rows = await databaseRequest("watchlist?select=chat_id");
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const parsed = Number(r.chat_id);
          if (Number.isSafeInteger(parsed) && parsed !== 0) {
            ids.add(parsed);
          }
        }
      }
    } catch (err) {
      console.warn("Could not load target chat IDs for market scan:", err.message);
    }
  }

  return [...ids];
}

const lastMarketScanState = {}
const lastDailyScanFollowupState = { headerLabel: "", items: [], bySymbol: new Map() };

async function getActiveTargetChatIds(...args) {
  const base = await __origGetActiveTargetChatIds(...args);
  return resolveReportRecipients(base);
}

function evaluatePairW1D1H4Alignment(w1Candles, d1Candles, h4Candles) {
  const d1Structure = detectDailyStructure(d1Candles);
  const w1Setup = evaluateLastWeekCloseSetup(w1Candles, d1Structure?.keyLevels || []);
  const w1Storyline = w1Candles.length >= 2 ? detectWeeklyStoryline(w1Candles) : null;

  const __wEvalBo=(Array.isArray(w1Candles)&&w1Candles.length>=4)?getMostRecentBreakBias(w1Candles,null):"NEUTRAL";
  const w1Bias=(__wEvalBo==="BULLISH"||__wEvalBo==="BEARISH")?__wEvalBo:(w1Setup?.bias==="BULLISH"||w1Setup?.bias==="BEARISH"?w1Setup.bias:(w1Storyline?.bias==="BULLISH"||w1Storyline?.bias==="BEARISH"?w1Storyline.bias:"NEUTRAL"));

  const d1Dir =
    d1Structure?.direction === "BULLISH" || d1Structure?.direction === "BEARISH"
      ? d1Structure.direction
      : "NEUTRAL";

  const d1State = evaluateTfStoryline(d1Candles, {
    bias: d1Dir !== "NEUTRAL" ? d1Dir : w1Bias,
    keyLevels: d1Structure?.keyLevels || []
  });

  const d1Break = d1State?.latestBreak || null;
  const d1BreakBias =
    d1Break?.bias === "BULLISH" || d1Break?.bias === "BEARISH"
      ? d1Break.bias
      : d1Dir !== "NEUTRAL"
        ? d1Dir
        : w1Bias;

  const breakTs = d1Break?.datetime ? toTimestampMs(d1Break.datetime, false) : null;
  const tapCandidate = d1State?.retestTap || null;
  const tapTs = tapCandidate?.datetime ? toTimestampMs(tapCandidate.datetime, false) : null;
  const hasD1TapAfterBreak =
    Boolean(d1Break) &&
    Boolean(tapCandidate) &&
    (!Number.isFinite(breakTs) || !Number.isFinite(tapTs) || tapTs >= breakTs);

  const pickLatestBreak = (a, b) => {     if (!a) return b || null;     if (!b) return a;     const ta = a.datetime ? toTimestampMs(a.datetime, false) : NaN;     const tb = b.datetime ? toTimestampMs(b.datetime, false) : NaN;     if (Number.isFinite(ta) && Number.isFinite(tb)) return tb > ta ? b : a;     return b;   };   const recentBullBreak = evaluateH4BreakoutInDirection(h4Candles, "BULLISH");   const recentBearBreak = evaluateH4BreakoutInDirection(h4Candles, "BEARISH");   const latestAnyH4Break = pickLatestBreak(recentBullBreak, recentBearBreak);    const anchoredH4Break =     d1BreakBias !== "NEUTRAL"       ? findH4BreakAfterTap(h4Candles, d1BreakBias, Number.isFinite(tapTs) ? tapTs : breakTs) ||         evaluateH4BreakoutInDirection(h4Candles, d1BreakBias, d1Break?.datetime) ||         evaluateH4BreakoutInDirection(h4Candles, d1BreakBias === "BULLISH" ? "BEARISH" : "BULLISH", d1Break?.datetime)       : null;   const breakTsOf = b => (b && b.datetime ? toTimestampMs(b.datetime, false) : NaN);   const anchoredMs = breakTsOf(anchoredH4Break);   const latestMs = breakTsOf(latestAnyH4Break);   const h4Structure = h4Candles.length >= 5 ? detectH4Structure(h4Candles) : null;
  const __d1PdTap = (typeof isTapInDailyPd === "function" && (d1BreakBias === "BULLISH" || d1BreakBias === "BEARISH")) ? Boolean(isTapInDailyPd(d1Candles, d1BreakBias, breakTs)) : true;
  const __canConfirmH4 = Boolean(hasD1TapAfterBreak && __d1PdTap);
  const activeH4Break = __canConfirmH4 ? (anchoredH4Break || ((Number.isFinite(anchoredMs) && Number.isFinite(latestMs)) ? (latestMs > anchoredMs ? latestAnyH4Break : anchoredH4Break) : (latestAnyH4Break || anchoredH4Break || null))) : null;
  const h4AlignedBias = (activeH4Break?.bias === "BULLISH" || activeH4Break?.bias === "BEARISH") ? activeH4Break.bias : "NEUTRAL";

  const d1BullState = evaluateTfStoryline(d1Candles, { bias: "BULLISH", keyLevels: d1Structure?.keyLevels || [] });   const d1BearState = evaluateTfStoryline(d1Candles, { bias: "BEARISH", keyLevels: d1Structure?.keyLevels || [] });   const tagBreak = (br, bias) => br ? { ...br, bias } : null;   const d1BullBreak = tagBreak(d1BullState?.latestBreak, "BULLISH");   const d1BearBreak = tagBreak(d1BearState?.latestBreak, "BEARISH");   const latestD1Break = pickLatestBreak(d1BullBreak, d1BearBreak) || (d1Break ? { ...d1Break, bias: d1Break.bias || d1BreakBias } : null);   let dBias=getMostRecentBreakBias(d1Candles,typeof d1Structure!=="undefined"?d1Structure:null);if(dBias==="NEUTRAL"&&latestD1Break?.bias)dBias=latestD1Break.bias;    const h4Bias = h4AlignedBias;

  const closePrice =
    activeH4Break?.close ?? d1Break?.close ?? d1Candles[d1Candles.length - 1]?.close ?? null;

  const _d1BreakBias =
    d1Break && (d1Break.bias === "BULLISH" || d1Break.bias === "BEARISH")
      ? d1Break.bias
      : "";
  const _effectiveWBias = (w1Bias === "BULLISH" || w1Bias === "BEARISH") ? w1Bias : "NEUTRAL";
  return {
    wBias: _effectiveWBias,
    dBias,
    h4Bias,
    ...(()=>{const _k=String(activeH4Break?.kind||activeH4Break?.type||"").toUpperCase();const _isInt=_k.includes("INT")||_k.includes("IBO");const _sl=Array.isArray(h4Candles)?h4Candles.slice(-24):[];const _lo=Math.min(..._sl.map(c=>Number(c?.low)).filter(Number.isFinite));const _hi=Math.max(..._sl.map(c=>Number(c?.high)).filter(Number.isFinite));const _dec=Number.isFinite(Number(closePrice))&&Number(closePrice)<10?4:2;return {isConsolidation:_isInt,boxRange:_isInt&&Number.isFinite(_lo)&&Number.isFinite(_hi)?`${_lo.toFixed(_dec)}–${_hi.toFixed(_dec)}`:""};})(),
    justRealigned: Boolean(_effectiveWBias !== "NEUTRAL" && dBias === _effectiveWBias && h4Bias === dBias),
    closePrice,
    closeTimeLabel: formatWatTimestamp()
,
    d1BreakoutRetested: Boolean(hasD1TapAfterBreak),
    d1BreakBias,
    h4BreakKind: (()=>{const k=String(activeH4Break?.kind||activeH4Break?.type||"").toUpperCase();return k.includes("EXT")||k.includes("EBO")?"EXTERNAL_BO":(k.includes("INT")||k.includes("IBO")?"INTERNAL_BO":"NONE");})(),
    h4BreakBias: (activeH4Break?.bias==="BULLISH"||activeH4Break?.bias==="BEARISH")?activeH4Break.bias:null,
    h4InternalTag: (()=>{const k=String(activeH4Break?.kind||activeH4Break?.type||"").toUpperCase();const b=(activeH4Break?.bias==="BULLISH"||activeH4Break?.bias==="BEARISH")?activeH4Break.bias:null;return (k.includes("INT")||k.includes("IBO"))&&b?b+" INT BO — wait for external BO to confirm bias":"";})()  };
}

async function runDailyAlignedScan({
  targetCount = MARKET_SCAN_TARGET_COUNT,
  paceMs = MARKET_SCAN_PAIR_DELAY_MS,
  chatIds = null,
  triggerLabel = "DAILY 0600AM MARKET SCAN",
  allowWeekend = false
} = {}) {
  const watDay=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Lagos",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());if(process.env.SKIP_XMAS_SCAN!=="0"&&watDay==="2026-12-25"){console.log("[SCAN] Paused for Christmas (2026-12-25 WAT)");return;}

  if (isMarketScannerRunning) return;
  if (typeof isHolidayPausedWat==="function"&&isHolidayPausedWat()) return;
  if (!allowWeekend && !isWeekdayInWat()) return;

  isMarketScannerRunning = true;
  let checkedCount = 0;
  const scanItems = [];

  console.log("[DAILY SCAN] Started:", triggerLabel, { targetCount, paceMs, allowWeekend });
    if (typeof scanH4Candidates !== "undefined") { scanH4Candidates = []; }

  try {
    const recipients = Array.isArray(chatIds) && chatIds.length > 0
      ? chatIds
      : await getActiveTargetChatIds();

    if (!recipients.length) {
      console.log("[DAILY SCAN] Aborted: no recipients found.");
      return;
    }

    const isWeekendCryptoMode = !isWeekdayInWat();
    const baseUniverse = isWeekendCryptoMode ? BASE_MARKET_UNIVERSE.filter((x) => isCryptoWeekendSymbol(normalizeSymbol(x))) : BASE_MARKET_UNIVERSE;
    const scanList = shuffleMarketUniverse(baseUniverse);
    if (isWeekendCryptoMode) console.log(`[DAILY SCAN] Weekend crypto-only mode: ${scanList.length} pairs`);

    for (let i = 0; i < scanList.length; i++) {
      if (checkedCount >= targetCount) break;

      const symbol = normalizeSymbol(scanList[i]);

      let d1Candles = [], w1Candles = [];
      try {
        const rawW1 = await getMarketCandles(symbol, "1week", 100);
        await new Promise((resolve) => setTimeout(resolve, 8500));
        const rawD1 = await getMarketCandles(symbol, "1day", 150);
        await new Promise((resolve) => setTimeout(resolve, 8500));
        const rawH4 = await getMarketCandles(symbol, "4h", 150);

        d1Candles = filterCompletedDailyCandles(rawD1).candles;
        const h4Candles = filterCompletedH4Candles(rawH4);
        const mergedW1 = mergeWeeklyCandlesWithDailyFallback(
          filterCompletedWeeklyCandles(rawW1).candles,
          d1Candles
        );
        w1Candles = prepareStorylineCandles(mergedW1, { excludeWeekends: false });

        if (d1Candles.length >= 5) {
          checkedCount += 1;
          const evaluated = evaluatePairW1D1H4Alignment(w1Candles, d1Candles, h4Candles);
          const h4Monitor = evaluateH4MonitorState({ symbol, dailyBias: evaluated.dBias || evaluated.wBias || "NEUTRAL", activeH4Break: evaluated.activeH4Break || evaluated.h4Break || (evaluated.h4BreakBias ? { kind: evaluated.h4BreakKind || "EXTERNAL_BO", bias: evaluated.h4BreakBias, close: evaluated.closePrice, datetime: evaluated.closeTimeLabel } : null), h4Candles, closePrice: evaluated.closePrice ?? h4Candles?.[h4Candles.length-1]?.close, isPullback: Boolean(evaluated.isPullback || evaluated.pullback), invalidated: Boolean(evaluated.invalidated) });
          if (false && (h4Monitor.shouldNotifyWatch || h4Monitor.shouldNotifyPromote)) {}
          scanItems.push({ symbol, ...evaluated, h4Monitor, isConsolidation: h4Monitor.monitorState === "CONSOLIDATION_WAIT" ? true : evaluated.isConsolidation, justRealigned: h4Monitor.allowSignal ? evaluated.justRealigned : false });
          console.log(`[DAILY SCAN] (${checkedCount}/${targetCount}) ${symbol} -> W1:${evaluated.wBias || "?"} D1:${evaluated.dBias || "?"} H4:${evaluated.h4Bias || "?"} realigned:${Boolean(evaluated.justRealigned)}`);
        }
      } catch (err) {
        console.warn("[DAILY SCAN] Error on pair:", symbol, err && err.message);
      }

      if (checkedCount < targetCount && i < scanList.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, paceMs));
      }
    }

    const headerLabel = typeof formatH4CloseHeaderWat === "function" ? formatH4CloseHeaderWat() : `${triggerLabel} · ${formatWatTimestamp()}`;
    const nextScanState = {};
    const compiledReport = buildConsolidatedScanReport((typeof bucketedItems!=="undefined"&&bucketedItems.length)?bucketedItems:scanItems, lastMarketScanState, headerLabel, nextScanState);
    lastDailyScanFollowupState.headerLabel = headerLabel;
    lastDailyScanFollowupState.items = scanItems.filter((it) => { const prev = lastMarketScanState[it.symbol]; return prev && (prev.bucket === "PULLBACK" || prev.bucket === "NOT_ALIGNED"); }).map((it) => ({ ...it, bucket: lastMarketScanState[it.symbol].bucket }));
    lastDailyScanFollowupState.bySymbol = new Map(lastDailyScanFollowupState.items.map((it) => [it.symbol, it]));
    const reportChunks = splitTelegramReport(compiledReport);
      const scanCandidates = scanItems.filter((it) => !it.signal && !it.side && (it.isPullback || it.pullback || it.isConsolidation || it.h4Monitor?.monitorState === "PULLBACK_WAIT" || it.h4Monitor?.monitorState === "CONSOLIDATION_WAIT")).map((it) => ({ symbol: it.symbol, wBias: it.wBias, dBias: it.dBias, state: it.h4Monitor?.monitorState || (it.isConsolidation ? "CONSOLIDATION_WAIT" : "PULLBACK_WAIT"), scanAt: Date.now() }));
      saveScanH4Candidates(scanCandidates);
    void (false && scanItems, headerLabel);

    console.log("[DAILY SCAN] Sending report to recipients:", recipients, "chunks:", reportChunks.length);
    for (const chatId of recipients) {
      for (let c = 0; c < reportChunks.length; c++) {
        await sendMessage(chatId, reportChunks[c]);
        console.log("[DAILY SCAN] Sent chunk", c + 1, "of", reportChunks.length, "to", chatId);
        if (c < reportChunks.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    }
    Object.assign(lastMarketScanState, nextScanState);
  } finally {
    isMarketScannerRunning = false;
    console.log("[DAILY SCAN] Finished:", { checkedCount, totalReported: scanItems.length });
  }
}

function isTapInDailyPd(candles,bias,afterTs=null){if(!Array.isArray(candles)||candles.length<3)return null;const win=candles.slice(-20,-1).map(c=>Number(c?.close)).filter(Number.isFinite);if(win.length<2)return null;const minP=Math.min(...win),maxP=Math.max(...win);const mid=(minP+maxP)/2;const minMs=(typeof afterTs==="number"&&Number.isFinite(afterTs))?afterTs:null;const recent=candles.slice(-10);let hasValid=false;for(let i=recent.length-1;i>=0;i--){const c=recent[i];const rawDt=c?.datetime||c?.date||c?.time||c?.timestamp;const cMs=(rawDt!=null&&typeof toTimestampMs==="function")?toTimestampMs(rawDt,false):NaN;if(minMs!==null&&Number.isFinite(cMs)&&cMs<minMs)break;const hi=Number(c?.high),lo=Number(c?.low),cl=Number(c?.close);if(![hi,lo,cl].every(Number.isFinite))continue;hasValid=true;if(bias==="BULLISH"&&(cl<=mid||lo<=mid))return true;if(bias==="BEARISH"&&(cl>=mid||hi>=mid))return true;}return hasValid?false:null;}
async function runPacedMarketScan({
  targetCount = MARKET_SCAN_TARGET_COUNT,
  paceMs = MARKET_SCAN_PAIR_DELAY_MS,
  chatIds = null,
  triggerLabel = "WEEKLY MARKET SCAN",
  allowWeekend = true
} = {}) {
  const watDay=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Lagos",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());if(process.env.SKIP_XMAS_SCAN!=="0"&&watDay==="2026-12-25"){console.log("[SCAN] Paused for Christmas (2026-12-25 WAT)");return;}

  if (isMarketScannerRunning) return;
  if (typeof isHolidayPausedWat==="function"&&isHolidayPausedWat()) return;
  if (!allowWeekend && !isWeekdayInWat()) return;

  isMarketScannerRunning = true;
  let matchedCount = 0;
  const scanItems = [];
  const seenInThisScan = new Set();
      const bucketedItems = [];
      function applyH4BiasOverride(sym,bias){return bias||"NEUTRAL";}
const __storylineScanCache=new Map(); function normalizeBiasToken(v){   const u=String(v||"").toUpperCase();   if(u.includes("BULL"))return "BULLISH";   if(u.includes("BEAR"))return "BEARISH";   if(u==="NEUTRAL")return "NEUTRAL";   return null; } function extractStorylineBiases(rep, fallbackW, fallbackD, fallbackH4){   const norm=normalizeBiasToken;   if(typeof rep==="string"){     const plain=rep.replace(/<[^>]+>/g," ");     const wM=plain.match(/\bW(?:1)?\s*[:\-]?\s*(BULLISH|BEARISH|NEUTRAL)\b/i);     const dM=plain.match(/\bD1\s+(BULLISH|BEARISH|NEUTRAL)\b/i);     const h4M=plain.match(/\bH4\s+(BULLISH|BEARISH|NEUTRAL)\b/i);     return {       wBias: norm(wM&&wM[1]) || norm(fallbackW) || "NEUTRAL",       dBias: norm(dM&&dM[1]) || norm(fallbackD) || "NEUTRAL",       h4Bias: norm(h4M&&h4M[1]) || norm(fallbackH4) || "NEUTRAL"     };   }   const src=rep&&(rep.bias||rep.storyline||rep.data||rep);   return {     wBias: norm(src?.wBias??src?.weeklyBias??src?.w1Bias??src?.w?.bias??rep?.wBias)||norm(fallbackW)||"NEUTRAL",     dBias: norm(src?.dBias??src?.dailyBias??src?.d1Bias??src?.d?.bias??rep?.dBias)||norm(fallbackD)||"NEUTRAL",     h4Bias: norm(src?.h4Bias??src?.h4?.bias??rep?.h4Bias)||norm(fallbackH4)||"NEUTRAL"   }; } async function resolveCanonicalScanBiases(sym, fallbackW, fallbackD, fallbackH4){   const key=String(sym||"").toUpperCase();   const now=Date.now();   const hit=__storylineScanCache.get(key);if(typeof tdCooldownUntil!=="undefined"&&Date.now()<tdCooldownUntil){console.log("[CANON_SRC]",key,"src=cooldown");return extractStorylineBiases(hit&&hit.rep||null,fallbackW,fallbackD,fallbackH4);}   if(hit&&now-hit.ts<300000){     return extractStorylineBiases(hit.rep,fallbackW,fallbackD,fallbackH4);   }   try{     if(typeof buildStorylineReport==="function"){       const rep=await buildStorylineReport(key);       __storylineScanCache.set(key,{ts:now,rep});       return extractStorylineBiases(rep,fallbackW,fallbackD,fallbackH4);     }   }catch(e){console.log("[CANON_ERR]",key,e?.response?.status||"",e?.message||e);}return extractStorylineBiases(null,fallbackW,fallbackD,fallbackH4);} function detectLatestBreakoutBias(c,st){const d=String(st?.latestBreak?.bias||st?.direction||st?.bias||"").toUpperCase();if(d==="BULLISH"||d==="BEARISH")return d;const b=typeof detectBodyBreakBias==="function"&&Array.isArray(c)&&c.length>=4?String(detectBodyBreakBias(c,12)||"").toUpperCase():"";return(b==="BULLISH"||b==="BEARISH")?b:"NEUTRAL";}
const __d1ScanMap=new Map();
const pushBucketedH4=async(sym,wB,dB,px,cons)=>{if(bucketedItems.some(x=>x.symbol===sym))return;let dBias=dB||"NEUTRAL",wBias=wB||"NEUTRAL";let h4Bias="NEUTRAL",closePx=px??null,bucketReason="no H4 data",rawH4Log=null,recentH4Log=null,last3Log=null,arr=[];try{const rH=await getMarketCandles(sym,"4h",120);const h4C=(typeof filterCompletedH4Candles==="function"?filterCompletedH4Candles(rH,{allowWeekend:true}):rH)||[];const __h4Raw=Array.isArray(h4C)?h4C:(h4C.candles||[]);arr=__h4Raw;if(arr.length){closePx=closePx??arr[arr.length-1]?.close??null;const st=(typeof detectH4Structure==="function"?detectH4Structure(arr):(typeof detectDailyStructure==="function"?detectDailyStructure(arr):null));const __rawH4=st?.direction||st?.bias||"NEUTRAL";const __h4Closed=closedOnlyCandles(arr);const __recentH4=(typeof detectBodyBreakBias==="function"&&__h4Closed.length>=8)?detectBodyBreakBias(__h4Closed,6):"NEUTRAL";const __rawU=String(__rawH4||"").toUpperCase();const __effH4=(__rawU==="BULLISH"||__rawU==="BEARISH")?__rawU:((__recentH4==="BULLISH"||__recentH4==="BEARISH")?__recentH4:"NEUTRAL");rawH4Log=__rawH4;recentH4Log=__recentH4;last3Log=arr.slice(-3).map(c=>Number(c?.close));h4Bias=applyH4BiasOverride(sym,__effH4);const win=arr.slice(-18);const hi=Math.max(...win.map(c=>Number(c.high??c.close))),lo=Math.min(...win.map(c=>Number(c.low??c.close)));const rng=hi>0?((hi-lo)/hi):1;const wdAligned=(wBias==="BULLISH"&&dBias==="BULLISH")||(wBias==="BEARISH"&&dBias==="BEARISH");const isFx=!/USD$|USDT$|BTC|ETH|SOL|XRP|ADA|DOT|AVAX|LINK|XAU/.test(sym);const tightRange=isFx?rng<0.0035:rng<0.012;const wdDisagree=(wBias!=="NEUTRAL"&&dBias!=="NEUTRAL"&&wBias!==dBias);if(wdDisagree){bucketReason="W/D disagree (H4 "+h4Bias.toLowerCase()+")";}else if(!wdAligned&&h4Bias==="NEUTRAL"){bucketReason="no W/D/H4 direction";}else if(h4Bias==="RANGE"||h4Bias==="CONSOLIDATION"){bucketReason=wdAligned?"H4 internal breakout, skip inside range":"H4 range/consolidation";}else if(wdAligned&&h4Bias!==dBias&&h4Bias!=="NEUTRAL"){bucketReason="H4 pullback into D1";}else if(wdAligned&&h4Bias===dBias){bucketReason="H4 aligned w/ D1";}else if(tightRange){bucketReason="tight 12-bar H4 range";}else{bucketReason="H4 "+h4Bias.toLowerCase();}}}catch(e){bucketReason="H4 fetch fallback";console.log("[H4 ERR]",sym,e?.response?.status||"",e?.message||e);}const isCons=!((wBias==="BULLISH"&&dBias==="BULLISH"&&h4Bias==="BULLISH")||(wBias==="BEARISH"&&dBias==="BEARISH"&&h4Bias==="BEARISH"))&&bucketReason.includes("range");if((wBias==="BULLISH"||wBias==="BEARISH")&&(dBias==="BULLISH"||dBias==="BEARISH")&&wBias!==dBias){bucketReason="W/D disagree (H4 "+String(h4Bias).toLowerCase()+")";}else if(wBias!=="NEUTRAL"&&dBias!=="NEUTRAL"&&wBias===dBias&&h4Bias!==dBias&&h4Bias!=="NEUTRAL"){bucketReason="H4 counter-break ("+h4Bias+")";}else if(wBias!=="NEUTRAL"&&dBias!=="NEUTRAL"&&wBias===dBias&&h4Bias===dBias){bucketReason="ALIGNED "+wBias;}const __canon=await resolveCanonicalScanBiases(sym,wBias,dBias,h4Bias);const __keepH4=(wBias!=="NEUTRAL"&&dBias===wBias&&h4Bias!=="NEUTRAL"&&h4Bias!==wBias);wBias=(wB==="BULLISH"||wB==="BEARISH")?wB:((__canon.wBias==="BULLISH"||__canon.wBias==="BEARISH")?__canon.wBias:(dBias!=="NEUTRAL"?dBias:"NEUTRAL"));dBias=__canon.dBias||dBias;h4Bias=__keepH4?h4Bias:(__canon.h4Bias||h4Bias);rawH4Log=h4Bias;recentH4Log=h4Bias;const __latestH4Break=(typeof detectBodyBreakBias==="function"&&Array.isArray(arr)&&arr.length>=6)?detectBodyBreakBias(closedOnlyCandles(arr),8):"NEUTRAL";const __h4Conflict=(__latestH4Break==="BULLISH"||__latestH4Break==="BEARISH")&&(wBias===dBias&&dBias!=="NEUTRAL"?__latestH4Break!==dBias:(h4Bias!=="NEUTRAL"&&__latestH4Break!==h4Bias));if(__h4Conflict&&(__latestH4Break==="BULLISH"||__latestH4Break==="BEARISH"))h4Bias=__latestH4Break;
const __aligned=(wBias!=="NEUTRAL"&&wBias===dBias&&dBias===h4Bias&&!__h4Conflict);const __wdAligned=(wBias!=="NEUTRAL"&&dBias!=="NEUTRAL"&&wBias===dBias);const __disagree=(wBias!==dBias)&&(wBias!=="NEUTRAL"||dBias!=="NEUTRAL");bucketReason=__disagree?("W/D disagree (H4 "+h4Bias.toLowerCase()+")"):(__aligned?("ALIGNED "+wBias):(__wdAligned&&h4Bias!=="NEUTRAL"?("H4 counter-break ("+h4Bias+")"):(__wdAligned?"W/D aligned (H4 neutral)":("H4 "+String(h4Bias||"neutral").toLowerCase()))));const __pdOk=(dBias!=="NEUTRAL")?isTapInDailyPd(__d1ScanMap.get(String(sym||"").toUpperCase()),dBias):null;const __wdOk=(wBias!=="NEUTRAL"&&wBias===dBias);const __wait=(__wdOk&&(__pdOk===false||h4Bias!==dBias));const __reason=(wBias!==dBias&&(wBias!=="NEUTRAL"||dBias!=="NEUTRAL"))?("W/D disagree (H4 "+String(h4Bias).toLowerCase()+")") :(__wait?("PULLBACK WAIT ("+(__pdOk===false?"no D1 PD tap":"awaiting H4 "+dBias+" BO")+")") :((__wdOk&&h4Bias===dBias&&!__h4Conflict)?("ALIGNED "+wBias):(__wdOk&&__h4Conflict?("H4 counter-break ("+__latestH4Break+")") :bucketReason)));bucketedItems.push({symbol:sym,wBias,dBias,h4Bias,isPullback:__wait,pullback:__wait,isConsolidation:isCons,bucketReason:__reason,boxRange:__reason,justRealigned:false,closePrice:closePx,closeTimeLabel:formatWatTimestamp()});
  console.log("[H4 BUCKET]",sym,{wBias,dBias,h4Bias,rawH4:rawH4Log,recentH4:recentH4Log,last3:null,isCons,bucketReason});};

  console.log("[SUNDAY SCAN] Started:", triggerLabel, { targetCount, paceMs, allowWeekend });

  try {
    const recipients = Array.isArray(chatIds) && chatIds.length > 0
      ? chatIds
      : await getActiveTargetChatIds();

    if (!recipients.length) {
      console.log("[SUNDAY SCAN] Aborted: no recipients found.");
      return;
    }

    const isWeekendCryptoMode = typeof isWeekdayInWat === "function" ? !isWeekdayInWat() : isWeekendWat();
    const baseUniverse = isWeekendCryptoMode && typeof isCryptoWeekendSymbol === "function" ? BASE_MARKET_UNIVERSE.filter((x) => isCryptoWeekendSymbol(normalizeSymbol(x))) : BASE_MARKET_UNIVERSE;
    const scanList = shuffleMarketUniverse(baseUniverse);
    if (isWeekendCryptoMode) console.log(`[SUNDAY SCAN] Weekend crypto-only mode: ${scanList.length} pairs`);

    for (let i = 0; i < scanList.length; i++) {
      if (matchedCount >= targetCount) break;

      const symbol = normalizeSymbol(scanList[i]);

      let d1Candles = [], w1Candles = [];
      try {
        const rawW1 = await getMarketCandles(symbol, "1week", 100);
        await new Promise((resolve) => setTimeout(resolve, 8500));
        const rawD1 = await getMarketCandles(symbol, "1day", 150);

        d1Candles = filterCompletedDailyCandles(rawD1).candles;
        const mergedW1 = mergeWeeklyCandlesWithDailyFallback(
          filterCompletedWeeklyCandles(rawW1).candles,
          d1Candles
        );
        w1Candles = prepareStorylineCandles(mergedW1, { excludeWeekends: false });

        if (d1Candles.length >= 5) {
          const d1Structure = detectDailyStructure(d1Candles);
          const w1Setup = evaluateLastWeekCloseSetup(w1Candles, d1Structure?.keyLevels || []);

          if (w1Setup && (w1Setup.bias === "BULLISH" || w1Setup.bias === "BEARISH")) {
            const d1State = evaluateTfStoryline(d1Candles, {
              bias: w1Setup.bias,
              keyLevels: d1Structure?.keyLevels || []
            });

            const latestBreak = d1State?.latestBreak;
            const breakMatchesBias =
              Boolean(latestBreak) &&
              (!d1Structure?.direction ||
                d1Structure.direction === "UNCONFIRMED" ||
                d1Structure.direction === w1Setup.bias);

            const insideLastWeek = isBreakInsideLastWeekCandle(
              latestBreak,
              w1Setup.lastWeek,
              d1Candles
            );

            if (breakMatchesBias && insideLastWeek) {
              const dedupeKey = `${symbol}:${w1Setup.weekDate}:${w1Setup.bias}:${latestBreak.type}:${latestBreak.datetime}`;
              if (!seenInThisScan.has(dedupeKey)) {
                seenInThisScan.add(dedupeKey);
                matchedCount += 1;

                const __dSt=(typeof d1Structure!=="undefined"&&d1Structure)?d1Structure:null;const __dStBias=String(__dSt?.direction||__dSt?.bias||"").toUpperCase();const __dBr=getMostRecentBreakBias(typeof d1Candles!=="undefined"?d1Candles:(w1Setup?.d1Candles||w1Setup?.candles),__dSt);dBias=(__dStBias.includes("BEAR")&&__dBr==="BULLISH")?"BEARISH":((__dStBias.includes("BULL")&&__dBr==="BEARISH")?"BULLISH":__dBr);

                await pushBucketedH4(symbol,w1Setup.bias,dBias,latestBreak?.close??null,false);
                  scanItems.push({
                  symbol,
                  wBias: w1Setup.bias,
                  dBias,
                  h4Bias: dBias,
                  isConsolidation: false,
                  boxRange: "",
                  justRealigned: false,
                  closePrice: latestBreak?.close ?? null,
                  closeTimeLabel: formatWatTimestamp()
                });
              }
            }
          }
        }
      } catch (err) {
        console.warn("[SUNDAY SCAN] Error on pair:", symbol, err && err.message);
        await pushBucketedH4(symbol,"NEUTRAL","NEUTRAL",null,false);
      }

              function resolveThreeWayWeeklyBias(w1C,w1S,d1C){const raw=Array.isArray(w1C)?w1C.filter(x=>x&&Number.isFinite(Number(x.high))&&Number.isFinite(Number(x.low))&&Number.isFinite(Number(x.close))):[];const __wCutoffMs=Date.now()-(122*24*60*60*1000);const __wRecent=raw.filter(x=>{const t=Number(x?.time??x?.timestamp??x?.openTime??0);if(!t)return true;const ms=t<1e12?t*1000:t;return ms>=__wCutoffMs;});const c=(__wRecent.length>=6?__wRecent:raw).slice(-18);const setupBias=(w1S&&(w1S.bias==="BULLISH"||w1S.bias==="BEARISH"))?w1S.bias:"NONE";let sweepBias="NONE";if(c.length>=5){const prev=c.slice(-9,-2);const recent=c.slice(-2);if(prev.length>=3){const hi=Math.max(...prev.map(x=>Number(x.high)));const lo=Math.min(...prev.map(x=>Number(x.low)));for(let k=recent.length-1;k>=0;k--){const b=recent[k],bh=Number(b.high),bl=Number(b.low),bc=Number(b.close);if(bh>hi&&bc<=hi){sweepBias="BEARISH";break;}if(bl<lo&&bc>=lo){sweepBias="BULLISH";break;}}}}let breakBias="NONE";if(c.length>=3&&typeof getMostRecentBreakBias==="function"){const br=getMostRecentBreakBias(c.slice(-10),w1S);if(br==="BULLISH"||br==="BEARISH")breakBias=br;}let tapBias="NONE";if(c.length>=3&&typeof detectWeeklyKeyLevelTapStoryline==="function"){let tap=detectWeeklyKeyLevelTapStoryline(c.slice(-12));if((!tap||!(tap.bias==="BULLISH"||tap.bias==="BEARISH"))&&c.length>=4){tap=detectWeeklyKeyLevelTapStoryline(c.slice(-13,-1));}if(tap&&(tap.bias==="BULLISH"||tap.bias==="BEARISH"))tapBias=tap.bias;}const __wBodyBreak=(()=>{if(c.length<4||typeof candleBodyTop!=="function"||typeof candleBodyBottom!=="function")return"NONE";const last=c[c.length-1];const lc=Number(last.close);const prior=c.slice(-9,-1);if(!prior.length)return"NONE";const pTop=Math.max(...prior.map(candleBodyTop));const pBot=Math.min(...prior.map(candleBodyBottom));if(lc>pTop)return"BULLISH";if(lc<pBot)return"BEARISH";return"NONE";})();
const votes=[setupBias,breakBias,__wBodyBreak].filter(v=>v==="BULLISH"||v==="BEARISH");
const bull=votes.filter(v=>v==="BULLISH").length;
const bear=votes.filter(v=>v==="BEARISH").length;
const hasConflict=bull>0&&bear>0;
const effBreak=(breakBias==="BULLISH"||breakBias==="BEARISH")?breakBias:__wBodyBreak;
let bias="NEUTRAL",source="W1_NONE";
if(effBreak==="BULLISH"||effBreak==="BEARISH"){bias=effBreak;source="W1_BREAK";}
else if(hasConflict){bias="NEUTRAL";source="W1_CONFLICT";}
else if(bull>bear){bias="BULLISH";source="W1_TAP";}
else if(bear>bull){bias="BEARISH";source="W1_TAP";}
return{bias,source,meta:{setup:setupBias,sweep:sweepBias,break:breakBias,bodyBreak:__wBodyBreak,tap:tapBias,conflict:hasConflict}};
}
const __dBrk=(typeof detectBodyBreakBias==="function"&&Array.isArray(d1Candles)&&d1Candles.length>=4)?detectBodyBreakBias(d1Candles,5):"NEUTRAL";const __dStructDir=(typeof d1Structure!=="undefined"&&d1Structure&&d1Structure.direction)||"";const __dRaw=(__dStructDir==="BULLISH"||__dStructDir==="BEARISH")?__dStructDir:((__dBrk==="BULLISH"||__dBrk==="BEARISH")?__dBrk:"NEUTRAL");let __wMeta={source:"NONE",votes:{}};const __wRaw=(typeof resolveThreeWayWeeklyBias==="function"?(()=>{const __wBase=(typeof w1Candles!=="undefined"&&Array.isArray(w1Candles))?w1Candles:[];const __wMerged=(typeof mergeWeeklyCandlesWithDailyFallback==="function"&&typeof d1Candles!=="undefined"&&Array.isArray(d1Candles)&&d1Candles.length)?mergeWeeklyCandlesWithDailyFallback(__wBase,d1Candles):__wBase;const __wLastDt=__wMerged.length?String(__wMerged[__wMerged.length-1]?.datetime||__wMerged[__wMerged.length-1]?.time||"").slice(0,10):"";const __wClosed=(__wMerged.length>3&&typeof getMondayUtcDate==="function"&&typeof getWatNow==="function"&&__wLastDt>=getMondayUtcDate(getWatNow().toISOString().slice(0,10)))?__wMerged.slice(0,-1):__wMerged;const __r=resolveThreeWayWeeklyBias(__wClosed,typeof w1Setup!=="undefined"?w1Setup:null,typeof d1Candles!=="undefined"?d1Candles:[]);if(__wClosed.length>=2){const __t0=__wClosed[0]?.datetime||__wClosed[0]?.time||"",__t1=__wClosed[__wClosed.length-1]?.datetime||__wClosed[__wClosed.length-1]?.time||"",__c0=__wClosed[0]?.close,__c1=__wClosed[__wClosed.length-1]?.close;console.log("[W1_DBG]",symbol,"n="+__wClosed.length,__t0+"->"+__t1,__c0+"->"+__c1);}__wMeta=__r||{source:"NONE",votes:{}};console.log("[W1]",symbol,__wMeta.source||"NONE",__wMeta.bias||"NEUTRAL",JSON.stringify(__wMeta.meta||__wMeta.votes||{}));return __wMeta.bias||null;})():null)||(typeof w1Setup!=="undefined"&&w1Setup&&w1Setup.bias)||detectBodyBreakBias(typeof w1Candles!=="undefined"?w1Candles:[]);let __d=(__dRaw==="BULLISH"||__dRaw==="BEARISH")?__dRaw: "NEUTRAL";const __wFromD1=(__wRaw!=="BULLISH"&&__wRaw!=="BEARISH"&&__d!=="NEUTRAL");let __w=(__wRaw==="BULLISH"||__wRaw==="BEARISH")?__wRaw:(__d!=="NEUTRAL"?__d:"NEUTRAL");const __bi=bucketedItems.findIndex(x=>x.symbol===symbol);if(__bi!==-1){const __prevH4=bucketedItems[__bi].h4Bias;const __canonLoop=await resolveCanonicalScanBiases(symbol,__w,__d,__prevH4);const __keepLoopH4=(__w!=="NEUTRAL"&&__d===__w&&__prevH4!=="NEUTRAL"&&__prevH4!==__w);__w=(__canonLoop.wBias==="BULLISH"||__canonLoop.wBias==="BEARISH")?__canonLoop.wBias:(__w!=="NEUTRAL"?__w:__d);const __dEff=__canonLoop.dBias||__d;bucketedItems[__bi].wBias=__w;bucketedItems[__bi].dBias=__dEff;bucketedItems[__bi].h4Bias=__keepLoopH4?__prevH4:(__canonLoop.h4Bias||__prevH4);if(__w==="NEUTRAL"||__d!==__w||bucketedItems[__bi].h4Bias!==__w)bucketedItems[__bi].isCons=false;if(__wMeta&&__wMeta.source==="W1_CONFLICT"){if(__d==="BULLISH"||__d==="BEARISH"){bucketedItems[__bi].bucketReason="W1 conflict (disagree/neutral)";}else{bucketedItems[__bi].bucketReason="W1 conflict (neutral)";}}}else{if(typeof d1Candles!=="undefined"&&Array.isArray(d1Candles)&&d1Candles.length)__d1ScanMap.set(String(symbol||"").toUpperCase(),d1Candles);await pushBucketedH4(symbol,__w,__d,(typeof d1Candles!=="undefined"&&Array.isArray(d1Candles)&&d1Candles.length?d1Candles[d1Candles.length-1].close:null),false);}
if (matchedCount < targetCount && i < scanList.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, paceMs));
      }
    }

    const headerLabel = typeof formatH4CloseHeaderWat === "function" ? formatH4CloseHeaderWat() : `${triggerLabel} · ${formatWatTimestamp()}`;
    const nextScanState = {};
    const compiledReport = buildConsolidatedScanReport((typeof bucketedItems!=="undefined"&&bucketedItems.length)?bucketedItems:scanItems, lastMarketScanState, headerLabel, nextScanState);
    const reportChunks = splitTelegramReport(compiledReport);
    void (false && scanItems, headerLabel);

    let deliveredAny = false;
    for (const chatId of recipients) {
      try {
        for (let c = 0; c < reportChunks.length; c++) {
          const sendFn = typeof sendMessageWithRetry === "function" ? sendMessageWithRetry : sendMessage;
          await sendFn(chatId, reportChunks[c]);
          if (c < reportChunks.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
        }
        deliveredAny = true;
      } catch (sendErr) {
        console.error("[SCAN SEND] Failed for chatId", chatId, sendErr?.response?.status || sendErr?.status || "", sendErr?.message || sendErr);
      }
    }
    if (!deliveredAny && recipients.length) { console.warn("[SCAN SEND] No recipients received digest"); }
    Object.assign(lastMarketScanState, nextScanState);
  } finally {
    isMarketScannerRunning = false;
    console.log("[SUNDAY SCAN] Finished:", { matchedCount, totalAligned: scanItems.length });
  }
}

  const dailySummaryStateByPair = new Map();
const deliveredH4Confirmations = new Set();

function buildDailyBreakoutRange(d1Candles, recentD1Break) {
  if (!Array.isArray(d1Candles) || d1Candles.length < 2 || !recentD1Break) {
    return null;
  }

  const breakPrice = Number(recentD1Break.level ?? recentD1Break.close ?? recentD1Break.price);
  if (!Number.isFinite(breakPrice)) return null;

  const breakIdx =
    Number.isInteger(recentD1Break.index) &&
    recentD1Break.index >= 0 &&
    recentD1Break.index < d1Candles.length
      ? recentD1Break.index
      : d1Candles.length - 1;

  const preBreakIdx = Math.max(0, breakIdx - 1);
  const preBreakCandle = d1Candles[preBreakIdx];

  const candidatePrices = [
    breakPrice,
    Number(preBreakCandle?.open),
    Number(preBreakCandle?.close)
  ].filter(Number.isFinite);

  if (candidatePrices.length < 2) return null;

  const rangeLow = Math.min(...candidatePrices);
  const rangeHigh = Math.max(...candidatePrices);

  return {
    rangeLow,
    rangeHigh,
    breakPrice,
    breakIdx
  };
}

function evaluateDailySummaryInBreakoutRange(
  d1Candles,
  storylineBias,
  d1KeyLevels = [],
  recentD1Break = null
) {
  if (!Array.isArray(d1Candles) || d1Candles.length < 3) return null;
  if (storylineBias !== "BULLISH" && storylineBias !== "BEARISH") return null;

  const breakoutRange = buildDailyBreakoutRange(d1Candles, recentD1Break);
  if (!breakoutRange || !Array.isArray(d1KeyLevels) || d1KeyLevels.length === 0) {
    return null;
  }

  // Last completed daily candle (previous day)
  const prevDay = d1Candles[d1Candles.length - 1];
  const open = Number(prevDay.open);
  const high = Number(prevDay.high);
  const low = Number(prevDay.low);
  const close = Number(prevDay.close);
  if (![open, high, low, close].every(Number.isFinite)) return null;

  // Direction of the daily close must match the storyline bias
  const closedInBiasDirection =
    storylineBias === "BULLISH" ? close > open : close < open;
  if (!closedInBiasDirection) return null;

  const rangePad = Math.max(
    (breakoutRange.rangeHigh - breakoutRange.rangeLow) * 0.1,
    breakoutRange.rangeHigh * 0.0005
  );

  for (let i = d1KeyLevels.length - 1; i >= 0; i--) {
    const kl = d1KeyLevels[i];
    if (!kl) continue;

    const kLow = Math.min(Number(kl.low), Number(kl.high));
    const kHigh = Math.max(Number(kl.low), Number(kl.high));
    if (!Number.isFinite(kLow) || !Number.isFinite(kHigh)) continue;

    // Key level must sit inside (or right on the edge of) the daily breakout range
    const insideRange =
      kHigh >= breakoutRange.rangeLow - rangePad &&
      kLow <= breakoutRange.rangeHigh + rangePad;
    if (!insideRange) continue;

    const tapPad = Math.max((kHigh - kLow) * 0.2, kHigh * 0.0005);
    const tappedKeyLevel = low <= kHigh + tapPad && high >= kLow - tapPad;
    if (!tappedKeyLevel) continue;

    const closedOnOrThroughLevel =
      storylineBias === "BULLISH"
        ? close >= kLow - tapPad
        : close <= kHigh + tapPad;

    if (closedOnOrThroughLevel) {
      return {
        bias: storylineBias,
        rangeLow: breakoutRange.rangeLow,
        rangeHigh: breakoutRange.rangeHigh,
        keyLevelLow: kLow,
        keyLevelHigh: kHigh,
        prevDayDate: prevDay.datetime,
        prevDayClose: close,
        reason: `D1 tapped & closed ${storylineBias.toLowerCase()} at key level (${formatPrice(kLow)}–${formatPrice(kHigh)}) inside breakout range (${formatPrice(breakoutRange.rangeLow)}–${formatPrice(breakoutRange.rangeHigh)})`
      };
    }
  }

  return null;
}

function isWeeklyTargetStillActive(w1Candles, bias) {
  if (!Array.isArray(w1Candles) || w1Candles.length < 3) return true;
  const lastClosedWeek = w1Candles[w1Candles.length - 1];
  const lastPrice = Number(lastClosedWeek?.close);
  if (!Number.isFinite(lastPrice)) return true;

  const lookback = w1Candles.slice(Math.max(0, w1Candles.length - 8), w1Candles.length - 1);
  if (!lookback.length) return true;

  if (bias === "BULLISH") {
    const targetHigh = Math.max(...lookback.map(c => Number(c.high)).filter(Number.isFinite));
    return Number.isFinite(targetHigh) ? lastPrice < targetHigh : true;
  }

  if (bias === "BEARISH") {
    const targetLow = Math.min(...lookback.map(c => Number(c.low)).filter(Number.isFinite));
    return Number.isFinite(targetLow) ? lastPrice > targetLow : true;
  }

  return true;
}

function evaluateH4BreakoutInDirection(
  h4Candles,
  bias,
  sinceTimestamp,
  minTimestamp = null
) {
  if (!Array.isArray(h4Candles) || h4Candles.length < 3) return null;
  if (bias !== "BULLISH" && bias !== "BEARISH") return null;

  const parseBoundMs = (val) => {
    if (val === null || val === undefined || val === "") return NaN;
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return NaN;
      return val < 1e12 ? val * 1000 : val;
    }
    if (typeof toTimestampMs === "function") {
      return toTimestampMs(val, false);
    }
    const parsed = Date.parse(String(val));
    return Number.isFinite(parsed) ? parsed : NaN;
  };

  const sinceMs = parseBoundMs(sinceTimestamp);
  const minMs = parseBoundMs(minTimestamp);
  const swings = typeof identifySwings === "function" ? identifySwings(h4Candles) : [];
  let latestBreak = null;

  for (let idx = 2; idx < h4Candles.length; idx++) {
    const candle = h4Candles[idx];
    const close = Number(candle.close);
    if (!Number.isFinite(close)) continue;

    if (candle.datetime) {
      const cMs = parseBoundMs(candle.datetime);
      if (Number.isFinite(sinceMs) && Number.isFinite(cMs) && cMs < sinceMs) continue;
      // Skip H4 candles at or before a developing D1 tap timestamp
      if (Number.isFinite(minMs) && Number.isFinite(cMs) && cMs <= minMs) continue;
    }

    if (bias === "BULLISH") {
      const priorHighs = swings
        .filter(s => s.type === "SWING_HIGH" && s.index < idx)
        .map(s => Number(s.level))
        .filter(Number.isFinite);

      const recentCandleHighs = h4Candles
        .slice(Math.max(0, idx - 6), idx)
        .map(c => Number(c.high))
        .filter(Number.isFinite);

      const targetHigh = priorHighs.length
        ? priorHighs[priorHighs.length - 1]
        : (recentCandleHighs.length ? Math.max(...recentCandleHighs) : NaN);

      if (Number.isFinite(targetHigh) && close > targetHigh) {
        latestBreak = {
          bias: "BULLISH",
          confirmed: true,
          brokenLevel: targetHigh,
          close,
          datetime: candle.datetime,
          summary: `H4 BULLISH breakout confirmed above ${formatPrice(targetHigh)} (Close ${formatPrice(close)})`
        };
      }
    }

    if (bias === "BEARISH") {
      const priorLows = swings
        .filter(s => s.type === "SWING_LOW" && s.index < idx)
        .map(s => Number(s.level))
        .filter(Number.isFinite);

      const recentCandleLows = h4Candles
        .slice(Math.max(0, idx - 6), idx)
        .map(c => Number(c.low))
        .filter(Number.isFinite);

      const targetLow = priorLows.length
        ? priorLows[priorLows.length - 1]
        : (recentCandleLows.length ? Math.min(...recentCandleLows) : NaN);

      if (Number.isFinite(targetLow) && close < targetLow) {
        latestBreak = {
          bias: "BEARISH",
          confirmed: true,
          brokenLevel: targetLow,
          close,
          datetime: candle.datetime,
          summary: `H4 BEARISH breakout confirmed below ${formatPrice(targetLow)} (Close ${formatPrice(close)})`
        };
      }
    }
  }

  return latestBreak;
}

function evaluateH4BreakoutConfirmation(h4Candles, dailySummarySetup) {
  if (!dailySummarySetup || !Array.isArray(h4Candles) || h4Candles.length === 0) {
    return null;
  }

  // Filter out unclosed candles when a closed flag is present
  const closedCandles = h4Candles.filter((c) => {
    if (!c || typeof c !== "object") return false;
    if (typeof c.isClosed === "boolean") return c.isClosed;
    if (typeof c.closed === "boolean") return c.closed;
    if (typeof c.is_final === "boolean") return c.is_final;
    return true;
  });

  if (closedCandles.length === 0) return null;

  const developingTapTime =
    dailySummarySetup.developingTapTime ??
    dailySummarySetup.d1TapTime ??
    dailySummarySetup.tapTime ??
    null;

  return evaluateH4BreakoutInDirection(
    closedCandles,
    dailySummarySetup.bias,
    dailySummarySetup.prevDayDate,
    developingTapTime
  );
      }

  async function runWatchlistDailySummaryAndH4Monitor(chatIds = null, cycleCache = new Map()) {
  let rows;
  try {
    rows = await databaseRequest("watchlist?is_active=eq.true&select=symbol,chat_id");
  } catch (dbErr) {
    console.warn("Daily summary / H4 monitor paused (Supabase unreachable):", dbErr.message);
    return;
  }

  if (!Array.isArray(rows)) return;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const getCycleCandles = createCycleCandleFetcher(cycleCache);
  const groupedBySymbol = new Map();
  for (const row of rows) {
    const symbol = normalizeSymbol(row.symbol);
    if (!symbol) continue;

    if (!groupedBySymbol.has(symbol)) {
      groupedBySymbol.set(symbol, {
        symbol,
        bias: row.bias ? String(row.bias).toUpperCase() : null,
        chatIds: new Set()
      });
    }

    const entry = groupedBySymbol.get(symbol);
    if (!entry.bias && row.bias) {
      entry.bias = String(row.bias).toUpperCase();
    }
    const parsedChat = parseChatId(row.chat_id);
    if (parsedChat) entry.chatIds.add(parsedChat);
  }
      const defaultRecipients =
    Array.isArray(chatIds) && chatIds.length > 0
      ? chatIds
      : await getActiveTargetChatIds();

  for (const [symbol, item] of groupedBySymbol.entries()) {
        const recipients =
      Array.isArray(chatIds) && chatIds.length > 0
        ? chatIds
        : defaultRecipients;
    if (!recipients.length) continue;
    
    try {
      const rawD1 = await getMarketCandles(symbol, "1day", 150);
      d1Candles = filterCompletedDailyCandles(rawD1).candles;
      if (d1Candles.length < 5) continue;

      const d1Structure = detectDailyStructure(d1Candles);
      const d1State = evaluateTfStoryline(d1Candles, {
        bias: item.bias,
        keyLevels: d1Structure?.keyLevels || []
      });

      const activeBias =
        item.bias === "BULLISH" || item.bias === "BEARISH"
          ? item.bias
          : d1State?.bias;

      if (activeBias !== "BULLISH" && activeBias !== "BEARISH") continue;

            await new Promise(resolve => setTimeout(resolve, 12000));
      const rawW1 = await getMarketCandles(symbol, "1week", 60);
      const w1Candles = prepareStorylineCandles(
        mergeWeeklyCandlesWithDailyFallback(
          filterCompletedWeeklyCandles(rawW1).candles,
          d1Candles
        ),
        { excludeWeekends: false }
      );

      if (!isWeeklyTargetStillActive(w1Candles, activeBias)) continue;

      const recentD1Break = d1State?.latestBreak || null;
      if (!recentD1Break) continue;

      const dailySummary = evaluateDailySummaryInBreakoutRange(
        d1Candles,
        activeBias,
        d1Structure?.keyLevels || [],
        recentD1Break
      );

      if (dailySummary) {
        const summaryKey = `${symbol}:${dailySummary.prevDayDate}:${dailySummary.bias}`;
        const prevState = dailySummaryStateByPair.get(symbol);

        if (!prevState || prevState.summaryKey !== summaryKey) {
          dailySummaryStateByPair.set(symbol, {
            summaryKey,
            setup: dailySummary,
            d1CountAtSummary: d1Candles.length
          });

          const emoji = dailySummary.bias === "BULLISH" ? "🟢" : "🔴";
          const summaryMsg =
            `${emoji} <b>DAILY SUMMARY — ${escapeHtml(symbol)}</b>\n\n` +
            `Bias: <b>${escapeHtml(dailySummary.bias)}</b> (Weekly target still active)\n` +
            `D1: <b>${escapeHtml(dailySummary.reason)}</b>\n` +
            `Next: Checking for <b>H4 ${escapeHtml(dailySummary.bias)} breakout</b> (from prev close or developing D1 candle)\n\n` +
            `Sent ${formatWatTimestamp()}`;

          for (const chatId of recipients) {
            await sendMessage(chatId, summaryMsg, buildStorylineInlineKeyboard(symbol));
          }
        }
      }

      const activeSummaryEntry = dailySummaryStateByPair.get(symbol);
      if (activeSummaryEntry && activeSummaryEntry.setup?.bias === activeBias) {
        await new Promise(resolve => setTimeout(resolve, 12000));
        const rawH4 = await getMarketCandles(symbol, "4h", 120);
        const h4Candles = Array.isArray(rawH4) ? rawH4 : [];

        const h4Break = evaluateH4BreakoutConfirmation(h4Candles, activeSummaryEntry.setup);
        if (h4Break) {
          const confirmKey = `${symbol}:${activeSummaryEntry.summaryKey}:${h4Break.datetime}:${h4Break.bias}`;
          if (!deliveredH4Confirmations.has(confirmKey)) {
            deliveredH4Confirmations.add(confirmKey);

            const isDevelopingCandleStage = d1Candles.length > activeSummaryEntry.d1CountAtSummary;
            const stageLabel = isDevelopingCandleStage
              ? "Developing D1 candle after prev-day tap"
              : "Prev-day D1 tap/close";
            const badge = h4Break.bias === "BULLISH" ? "🟢" : "🔴";
            const confirmMsg =
              `${badge} <b>DAILY & 4H ALIGNED — ${escapeHtml(symbol)}</b>\n\n` +
              `Bias: <b>${h4Break.bias}</b> (${stageLabel})\n` +
              `H4: <b>${h4Break.summary}</b>\n` +
              `Prev D1 Close: ${formatBreakDate12h(activeSummaryEntry.setup.prevDayDate)}\n\n` +
              `Sent ${formatWatTimestamp()}`;

            for (const chatId of recipients) {
              await sendMessage(chatId, confirmMsg, buildStorylineInlineKeyboard(symbol));
            }
          }
        }
      }
    } catch (error) {
      console.error(`Watchlist daily summary / H4 monitor failed for ${symbol}:`, error.message);
      if (error && String(error.message).includes("429")) {
        await sleep(65000);
      }
    }
        await sleep(12000);
  }
}

let lastDailyDigestKey = null;

async function maybeRunDailyRecap() {
  const wat = getWatParts();
  if (!wat) return;

  const dayKey = `${wat.year}-${wat.month}-${wat.day}`;
  // Runs once daily around 07:00–07:29 WAT
  if (wat.hours24 === 7 && Number(wat.minutes) < 30 && lastDailyDigestKey !== dayKey) {
    lastDailyDigestKey = dayKey;
    const recipients = await getActiveTargetChatIds();
    for (const cid of recipients) {
      const overview = await buildWatchlistAlignmentOverview(
        cid,
        `DAILY UPDATE (${wat.year}-${wat.month}-${wat.day})`
      );
      await sendMessage(cid, overview);
    }
  }
}

function maybeRunStartOfWeekScan() {
  const wat = getWatParts();
  if (!wat) return;

  const weekendKey = `wknd-${wat.year}-${wat.month}-${wat.day}`;
  if (
    (wat.weekday === "Sat" || wat.weekday === "Sun") &&
    wat.hours24 >= 8 &&
    wat.hours24 < 11 &&
    lastWeeklyAutoScanKey !== weekendKey
  ) {
    lastWeeklyAutoScanKey = weekendKey;

    getActiveTargetChatIds()
      .then(async recipients => {
        for (const cid of recipients) {
          await sendMessage(
            cid,
            `<b>What are we trading for the week?</b>\n\n` +
              `Checking closed <b>W1</b> reactions, aligned <b>D1</b> breakouts, and <b>H4</b> confirmations in that same direction—and keeping automatic watch on your watchlist.`
          );
        }
        return runPacedMarketScan({
          targetCount: MARKET_SCAN_TARGET_COUNT,
          paceMs: MARKET_SCAN_PAIR_DELAY_MS,
          triggerLabel: "WEEKEND W1 > D1 > H4 SCAN",
          allowWeekend: typeof isWeekdayInWat==="function"?!isWeekdayInWat():true
        });
      })
      .catch(err => console.error("Weekend scan error:", err.message));
  }
}

let isCycleRunning = false;

async function runScheduledMonitorCycle() {
  if (isCycleRunning) return;
  isCycleRunning = true;

  const cycleCache = new Map();

  try {
    const recipients = await getActiveTargetChatIds();
    for (const chatId of recipients) {
      await runScheduledBotJobs(chatId);
    }
    await scanWatchlistOnce(cycleCache);
    await runWatchlistDailySummaryAndH4Monitor(null, cycleCache);
  } catch (err) {
    console.error("Scheduled monitor cycle error:", err.message);
  } finally {
    cycleCache.clear();
    isCycleRunning = false;
  }
}
      
function startWatchlistMonitor() {
    // Unified full-market scan at every 4H close (crypto-only on weekends via daily scan)
    setInterval(() => {
      const h4ScanSlot = typeof getCurrentH4CloseSlot === "function" ? getCurrentH4CloseSlot() : "";
      if (h4ScanSlot && h4ScanSlot !== lastH4ScanSlotRun && typeof runPacedMarketScan === "function") {
        lastH4ScanSlotRun = h4ScanSlot;
        runPacedMarketScan({
          targetCount: MARKET_SCAN_TARGET_COUNT,
          paceMs: typeof MARKET_SCAN_PAIR_DELAY_MS !== "undefined" ? MARKET_SCAN_PAIR_DELAY_MS : 2500,
          triggerLabel: "H4 CLOSE SCAN",
          allowWeekend: true
        }).catch((err) => console.error("[H4 CLOSE SCAN] Error:", err?.response?.status || err?.status || "", err?.config?.url || err?.request?.path || "", err?.message || err, err?.response?.data ? JSON.stringify(err.response.data).slice(0,200) : ""));
      }
    }, 60 * 1000);

  setTimeout(() => {
    runScheduledMonitorCycle().catch(err =>
      console.error("Initial monitor cycle error:", err.message)
    );
  }, 15000);

  // Check scheduled daily/weekly bot jobs every 60s
  setInterval(() => {
    runScheduledBotJobs(null).catch(err =>
      console.error("Scheduled bot jobs tick error:", err?.message || err)
    );
  }, 60 * 1000);

  /* 4H watchlist monitor interval disabled */
}

// =====================================
// SERVER START
// =====================================
const LISTEN_PORT = Number(process.env.SERVER_PORT || process.env.PORT || 3000);
app.listen(LISTEN_PORT, "0.0.0.0", () => {
  console.log(`DEE SM SLK BOT running on port ${LISTEN_PORT}`);
  startWatchlistMonitor();
});


const h4PullbackWatchlist = new Map();
const h4RealignSentKeys = new Set();
let lastH4WatcherSlot = "";
let isH4WatcherRunning = false;


const SCAN_H4_STATE_FILE = require("path").join(__dirname, "data", "ebo-monitor.json");
let scanH4Candidates = [];
function saveScanH4Candidates(list) {
  scanH4Candidates = Array.isArray(list) ? list : [];
  try { const cur = fs.existsSync(SCAN_H4_STATE_FILE) ? JSON.parse(fs.readFileSync(SCAN_H4_STATE_FILE, "utf8")) : {}; cur.scanCandidates = scanH4Candidates; fs.mkdirSync(require("path").dirname(SCAN_H4_STATE_FILE), { recursive: true }); fs.writeFileSync(SCAN_H4_STATE_FILE, JSON.stringify(cur, null, 2)); } catch (e) { console.warn("[H4 SCAN SAVE]", e && e.message || e); }
}

function recordPullbackWatchlist(items, label = "scan") {   if (!Array.isArray(items)) return;   let tracked = 0;   for (const item of items) {     const sym = item?.symbol || item?.pair;     if (!sym) continue;     const w1 = String(item?.wBias ?? item?.w1 ?? item?.weeklyBias ?? "").toUpperCase();     const d1 = String(item?.dBias ?? item?.d1 ?? item?.dailyBias ?? "").toUpperCase();     const h4 = String(item?.h4Bias ?? item?.h4 ?? "").toUpperCase();     const wdAligned = (w1 === "BULLISH" && d1 === "BULLISH") || (w1 === "BEARISH" && d1 === "BEARISH");     const isPullback = wdAligned && h4 !== w1;     if (isPullback) {       h4PullbackWatchlist.set(sym, { symbol: sym, bias: w1, dBias: w1, w1, d1, recordedAt: Date.now(), source: label });       tracked++;     } else {       h4PullbackWatchlist.delete(sym);     }   }   console.log(`[H4 WATCH] Tracked ${tracked} pullback pairs from ${label} (memory only).`); }
function getLatestH4CloseUtcSlot(now=new Date()){const h=now.getUTCHours(),m=now.getUTCMinutes(),slot=Math.floor(h/4)*4;if(h!==slot||m<10||m>30)return null;const iso=now.toISOString().slice(0,10),hh=String(slot).padStart(2,"0");return{key:iso+"T"+hh+":00Z",label:iso+" "+hh+":00 UTC"};}
const H4_MS=14400000,H4_BUFFER_MS=600000;function getNextH4ScanDelayMs(now=Date.now()){const slotEnd=Math.floor(now/H4_MS)*H4_MS;const target=slotEnd+H4_BUFFER_MS;return target>now?target-now:(slotEnd+H4_MS+H4_BUFFER_MS)-now;}
async function runTargetedH4PullbackCheck(evalFn){if(isH4WatcherRunning||!h4PullbackWatchlist.size||typeof evalFn!=="function")return;const slot=getLatestH4CloseUtcSlot();if(!slot||lastH4WatcherSlot===slot.key)return;isH4WatcherRunning=true;lastH4WatcherSlot=slot.key;try{const realigned=[];for(const[sym,meta]of[...h4PullbackWatchlist.entries()]){if(isWeekendWat()&&!isCryptoWeekendSymbol(sym))continue;const k="h4-"+slot.key+"-"+sym;if(h4RealignSentKeys.has(k))continue;try{const r=await evalFn(sym);if(r&&r.dBias&&r.dBias!==meta.dBias){h4PullbackWatchlist.delete(sym);continue;}const bo=(typeof detectRecentH4Breakout==="function"&&Array.isArray(r?.candles))?detectRecentH4Breakout(r.candles,meta.bias):null;if(bo||(r&&r.h4Bias===meta.dBias)){h4RealignSentKeys.add(k);h4PullbackWatchlist.delete(sym);realigned.push({sym,dir:meta.dBias==="BULLISH"?"BUY (W↑ D↑ H4↑)":"SELL (W↓ D↓ H4↓)",price:bo?.closePrice??r?.price??r?.close??null,boLevel:bo?.level??null});}}catch(e){console.warn("[H4 WATCH]",sym,e&&e.message||e);}await new Promise(r=>setTimeout(r,12000));}if(realigned.length&&typeof getActiveTargetChatIds==="function"&&typeof sendMessage==="function"){const ids=await getActiveTargetChatIds();const lines=realigned.map(x=>x.price?"• <b>"+x.sym+"</b> — "+x.dir+" @ <code>"+x.price+"</code>":"• <b>"+x.sym+"</b> — "+x.dir);const msg="🔔 <b>H4 PULLBACK REALIGNED</b> ("+slot.label+")\n\n"+lines.join("\n")+"\n\n<i>Now aligned with W1 & D1.</i>";for(const id of ids){try{await sendMessage(id,msg);}catch(e){console.warn("[H4 WATCH] send",id,e&&e.message||e);}}}}finally{isH4WatcherRunning=false;}}

async function sendChristmasBroadcastOnce(){const f="/home/container/.xmas_sent_2026";if(process.env.SEND_XMAS_BROADCAST!=="1"||require("fs").existsSync(f))return;const recipients=await getActiveTargetChatIds();const msg=["🎄 <b>Merry Christmas!</b>","","Wishing you and yours a great holiday season. Just a quick heads-up that the <b>scheduled market scanner is temporarily paused for today (Dec 25)</b>.","","You can still use the rest of the bot as usual—including <b>AI</b>, <b>/check</b>, and the other interactive tools. Scans resume tomorrow."].join("\n");for(const id of recipients){try{await sendMessage(id,msg);}catch(e){console.warn("[XMAS]",id,e&&e.message||e);}await new Promise(r=>setTimeout(r,1500));}require("fs").writeFileSync(f,new Date().toISOString(),"utf8");console.log("[XMAS] Sent to",recipients.length,"recipients.");}
setTimeout(()=>{sendChristmasBroadcastOnce().catch(e=>console.error("[XMAS]",e&&e.message||e));},4000);

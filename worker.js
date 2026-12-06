
/* ==========================================================
   HARUDGENS CALL — SOLANA EARLY HUNTER
   VERSION 1.0.1 — CALLS FIX
   Cloudflare Workers + KV + Telegram
   ========================================================== */

const APP_NAME = "Harudgens Call";
const VERSION = "1.0.1-final";

const DEX = "https://api.dexscreener.com";
const RPC = "https://api.mainnet-beta.solana.com";

const CALLS_KEY = "harudgens:calls:v1";
const WALLETS_KEY = "harudgens:wallets:v1";
const DAILY_KEY = "harudgens:daily:v1";
const LAST_SCAN_KEY = "harudgens:last-scan:v1";

const MAX_DISCOVERY = 10;
const MAX_CALLS = 300;
const MAX_WALLETS = 1000;
const MAX_DEEP_SCAN = 3;
const MAX_TELEGRAM_LENGTH = 3500;

const MILESTONES = [50, 100, 200, 300, 500, 1000];

const MENU = {
  keyboard: [
    [{ text: "/scan" }, { text: "/help" }],
    [{ text: "/calls" }, { text: "/report" }],
    [{ text: "/status" }]
  ],
  resize_keyboard: true,
  is_persistent: true
};

/* ================= BASIC HELPERS ================= */

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8"
    }
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function n(v, fallback = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
}

function fmt(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) {
    return "N/A";
  }

  return Number(v).toLocaleString("en-US", {
    maximumFractionDigits: digits
  });
}

function money(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) {
    return "N/A";
  }

  const x = Number(v);

  if (x >= 1e9) return "$" + (x / 1e9).toFixed(2) + "B";
  if (x >= 1e6) return "$" + (x / 1e6).toFixed(2) + "M";
  if (x >= 1e3) return "$" + (x / 1e3).toFixed(2) + "K";

  return "$" + x.toFixed(2);
}

function pct(v) {
  if (!Number.isFinite(Number(v))) return "N/A";

  const x = Number(v);
  return (x > 0 ? "+" : "") + x.toFixed(2) + "%";
}

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[c]);
}

function jstDate() {
  return new Date(Date.now() + 9 * 3600000)
    .toISOString()
    .slice(0, 10);
}

function jstHour() {
  return new Date(Date.now() + 9 * 3600000).getUTCHours();
}

async function getJSON(url, options = {}, timeout = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ================= KV STORAGE ================= */

async function readKV(env, key, fallback) {
  try {
    return (await env.STATE.get(key, "json")) ?? fallback;
  } catch {
    return fallback;
  }
}

async function writeKV(env, key, value) {
  await env.STATE.put(key, JSON.stringify(value));
}

async function getCalls(env) {
  const calls = await readKV(env, CALLS_KEY, []);
  return Array.isArray(calls) ? calls : [];
}

async function getWallets(env) {
  return await readKV(env, WALLETS_KEY, {});
}

/*
 * FIX PENTING:
 * Fungsi saveCalls sebelumnya belum ada.
 * Semua riwayat token disimpan ke KV STATE.
 */
async function saveCalls(env, calls) {
  if (!Array.isArray(calls)) {
    throw new Error("Format riwayat token tidak valid");
  }

  const trimmed = calls.slice(-MAX_CALLS);
  await writeKV(env, CALLS_KEY, trimmed);
}

/* ================= TELEGRAM ================= */

async function tg(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    throw new Error("Telegram secrets belum dikonfigurasi");
  }

  const result = await getJSON(
    "https://api.telegram.org/bot" +
    env.TELEGRAM_BOT_TOKEN + "/" + method,
    {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );

  if (!result.ok) {
    throw new Error(result.description || "Telegram API error");
  }

  return result;
}

async function send(env, text, extra = {}) {
  return await tg(env, "sendMessage", {
    chat_id: env.TELEGRAM_CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra
  });
}

async function menu(env, text) {
  return send(env, text, {
    reply_markup: MENU
  });
}

/* ================= DEX DISCOVERY ================= */

async function discoverTokens() {
  const paths = [
    "/token-profiles/latest/v1",
    "/token-boosts/latest/v1"
  ];

  const found = new Map();

  for (const path of paths) {
    try {
      const data = await getJSON(DEX + path);

      if (!Array.isArray(data)) continue;

      for (const item of data) {
        if (
          item.chainId === "solana" &&
          item.tokenAddress
        ) {
          found.set(item.tokenAddress, item);
        }
      }
    } catch {
      // Lanjutkan jika satu sumber discovery gagal.
    }
  }

  return [...found.keys()].slice(0, MAX_DISCOVERY);
}

async function getPairs(addresses) {
  if (!addresses.length) return [];

  const url = DEX + "/tokens/v1/solana/" + addresses.join(",");
  const data = await getJSON(url);

  return Array.isArray(data) ? data : [];
}

function bestPairs(pairs, addresses) {
  const result = new Map();

  for (const address of addresses) {
    const matching = pairs
      .filter(p =>
        p.baseToken?.address === address ||
        p.quoteToken?.address === address
      )
      .sort((a, b) =>
        n(b.liquidity?.usd) - n(a.liquidity?.usd)
      );

    if (matching.length) {
      result.set(address, matching[0]);
    }
  }

  return result;
}

/* ================= SOLANA RPC ================= */

async function rpc(method, params) {
  return await getJSON(RPC, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params
    })
  });
}

function tokenDeltas(tx, mint) {
  const changes = new Map();

  for (const item of tx?.meta?.preTokenBalances || []) {
    if (item.mint !== mint || !item.owner) continue;

    const amount = n(item.uiTokenAmount?.uiAmount);

    changes.set(
      item.owner,
      (changes.get(item.owner) || 0) - amount
    );
  }

  for (const item of tx?.meta?.postTokenBalances || []) {
    if (item.mint !== mint || !item.owner) continue;

    const amount = n(item.uiTokenAmount?.uiAmount);

    changes.set(
      item.owner,
      (changes.get(item.owner) || 0) + amount
    );
  }

  return [...changes.entries()]
    .filter(([, delta]) => Math.abs(delta) > 0)
    .map(([owner, delta]) => ({ owner, delta }));
}

async function samplePair(pairAddress, mint) {
  const result = {
    status: "DATA_INSUFFICIENT",
    buyers: [],
    sellers: [],
    sampled: 0
  };

  if (!pairAddress) return result;

  try {
    const sigs = await rpc(
      "getSignaturesForAddress",
      [pairAddress, { limit: 2 }]
    );

    for (const row of sigs?.result || []) {
      if (row.err) continue;

      await sleep(150);

      const response = await rpc("getTransaction", [
        row.signature,
        {
          encoding: "jsonParsed",
          maxSupportedTransactionVersion: 0
        }
      ]);

      const tx = response?.result;
      if (!tx) continue;

      result.sampled++;

      for (const item of tokenDeltas(tx, mint)) {
        if (item.delta > 0) result.buyers.push(item.owner);
        if (item.delta < 0) result.sellers.push(item.owner);
      }
    }

    result.buyers = [...new Set(result.buyers)].slice(0, 10);
    result.sellers = [...new Set(result.sellers)].slice(0, 10);

    result.status = result.sampled
      ? "LIMITED_TRANSACTION_SAMPLE"
      : "DATA_INSUFFICIENT";

  } catch {
    result.status = "DATA_INSUFFICIENT";
  }

  return result;
}

async function directFunder(wallet) {
  if (!wallet) {
    return {
      status: "DATA_INSUFFICIENT",
      funder: null
    };
  }

  try {
    const sigs = await rpc(
      "getSignaturesForAddress",
      [wallet, { limit: 5 }]
    );

    for (const row of sigs?.result || []) {
      if (row.err) continue;

      await sleep(150);

      const response = await rpc("getTransaction", [
        row.signature,
        {
          encoding: "jsonParsed",
          maxSupportedTransactionVersion: 0
        }
      ]);

      const tx = response?.result;
      if (!tx) continue;

      const instructions = [
        ...(tx.transaction?.message?.instructions || []),
        ...(tx.meta?.innerInstructions || [])
          .flatMap(x => x.instructions || [])
      ];

      for (const instruction of instructions) {
        const info = instruction.parsed?.info;

        if (
          instruction.program === "system" &&
          instruction.parsed?.type === "transfer" &&
          info?.destination === wallet &&
          info?.source
        ) {
          return {
            status: "DIRECT_FUNDER_CANDIDATE",
            funder: info.source
          };
        }
      }
    }
  } catch {
    // Public RPC dapat terkena rate limit.
  }

  return {
    status: "DATA_INSUFFICIENT",
    funder: null
  };
}

/* ================= WALLET OBSERVATIONS ================= */

async function recordWallets(env, wallets) {
  const history = await getWallets(env);
  const result = [];

  for (const wallet of [...new Set(wallets)].slice(0, 10)) {
    if (!history[wallet]) {
      history[wallet] = {
        observedTokens: 0,
        firstSeen: Date.now(),
        lastSeen: Date.now()
      };
    }

    history[wallet].observedTokens++;
    history[wallet].lastSeen = Date.now();

    result.push({
      wallet,
      label: history[wallet].observedTokens > 1
        ? "REPEAT_BUYER_CANDIDATE"
        : "NEW_OBSERVED_WALLET",
      observedTokens: history[wallet].observedTokens
    });
  }

  const keys = Object.keys(history);

  if (keys.length > MAX_WALLETS) {
    keys.sort((a, b) =>
      n(history[a].lastSeen) - n(history[b].lastSeen)
    );

    for (const key of keys.slice(0, keys.length - MAX_WALLETS)) {
      delete history[key];
    }
  }

  await writeKV(env, WALLETS_KEY, history);

  return result;
}

/* ================= RUNNER ENGINE ================= */

function evaluateRunner(pair) {
  const m = {
    liquidity: Number(pair.liquidity?.usd),
    volume1h: Number(pair.volume?.h1),
    volume24h: Number(pair.volume?.h24),
    buys1h: Number(pair.txns?.h1?.buys),
    sells1h: Number(pair.txns?.h1?.sells),
    priceChange1h: Number(pair.priceChange?.h1),
    marketCap: Number(pair.marketCap || pair.fdv),
    ageHours: pair.pairCreatedAt
      ? Math.max(0, (Date.now() - pair.pairCreatedAt) / 3600000)
      : null
  };

  let points = 0;
  let coverage = 0;

  function add(value, max, weight) {
    if (!Number.isFinite(value)) return;

    points += Math.max(0, Math.min(1, value / max)) * weight;
    coverage += weight;
  }

  add(m.liquidity, 50000, 15);

  if (m.volume1h >= 0 && m.volume24h > 0) {
    add(m.volume1h / (m.volume24h / 24), 4, 15);
  }

  if (
    Number.isFinite(m.buys1h) &&
    Number.isFinite(m.sells1h)
  ) {
    const total = m.buys1h + m.sells1h;

    add(total > 0 ? m.buys1h / total : 0, 1, 20);
  }

  add(Math.max(0, m.priceChange1h), 30, 15);

  if (
    Number.isFinite(m.buys1h) &&
    Number.isFinite(m.sells1h)
  ) {
    add(m.buys1h + m.sells1h, 100, 10);
  }

  if (m.ageHours !== null) {
    const ageScore = m.ageHours <= 1 ? 1 :
      m.ageHours <= 6 ? 0.8 :
      m.ageHours <= 24 ? 0.5 :
      m.ageHours <= 72 ? 0.2 : 0;

    points += ageScore * 10;
    coverage += 10;
  }

  if (
    Number.isFinite(m.marketCap) &&
    Number.isFinite(m.liquidity) &&
    m.liquidity > 0
  ) {
    const ratio = m.marketCap / m.liquidity;

    const ratioScore = ratio <= 10 ? 1 :
      ratio <= 25 ? 0.7 :
      ratio <= 50 ? 0.4 : 0.1;

    points += ratioScore * 15;
    coverage += 15;
  }

  const score = coverage
    ? Math.round(points / coverage * 100)
    : 0;

  let classification = "DATA INSUFFICIENT";

  if (coverage >= 40) {
    if (score >= 80 && coverage >= 65) {
      classification = "STRONG RUNNER CANDIDATE";
    } else if (score >= 70 && coverage >= 50) {
      classification = "POTENTIAL RUNNER";
    } else if (score >= 50) {
      classification = "WATCH";
    } else {
      classification = "AVOID";
    }
  }

  const redFlags = [];

  if (Number.isFinite(m.liquidity) && m.liquidity < 3000) {
    redFlags.push("LOW LIQUIDITY");
  }

  if (
    Number.isFinite(m.buys1h) &&
    Number.isFinite(m.sells1h) &&
    m.sells1h >= 5 &&
    m.sells1h > m.buys1h * 2
  ) {
    redFlags.push("SELL PRESSURE");
  }

  if (
    Number.isFinite(m.priceChange1h) &&
    m.priceChange1h < -30
  ) {
    redFlags.push("SHARP PRICE DECLINE");
  }

  if (redFlags.length) classification = "AVOID";

  return {
    score,
    coverage,
    classification,
    redFlags,
    metrics: m
  };
}

/* ================= TOKEN RECORD ================= */

function makeRecord(address, pair, runner, wallets, funding) {
  const price = n(pair.priceUsd);
  const mc = n(pair.marketCap || pair.fdv);

  const isBase = pair.baseToken?.address === address;
  const token = isBase ? pair.baseToken : pair.quoteToken;

  return {
    address,
    name: token?.name || "Unknown",
    symbol: token?.symbol || "UNKNOWN",
    pairAddress: pair.pairAddress || null,
    dexUrl: pair.url || null,

    firstAt: Date.now(),
    firstPrice: price,
    currentPrice: price,
    peakPrice: price,

    firstMC: mc,
    currentMC: mc,
    peakMC: mc,

    currentChangePct: 0,
    peakChangePct: 0,

    sentMilestones: [],
    runner,
    walletAnalysis: wallets || [],
    funding: funding || {
      status: "DATA_INSUFFICIENT",
      funder: null
    },

    holderStatus: "DATA_INSUFFICIENT",
    smartMoneyStatus: "LIMITED_CANDIDATE_DATA",
    lastUpdated: Date.now()
  };
}

function updatePerformance(record, pair) {
  const price = n(pair.priceUsd);
  const mc = n(pair.marketCap || pair.fdv);

  if (!record.firstPrice && price > 0) {
    record.firstPrice = price;
  }

  if (!record.firstMC && mc > 0) {
    record.firstMC = mc;
  }

  if (price > 0) {
    record.currentPrice = price;
    record.peakPrice = Math.max(record.peakPrice || 0, price);
  }

  if (mc > 0) {
    record.currentMC = mc;
    record.peakMC = Math.max(record.peakMC || 0, mc);
  }

  if (record.firstPrice > 0 && price > 0) {
    record.currentChangePct =
      (price / record.firstPrice - 1) * 100;

    record.peakChangePct =
      (record.peakPrice / record.firstPrice - 1) * 100;
  }

  if (record.firstMC > 0 && mc > 0) {
    record.currentMCChangePct =
      (mc / record.firstMC - 1) * 100;
  }

  record.lastUpdated = Date.now();

  return record;
}

/* ================= ALERTS ================= */

function runnerName(value) {
  const labels = {
    "STRONG RUNNER CANDIDATE": "🚀 STRONG RUNNER CANDIDATE",
    "POTENTIAL RUNNER": "⚛️ POTENTIAL RUNNER",
    "WATCH": "👀 WATCH",
    "AVOID": "⛔ AVOID",
    "DATA INSUFFICIENT": "❔ DATA INSUFFICIENT"
  };

  return labels[value] || value;
}

function discoveryMessage(r) {
  const m = r.runner.metrics;

  return (
    "⚛️ <b>HARUDGENS CALL — NEW TOKEN</b>\n\n" +
    "<b>Token:</b> " + esc(r.name) + " (" + esc(r.symbol) + ")\n" +
    "<b>CA:</b>\n<code>" + esc(r.address) + "</code>\n\n" +

    "<b>Runner Score:</b> " + r.runner.score + "/100\n" +
    "<b>Classification:</b> " + esc(runnerName(r.runner.classification)) + "\n" +
    "<b>Data Coverage:</b> " + r.runner.coverage + "%\n\n" +

    "<b>Price:</b> $" + fmt(r.currentPrice, 8) + "\n" +
    "<b>Market Cap:</b> " + money(r.currentMC) + "\n" +
    "<b>Liquidity:</b> " + money(m.liquidity) + "\n" +
    "<b>Volume H1:</b> " + money(m.volume1h) + "\n" +
    "<b>Buy / Sell H1:</b> " +
    fmt(m.buys1h, 0) + " / " + fmt(m.sells1h, 0) + "\n" +
    "<b>Price Change H1:</b> " + pct(m.priceChange1h) + "\n\n" +

    "<b>Smart Money:</b> LIMITED DATA\n" +
    "<b>Holder Retention:</b> DATA INSUFFICIENT\n" +
    "<b>Funding:</b> " + esc(r.funding.status) + "\n" +
    "<b>Historical ROI:</b> NOT VERIFIED\n" +

    (r.runner.redFlags.length
      ? "\n⚠️ <b>Red Flags:</b> " +
        esc(r.runner.redFlags.join(", ")) + "\n"
      : "") +

    (r.dexUrl
      ? '\n<a href="' + esc(r.dexUrl) + '">Open DEX Screener</a>\n'
      : "") +

    "\n<i>Research alert only. Not a buy instruction.</i>"
  );
}

function milestoneMessage(r, milestone) {
  return (
    "🚀 <b>HARUDGENS CALL — UPWARD MILESTONE</b>\n\n" +
    "<b>Token:</b> " + esc(r.name) + " (" + esc(r.symbol) + ")\n" +
    "<b>CA:</b>\n<code>" + esc(r.address) + "</code>\n\n" +
    "<b>Milestone:</b> +" + milestone + "%\n" +
    "<b>Current Change:</b> " + pct(r.currentChangePct) + "\n" +
    "<b>Peak Change:</b> " + pct(r.peakChangePct) + "\n" +
    "<b>Current MC:</b> " + money(r.currentMC) + "\n" +
    "<b>Peak MC:</b> " + money(r.peakMC) + "\n" +
    "<b>Elapsed:</b> " +
    fmt((Date.now() - r.firstAt) / 3600000, 1) + " hours\n\n" +
    "<i>Unrealized performance since first alert, not realized profit.</i>"
  );
}

/* ================= SCANNER ================= */

async function runScan(env) {
  const addresses = await discoverTokens();
  const pairs = await getPairs(addresses);
  const selected = bestPairs(pairs, addresses);

  const calls = await getCalls(env);
  const lookup = new Map(calls.map(x => [x.address, x]));

  let newCalls = 0;
  let runners = 0;
  let insufficient = 0;
  let deepScans = 0;

  for (const address of addresses) {
    const pair = selected.get(address);
    if (!pair) continue;

    const runner = evaluateRunner(pair);
    const existing = lookup.get(address);

    if (!existing) {
      let walletAnalysis = [];
      let funding = {
        status: "DATA_INSUFFICIENT",
        funder: null
      };

      let transactionSampleStatus = "NOT_SCANNED";

      if (deepScans < MAX_DEEP_SCAN && pair.pairAddress) {
        deepScans++;
        transactionSampleStatus = "LIMITED_SAMPLE";

        const sample = await samplePair(
          pair.pairAddress,
          address
        );

        transactionSampleStatus = sample.status;

        walletAnalysis = await recordWallets(
          env,
          sample.buyers
        );

        if (sample.buyers.length) {
          funding = await directFunder(sample.buyers[0]);
        }

        await sleep(200);
      }

      const record = makeRecord(
        address,
        pair,
        runner,
        walletAnalysis,
        funding
      );

      record.transactionSampleStatus = transactionSampleStatus;

      calls.push(record);
      lookup.set(address, record);
      newCalls++;

      if (
        runner.classification === "POTENTIAL RUNNER" ||
        runner.classification === "STRONG RUNNER CANDIDATE"
      ) {
        runners++;
      }

      if (runner.classification === "DATA INSUFFICIENT") {
        insufficient++;
      }

      await send(env, discoveryMessage(record));
      await sleep(250);

      continue;
    }

    updatePerformance(existing, pair);
    existing.runner = runner;

    if (!Array.isArray(existing.sentMilestones)) {
      existing.sentMilestones = [];
    }

    // Hanya kirim milestone kenaikan.
    // Penurunan tetap dilacak tanpa alert otomatis.
    for (const milestone of MILESTONES) {
      if (
        existing.currentChangePct >= milestone &&
        !existing.sentMilestones.includes(milestone)
      ) {
        await send(env, milestoneMessage(existing, milestone));
        existing.sentMilestones.push(milestone);
        await sleep(200);
      }
    }
  }

  // Simpan seluruh riwayat setelah proses scan.
  await saveCalls(env, calls);

  await writeKV(env, LAST_SCAN_KEY, {
    at: Date.now(),
    checked: addresses.length,
    newCalls,
    runners,
    insufficient
  });

  return {
    checked: addresses.length,
    newCalls,
    runners,
    insufficient
  };
}

/* ================= CALL HISTORY ================= */

/*
 * Membagi pesan menjadi beberapa bagian agar tidak
 * melewati batas panjang pesan Telegram.
 */
function splitTelegramText(text, maxLength = MAX_TELEGRAM_LENGTH) {
  const lines = text.split("\n");
  const chunks = [];
  let current = "";

  for (const line of lines) {
    const next = current ? current + "\n" + line : line;

    if (next.length > maxLength && current) {
      chunks.push(current);
      current = line;
    } else {
      current = next;
    }
  }

  if (current) chunks.push(current);

  return chunks;
}

async function sendCalls(env) {
  const calls = await getCalls(env);

  if (!calls.length) {
    return menu(
      env,
      "📭 <b>Belum ada riwayat token.</b>\n\n" +
      "Jalankan /scan terlebih dahulu."
    );
  }

  const recent = calls.slice(-12).reverse();

  let text =
    "📊 <b>HARUDGENS CALL — RECENT TOKENS</b>\n" +
    "Total tracked: " + calls.length + "\n\n";

  for (const c of recent) {
    const runnerScore = c.runner &&
      Number.isFinite(Number(c.runner.score))
      ? c.runner.score + "/100"
      : "N/A";

    const elapsed = c.firstAt
      ? fmt((Date.now() - c.firstAt) / 3600000, 1) + " hours"
      : "N/A";

    text +=
      "━━━━━━━━━━━━━━━━━━\n" +
      "<b>" + esc(c.name || "Unknown") +
      " (" + esc(c.symbol || "UNKNOWN") + ")</b>\n" +
      "CA:\n<code>" + esc(c.address || "N/A") + "</code>\n" +
      "First price: $" + fmt(c.firstPrice, 8) + "\n" +
      "Current price: $" + fmt(c.currentPrice, 8) + "\n" +
      "Current change: " + pct(c.currentChangePct) + "\n" +
      "Peak change: " + pct(c.peakChangePct) + "\n" +
      "First MC: " + money(c.firstMC) + "\n" +
      "Current MC: " + money(c.currentMC) + "\n" +
      "Peak MC: " + money(c.peakMC) + "\n" +
      "Runner: " + runnerScore + "\n" +
      "Elapsed: " + elapsed + "\n";

    if (c.dexUrl) {
      text += '<a href="' + esc(c.dexUrl) + '">Open DEX Screener</a>\n';
    }

    text += "\n";
  }

  text +=
    "<i>Performance dihitung dari harga saat token pertama kali " +
    "dipanggil. Peak adalah kenaikan tertinggi yang berhasil " +
    "tercatat oleh scanner. Bukan profit terealisasi.</i>";

  const chunks = splitTelegramText(text);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;

    if (isLast) {
      await menu(env, chunks[i]);
    } else {
      await send(env, chunks[i]);
      await sleep(250);
    }
  }
}

/* ================= PERFORMANCE REPORT ================= */

async function sendReport(env) {
  const calls = await getCalls(env);

  if (!calls.length) {
    return menu(env, "Belum ada data performa token.");
  }

  const valid = calls.filter(c =>
    Number.isFinite(Number(c.currentChangePct))
  );

  const up = valid.filter(c => c.currentChangePct > 0);
  const down = valid.filter(c => c.currentChangePct < 0);

  const best = [...valid].sort(
    (a, b) => b.currentChangePct - a.currentChangePct
  )[0];

  const worst = [...valid].sort(
    (a, b) => a.currentChangePct - b.currentChangePct
  )[0];

  const avg = valid.length
    ? valid.reduce((sum, c) => sum + c.currentChangePct, 0) /
      valid.length
    : 0;

  let text =
    "📈 <b>HARUDGENS CALL — PERFORMANCE REPORT</b>\n\n" +
    "Total tracked: " + calls.length + "\n" +
    "Positive: " + up.length + "\n" +
    "Negative: " + down.length + "\n" +
    "Average change: " + pct(avg) + "\n\n";

  if (best) {
    text +=
      "🏆 <b>Best performer</b>\n" +
      esc(best.name) + " — " + pct(best.currentChangePct) + "\n" +
      "CA: <code>" + esc(best.address) + "</code>\n" +
      "Peak: " + pct(best.peakChangePct) + "\n\n";
  }

  if (worst) {
    text +=
      "📉 <b>Lowest performer</b>\n" +
      esc(worst.name) + " — " + pct(worst.currentChangePct) + "\n" +
      "CA: <code>" + esc(worst.address) + "</code>\n\n";
  }

  text +=
    "<i>Performance dihitung dari harga saat alert pertama. " +
    "Bukan profit terealisasi. Data yang tidak lagi tersedia " +
    "tidak dapat dianggap sebagai harga terkini.</i>";

  const chunks = splitTelegramText(text);

  for (let i = 0; i < chunks.length; i++) {
    if (i === chunks.length - 1) {
      await menu(env, chunks[i]);
    } else {
      await send(env, chunks[i]);
      await sleep(250);
    }
  }
}

/* ================= DAILY REPORT ================= */

async function dailyReport(env) {
  const today = jstDate();
  const previous = await readKV(env, DAILY_KEY, {});

  if (previous.date === today) return;

  const calls = await getCalls(env);

  if (!calls.length) {
    await writeKV(env, DAILY_KEY, { date: today });
    return;
  }

  const valid = calls.filter(c =>
    Number.isFinite(Number(c.currentChangePct))
  );

  const up = valid.filter(c => c.currentChangePct > 0);
  const down = valid.filter(c => c.currentChangePct < 0);

  const avg = valid.length
    ? valid.reduce((sum, c) => sum + c.currentChangePct, 0) /
      valid.length
    : 0;

  const best = [...valid].sort(
    (a, b) => b.currentChangePct - a.currentChangePct
  )[0];

  let text =
    "🗓️ <b>HARUDGENS CALL — DAILY REPORT</b>\n" +
    "Date: " + today + " (Japan Time)\n\n" +
    "Total calls tracked: " + calls.length + "\n" +
    "Positive: " + up.length + "\n" +
    "Negative: " + down.length + "\n" +
    "Average change: " + pct(avg) + "\n";

  if (best) {
    text +=
      "\n🏆 Best performer: " + esc(best.name) + "\n" +
      "Change: " + pct(best.currentChangePct) + "\n" +
      "Peak: " + pct(best.peakChangePct) + "\n" +
      "CA: <code>" + esc(best.address) + "</code>\n";
  }

  text +=
    "\n<i>All historical calls remain tracked. " +
    "Changes are unrealized price performance, not realized PnL.</i>";

  await send(env, text);
  await writeKV(env, DAILY_KEY, { date: today });
}

/* ================= TELEGRAM COMMANDS ================= */

async function handleUpdate(update, env) {
  const message = update.message;
  if (!message?.text) return;

  const chatId = String(message.chat?.id || "");

  if (chatId !== String(env.TELEGRAM_CHAT_ID)) return;

  const command = message.text.trim()
    .split(/\s+/)[0]
    .toLowerCase()
    .split("@")[0];

  if (command === "/start") {
    return menu(
      env,
      "⚛️ <b>HARUDGENS CALL</b>\n\n" +
      "Solana Early Hunter aktif.\n" +
      "Gunakan menu untuk memulai."
    );
  }

  if (command === "/help") {
    return menu(
      env,
      "⚛️ <b>HARUDGENS CALL — HELP</b>\n\n" +
      "/scan — Jalankan scanner\n" +
      "/calls — Riwayat token dan CA\n" +
      "/report — Laporan performa\n" +
      "/status — Status Worker\n" +
      "/help — Bantuan\n\n" +
      "Runner Score adalah penilaian indikator, " +
      "bukan jaminan token akan naik."
    );
  }

  if (command === "/status") {
    const last = await readKV(env, LAST_SCAN_KEY, null);
    const calls = await getCalls(env);

    return menu(
      env,
      "⚛️ <b>WORKER STATUS</b>\n\n" +
      "Worker: " + APP_NAME + "\n" +
      "Version: " + VERSION + "\n" +
      "KV: CONNECTED\n" +
      "Telegram: CONFIGURED\n" +
      "Discovery: DEX Screener polling\n" +
      "RPC: Limited sampling\n" +
      "Runner Engine: ACTIVE\n" +
      "Performance Tracker: ACTIVE\n" +
      "Call History: " + calls.length + " tokens\n" +
      "Holder Intelligence: DATA INSUFFICIENT\n" +
      "Historical ROI: NOT VERIFIED\n\n" +
      "Last scan: " +
      (last ? new Date(last.at).toISOString() : "Not scanned")
    );
  }

  if (command === "/scan") {
    await send(env, "🔎 Scanner dimulai...");

    try {
      const result = await runScan(env);

      return menu(
        env,
        "✅ <b>SCAN SELESAI</b>\n\n" +
        "Token ditemukan: " + result.checked + "\n" +
        "Token baru: " + result.newCalls + "\n" +
        "Runner candidates: " + result.runners + "\n" +
        "Data insufficient: " + result.insufficient + "\n\n" +
        "Gunakan /calls untuk melihat daftar token."
      );
    } catch (error) {
      console.error("Manual scan error:", error);

      return send(
        env,
        "⚠️ Scan gagal: " + esc(error.message)
      );
    }
  }

  if (command === "/calls") {
    try {
      return await sendCalls(env);
    } catch (error) {
      console.error("/calls error:", error);

      return send(
        env,
        "⚠️ Gagal mengambil riwayat token.\n" +
        "Error: " + esc(error.message)
      );
    }
  }

  if (command === "/report") {
    try {
      return await sendReport(env);
    } catch (error) {
      console.error("/report error:", error);

      return send(
        env,
        "⚠️ Gagal membuat laporan.\n" +
        "Error: " + esc(error.message)
      );
    }
  }

  return menu(env, "Perintah tidak dikenal. Gunakan /help.");
}

/* ================= WORKER ENTRY ================= */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({
        ok: true,
        worker: APP_NAME,
        version: VERSION,
        scanner: "DEX Screener polling",
        runnerEngine: true,
        performanceTracker: true,
        callHistory: true,
        kvBinding: !!env.STATE,
        telegramConfigured: !!(
          env.TELEGRAM_BOT_TOKEN &&
          env.TELEGRAM_CHAT_ID
        ),
        holderIntelligence: "DATA INSUFFICIENT",
        historicalWalletROI: "NOT VERIFIED"
      });
    }

    if (
      request.method === "POST" &&
      url.pathname === "/telegram"
    ) {
      let update;

      try {
        update = await request.json();
      } catch {
        return json({
          ok: false,
          error: "Invalid JSON"
        }, 400);
      }

      ctx.waitUntil(
        handleUpdate(update, env).catch(async error => {
          console.error("Telegram handler:", error);

          try {
            if (update.message?.chat?.id) {
              await send(
                env,
                "⚠️ Worker error: " + esc(error.message)
              );
            }
          } catch (sendError) {
            console.error("Telegram error reply:", sendError);
          }
        })
      );

      return json({ ok: true });
    }

    return new Response("Not found", {
      status: 404
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await runScan(env);

        // Cron berjalan setiap 15 menit.
        // Tengah malam JST sama dengan pukul 15 UTC.
        if (jstHour() === 0) {
          await dailyReport(env);
        }
      } catch (error) {
        console.error("Scheduled scan:", error);
      }
    })());
  }
};

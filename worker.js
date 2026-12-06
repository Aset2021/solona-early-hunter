/* ==========================================================
   HARUDGENS CALL — SOLANA EARLY HUNTER
   VERSION 2.1 — KV OPTIMIZED PUBLIC FINAL
   Cloudflare Workers + KV + Telegram

   REQUIRED SECRETS:
   TELEGRAM_BOT_TOKEN
   TELEGRAM_CHAT_ID       = ADMIN TELEGRAM CHAT/USER ID

   OPTIONAL SECRET:
   ADMIN_TELEGRAM_ID      = ADMIN USER ID (recommended)

   REQUIRED KV:
   STATE

   IMPORTANT:
   - Scanner scoring and sampling logic retained.
   - KV writes are batched.
   - Legacy KV keys are read as fallback.
   ========================================================== */

const APP_NAME = "Harudgens Call";
const VERSION = "2.1-kv-optimized-final";

const DEX = "https://api.dexscreener.com";
const RPC = "https://api.mainnet-beta.solana.com";

const SUPPORT_WALLET =
  "Fd4hy9FcTAJ8xj8ShBQcEJZb9BfeaCgkibb2NSM6adBW";

const SUPPORT_NETWORK = "Solana SPL";
const DAILY_SCAN_LIMIT = 10;

/* Legacy keys — retained for migration/read fallback. */
const CALLS_KEY = "harudgens:calls:v1";
const WALLETS_KEY = "harudgens:wallets:v1";
const DAILY_KEY = "harudgens:daily:v1";
const LAST_SCAN_KEY = "harudgens:last-scan:v1";
const USERS_KEY = "harudgens:users:v1";
const QUOTA_KEY = "harudgens:quotas:v1";
const FEEDBACK_KEY = "harudgens:feedback:v1";

/* New combined storage keys. */
const SCAN_STATE_KEY = "harudgens:scan-state:v2";
const USER_STATE_KEY = "harudgens:user-state:v2";

const MAX_DISCOVERY = 10;
const MAX_CALLS = 300;
const MAX_WALLETS = 1000;
const MAX_DEEP_SCAN = 3;
const MAX_TELEGRAM_LENGTH = 3500;
const MAX_USERS = 10000;
const MAX_FEEDBACK = 500;

const MILESTONES = [50, 100, 200, 300, 500, 1000];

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

function shortWallet(v) {
  const s = String(v || "");
  return s.length > 12
    ? s.slice(0, 6) + "..." + s.slice(-5)
    : s;
}

/* WIB = UTC+7. Daily quota resets at 00:00 WIB. */
function wibDate() {
  return new Date(Date.now() + 7 * 3600000)
    .toISOString()
    .slice(0, 10);
}

function wibHour() {
  return new Date(Date.now() + 7 * 3600000).getUTCHours();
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

/*
 * One combined scan-state object:
 * {
 *   calls: [],
 *   wallets: {},
 *   lastScan: {},
 *   dailyReportDate: ""
 * }
 *
 * Existing v1 keys are read if v2 does not exist.
 */
async function getScanState(env) {
  const current = await readKV(env, SCAN_STATE_KEY, null);

  if (current && typeof current === "object") {
    return {
      calls: Array.isArray(current.calls) ? current.calls : [],
      wallets: current.wallets && typeof current.wallets === "object"
        ? current.wallets
        : {},
      lastScan: current.lastScan || null,
      dailyReportDate: current.dailyReportDate || ""
    };
  }

  const [legacyCalls, legacyWallets, legacyLastScan] =
    await Promise.all([
      readKV(env, CALLS_KEY, []),
      readKV(env, WALLETS_KEY, {}),
      readKV(env, LAST_SCAN_KEY, null)
    ]);

  return {
    calls: Array.isArray(legacyCalls) ? legacyCalls : [],
    wallets: legacyWallets && typeof legacyWallets === "object"
      ? legacyWallets
      : {},
    lastScan: legacyLastScan,
    dailyReportDate: ""
  };
}

async function saveScanState(env, state) {
  state.calls = Array.isArray(state.calls)
    ? state.calls.slice(-MAX_CALLS)
    : [];

  state.wallets = state.wallets &&
    typeof state.wallets === "object"
    ? state.wallets
    : {};

  await writeKV(env, SCAN_STATE_KEY, state);
}

async function getCalls(env) {
  const state = await getScanState(env);
  return state.calls;
}

async function getWallets(env) {
  const state = await getScanState(env);
  return state.wallets;
}

/*
 * Combined user and quota storage:
 * {
 *   users: {},
 *   quotas: {}
 * }
 *
 * Legacy v1 keys are read as fallback.
 */
async function getUserState(env) {
  const current = await readKV(env, USER_STATE_KEY, null);

  if (current && typeof current === "object") {
    return {
      users: current.users && typeof current.users === "object"
        ? current.users
        : {},
      quotas: current.quotas && typeof current.quotas === "object"
        ? current.quotas
        : {}
    };
  }

  const [legacyUsers, legacyQuotas] = await Promise.all([
    readKV(env, USERS_KEY, {}),
    readKV(env, QUOTA_KEY, {})
  ]);

  return {
    users: legacyUsers && typeof legacyUsers === "object"
      ? legacyUsers
      : {},
    quotas: legacyQuotas && typeof legacyQuotas === "object"
      ? legacyQuotas
      : {}
  };
}

async function saveUserState(env, state) {
  await writeKV(env, USER_STATE_KEY, state);
}

/* ================= USER MANAGEMENT ================= */

function isAdmin(env, userId) {
  const adminId = env.ADMIN_TELEGRAM_ID || env.TELEGRAM_CHAT_ID;
  return String(userId) === String(adminId);
}

/*
 * Register only writes KV when:
 * - User is new, or
 * - User profile information actually changes.
 *
 * Existing users sending ordinary messages no longer cause KV writes.
 */
async function registerUser(env, user) {
  const state = await getUserState(env);
  const users = state.users;
  const id = String(user.id);

  let changed = false;

  if (!users[id]) {
    users[id] = {
      id,
      firstName: user.first_name || "Unknown",
      username: user.username || "",
      firstSeen: Date.now(),
      lastSeen: Date.now(),
      totalScans: 0,
      totalFeedback: 0
    };

    changed = true;
  } else {
    const firstName = user.first_name || users[id].firstName;
    const username = user.username || users[id].username;

    if (users[id].firstName !== firstName) {
      users[id].firstName = firstName;
      changed = true;
    }

    if (users[id].username !== username) {
      users[id].username = username;
      changed = true;
    }
  }

  if (changed) {
    const ids = Object.keys(users);

    if (ids.length > MAX_USERS) {
      ids.sort((a, b) =>
        n(users[a].lastSeen) - n(users[b].lastSeen)
      );

      for (const key of ids.slice(0, ids.length - MAX_USERS)) {
        delete users[key];
      }
    }

    await saveUserState(env, state);
  }

  return users[id];
}

/* Read-only quota lookup. No KV write on /start. */
async function getQuota(env, userId) {
  const state = await getUserState(env);
  const today = wibDate();
  const id = String(userId);
  const quota = state.quotas[id];

  if (!quota || quota.date !== today) {
    return {
      date: today,
      used: 0
    };
  }

  return quota;
}

/*
 * A successful scan uses one combined user-state KV write.
 * Exhausted quota does not write KV.
 */
async function consumeScan(env, userId) {
  const state = await getUserState(env);
  const today = wibDate();
  const id = String(userId);

  if (!state.quotas[id] || state.quotas[id].date !== today) {
    state.quotas[id] = {
      date: today,
      used: 0
    };
  }

  if (n(state.quotas[id].used) >= DAILY_SCAN_LIMIT) {
    return {
      allowed: false,
      used: n(state.quotas[id].used),
      remaining: 0
    };
  }

  state.quotas[id].used++;

  if (state.users[id]) {
    state.users[id].totalScans =
      n(state.users[id].totalScans) + 1;

    state.users[id].lastSeen = Date.now();
  }

  await saveUserState(env, state);

  return {
    allowed: true,
    used: state.quotas[id].used,
    remaining: DAILY_SCAN_LIMIT - state.quotas[id].used
  };
}

async function getUserStats(env) {
  const state = await getUserState(env);
  const users = state.users;
  const quotas = state.quotas;
  const today = wibDate();

  const list = Object.values(users);

  const active = list.filter(u => {
    const q = quotas[String(u.id)];
    return q && q.date === today;
  });

  const scansToday = active.reduce((sum, u) => {
    const q = quotas[String(u.id)];
    return sum + n(q?.used);
  }, 0);

  const exhausted = active.filter(u => {
    const q = quotas[String(u.id)];
    return n(q?.used) >= DAILY_SCAN_LIMIT;
  });

  const topUsers = [...list]
    .sort((a, b) => n(b.totalScans) - n(a.totalScans))
    .slice(0, 10);

  return {
    total: list.length,
    active: active.length,
    scansToday,
    exhausted: exhausted.length,
    topUsers
  };
}

/* ================= TELEGRAM ================= */

async function tg(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("TELEGRAM_BOT_TOKEN belum dikonfigurasi");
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

async function sendTo(env, chatId, text, extra = {}) {
  return await tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra
  });
}

async function send(env, text, extra = {}) {
  return sendTo(env, env.TELEGRAM_CHAT_ID, text, extra);
}

function publicMenu() {
  return {
    keyboard: [
      [{ text: "/scan" }, { text: "/help" }],
      [{ text: "💚 Support Developer" }, { text: "💬 Feedback" }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

function adminMenu() {
  return {
    keyboard: [
      [{ text: "/scan" }, { text: "/calls" }],
      [{ text: "/report" }, { text: "/status" }],
      [{ text: "/users" }, { text: "/feedbacks" }],
      [{ text: "/help" }, { text: "💚 Support Developer" }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

async function userMenu(env, chatId, userId, text) {
  return sendTo(env, chatId, text, {
    reply_markup: isAdmin(env, userId)
      ? adminMenu()
      : publicMenu()
  });
}

async function sendSupport(env, chatId, userId) {
  const text =
    "💚 <b>SUPPORT HARUDGENS CALL</b>\n\n" +
    "Dukung pengembangan scanner, analisis token, " +
    "infrastruktur server, dan fitur baru.\n\n" +
    "<b>Token:</b> USDT\n" +
    "<b>Network:</b> Solana SPL\n\n" +
    "<b>Wallet:</b>\n" +
    "<code>" + SUPPORT_WALLET + "</code>\n\n" +
    "⚠️ Kirim USDT melalui jaringan Solana SPL saja. " +
    "Jangan mengirim USDT TRC20 atau ERC20 ke alamat ini.\n\n" +
    "Pastikan token yang dipilih adalah USDT resmi pada jaringan Solana.";

  return userMenu(env, chatId, userId, text);
}

/* ================= FEEDBACK ================= */

async function saveFeedback(env, user, message) {
  const feedback = await readKV(env, FEEDBACK_KEY, []);

  const item = {
    id: Date.now().toString(),
    userId: String(user.id),
    name: user.first_name || "Unknown",
    username: user.username || "",
    message: String(message).slice(0, 2000),
    at: Date.now()
  };

  feedback.push(item);

  await writeKV(
    env,
    FEEDBACK_KEY,
    feedback.slice(-MAX_FEEDBACK)
  );

  /*
   * User feedback count is updated in the combined user state.
   * This is only written when feedback is actually submitted.
   */
  const state = await getUserState(env);
  const id = String(user.id);

  if (state.users[id]) {
    state.users[id].totalFeedback =
      n(state.users[id].totalFeedback) + 1;

    state.users[id].lastSeen = Date.now();

    await saveUserState(env, state);
  }

  return item;
}

async function sendFeedbackList(env) {
  const feedback = await readKV(env, FEEDBACK_KEY, []);

  if (!feedback.length) {
    return send(env, "💬 Belum ada feedback masuk.", {
      reply_markup: adminMenu()
    });
  }

  const recent = feedback.slice(-10).reverse();

  let text = "💬 <b>FEEDBACK TERBARU</b>\n\n";

  for (const f of recent) {
    text +=
      "━━━━━━━━━━━━━━━━━━\n" +
      "<b>" + esc(f.name) + "</b>\n" +
      "User ID: <code>" + esc(f.userId) + "</code>\n" +
      (f.username ? "Username: @" + esc(f.username) + "\n" : "") +
      esc(f.message) + "\n" +
      new Date(f.at).toISOString() + "\n\n";
  }

  return send(env, text, {
    reply_markup: adminMenu()
  });
}

async function sendUserStats(env) {
  const stats = await getUserStats(env);

  let text =
    "👥 <b>HARUDGENS CALL — USER STATISTICS</b>\n\n" +
    "Total pengguna: " + stats.total + "\n" +
    "Pengguna aktif hari ini: " + stats.active + "\n" +
    "Total scan hari ini: " + stats.scansToday + "\n" +
    "Rata-rata scan/user aktif: " +
    fmt(stats.active ? stats.scansToday / stats.active : 0, 2) + "\n" +
    "Pengguna kehabisan kuota: " + stats.exhausted + "\n\n" +
    "<b>TOP 10 PENGGUNA</b>\n";

  for (let i = 0; i < stats.topUsers.length; i++) {
    const u = stats.topUsers[i];

    text +=
      (i + 1) + ". " + esc(u.firstName) +
      (u.username ? " (@" + esc(u.username) + ")" : "") +
      " — " + n(u.totalScans) + " scan\n";
  }

  return send(env, text, {
    reply_markup: adminMenu()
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
      // Continue if a discovery source fails.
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
  const response = await getJSON(RPC, {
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

  if (response.error) {
    throw new Error(response.error.message || "Solana RPC error");
  }

  return response;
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
    // Public RPC may be rate-limited.
  }

  return {
    status: "DATA_INSUFFICIENT",
    funder: null
  };
}

/* ================= WALLET OBSERVATIONS ================= */

/*
 * In-memory update only.
 * Wallet history is persisted once at the end of the scan.
 */
function recordWallets(history, wallets) {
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
    currentMCChangePct: 0,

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
    "<b>Token:</b> " + esc(r.name) + "\n" +
    "<b>Ticker:</b> $" + esc(r.symbol) + "\n" +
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
    "<b>Transaction Sample:</b> " +
    esc(r.transactionSampleStatus || "NOT SCANNED") + "\n" +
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
    "<b>Token:</b> " + esc(r.name) + "\n" +
    "<b>Ticker:</b> $" + esc(r.symbol) + "\n" +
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

/*
 * Scanner analysis is preserved:
 * - DEX discovery
 * - Pair lookup and liquidity ranking
 * - Runner Score
 * - Up to MAX_DEEP_SCAN transaction samples
 * - Direct funder candidate check
 * - First/current/peak price and MC tracking
 * - Upward milestone alerts only
 *
 * Storage changes:
 * - Calls + wallets + last scan saved once after the scan.
 * - No KV put for each token.
 */
async function runScan(env, notifyChatId) {
  const state = await getScanState(env);
  const calls = state.calls;
  const walletsHistory = state.wallets;

  let addresses = [];
  let newCalls = 0;
  let runners = 0;
  let insufficient = 0;
  let deepScans = 0;
  let checked = 0;
  let scanError = null;

  const lookup = new Map(calls.map(x => [x.address, x]));

  try {
    addresses = await discoverTokens();

    const pairs = await getPairs(addresses);
    const selected = bestPairs(pairs, addresses);

    checked = addresses.length;

    for (const address of addresses) {
      try {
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

          if (
            deepScans < MAX_DEEP_SCAN &&
            pair.pairAddress
          ) {
            deepScans++;

            const sample = await samplePair(
              pair.pairAddress,
              address
            );

            transactionSampleStatus = sample.status;

            walletAnalysis = recordWallets(
              walletsHistory,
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

          record.transactionSampleStatus =
            transactionSampleStatus;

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

          /*
           * Notification failure does not discard the token record
           * and does not stop the remaining token scan.
           */
          try {
            await sendTo(
              env,
              notifyChatId,
              discoveryMessage(record)
            );
          } catch (notifyError) {
            console.error(
              "New-token notification error:",
              address,
              notifyError
            );
          }

          await sleep(250);
          continue;
        }

        updatePerformance(existing, pair);
        existing.runner = runner;

        if (!Array.isArray(existing.sentMilestones)) {
          existing.sentMilestones = [];
        }

        for (const milestone of MILESTONES) {
          if (
            existing.currentChangePct >= milestone &&
            !existing.sentMilestones.includes(milestone)
          ) {
            try {
              await sendTo(
                env,
                notifyChatId,
                milestoneMessage(existing, milestone)
              );

              /*
               * Mark only after Telegram confirms the send.
               * Failed sends can be retried in a later scan.
               */
              existing.sentMilestones.push(milestone);
            } catch (notifyError) {
              console.error(
                "Milestone notification error:",
                address,
                milestone,
                notifyError
              );
            }

            await sleep(200);
          }
        }
      } catch (tokenError) {
        console.error("Token scan error:", address, tokenError);
        continue;
      }
    }
  } catch (error) {
    scanError = error;
    throw error;
  } finally {
    /*
     * One scan-state write per completed/failed scan.
     * Includes any token records and performance changes already made.
     */
    state.calls = calls.slice(-MAX_CALLS);
    state.wallets = walletsHistory;
    state.lastScan = {
      at: Date.now(),
      checked,
      newCalls,
      runners,
      insufficient,
      deepScans,
      error: scanError ? String(scanError.message || scanError) : null
    };

    await saveScanState(env, state);
  }

  return {
    checked,
    newCalls,
    runners,
    insufficient,
    deepScans
  };
}

/* ================= MESSAGE SPLITTER ================= */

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

/* ================= CALL HISTORY — ADMIN ================= */

async function sendCalls(env) {
  const calls = await getCalls(env);

  if (!calls.length) {
    return send(env, "📭 Belum ada riwayat token. Jalankan /scan.", {
      reply_markup: adminMenu()
    });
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
      " — $" + esc(c.symbol || "UNKNOWN") + "</b>\n" +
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
    "<i>Performance dihitung dari harga saat token pertama kali dipanggil. " +
    "Peak adalah kenaikan tertinggi yang tercatat. Bukan profit terealisasi.</i>";

  const chunks = splitTelegramText(text);

  for (let i = 0; i < chunks.length; i++) {
    await sendTo(
      env,
      env.TELEGRAM_CHAT_ID,
      chunks[i],
      i === chunks.length - 1
        ? { reply_markup: adminMenu() }
        : {}
    );

    await sleep(200);
  }
}

/* ================= PERFORMANCE REPORT — ADMIN ================= */

async function buildPerformanceReport(env) {
  const calls = await getCalls(env);

  if (!calls.length) {
    return "Belum ada data performa token.";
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
      esc(best.name) + " ($" + esc(best.symbol) + ") — " +
      pct(best.currentChangePct) + "\n" +
      "CA: <code>" + esc(best.address) + "</code>\n" +
      "Peak: " + pct(best.peakChangePct) + "\n\n";
  }

  if (worst) {
    text +=
      "📉 <b>Lowest performer</b>\n" +
      esc(worst.name) + " ($" + esc(worst.symbol) + ") — " +
      pct(worst.currentChangePct) + "\n" +
      "CA: <code>" + esc(worst.address) + "</code>\n\n";
  }

  text +=
    "<i>Performance dihitung dari harga saat alert pertama. " +
    "Bukan profit terealisasi.</i>";

  return text;
}

async function sendReport(env) {
  const text = await buildPerformanceReport(env);

  return send(env, text, {
    reply_markup: adminMenu()
  });
}

/* ================= DAILY REPORT ================= */

/*
 * Daily report runs once per WIB date.
 * The date marker is stored in the combined scan-state object.
 */
async function dailyReport(env) {
  const state = await getScanState(env);
  const today = wibDate();

  if (state.dailyReportDate === today) {
    return;
  }

  const report = await buildPerformanceReport(env);

  await send(
    env,
    "🗓️ <b>HARUDGENS CALL — DAILY REPORT</b>\n" +
    "Tanggal WIB: " + today + "\n\n" +
    report
  );

  state.dailyReportDate = today;
  await saveScanState(env, state);
}

/* ================= STATUS — ADMIN ================= */

async function sendStatus(env) {
  const state = await getScanState(env);
  const calls = state.calls;
  const users = await getUserStats(env);
  const last = state.lastScan;

  return send(env,
    "⚛️ <b>HARUDGENS CALL STATUS</b>\n\n" +
    "Worker: " + APP_NAME + "\n" +
    "Version: " + VERSION + "\n" +
    "KV: CONNECTED\n" +
    "Telegram: CONFIGURED\n" +
    "Discovery: DEX Screener polling\n" +
    "RPC: Limited sampling\n" +
    "Runner Engine: ACTIVE\n" +
    "Performance Tracker: ACTIVE\n" +
    "KV Storage: BATCHED\n" +
    "Call History: " + calls.length + "\n" +
    "Registered Users: " + users.total + "\n" +
    "Holder Intelligence: DATA INSUFFICIENT\n" +
    "Historical ROI: NOT VERIFIED\n\n" +
    "Last scan: " +
    (last ? new Date(last.at).toISOString() : "Not scanned") +
    (last?.error ? "\nLast scan error: " + esc(last.error) : ""),
    { reply_markup: adminMenu() }
  );
}

/* ================= HELP ================= */

async function sendHelp(env, chatId, userId) {
  const quota = await getQuota(env, userId);

  let text =
    "⚛️ <b>HARUDGENS CALL — PUBLIC BOT</b>\n\n" +
    "/start — Mulai bot\n" +
    "/scan — Scan Solana token (10x per hari)\n" +
    "/help — Bantuan\n" +
    "/feedback pesan — Kirim masukan\n" +
    "/support — Dukungan developer\n\n" +
    "Scan tersisa hari ini: " +
    (DAILY_SCAN_LIMIT - n(quota.used)) + "/" + DAILY_SCAN_LIMIT + "\n" +
    "💚 Support Developer tersedia melalui menu.\n" +
    "Kuota scan reset setiap pukul 00.00 WIB.\n\n" +
    "Runner Score adalah penilaian indikator, " +
    "bukan jaminan token akan naik.";

  if (isAdmin(env, userId)) {
    text +=
      "\n\n<b>ADMIN COMMANDS</b>\n" +
      "/calls — Riwayat token dan CA\n" +
      "/report — Laporan performa\n" +
      "/status — Status Worker\n" +
      "/users — Statistik pengguna\n" +
      "/feedbacks — Feedback terbaru";
  }

  return userMenu(env, chatId, userId, text);
}

/* ================= TELEGRAM COMMAND HANDLER ================= */

async function handleUpdate(update, env) {
  const message = update.message;
  if (!message) return;

  const chatId = String(message.chat?.id || "");
  const user = message.from;

  if (!chatId || !user?.id) return;

  await registerUser(env, user);

  const userId = String(user.id);
  const admin = isAdmin(env, userId);
  const rawText = String(message.text || "").trim();

  if (!rawText) return;

  const firstPart = rawText.split(/\s+/)[0];
  const command = firstPart.toLowerCase().split("@")[0];

  if (command === "/start") {
    const quota = await getQuota(env, userId);

    return userMenu(
      env,
      chatId,
      userId,
      "⚛️ <b>HARUDGENS CALL</b>\n\n" +
      "Selamat datang di Solana Early Hunter.\n\n" +
      "🔍 Scan tersisa hari ini: " +
      (DAILY_SCAN_LIMIT - n(quota.used)) + "/" + DAILY_SCAN_LIMIT + "\n" +
      "Reset kuota: 00.00 WIB\n\n" +
      "Gunakan /scan untuk memulai."
    );
  }

  if (command === "/help") {
    return sendHelp(env, chatId, userId);
  }

  if (
    rawText === "💚 Support Developer" ||
    command === "/support"
  ) {
    return sendSupport(env, chatId, userId);
  }

  if (
    rawText === "💬 Feedback" ||
    command === "/feedback"
  ) {
    const feedbackText = rawText
      .replace(/^\/feedback(@\w+)?/i, "")
      .trim();

    if (!feedbackText) {
      return userMenu(
        env,
        chatId,
        userId,
        "💬 <b>KIRIM FEEDBACK</b>\n\n" +
        "Ketik pesan dengan format:\n" +
        "<code>/feedback Tulis masukan kamu di sini</code>"
      );
    }

    await saveFeedback(env, user, feedbackText);

    await send(
      env,
      "💬 <b>FEEDBACK BARU</b>\n\n" +
      "Pengguna: " + esc(user.first_name || "Unknown") + "\n" +
      "User ID: <code>" + esc(userId) + "</code>\n" +
      "Pesan:\n" + esc(feedbackText)
    );

    return userMenu(
      env,
      chatId,
      userId,
      "✅ Feedback berhasil dikirim. Terima kasih sudah membantu pengembangan Harudgens Call."
    );
  }

  if (command === "/scan") {
    const quota = await consumeScan(env, userId);

    if (!quota.allowed) {
      return userMenu(
        env,
        chatId,
        userId,
        "⛔ <b>KUOTA SCAN HABIS</b>\n\n" +
        "Batas harian: " + DAILY_SCAN_LIMIT + " scan.\n" +
        "Kuota akan reset pukul 00.00 WIB.\n\n" +
        "Terima kasih sudah menggunakan Harudgens Call."
      );
    }

    await sendTo(
      env,
      chatId,
      "🔎 Scanner dimulai...\n" +
      "Kuota tersisa hari ini: " +
      quota.remaining + "/" + DAILY_SCAN_LIMIT
    );

    try {
      const result = await runScan(env, chatId);

      return userMenu(
        env,
        chatId,
        userId,
        "✅ <b>SCAN SELESAI</b>\n\n" +
        "Token diperiksa: " + result.checked + "\n" +
        "Token baru: " + result.newCalls + "\n" +
        "Runner candidates: " + result.runners + "\n" +
        "Data insufficient: " + result.insufficient + "\n" +
        "Deep scans: " + result.deepScans + "\n\n" +
        "Kuota terpakai: " + quota.used + "/" + DAILY_SCAN_LIMIT + "\n" +
        "Sisa kuota: " + quota.remaining + "\n\n" +
        "Gunakan /scan lagi untuk pemindaian berikutnya."
      );
    } catch (error) {
      console.error("Manual scan error:", error);

      return userMenu(
        env,
        chatId,
        userId,
        "⚠️ Scan gagal: " + esc(error.message) +
        "\n\nKuota scan telah terpakai untuk percobaan ini."
      );
    }
  }

  /* Admin-only commands */

  if (command === "/calls") {
    if (!admin) {
      return userMenu(
        env,
        chatId,
        userId,
        "🔒 Perintah /calls hanya tersedia untuk admin."
      );
    }

    return sendCalls(env);
  }

  if (command === "/report") {
    if (!admin) {
      return userMenu(
        env,
        chatId,
        userId,
        "🔒 Perintah /report hanya tersedia untuk admin."
      );
    }

    return sendReport(env);
  }

  if (command === "/status") {
    if (!admin) {
      return userMenu(
        env,
        chatId,
        userId,
        "🔒 Perintah /status hanya tersedia untuk admin."
      );
    }

    return sendStatus(env);
  }

  if (command === "/users") {
    if (!admin) {
      return userMenu(env, chatId, userId, "🔒 Khusus admin.");
    }

    return sendUserStats(env);
  }

  if (command === "/feedbacks") {
    if (!admin) {
      return userMenu(env, chatId, userId, "🔒 Khusus admin.");
    }

    return sendFeedbackList(env);
  }

  return userMenu(
    env,
    chatId,
    userId,
    "Perintah tidak dikenal. Gunakan /help."
  );
}

/* ================= WORKER ENTRY ================= */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (!env.STATE) {
      return json({
        ok: false,
        error: "KV binding STATE belum dikonfigurasi"
      }, 500);
    }

    if (request.method === "GET" && url.pathname === "/") {
      return json({
        ok: true,
        worker: APP_NAME,
        version: VERSION,
        botMode: "PUBLIC",
        dailyScanLimit: DAILY_SCAN_LIMIT,
        quotaReset: "00:00 WIB",
        adminOnlyCommands: [
          "/calls",
          "/report",
          "/status",
          "/users",
          "/feedbacks"
        ],
        support: {
          token: "USDT",
          network: SUPPORT_NETWORK,
          wallet: SUPPORT_WALLET
        },
        scanner: "DEX Screener polling",
        runnerEngine: true,
        performanceTracker: true,
        callHistory: true,
        kvBinding: !!env.STATE,
        telegramConfigured: !!env.TELEGRAM_BOT_TOKEN,
        adminConfigured: !!(
          env.ADMIN_TELEGRAM_ID || env.TELEGRAM_CHAT_ID
        ),
        storage: "BATCHED KV",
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
            const chatId = update.message?.chat?.id;

            if (chatId) {
              await sendTo(
                env,
                chatId,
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
        /* Scheduled scanner sends automatic alerts to admin. */
        await runScan(env, env.TELEGRAM_CHAT_ID);

        /* Daily report runs once per WIB date during WIB midnight hour. */
        if (wibHour() === 0) {
          await dailyReport(env);
        }
      } catch (error) {
        console.error("Scheduled scan:", error);
      }
    })());
  }
};

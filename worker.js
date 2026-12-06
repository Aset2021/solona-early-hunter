
// ==========================================
// HARUDGENS CALL — SOLANA EARLY HUNTER
// VERSION 0.2 — FREE SAFE POLLING
// Data: DexScreener public API
// Storage: Cloudflare KV binding STATE
// ==========================================

const APP_NAME = "Harudgens Call";
const VERSION = "0.2-free-safe";
const STATE_KEY = "harudgens:calls:v1";
const REPORT_KEY = "harudgens:daily-report-date";
const MAX_HISTORY = 300;
const MAX_SCAN = 30;
const MILESTONES = [50, 100, 200, 500, 1000];

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

async function telegram(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("TELEGRAM_BOT_TOKEN belum diatur");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );

  const result = await response.json();
  if (!result.ok) {
    throw new Error(result.description || "Telegram API error");
  }
  return result;
}

async function sendMessage(env, chatId, text, extra = {}) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...extra
  });
}

function mainMenu() {
  return {
    keyboard: [
      [{ text: "/status" }, { text: "/help" }],
      [{ text: "/calls" }, { text: "/report" }],
      [{ text: "/scan" }]
    ],
    resize_keyboard: true
  };
}

async function loadCalls(env) {
  if (!env.STATE) return [];
  try {
    return (await env.STATE.get(STATE_KEY, "json")) || [];
  } catch {
    return [];
  }
}

async function saveCalls(env, calls) {
  await env.STATE.put(
    STATE_KEY,
    JSON.stringify(calls.slice(-MAX_HISTORY))
  );
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function money(value) {
  if (value === null || value === undefined) return "N/A";
  const n = Number(value);
  if (!Number.isFinite(n)) return "N/A";
  if (n >= 1_000_000) return "$" + (n / 1_000_000).toFixed(2) + "M";
  if (n >= 1_000) return "$" + (n / 1_000).toFixed(1) + "K";
  return "$" + n.toFixed(4);
}

function pct(value) {
  if (!Number.isFinite(value)) return "N/A";
  return (value >= 0 ? "+" : "") + value.toFixed(2) + "%";
}

function jstDate() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
}

function jstHour() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).getUTCHours();
}

function jstMinute() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).getUTCMinutes();
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { "accept": "application/json" }
  });
  if (!response.ok) {
    throw new Error(`API ${response.status}: ${url}`);
  }
  return response.json();
}

function chooseBestPair(pairs) {
  if (!Array.isArray(pairs)) return null;

  const solanaPairs = pairs.filter(p =>
    p.chainId === "solana" &&
    p.baseToken &&
    p.baseToken.address
  );

  solanaPairs.sort((a, b) =>
    (number(b.liquidity?.usd) || 0) -
    (number(a.liquidity?.usd) || 0)
  );

  return solanaPairs[0] || null;
}

function getMarketValue(pair) {
  return number(pair.marketCap) || number(pair.fdv);
}

async function pollDexScreener(env) {
  if (!env.STATE) throw new Error("KV STATE belum terhubung");
  if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID belum diatur");

  // Feed gratis: profil terbaru dan token yang mendapat boost.
  const [profiles, boosts] = await Promise.all([
    getJson("https://api.dexscreener.com/token-profiles/latest/v1"),
    getJson("https://api.dexscreener.com/token-boosts/latest/v1")
  ]);

  const discovered = new Map();

  for (const item of [
    ...(Array.isArray(profiles) ? profiles : []),
    ...(Array.isArray(boosts) ? boosts : [])
  ]) {
    if (item.chainId !== "solana" || !item.tokenAddress) continue;

    const old = discovered.get(item.tokenAddress);
    discovered.set(item.tokenAddress, {
      address: item.tokenAddress,
      source: old
        ? old.source + "+DEX"
        : (Array.isArray(boosts) && boosts.some(x =>
            x.tokenAddress === item.tokenAddress
          ) ? "PROFILE+BOOST" : "PROFILE")
    });
  }

  const addresses = [...discovered.keys()].slice(0, MAX_SCAN);
  if (!addresses.length) {
    return { checked: 0, newCalls: 0, updated: 0 };
  }

  // Satu permintaan batch untuk maksimal 30 token.
  const pairs = await getJson(
    "https://api.dexscreener.com/tokens/v1/solana/" +
    addresses.join(",")
  );

  const pairMap = new Map();
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    const address = pair.baseToken?.address;
    if (!address) continue;

    const current = pairMap.get(address) || [];
    current.push(pair);
    pairMap.set(address, current);
  }

  const calls = await loadCalls(env);
  const byAddress = new Map(calls.map((c, i) => [c.address, i]));

  let newCalls = 0;
  let updated = 0;
  let notifications = 0;

  for (const item of addresses.map(a => discovered.get(a))) {
    const pair = chooseBestPair(pairMap.get(item.address));
    if (!pair) continue;

    const price = number(pair.priceUsd);
    const marketValue = getMarketValue(pair);
    const liquidity = number(pair.liquidity?.usd);
    const volume24h = number(pair.volume?.h24);
    const txns24h =
      (number(pair.txns?.h24?.buys) || 0) +
      (number(pair.txns?.h24?.sells) || 0);

    if (price === null) continue;

    const now = Date.now();
    const index = byAddress.get(item.address);

    if (index === undefined) {
      const record = {
        address: item.address,
        name: pair.baseToken?.name || "Unknown",
        symbol: pair.baseToken?.symbol || "UNKNOWN",
        source: item.source,
        url: pair.url || `https://dexscreener.com/solana/${item.address}`,
        firstAt: now,
        updatedAt: now,
        firstPrice: price,
        currentPrice: price,
        peakPrice: price,
        firstMC: marketValue,
        currentMC: marketValue,
        peakMC: marketValue,
        liquidity,
        volume24h,
        txns24h,
        notified: [],
        dataStatus: marketValue === null ? "PARTIAL DATA" : "MARKET DATA AVAILABLE"
      };

      calls.push(record);
      byAddress.set(item.address, calls.length - 1);
      newCalls++;

      if (notifications < 3) {
        await sendMessage(
          env,
          env.TELEGRAM_CHAT_ID,
          `🔎 HARUDGENS CALL — DISCOVERY WATCH

${record.name} ($${record.symbol})

Harga awal: $${price}
Market cap/FDV: ${money(marketValue)}
Likuiditas: ${money(liquidity)}
Volume 24 jam: ${money(volume24h)}
Transaksi 24 jam: ${txns24h}

Sumber: DEX Screener ${item.source}
Status: DATA INSUFFICIENT untuk analisis holder dan wallet.

Ini pemberitahuan penemuan token, BUKAN sinyal BUY.
${record.url}`
        );
        notifications++;
      }
      continue;
    }

    const record = calls[index];
    record.updatedAt = now;
    record.currentPrice = price;
    record.liquidity = liquidity;
    record.volume24h = volume24h;
    record.txns24h = txns24h;

    if (marketValue !== null) {
      record.currentMC = marketValue;
      if (record.peakMC === null || marketValue > record.peakMC) {
        record.peakMC = marketValue;
      }
    }

    if (price > (record.peakPrice || 0)) {
      record.peakPrice = price;
    }

    const baseline = record.firstMC || record.firstPrice;
    const current = record.firstMC ? record.currentMC : record.currentPrice;
    const peak = record.firstMC ? record.peakMC : record.peakPrice;

    if (baseline > 0 && current !== null) {
      record.changePct = ((current - baseline) / baseline) * 100;
    }
    if (baseline > 0 && peak !== null) {
      record.peakChangePct = ((peak - baseline) / baseline) * 100;
    }

    record.dataStatus =
      record.firstMC && record.currentMC
        ? "MARKET CAP TRACKING"
        : "PRICE ONLY — PARTIAL DATA";

    // Hanya kirim milestone kenaikan, masing-masing satu kali.
    const change = record.changePct;
    if (Number.isFinite(change)) {
      for (const milestone of MILESTONES) {
        if (
          change >= milestone &&
          !record.notified.includes(milestone) &&
          notifications < 5
        ) {
          record.notified.push(milestone);
          await sendMessage(
            env,
            env.TELEGRAM_CHAT_ID,
            `🚀 HARUDGENS CALL — UPWARD MILESTONE

${record.name} ($${record.symbol})
Kenaikan sejak call pertama: ${pct(change)}
Puncak kenaikan: ${pct(record.peakChangePct)}
Market cap sekarang: ${money(record.currentMC)}
Likuiditas: ${money(record.liquidity)}

Status: perubahan belum direalisasikan.
${record.url}`
          );
          notifications++;
        }
      }
    }

    updated++;
  }

  await saveCalls(env, calls);
  return { checked: addresses.length, newCalls, updated };
}

function buildReport(calls) {
  if (!calls.length) {
    return "📊 HARUDGENS CALL — DAILY REPORT\n\nBelum ada token yang tercatat.";
  }

  const valid = calls.filter(c => Number.isFinite(c.changePct));
  const up = valid.filter(c => c.changePct > 0).length;
  const down = valid.filter(c => c.changePct < 0).length;
  const flat = valid.length - up - down;

  const sorted = [...valid].sort(
    (a, b) => b.changePct - a.changePct
  );

  const best = sorted[0];
  const worst = sorted[sorted.length - 1];

  const lines = [
    "📊 HARUDGENS CALL — DAILY REPORT",
    "",
    `Total riwayat: ${calls.length}`,
    `Data performa tersedia: ${valid.length}`,
    `Naik: ${up} | Turun: ${down} | Datar: ${flat}`,
    `Data belum cukup: ${calls.length - valid.length}`,
    ""
  ];

  if (best) {
    lines.push(
      `🏆 Terbaik: ${best.name} (${best.symbol}) ${pct(best.changePct)}`
    );
    lines.push(
      `Puncak: ${pct(best.peakChangePct)}`
    );
  }

  if (worst) {
    lines.push(
      `📉 Terendah: ${worst.name} (${worst.symbol}) ${pct(worst.changePct)}`
    );
  }

  lines.push(
    "",
    "Catatan: perubahan dihitung dari harga/MC saat pertama kali tercatat; bukan profit terealisasi."
  );

  return lines.join("\n");
}

async function sendDailyReport(env) {
  if (!env.TELEGRAM_CHAT_ID || !env.STATE) return;

  const today = jstDate();
  const sentDate = await env.STATE.get(REPORT_KEY);

  if (sentDate === today) return;

  await sendMessage(
    env,
    env.TELEGRAM_CHAT_ID,
    buildReport(await loadCalls(env))
  );

  await env.STATE.put(REPORT_KEY, today);
}

async function handleCommand(message, env) {
  const chatId = message.chat?.id;
  const text = (message.text || "").trim();

  if (!chatId || !text.startsWith("/")) return;

  if (
    env.TELEGRAM_CHAT_ID &&
    String(chatId) !== String(env.TELEGRAM_CHAT_ID)
  ) return;

  const command = text.split(/\s+/)[0].split("@")[0].toLowerCase();

  if (command === "/start") {
    await sendMessage(
      env, chatId,
      `⚛️ ${APP_NAME}

Bot berhasil terhubung!

Mode: Free Safe Polling
Pemindaian: setiap 15 menit
Sumber: DEX Screener

Gunakan /help untuk menu.`,
      { reply_markup: mainMenu() }
    );
    return;
  }

  if (command === "/help") {
    await sendMessage(
      env, chatId,
      `⚛️ HARUDGENS CALL — MENU

/start — Mulai bot
/status — Status layanan
/calls — Riwayat token
/report — Laporan performa
/scan — Jalankan pemindaian manual

Catatan:
Discovery Watch bukan sinyal BUY.
Analisis holder, funding, sniper, dan bundler belum tersedia pada mode gratis ini.`
    );
    return;
  }

  if (command === "/status") {
    await sendMessage(
      env, chatId,
      `⚛️ HARUDGENS CALL — STATUS

Worker: ONLINE
Version: ${VERSION}
KV STATE: ${env.STATE ? "CONNECTED" : "NOT CONNECTED"}
Telegram: ${env.TELEGRAM_BOT_TOKEN ? "CONFIGURED" : "NOT CONFIGURED"}

Scanner: DEX Screener polling
Schedule: 15 menit
Smart Money: NOT ACTIVE
Holder Intelligence: NOT ACTIVE
Funding Analysis: NOT ACTIVE
Sniper/Bundler: NOT ACTIVE
Performance Tracker: ACTIVE setelah token tercatat
Daily Report: ACTIVE jika Cron berjalan

Mode: FREE SAFE`
    );
    return;
  }

  if (command === "/calls") {
    const calls = await loadCalls(env);
    if (!calls.length) {
      await sendMessage(env, chatId, "Belum ada riwayat token.");
      return;
    }

    const lines = calls.slice(-10).reverse().map((c, i) => {
      const change = Number.isFinite(c.changePct)
        ? pct(c.changePct)
        : "DATA INSUFFICIENT";
      return `${i + 1}. ${c.name} (${c.symbol})\nPerubahan: ${change}\nMC: ${money(c.currentMC)}\n${c.url}`;
    });

    await sendMessage(
      env, chatId,
      "📋 RIWAYAT TOKEN TERAKHIR\n\n" + lines.join("\n\n")
    );
    return;
  }

  if (command === "/report") {
    await sendMessage(env, chatId, buildReport(await loadCalls(env)));
    return;
  }

  if (command === "/scan") {
    await sendMessage(env, chatId, "🔎 Pemindaian manual dimulai...");
    try {
      const result = await pollDexScreener(env);
      await sendMessage(
        env, chatId,
        `Pemindaian selesai.\nToken diperiksa: ${result.checked}\nCall baru: ${result.newCalls}\nToken diperbarui: ${result.updated}`
      );
    } catch (error) {
      console.error("Manual scan error:", error);
      await sendMessage(env, chatId, "Pemindaian gagal: " + error.message);
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(`${APP_NAME} is running.`, {
        headers: { "content-type": "text/plain" }
      });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        app: APP_NAME,
        version: VERSION,
        kvBinding: Boolean(env.STATE),
        telegramConfigured: Boolean(
          env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
        ),
        scanner: "dexscreener-polling",
        pollingInterval: "15 minutes",
        performanceTracker: "active-after-first-record",
        dailyReport: "cron-dependent",
        smartMoney: "not-active",
        holderIntelligence: "not-active",
        fundingAnalysis: "not-active"
      });
    }

    if (request.method === "POST" && url.pathname === "/telegram") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const supplied = request.headers.get(
          "X-Telegram-Bot-Api-Secret-Token"
        );
        if (supplied !== env.TELEGRAM_WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return json({ ok: false, error: "Invalid JSON" }, 400);
      }

      try {
        if (update.message) {
          await handleCommand(update.message, env);
        }
      } catch (error) {
        console.error("Telegram update error:", error);
      }

      return json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await pollDexScreener(env);

        // Cron setiap 15 menit; kirim laporan pada pukul 00:00 JST.
        if (jstHour() === 0 && jstMinute() < 15) {
          await sendDailyReport(env);
        }
      } catch (error) {
        console.error("Scheduled scanner error:", error);
      }
    })());
  }
};

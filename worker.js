
// ==========================================
// HARUDGENS CALL — SOLANA EARLY HUNTER
// VERSION 0.1 — TELEGRAM FOUNDATION
// ==========================================

const APP_NAME = "Harudgens Call";
const VERSION = "0.1-foundation";

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8"
    }
  });
}

// TELEGRAM API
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

// TELEGRAM MENU
function mainMenu() {
  return {
    keyboard: [
      [
        { text: "/status" },
        { text: "/help" }
      ],
      [
        { text: "/calls" },
        { text: "/report" }
      ]
    ],
    resize_keyboard: true
  };
}

// COMMAND HANDLER
async function handleCommand(message, env) {
  const chatId = message.chat?.id;
  const text = (message.text || "").trim();

  if (!chatId || !text.startsWith("/")) return;

  // Batasi akses ke chat pemilik bot jika CHAT_ID diatur.
  if (
    env.TELEGRAM_CHAT_ID &&
    String(chatId) !== String(env.TELEGRAM_CHAT_ID)
  ) {
    return;
  }

  const command = text
    .split(/\s+/)[0]
    .split("@")[0]
    .toLowerCase();

  if (command === "/start") {
    await sendMessage(
      env,
      chatId,
      `⚛️ ${APP_NAME}

Bot berhasil terhubung!

Fondasi Telegram aktif.

Scanner Solana sedang dalam tahap pembangunan.

Gunakan /help untuk melihat menu.`,
      { reply_markup: mainMenu() }
    );
    return;
  }

  if (command === "/help") {
    await sendMessage(
      env,
      chatId,
      `⚛️ ${APP_NAME} — MENU

/start — Mulai bot
/status — Status layanan
/calls — Riwayat token yang di-call
/report — Rekap performa 24 jam

Fitur scanner dan performance tracker akan diaktifkan pada tahap berikutnya.`
    );
    return;
  }

  if (command === "/status") {
    await sendMessage(
      env,
      chatId,
      `⚛️ ${APP_NAME} — STATUS

Worker: ONLINE
Version: ${VERSION}

KV STATE: ${env.STATE ? "CONNECTED" : "NOT CONNECTED"}

Solana Scanner: NOT CONNECTED
Smart Money: NOT ACTIVE
Wallet Intelligence: NOT ACTIVE
Performance Tracker: NOT ACTIVE
Daily Report: NOT ACTIVE`
    );
    return;
  }

  if (command === "/calls") {
    await sendMessage(
      env,
      chatId,
      `📋 ${APP_NAME} — CALL HISTORY

Belum ada riwayat call.

Riwayat akan tersedia setelah scanner token diaktifkan.`
    );
    return;
  }

  if (command === "/report") {
    await sendMessage(
      env,
      chatId,
      `📊 ${APP_NAME} — DAILY REPORT

Performance tracker belum aktif.

Laporan akan menghitung perubahan market cap sejak token pertama kali di-call.`
    );
    return;
  }
}

// CLOUDFLARE WORKER
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // HOME
    if (
      request.method === "GET" &&
      url.pathname === "/"
    ) {
      return new Response(
        `${APP_NAME} is running.`,
        {
          headers: {
            "content-type": "text/plain"
          }
        }
      );
    }

    // HEALTH CHECK
    if (
      request.method === "GET" &&
      url.pathname === "/health"
    ) {
      return json({
        ok: true,
        app: APP_NAME,
        version: VERSION,
        kvBinding: Boolean(env.STATE),
        telegramConfigured: Boolean(
          env.TELEGRAM_BOT_TOKEN &&
          env.TELEGRAM_CHAT_ID
        ),
        scanner: "not-connected",
        performanceTracker: "not-active",
        dailyReport: "not-active"
      });
    }

    // TELEGRAM WEBHOOK
    if (
      request.method === "POST" &&
      url.pathname === "/telegram"
    ) {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const supplied = request.headers.get(
          "X-Telegram-Bot-Api-Secret-Token"
        );

        if (
          supplied !== env.TELEGRAM_WEBHOOK_SECRET
        ) {
          return new Response("Unauthorized", {
            status: 401
          });
        }
      }

      let update;

      try {
        update = await request.json();
      } catch {
        return json({
          ok: false,
          error: "Invalid JSON"
        }, 400);
      }

      try {
        if (update.message) {
          await handleCommand(update.message, env);
        }
      } catch (error) {
        console.error(
          "Telegram update error:",
          error
        );
      }

      return json({ ok: true });
    }

    return new Response("Not found", {
      status: 404
    });
  }
};

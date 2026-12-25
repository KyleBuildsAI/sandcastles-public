// M11: Shared Telegram notification utility. Extracted from reporter.ts and
// tester.ts to eliminate the duplicated sendTelegramMessage / sendTelegramNotification
// inline functions. Uses TELEGRAM_OWNER_CHAT_ID env var with getUpdates fallback.

import { config } from "./config/env.js";

const TELEGRAM_BOT_TOKEN = config.TELEGRAM_BOT_TOKEN ?? "";
const TELEGRAM_OWNER_CHAT_ID = process.env.TELEGRAM_OWNER_CHAT_ID ?? "";

export async function sendTelegramNotification(text: string): Promise<void> {
  if (!TELEGRAM_BOT_TOKEN) return;
  let chatId = TELEGRAM_OWNER_CHAT_ID;
  if (!chatId) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?limit=1&offset=-1`);
      const data = await res.json() as { ok: boolean; result: Array<{ message?: { chat: { id: number } } }> };
      chatId = String(data.result?.[0]?.message?.chat?.id ?? "");
    } catch { /* fire-and-forget: Telegram delivery is best-effort */ return; }
  }
  if (!chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" }),
    });
  } catch { /* fire-and-forget: Telegram delivery is best-effort */ }
}

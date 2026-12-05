import "server-only";

const SITE = "thepostdrop.dev";
const TELEGRAM_API_BASE = "https://api.telegram.org";
const SEND_TIMEOUT_MS = 2_500;

/** Internal/test account we never announce. */
const SKIP_EMAIL = "gibtang@gmail.com";

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function registrationAlertsEnabled(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

async function sendTelegram(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(
        `[notify] telegram sendMessage failed: ${res.status} ${await res.text().catch(() => "")}`,
      );
    }
  } catch (e) {
    console.error("[notify] telegram sendMessage error:", e instanceof Error ? e.message : e);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Announce a new user registration via Telegram. Resolves when the send
 * settles; never rejects.
 */
export async function notifyNewRegistration(input: { email: string; provider?: string }): Promise<void> {
  if (!registrationAlertsEnabled()) return;
  if (input.email.toLowerCase() === SKIP_EMAIL) return;

  const provider = input.provider ? ` (${input.provider})` : "";
  await sendTelegram(`🆕 ${SITE} new user: ${escapeHtml(input.email)}${provider}`);
}

/**
 * Fire-and-forget notify: never blocks the response, never rejects.
 */
export function notifyNewRegistrationAfter(input: { email: string; provider?: string }): void {
  void notifyNewRegistration(input).catch(() => {});
}

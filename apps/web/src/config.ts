/**
 * The public identity of the Sigi Telegram bot.
 *
 * The handle lives here and nowhere else in this package, so a rename is a
 * one-line change. It must be a handle we own: `@SigiBot` belongs to an
 * unrelated account and must never be linked from the install hub.
 */
export const TELEGRAM_BOT_USERNAME = "SigiVerifyBot";

/** The `t.me` link of the bot. */
export const TELEGRAM_BOT_URL = `https://t.me/${TELEGRAM_BOT_USERNAME}`;

/** The `@`-prefixed mention of the bot, the way it is written in prose. */
export const TELEGRAM_BOT_MENTION = `@${TELEGRAM_BOT_USERNAME}`;

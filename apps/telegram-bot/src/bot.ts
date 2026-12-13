import { Bot } from "grammy";

const token = process.env.TELEGRAM_BOT_TOKEN;
const coreApiUrl = process.env.CORE_API_URL ?? "http://localhost:8787";

export function createBot(botToken: string) {
  const bot = new Bot(botToken);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "Sigi verifies images, text claims, and links using 5 Bittensor subnets.\n" +
        "Forward any image, text, or URL here, or reply with @SigiBot in a group."
    );
  });

  bot.command("quota", async (ctx) => {
    await ctx.reply(`Core API endpoint configured at ${coreApiUrl}`);
  });

  return bot;
}

if (token && process.env.NODE_ENV !== "test") {
  const bot = createBot(token);
  bot.start();
}

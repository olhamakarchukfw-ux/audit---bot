// Налаштування бота. Значення беруться з Railway → Variables (або з файлу .env при локальному запуску).
import 'dotenv/config';

const env = process.env;

function num(name, fallback) {
  const v = Number(env[name]);
  return Number.isFinite(v) && env[name] !== '' && env[name] !== undefined ? v : fallback;
}

export const config = {
  botToken: env.BOT_TOKEN?.trim(),
  anthropicKey: env.ANTHROPIC_API_KEY?.trim(),
  apifyToken: env.APIFY_TOKEN?.trim(),
  sheetsUrl: env.SHEETS_WEBHOOK_URL?.trim(),
  sheetsSecret: env.SHEETS_SECRET?.trim(),
  ownerId: env.OWNER_TELEGRAM_ID ? Number(env.OWNER_TELEGRAM_ID) : null,
  // Додаткові акаунти, яким дозволено /reset для тестів (Telegram ID через кому)
  testerIds: (env.TESTER_TELEGRAM_IDS || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
  publicUrl: env.PUBLIC_URL?.trim().replace(/\/+$/, ''),
  botUsername: env.BOT_USERNAME?.trim().replace(/^@/, ''),

  claudeModel: env.CLAUDE_MODEL?.trim() || 'claude-sonnet-5-5',
  claudeEffort: env.CLAUDE_EFFORT?.trim() || 'high',
  claudeMaxTokens: num('CLAUDE_MAX_TOKENS', 48000),
  delayMin: num('DELAY_MIN_MINUTES', 120),
  delayMax: num('DELAY_MAX_MINUTES', 180),
  quietFrom: num('QUIET_FROM', 22),
  quietTo: num('QUIET_TO', 9),
  timezone: env.TIMEZONE?.trim() || 'Europe/Kiev',
  dbPath: env.DB_PATH?.trim() || './data/bot.db',

  // Дотиски після аудиту
  channelUrl: env.CHANNEL_URL?.trim() || 'https://t.me/blognamilion',
  remindAfterHours: num('REMIND_AFTER_HOURS', 24), // лише для тих, хто отримав аудит до 16.12.2026
  // Продаж «СИСТЕМИ» (у хвилинах, щоб для тесту ставити 1–2)
  // «СИСТЕМА» у подарунок: скільки хвилин після подарунка чекати до кожного кроку
  systemaNudgeAfterMinutes: num('SYSTEMA_NUDGE_AFTER_MINUTES', 1440),     // нагадування про подарунок (доба)
  systemaChannelAfterMinutes: num('SYSTEMA_CHANNEL_AFTER_MINUTES', 4320), // запрошення в канал (3 дні)
  systemaInviteAfterMinutes: num('SYSTEMA_INVITE_AFTER_MINUTES', 10080),  // запрошення на діагностику (7 днів)
  channelAfterReminderHours: num('CHANNEL_AFTER_REMINDER_HOURS', 48),
  channelAfterDiagHours: num('CHANNEL_AFTER_DIAG_HOURS', 72),
  askOwnerAfterHours: num('ASK_OWNER_AFTER_HOURS', 168), // через тиждень питаємо Ольгу, чи людина прийшла

  // Калькулятор «Де твій акаунт губить клієнтів»
  calcThresholdA: num('CALC_THRESHOLD_A', 0.03),  // норма: зі 100, хто бачить, у профіль заходять 3
  calcThresholdB: num('CALC_THRESHOLD_B', 0.10),  // норма: зі 100, хто зайшов, підписуються 10
  calcThresholdR: num('CALC_THRESHOLD_R', 1000),  // норма: охоплених акаунтів за 30 днів
  calcWaitMinutes: num('CALC_WAIT_MINUTES', 120), // скільки чекати відповіді на пропозицію або скрінів

  port: num('PORT', 3000),
};

// Без токена бот не може працювати взагалі — зупиняємось із зрозумілим повідомленням.
export function requireBotToken() {
  if (!config.botToken) {
    console.error('Немає BOT_TOKEN. Додай його в Railway → Variables.');
    process.exit(1);
  }
}

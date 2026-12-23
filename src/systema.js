// «СИСТЕМА» у подарунок після аудиту (з 23.12.2026 інтенсив безкоштовний).
//
// Шлях (рахуємо від моменту, коли надіслано подарунок, поле offer_at):
//   калькулятор / «Не зараз» / мовчання 6 год → подарунок «СИСТЕМА» з кнопкою на бот Белли (offer_at)
//   через SYSTEMA_NUDGE_AFTER_MINUTES (доба)    → нагадування про подарунок (nudge_at)
//   через SYSTEMA_CHANNEL_AFTER_MINUTES (3 дні) → запрошення в канал (channel_at)
//   через SYSTEMA_INVITE_AFTER_MINUTES (7 днів) → запрошення на діагностику (invite_at)
// Натиснула «Діагностика» → статус змінюється, і ці кроки більше не надсилаються.
// Бот аудиту не бачить, чи людина пішла до Белли, тому кроки отримують усі.
// Таймерні повідомлення надсилає followups.js (там же тихі години).
//
// До 23.12.2026 «СИСТЕМА» продавалася (кнопки «Хочу 🔥», «Так, я вже там», «Ще ні»).
// У старих повідомленнях ці кнопки лишились — на них бот відповідає подарунком.
import { config } from './config.js';
import { getPerson, updatePerson } from './db.js';
import { syncRow } from './sheets.js';
import { t, KEYS } from './texts.js';
import { getApi, sendFormatted, diagnosticsKeyboard } from './notify.js';

export const channelKeyboard = () => ({
  inline_keyboard: [[{ text: t(KEYS.channelButton), url: config.channelUrl }]],
});

export function giftKeyboard() {
  const url = t(KEYS.systemaBellaUrl).trim();
  if (!/^https:\/\//.test(url)) {
    console.warn('Посилання на бот Белли в texts/messages.md не схоже на https-посилання — кнопку не додано');
    return undefined;
  }
  return { inline_keyboard: [[{ text: t(KEYS.systemaButton), url }]] };
}

// Подарунок «СИСТЕМА». Поле offer_at ставить той, хто викликає (калькулятор).
export async function sendSystemaOffer(person) {
  await getApi().sendMessage(person.tg_id, t(KEYS.systemaGift), { reply_markup: giftKeyboard() });
}

// Нагадування про подарунок (викликає followups.js)
export async function sendNudge(person) {
  await getApi().sendMessage(person.tg_id, t(KEYS.systemaNudge), { reply_markup: giftKeyboard() });
}

// Запрошення на діагностику: після калькулятора — текст «Як закрити саме твою дірку…»,
// інакше — персональне запрошення з аудиту (===ЗАПРОШЕННЯ===), а якщо його немає — загальний текст.
export async function sendDiagInvite(person) {
  let text = t(KEYS.systemaDiagInvite);
  if (person.calc_status === 'done') text = t(KEYS.calcInvite);
  else if (person.invite) text = person.invite;
  await sendFormatted(person.tg_id, text, { reply_markup: diagnosticsKeyboard() });
}

// ---------- Кнопки зі старих повідомлень (до 23.12.2026) ----------

async function removeKeyboard(ctx) {
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
}

// «Хочу 🔥» або «Ще ні» → подарунок з кнопкою на бот Белли.
export async function onOldOfferButton(ctx) {
  await ctx.answerCallbackQuery();
  const person = getPerson(ctx.from.id);
  if (!person) return;
  await removeKeyboard(ctx);
  await ctx.reply(t(KEYS.systemaGift), { reply_markup: giftKeyboard() });
}

// «Так, я вже там» → запрошення в канал, якщо ще не було.
export async function onSystemaYes(ctx) {
  await ctx.answerCallbackQuery();
  const person = getPerson(ctx.from.id);
  if (!person || person.in_system) return;
  await removeKeyboard(ctx);
  if (!person.channel_at && config.channelUrl) {
    await ctx.reply(t(KEYS.channelInvite), { reply_markup: channelKeyboard() });
  }
  const updated = updatePerson(person.tg_id, { in_system: 1, channel_at: person.channel_at || Date.now() });
  syncRow(updated);
  console.log(`@${person.ig}: в «СИСТЕМІ»`);
}

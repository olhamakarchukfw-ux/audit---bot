// Продаж інтенсиву «СИСТЕМА» після аудиту (16.12.2026).
//
// Шлях (замість запрошення на діагностику одразу після аудиту):
//   калькулятор / «Не зараз» / мовчання 6 год → пропозиція «СИСТЕМИ» з кнопкою «Хочу 🔥» (offer_at)
//   «Хочу 🔥» → посилання на оплату WayForPay (want_at); після оплати людина йде в бот Белли
//   через SYSTEMA_CHECK_AFTER_MINUTES (3 год) → «Вдалося приєднатися?» [Так, я вже там] [Ще ні] (check_at)
//     «Так» → вітання і запрошення в канал (in_system); більше бот не пише
//     «Ще ні» або мовчить SYSTEMA_DIAG_AFTER_MINUTES (доба) → запрошення на діагностику (invite_at)
//   не натиснула «Хочу» за SYSTEMA_DIAG_AFTER_MINUTES → запрошення на діагностику
//   не записалась на діагностику → через CHANNEL_AFTER_REMINDER_HOURS (48 год) запрошення в канал (followups.js)
// Бот аудиту не бачить оплату (вона в боті Белли), тому питає людину.
// Таймерні повідомлення надсилає followups.js (там же тихі години).
import { config } from './config.js';
import { STATUS, getPerson, updatePerson } from './db.js';
import { syncRow } from './sheets.js';
import { t, KEYS } from './texts.js';
import { getApi, sendFormatted, diagnosticsKeyboard } from './notify.js';

export const offerKeyboard = () => ({
  inline_keyboard: [[{ text: t(KEYS.systemaWantButton), callback_data: 'sys_want' }]],
});

const checkKeyboard = () => ({
  inline_keyboard: [[
    { text: t(KEYS.systemaYesButton), callback_data: 'sys_yes' },
    { text: t(KEYS.systemaNoButton), callback_data: 'sys_no' },
  ]],
});

export const channelKeyboard = () => ({
  inline_keyboard: [[{ text: t(KEYS.channelButton), url: config.channelUrl }]],
});

function payKeyboard() {
  const url = t(KEYS.systemaPayUrl).trim();
  if (!/^https:\/\//.test(url)) {
    console.warn('Адреса оплати «СИСТЕМИ» в texts/messages.md не схожа на https-посилання — кнопку не додано');
    return undefined;
  }
  return { inline_keyboard: [[{ text: t(KEYS.systemaPayButton), url }]] };
}

// Пропозиція «СИСТЕМИ». Поле offer_at ставить той, хто викликає (калькулятор).
export async function sendSystemaOffer(person) {
  await getApi().sendMessage(person.tg_id, t(KEYS.systemaOffer), { reply_markup: offerKeyboard() });
}

// Запрошення на діагностику: після калькулятора — текст «Як закрити саме твою дірку…»,
// інакше — персональне запрошення з аудиту (===ЗАПРОШЕННЯ===).
export async function sendDiagInvite(person) {
  const text = person.calc_status === 'done' || !person.invite ? t(KEYS.calcInvite) : person.invite;
  await sendFormatted(person.tg_id, text, { reply_markup: diagnosticsKeyboard() });
  const updated = updatePerson(person.tg_id, { invite_at: Date.now() });
  syncRow(updated);
  return updated;
}

// Таймерне питання «Вдалося приєднатися?» (викликає followups.js)
export async function sendCheck(person) {
  await getApi().sendMessage(person.tg_id, t(KEYS.systemaCheck), { reply_markup: checkKeyboard() });
}

// ---------- Кнопки людини ----------

async function removeKeyboard(ctx) {
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
}

// «Хочу 🔥» → посилання на оплату. Можна натискати повторно: посилання прийде ще раз.
export async function onWant(ctx) {
  await ctx.answerCallbackQuery();
  const person = getPerson(ctx.from.id);
  if (!person) return;
  await ctx.reply(t(KEYS.systemaPayMessage), { reply_markup: payKeyboard() });
  if (!person.want_at) {
    const updated = updatePerson(person.tg_id, { want_at: Date.now() });
    syncRow(updated);
    console.log(`@${person.ig} хоче в «СИСТЕМУ»`);
  }
}

// «Так, я вже там» → вітання і запрошення в канал.
export async function onSystemaYes(ctx) {
  await ctx.answerCallbackQuery();
  const person = getPerson(ctx.from.id);
  if (!person || person.in_system) return;
  await removeKeyboard(ctx);
  await ctx.reply(t(KEYS.systemaWelcome));
  if (!person.channel_at && config.channelUrl) {
    await ctx.reply(t(KEYS.channelInvite), { reply_markup: channelKeyboard() });
  }
  const updated = updatePerson(person.tg_id, { in_system: 1, channel_at: person.channel_at || Date.now() });
  syncRow(updated);
  console.log(`@${person.ig}: в «СИСТЕМІ»`);
}

// «Ще ні» → одразу запрошення на діагностику.
export async function onSystemaNo(ctx) {
  await ctx.answerCallbackQuery();
  const person = getPerson(ctx.from.id);
  if (!person) return;
  await removeKeyboard(ctx);
  if (!person.invite_at && person.status === STATUS.SENT) await sendDiagInvite(person);
}

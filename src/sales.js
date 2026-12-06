// Аналітика продажів (6.12.2026): звідки прийшла людина, що вирішила після діагностики, заперечення.
//
// 1. Людина починає аудит → Ользі «🆕 Нова заявка на аудит» з кнопками «Реклама» / «Органіка».
// 2. Ольга відповідає «✅ Була» на питання «Зустріч відбулася?» → бот питає, що вирішила людина:
//    кнопки пакетів (з texts/messages.md, ціна в кінці рядка → колонка «Сума, €») і «Відмовилась».
// 3. «Відмовилась» → бот просить Ольгу відповісти (Reply), що сказала людина → колонка «Заперечення».
// Кнопки лишаються під повідомленням з позначкою ✓, тож відповідь можна змінити.
import { config } from './config.js';
import { getPerson, updatePerson } from './db.js';
import { isQuiet } from './schedule.js';
import { syncRow } from './sheets.js';
import { t, tHtml, KEYS } from './texts.js';
import { getApi, notifyOwner, personVars, nameLink } from './notify.js';

const SOURCES = {
  ad: { key: KEYS.ownerSourceAdButton, label: 'реклама' },
  org: { key: KEYS.ownerSourceOrganicButton, label: 'органіка' },
};
const REFUSED = 'відмовилась';
const mark = (text, chosen) => (chosen ? `✓ ${text}` : text);

// «Наставництво — 600 €» → { name: 'Наставництво', amount: 600, label: 'Наставництво — 600 €' }
export function products() {
  return t(KEYS.ownerProducts)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((label) => {
      const nums = label.match(/\d[\d\s]*/g);
      const amount = nums ? Number(nums.at(-1).replace(/\s/g, '')) : null;
      const name = label.replace(/\s*[—–-]?\s*\d[\d\s]*\s*(€|євро|eur)?\s*$/i, '').trim() || label;
      return { label, name, amount };
    });
}

// ---------- 1. Джерело ----------

const sourceKeyboard = (tgId, chosen = null) => ({
  inline_keyboard: [
    Object.entries(SOURCES).map(([code, s]) => ({
      text: mark(t(s.key), chosen === s.label),
      callback_data: `src:${code}:${tgId}`,
    })),
  ],
});

// Викликається, коли людина починає аудит. Питає один раз на людину; вночі — без звуку.
export async function askSource(person) {
  if (person.src_msg || person.source) return;
  const msg = await notifyOwner(person, KEYS.ownerNewAudit, {}, {
    reply_markup: sourceKeyboard(person.tg_id),
    disable_notification: isQuiet(Date.now()),
  });
  if (msg) updatePerson(person.tg_id, { src_msg: msg.message_id });
}

export async function onSource(ctx) {
  const [, code, tgId] = ctx.match;
  const person = getPerson(Number(tgId));
  if (!person) return ctx.answerCallbackQuery({ text: 'Людину не знайдено' });
  const label = SOURCES[code].label;
  const updated = updatePerson(person.tg_id, { source: label });
  syncRow(updated);
  await ctx.answerCallbackQuery({ text: `Записала: ${label}` });
  await ctx.editMessageReplyMarkup({ reply_markup: sourceKeyboard(person.tg_id, label) }).catch(() => {});
}

// ---------- 2. Що вирішила людина ----------

const outcomeKeyboard = (tgId, chosen = null) => ({
  inline_keyboard: [
    ...products().map((p, i) => [{ text: mark(p.label, chosen === p.name), callback_data: `buy:${i}:${tgId}` }]),
    [{ text: mark(t(KEYS.ownerRefusedButton), chosen === REFUSED), callback_data: `buy:no:${tgId}` }],
  ],
});

// Після «✅ Була».
export async function askOutcome(person) {
  return notifyOwner(person, KEYS.ownerAskOutcome, {}, { reply_markup: outcomeKeyboard(person.tg_id) });
}

export async function onOutcome(ctx) {
  const [, choice, tgId] = ctx.match;
  const person = getPerson(Number(tgId));
  if (!person) return ctx.answerCallbackQuery({ text: 'Людину не знайдено' });

  if (choice !== 'no') {
    const product = products()[Number(choice)];
    if (!product) return ctx.answerCallbackQuery({ text: 'Такого пакета вже немає в списку' });
    const updated = updatePerson(person.tg_id, { outcome: product.name, amount: product.amount });
    syncRow(updated);
    await ctx.answerCallbackQuery({ text: t(KEYS.ownerMarkedBought, { product: product.label }) });
    await ctx.editMessageReplyMarkup({ reply_markup: outcomeKeyboard(person.tg_id, product.name) }).catch(() => {});
    return;
  }

  const updated = updatePerson(person.tg_id, { outcome: REFUSED, amount: null });
  syncRow(updated);
  await ctx.answerCallbackQuery({ text: 'Записала: відмовилась' });
  await ctx.editMessageReplyMarkup({ reply_markup: outcomeKeyboard(person.tg_id, REFUSED) }).catch(() => {});

  // Поле для заперечення: окреме повідомлення, на яке Ольга відповідає через Reply.
  // Його немає в owner_messages, тож відповідь не піде людині.
  const text = tHtml(KEYS.ownerAskObjection, personVars(updated), { name: nameLink(updated) });
  const msg = await getApi().sendMessage(config.ownerId, text, {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: { force_reply: true, input_field_placeholder: 'Що сказала людина' },
  });
  updatePerson(person.tg_id, { objection_msg: msg.message_id });
}

// ---------- 3. Заперечення ----------

// Ольга відповіла на «Що відповіла…?». true — повідомлення оброблено тут.
export async function onObjectionReply(ctx, person) {
  const text = ctx.message.text?.trim();
  if (!text) {
    await ctx.reply(t(KEYS.ownerObjectionTextOnly), { reply_parameters: { message_id: ctx.message.message_id } });
    return true;
  }
  const objection = [person.objection, text].filter(Boolean).join('\n');
  const updated = updatePerson(person.tg_id, { objection });
  syncRow(updated);
  await ctx.reply(t(KEYS.ownerObjectionSaved), { reply_parameters: { message_id: ctx.message.message_id } });
  return true;
}

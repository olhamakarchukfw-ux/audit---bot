// Повідомлення Ользі від бота, кнопки і спільні функції надсилання людям.
import { GrammyError } from 'grammy';
import { config } from './config.js';
import { t, tHtml, escapeHtml, KEYS } from './texts.js';
import { rememberOwnerMessage } from './db.js';
import { toTelegramHtml, toPlainText } from './claude.js';
import { downloadImage } from './apify.js';

let api = null;
export function setApi(botApi) {
  api = botApi;
}
export function getApi() {
  return api;
}

// Кнопки під повідомленнями людині
export const doneKeyboard = () => ({
  inline_keyboard: [[{ text: t(KEYS.doneButton), callback_data: 'screens_done' }]],
});
export const diagnosticsKeyboard = () => ({
  inline_keyboard: [[{ text: t(KEYS.diagnosticsButton), callback_data: 'diag' }]],
});
export const calcOfferKeyboard = () => ({
  inline_keyboard: [[
    { text: t(KEYS.calcYesButton), callback_data: 'calc_yes' },
    { text: t(KEYS.calcNoButton), callback_data: 'calc_no' },
  ]],
});
export const calcDoneKeyboard = () => ({
  inline_keyboard: [[{ text: t(KEYS.doneButton), callback_data: 'calc_done' }]],
});
export const shareContactKeyboard = () => ({
  keyboard: [[{ text: t(KEYS.shareContactButton), request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
});

// Кнопки Ользі «Звідки прийшла?» під заявкою на діагностику
export const sourceKeyboardRow = (tgId) => [
  { text: t(KEYS.ownerSourceAdsButton), callback_data: `src:ads:${tgId}` },
  { text: t(KEYS.ownerSourceOrganicButton), callback_data: `src:organic:${tgId}` },
  { text: t(KEYS.ownerSourceWarmButton), callback_data: `src:warm:${tgId}` },
];

// Кнопки Ользі «Чи купила?» після діагностики
export const buyKeyboard = (tgId) => ({
  inline_keyboard: [
    [{ text: t(KEYS.ownerBuySelfButton), callback_data: `buy:self:${tgId}` }],
    [{ text: t(KEYS.ownerBuyMentorButton), callback_data: `buy:mentor:${tgId}` }],
    [{ text: t(KEYS.ownerBuyTurnkeyButton), callback_data: `buy:turnkey:${tgId}` }],
    [
      { text: t(KEYS.ownerBuyNoButton), callback_data: `buy:no:${tgId}` },
      { text: t(KEYS.ownerBuyThinkingButton), callback_data: `buy:thinking:${tgId}` },
    ],
  ],
});

// Надсилає з жирним шрифтом (**так**); якщо Telegram не прийняв розмітку — той самий текст без неї.
export async function sendFormatted(chatId, text, extra = {}) {
  try {
    return await api.sendMessage(chatId, toTelegramHtml(text), { parse_mode: 'HTML', ...extra });
  } catch (e) {
    if (e instanceof GrammyError && e.error_code === 400 && /parse|entit/i.test(e.description)) {
      console.warn('Telegram не прийняв розмітку, надсилаю без неї:', e.description);
      return api.sendMessage(chatId, toPlainText(text), extra);
    }
    throw e;
  }
}

// Завантажує картинку, яку людина надіслала в бот, у форматі для Claude. null — якщо не вдалося.
export async function telegramImage(fileId) {
  try {
    const file = await api.getFile(fileId);
    return await downloadImage(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
  } catch (e) {
    console.error('Не вдалося завантажити картинку з Telegram:', e.message);
    return null;
  }
}

export function personVars(person, extra = {}) {
  return { name: person.name, tg: person.tg_username, ig: person.ig, ...extra };
}

// Ім'я людини як посилання на її профіль у Telegram: працює навіть без ніка.
export function nameLink(person) {
  const name = escapeHtml(person.name || 'Без імені');
  return `<a href="tg://user?id=${person.tg_id}">${name}</a>`;
}

// Надсилає Ользі повідомлення за шаблоном з texts/messages.md (ім'я — посилання на профіль)
// і запам'ятовує, від якої людини воно, щоб її Reply дійшов цій людині.
export async function notifyOwner(person, title, vars = {}, extra = {}, appendTitle = null) {
  let text = tHtml(title, personVars(person, vars), { name: nameLink(person) });
  for (const title of [appendTitle].flat().filter(Boolean)) text += '\n\n' + tHtml(title, personVars(person, vars));
  return sendToOwner(person, text, { parse_mode: 'HTML', ...extra });
}

async function sendToOwner(person, text, extra) {
  if (!config.ownerId) {
    console.warn('OWNER_TELEGRAM_ID не задано — сповіщення Ользі не надіслано:', text.slice(0, 100));
    return null;
  }
  const opts = { link_preview_options: { is_disabled: true }, ...extra };
  try {
    const msg = await api.sendMessage(config.ownerId, text, opts);
    if (person) rememberOwnerMessage(msg.message_id, person.tg_id);
    return msg;
  } catch (e) {
    // Якщо Telegram не прийняв розмітку чи посилання на профіль — надсилаємо простим текстом.
    if (opts.parse_mode === 'HTML' && e.error_code === 400) {
      const plain = text
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      delete opts.parse_mode;
      return sendToOwner(person, plain, opts);
    }
    console.error('Не вдалося надіслати сповіщення Ользі:', e.message);
    return null;
  }
}

// Зрозуміле пояснення найчастіших помилок + технічний текст для Claude.
export function explainError(err) {
  if (!err) return 'невідома';
  const e = err.toLowerCase();
  let hint = '';
  if (e.includes('credit balance') || e.includes('billing')) hint = 'закінчився баланс Claude API (console.anthropic.com → Billing)';
  else if (e.includes('apify') && (e.includes('402') || e.includes('usage') || e.includes('limit'))) hint = 'закінчився ліміт Apify (apify.com → Billing)';
  else if (e.includes('apify') && (e.includes('408') || e.includes('timeout') || e.includes('timed out'))) hint = 'Apify не встиг прочитати сторінку';
  else if (e.includes('401') || e.includes('authentication') || e.includes('invalid x-api-key')) hint = 'не приймається ключ (перевір ключі в Railway)';
  else if (e.includes('overloaded') || e.includes('529')) hint = 'Claude був перевантажений';
  else if (e.includes('telegram')) hint = 'не вдалося надіслати людині (можливо, вона заблокувала бота)';
  return hint ? `${hint}. Технічно: ${err}` : err;
}

export function notifyAuditFailed(person) {
  return notifyOwner(person, KEYS.ownerAuditFailed, { error: explainError(person.last_error) });
}

// Робочий цикл: робить аудити (Apify → Claude) і надсилає готові за розкладом.
// Усе зберігається в базі, тож після перезапуску бота робота продовжується з того самого місця.
import { GrammyError } from 'grammy';
import { STATUS, nextAuditDue, nextSendDue, updatePerson } from './db.js';
import { fetchProfile, downloadImage, PageUnreadableError } from './apify.js';
import { buildProfileContent, buildScreenshotsContent, generateAudit, toPlainText } from './claude.js';
import { computeSendAt } from './schedule.js';
import { syncRow, formatKyiv } from './sheets.js';
import { t, KEYS } from './texts.js';
import {
  getApi, notifyAuditFailed, doneKeyboard, sendFormatted, telegramImage,
} from './notify.js';
import { offerCalculator } from './calculator.js';
import { sendSystemaOffer } from './systema.js';

const MIN = 60_000;
const MAX_ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Два незалежні цикли: довга генерація аудиту не затримує надсилання готових, і навпаки.
function makeLoop(name, nextDue, handle) {
  let running = false;
  let again = false;
  return async function tick() {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        let p;
        while ((p = nextDue())) await handle(p);
      } while (again);
    } catch (e) {
      console.error(`Помилка циклу «${name}»:`, e);
    } finally {
      running = false;
    }
  };
}

const auditTick = makeLoop('аудит', nextAuditDue, (p) => runAudit(p));
const sendTick = makeLoop('надсилання', nextSendDue, (p) => sendAudit(p));

// Викликається, коли з'явилась нова робота (нік, «Готово»): не чекаємо наступної перевірки.
export function startAudit() {
  auditTick();
}

export function startWorker() {
  setInterval(() => {
    auditTick();
    sendTick();
  }, 30_000);
  auditTick();
  sendTick();
}

async function runAudit(person) {
  const tg = person.tg_id;
  const screenshots = JSON.parse(person.screenshots || '[]');
  console.log(`Роблю аудит для @${person.ig} (${screenshots.length ? 'за скріншотами' : 'через Apify'}), спроба ${person.attempts + 1}`);

  try {
    let content;
    let bioLink = null; // за скріншотами наявність посилання в шапці невідома
    if (screenshots.length) {
      const images = (await Promise.all(screenshots.map(telegramImage))).filter(Boolean);
      if (!images.length) throw new Error('Не вдалося завантажити жодного скріншоту');
      content = buildScreenshotsContent(person.ig, images);
    } else {
      const profile = await fetchProfile(person.ig);
      const posts = profile.latestPosts.slice(0, 12);
      const covers = await Promise.all(posts.map((p) => downloadImage(p.displayUrl)));
      console.log(`@${person.ig}: ${posts.length} публікацій, обкладинок завантажено ${covers.filter(Boolean).length}`);
      content = buildProfileContent(profile, covers);
      bioLink = profile.externalUrl || profile.externalUrls?.length ? 'yes' : 'no';
    }

    // Якщо минула спроба обірвалась на ліміті довжини — просимо Claude думати коротше.
    const truncatedBefore = (person.last_error || '').includes('max_tokens');
    const { analysis, messages, invite } = await generateAudit(content, truncatedBefore ? { effort: 'medium' } : {});
    const sendAt = computeSendAt(person.started_at || person.created_at);
    const updated = updatePerson(tg, {
      status: STATUS.READY,
      analysis,
      messages: JSON.stringify(messages),
      invite,
      bio_link: bioLink,
      send_at: sendAt,
      sent_parts: 0,
      last_error: null,
      // Новий аудит (зокрема після /retry) — калькулятор з чистого аркуша.
      invite_at: null, calc_status: null, calc_deadline: null, calc_screens: null, calc_process_at: null,
      calc_values: null, calc_missing: null, calc_asks: 0, calc_errors: 0, calc_hole: null,
    });
    console.log(`Аудит для @${person.ig} готовий (${messages.length} повідомл. + запрошення: ${invite ? 'так' : 'ні'}), надсилання ${formatKyiv(sendAt)}`);
    const fullText = [...messages, ...(invite ? [invite] : [])].map(toPlainText).join('\n\n———\n\n');
    syncRow(updated, { analysis: toPlainText(analysis), text: fullText });
    if (sendAt <= Date.now()) sendTick();
  } catch (e) {
    if (e instanceof PageUnreadableError) {
      console.log(e.message, '— прошу скріншоти');
      const updated = updatePerson(tg, { status: STATUS.AWAITING_SCREENS, screenshots: '[]' });
      await getApi()
        .sendMessage(tg, t(KEYS.pageUnreadable, { ig: person.ig }), { reply_markup: doneKeyboard() })
        .catch((err) => console.error('Не вдалося попросити скріншоти:', err.message));
      syncRow(updated);
      return;
    }

    const attempts = person.attempts + 1;
    const lastError = String(e.message || e).slice(0, 300);
    console.error(`Аудит для @${person.ig} не вдався (спроба ${attempts}):`, e.message);
    if (attempts >= MAX_ATTEMPTS) {
      const updated = updatePerson(tg, { status: STATUS.ERROR, attempts, last_error: lastError });
      syncRow(updated);
      await notifyAuditFailed(updated);
    } else {
      // Обрізану відповідь повторюємо одразу (з коротшими роздумами), інші збої — через 5 і 10 хв.
      const delay = lastError.includes('max_tokens') ? 0 : attempts * 5 * MIN;
      updatePerson(tg, { attempts, last_error: lastError, next_try_at: Date.now() + delay });
      if (!delay) setTimeout(startAudit, 1000);
    }
  }
}

// Аудит з окремим запрошенням (після 1.12.2026): повідомлення без кнопки, далі пропозиція калькулятора.
// Аудит без запрошення (Claude не дописав блок ===ЗАПРОШЕННЯ===): одразу подарунок «СИСТЕМА» (з 23.12.2026),
// далі ті самі кроки, що й після калькулятора (src/systema.js).
async function sendAudit(person) {
  const tg = person.tg_id;
  const messages = JSON.parse(person.messages || '[]');
  const withCalculator = Boolean(person.invite);
  try {
    for (let i = person.sent_parts || 0; i < messages.length; i++) {
      const last = i === messages.length - 1;
      // Перше повідомлення починається із заголовка з texts/messages.md («ТВІЙ АУДИТ ГОТОВИЙ»).
      const text = i === 0 ? `${t(KEYS.auditHeader, { ig: person.ig })}\n\n${messages[i]}` : messages[i];
      await sendFormatted(tg, text);
      updatePerson(tg, { sent_parts: i + 1 });
      await sleep(2000);
    }
    const fields = { status: STATUS.SENT, sent_at: Date.now() };
    if (withCalculator) {
      await offerCalculator(person);
    } else {
      await sendSystemaOffer(person);
      fields.offer_at = Date.now();
    }
    const updated = updatePerson(tg, fields);
    console.log(`Аудит надіслано @${person.ig}`);
    syncRow(updated);
  } catch (e) {
    // 403/400: людина заблокувала бота або чату не існує — повтор не допоможе.
    if (e instanceof GrammyError && (e.error_code === 403 || e.error_code === 400)) {
      console.error(`Не вдалося надіслати аудит @${person.ig}:`, e.description);
      const updated = updatePerson(tg, { status: STATUS.ERROR, last_error: `Telegram: ${e.description}` });
      syncRow(updated);
      await notifyAuditFailed(updated);
    } else {
      console.error(`Збій надсилання аудиту @${person.ig}, повтор за 5 хв:`, e.message);
      updatePerson(tg, { send_at: Date.now() + 5 * MIN });
    }
  }
}

export const _test = { sendAudit };

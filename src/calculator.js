// Калькулятор «Де твій акаунт губить клієнтів» (ТЗ.md, розділ «Калькулятор», 1.12.2026).
//
// Після аудиту бот пропонує порахувати шлях клієнта за скрінами статистики.
// Claude тільки зчитує цифри зі скрінів; рахує і обирає дірку цей код.
// Запрошення на діагностику людина отримує в будь-якому разі:
//   «Не зараз» → одразу запрошення з аудиту;
//   мовчить CALC_WAIT_MINUTES (2 год) → запрошення з аудиту (у тихі години — зранку);
//   пораховано → результат і запрошення після калькулятора;
//   не вдалося порахувати → «розберемо на діагностиці» і запрошення з аудиту.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GrammyError, InputFile, InputMediaBuilder } from 'grammy';
import { config } from './config.js';
import {
  CALC, getPerson, updatePerson, nextCalcProcessDue, nextCalcDeadlineDue,
} from './db.js';
import { readStatsScreens } from './claude.js';
import { shiftOutOfQuiet } from './schedule.js';
import { syncRow } from './sheets.js';
import { t, KEYS } from './texts.js';
import {
  getApi, sendFormatted, telegramImage, diagnosticsKeyboard, calcOfferKeyboard, calcDoneKeyboard,
} from './notify.js';

const MIN = 60_000;
const AUTO_PROCESS_MS = 60_000; // якщо «Готово» не натиснуто — зчитуємо через 60 с після останнього скріна
const MAX_ASKS = 2;             // скільки разів бот перепитує цифру
const MAX_SCREENS = 5;
const MAX_READ_ERRORS = 2;      // збої зчитування підряд, після яких здаємося
// Картинки-приклади до інструкції «як зробити скріни» (надсилаються альбомом у цьому порядку).
const EXAMPLE_FILES = [
  'калькулятор-1-де-шукати.jpg',
  'калькулятор-2-глядачі.jpg',
  'калькулятор-3-відвідування-профілю.jpg',
  'калькулятор-4-нові-читачі.jpg',
].map((name) => fileURLToPath(new URL(`../materials/${name}`, import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

// Після запрошення таймер уже не потрібен; до запрошення — чекаємо CALC_WAIT_MINUTES, тихі години переносимо.
const newDeadline = () => shiftOutOfQuiet(Date.now() + config.calcWaitMinutes * MIN);

// Стани, з яких людина може почати калькулятор (зокрема повернувшись пізніше, вже після запрошення).
const CAN_START = new Set([CALC.OFFERED, CALC.DECLINED, CALC.NO_ANSWER, CALC.FAILED]);

// ---------- Розрахунок ----------

export function computeCalc({ R, V, F }, thresholds = config) {
  const A = R > 0 ? V / R : 0;
  const B = V > 0 ? F / V : 0;
  let hole;
  if (R === 0) {
    hole = 'В';
  } else {
    const scores = [
      ['А', A / thresholds.calcThresholdA],
      ['Б', B / thresholds.calcThresholdB],
      ['В', R / thresholds.calcThresholdR],
    ];
    const [minHole, minScore] = scores.reduce((best, cur) => (cur[1] < best[1] ? cur : best));
    hole = minScore < 1 ? minHole : 'немає';
  }
  return { A, B, hole };
}

// 12450 → «12 450»
export function formatInt(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

// 0.0234 → «2,3»; 0.2 → «20»
export function formatPct(share) {
  return (Math.round(share * 1000) / 10).toFixed(1).replace(/\.0$/, '').replace('.', ',');
}

// «у профіль заходять 2» / «заходить одна людина» / «заходить менше ніж одна людина»
export function peoplePhrase(per100, singular, plural) {
  if (per100 < 1) return `${singular} менше ніж одна людина`;
  const n = Math.round(per100);
  return n === 1 ? `${singular} одна людина` : `${plural} ${n}`;
}

// Посилання в шапці: з даних аудиту; якщо аудит робився за скріншотами — за наявністю C на скрінах.
function hasBioLink(person, values) {
  if (person.bio_link === 'yes') return true;
  if (person.bio_link === 'no') return false;
  return typeof values.C === 'number';
}

// Повертає тексти: [шлях за 30 днів, дірка (+ абзац про посилання)] і літеру дірки.
export function buildResult(person, values) {
  const { R, V, F, C } = values;
  const { A, B, hole } = computeCalc(values);

  const followsNote = F > V ? t(KEYS.calcFollowsFromContent) : t(KEYS.calcFollowsPct, { follows_pct: formatPct(B) });
  let path = t(KEYS.calcPath, {
    reach: formatInt(R),
    visits: formatInt(V),
    visits_pct: formatPct(A),
    follows: formatInt(F),
    follows_note: followsNote,
  });
  if (typeof C === 'number') path += '\n' + t(KEYS.calcPathLink, { link_taps: formatInt(C) });

  const holeKey = { А: KEYS.calcHoleA, Б: KEYS.calcHoleB, В: KEYS.calcHoleV, немає: KEYS.calcHoleNone }[hole];
  let holeText = t(holeKey, {
    reach: formatInt(R),
    visit_phrase: peoplePhrase(A * 100, 'заходить', 'заходять'),
    follow_phrase: peoplePhrase(B * 100, 'підписується', 'підписуються'),
  });
  if (!hasBioLink(person, values)) holeText += '\n\n' + t(KEYS.calcNoLink);

  return { hole, texts: [path, holeText] };
}

// ---------- Числа, написані текстом ----------

// «12 400», «12,4 тис.», «1.2K», «3,1 млн», «310» → числа в тому порядку, як написано.
export function parseHumanNumbers(text) {
  const out = [];
  const re = /(\d+(?:[  ]\d{3})*(?:[.,]\d+)?)\s*(тис\.?|тыс\.?|k\b|к\b|млн|m\b)?/gi;
  let m;
  while ((m = re.exec(text))) {
    let raw = m[1].replace(/[  ]/g, '');
    const suffix = (m[2] || '').toLowerCase();
    // «12,400» без скорочення — це тисячі, а не дріб
    if (!suffix && /^\d{1,3}[.,]\d{3}$/.test(raw)) raw = raw.replace(/[.,]/, '');
    let n = Number(raw.replace(',', '.'));
    if (!Number.isFinite(n)) continue;
    if (/^(тис|тыс|k|к)/.test(suffix)) n *= 1000;
    else if (/^(млн|m)/.test(suffix)) n *= 1_000_000;
    out.push(Math.round(n));
  }
  return out;
}

// ---------- Надсилання ----------

// Одразу після аудиту
export async function offerCalculator(person) {
  await getApi().sendMessage(person.tg_id, t(KEYS.calcOffer), { reply_markup: calcOfferKeyboard() });
  updatePerson(person.tg_id, { calc_status: CALC.OFFERED, calc_deadline: newDeadline() });
}

// Запрошення з аудиту (===ЗАПРОШЕННЯ===) з кнопкою «Діагностика».
// Якщо Claude його не написав — запрошення після калькулятора.
async function sendStoredInvite(person) {
  await sendFormatted(person.tg_id, person.invite || t(KEYS.calcInvite), { reply_markup: diagnosticsKeyboard() });
}

// Помилки Telegram, після яких повтор не допоможе (людина заблокувала бота).
const isFinal = (e) => e instanceof GrammyError && (e.error_code === 403 || e.error_code === 400);

async function finishWithResult(person, values) {
  const { hole, texts } = buildResult(person, values);
  for (const text of texts) {
    await getApi().sendMessage(person.tg_id, text);
    await sleep(1500);
  }
  await getApi().sendMessage(person.tg_id, t(KEYS.calcInvite), { reply_markup: diagnosticsKeyboard() });
  const updated = updatePerson(person.tg_id, {
    calc_status: CALC.DONE,
    calc_values: JSON.stringify(values),
    calc_hole: hole,
    calc_missing: null,
    calc_screens: '[]',
    calc_process_at: null,
    invite_at: Date.now(),
  });
  console.log(`Калькулятор @${person.ig}: R=${values.R} V=${values.V} F=${values.F} C=${values.C ?? '—'} → дірка ${hole}`);
  syncRow(updated);
}

async function finishFailed(person, values) {
  // Запрошення вже надсилали (людина повернулась пізніше) — кнопку ставимо під цим повідомленням, без повтору.
  if (person.invite_at) {
    await getApi().sendMessage(person.tg_id, t(KEYS.calcFailed), { reply_markup: diagnosticsKeyboard() });
  } else {
    await getApi().sendMessage(person.tg_id, t(KEYS.calcFailed));
    await sleep(1500);
    await sendStoredInvite(person);
  }
  const updated = updatePerson(person.tg_id, {
    calc_status: CALC.FAILED,
    calc_values: JSON.stringify(values),
    calc_missing: null,
    calc_screens: '[]',
    calc_process_at: null,
    invite_at: Date.now(),
  });
  console.log(`Калькулятор @${person.ig}: не вдалося порахувати`);
  syncRow(updated);
}

// Перевіряє, чи всіх цифр досить: рахує, перепитує або здається.
async function evaluate(person, values) {
  const missing = ['R', 'V', 'F'].filter((k) => typeof values[k] !== 'number');
  if (!missing.length) return finishWithResult(person, values);
  if (person.calc_asks >= MAX_ASKS) return finishFailed(person, values);

  const names = missing.map((k) => t({ R: KEYS.calcNameR, V: KEYS.calcNameV, F: KEYS.calcNameF }[k]));
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} і ${names.at(-1)}` : names[0];
  await getApi().sendMessage(person.tg_id, t(KEYS.calcMissing, { missing: list }), { reply_markup: calcDoneKeyboard() });
  updatePerson(person.tg_id, {
    calc_values: JSON.stringify(values),
    calc_missing: JSON.stringify(missing),
    calc_asks: person.calc_asks + 1,
    ...(person.invite_at ? {} : { calc_deadline: newDeadline() }),
  });
}

// ---------- Обробники кнопок і повідомлень (викликає bot.js) ----------

async function removeKeyboard(ctx) {
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
}

// Після першого надсилання Telegram дає id картинок — далі шлемо за ними, без повторного завантаження.
let exampleFileIds = null;

async function sendExamples(ctx) {
  const files = EXAMPLE_FILES.filter((f) => existsSync(f));
  if (!exampleFileIds && !files.length) {
    console.warn('Немає картинок-прикладів materials/калькулятор-*.jpg — інструкція без картинок');
    return;
  }
  const sources = exampleFileIds || files.map((f) => new InputFile(f));
  try {
    const msgs = await ctx.replyWithMediaGroup(sources.map((src) => InputMediaBuilder.photo(src)));
    const ids = msgs.map((m) => m.photo?.at(-1)?.file_id).filter(Boolean);
    if (ids.length === sources.length) exampleFileIds = ids;
  } catch (e) {
    console.error('Не вдалося надіслати картинки-приклади:', e.message);
    exampleFileIds = null;
  }
}

export async function onCalcYes(ctx) {
  await ctx.answerCallbackQuery();
  const person = getPerson(ctx.from.id);
  if (!person || !CAN_START.has(person.calc_status)) return;
  await removeKeyboard(ctx);
  const updated = updatePerson(person.tg_id, {
    calc_status: CALC.AWAITING,
    calc_screens: '[]',
    calc_values: null,
    calc_missing: null,
    calc_asks: 0,
    calc_errors: 0,
    calc_process_at: null,
    ...(person.invite_at ? {} : { calc_deadline: newDeadline() }),
  });
  syncRow(updated);

  // Спершу картинки-приклади, під ними інструкція з кнопкою «Готово» (до альбому кнопку не прикріпити).
  await sendExamples(ctx);
  await ctx.reply(t(KEYS.calcHowTo), { reply_markup: calcDoneKeyboard() });
}

export async function onCalcNo(ctx) {
  await ctx.answerCallbackQuery();
  const person = getPerson(ctx.from.id);
  if (!person || person.calc_status !== CALC.OFFERED) return;
  await removeKeyboard(ctx);
  await ctx.reply(t(KEYS.calcNotNow));
  await sleep(1000);
  if (!person.invite_at) await sendStoredInvite(person);
  const updated = updatePerson(person.tg_id, {
    calc_status: CALC.DECLINED,
    invite_at: person.invite_at || Date.now(),
  });
  syncRow(updated);
}

export async function onCalcDone(ctx) {
  const person = getPerson(ctx.from.id);
  if (!person || person.calc_status !== CALC.AWAITING) return ctx.answerCallbackQuery();
  if (!json(person.calc_screens, []).length) {
    return ctx.answerCallbackQuery({ text: t(KEYS.calcNoScreensYet), show_alert: true });
  }
  await ctx.answerCallbackQuery({ text: t(KEYS.calcCounting) });
  updatePerson(person.tg_id, { calc_process_at: Date.now() });
  tick();
}

// Скрін статистики від людини, якій уже надіслано аудит. true — скрін прийнято калькулятором.
export function onCalcScreen(person, fileId) {
  const status = person.calc_status;
  if (status !== CALC.AWAITING && !CAN_START.has(status)) return false;

  // Людина надіслала скрін без «Так, порахуймо» (одразу або повернувшись пізніше) — починаємо підрахунок.
  const fresh = status !== CALC.AWAITING;
  const screens = fresh ? [] : json(person.calc_screens, []);
  if (screens.length < MAX_SCREENS) screens.push(fileId);
  const updated = updatePerson(person.tg_id, {
    calc_screens: JSON.stringify(screens),
    calc_process_at: Date.now() + AUTO_PROCESS_MS,
    ...(fresh
      ? { calc_status: CALC.AWAITING, calc_values: null, calc_missing: null, calc_asks: 0, calc_errors: 0 }
      : {}),
  });
  if (fresh) syncRow(updated);
  return true;
}

// Число текстом у відповідь на «Бракує цифри». true — текст прийнято калькулятором (Ользі не пересилається).
export async function onCalcText(person, text) {
  if (person.calc_status !== CALC.AWAITING) return false;
  const missing = json(person.calc_missing, []);
  if (!missing.length) return false;
  const numbers = parseHumanNumbers(text);
  if (!numbers.length) return false;

  const values = json(person.calc_values, {});
  missing.forEach((key, i) => {
    if (i < numbers.length) values[key] = numbers[i];
  });
  const fresh = updatePerson(person.tg_id, { calc_missing: null, calc_values: JSON.stringify(values) });
  try {
    await evaluate(fresh, values);
  } catch (e) {
    console.error(`Калькулятор @${person.ig}: збій після введення числа:`, e.message);
  }
  return true;
}

// ---------- Робочий цикл ----------

// Зчитує отримані скріни і рахує.
async function processScreens(person) {
  const tg = person.tg_id;
  const batch = json(person.calc_screens, []);
  updatePerson(tg, { calc_process_at: null }); // щоб цикл не взяв ту саму людину вдруге

  try {
    if (!batch.length) {
      // Повтор після збою надсилання: цифри вже зчитані — довершуємо.
      const known = json(person.calc_values, {});
      if (['R', 'V', 'F'].every((k) => typeof known[k] === 'number')) await finishWithResult(person, known);
      return;
    }
    const images = (await Promise.all(batch.map(telegramImage))).filter(Boolean);
    if (!images.length) throw new Error('Не вдалося завантажити жодного скріна');
    const read = await readStatsScreens(images);

    // Прибираємо зчитані скріни; ті, що прийшли під час зчитування, лишаються на наступний раз.
    const current = getPerson(tg);
    const left = json(current.calc_screens, []).filter((id) => !batch.includes(id));
    const fresh = updatePerson(tg, { calc_screens: JSON.stringify(left), calc_errors: 0 });

    if (read.period !== null && read.period !== 30) {
      if (fresh.calc_asks >= MAX_ASKS) return finishFailed(fresh, json(fresh.calc_values, {}));
      await getApi().sendMessage(tg, t(KEYS.calcWrongPeriod, { days: read.period }), { reply_markup: calcDoneKeyboard() });
      updatePerson(tg, {
        calc_missing: null,
        calc_asks: fresh.calc_asks + 1,
        ...(fresh.invite_at ? {} : { calc_deadline: newDeadline() }),
      });
      return;
    }

    // Нові цифри доповнюють ті, що вже відомі (з попередніх скрінів або написані текстом).
    const values = json(fresh.calc_values, {});
    for (const key of ['R', 'V', 'F', 'C']) if (typeof read[key] === 'number') values[key] = read[key];
    await evaluate(updatePerson(tg, { calc_values: JSON.stringify(values) }), values);
  } catch (e) {
    if (isFinal(e)) {
      console.error(`Калькулятор @${person.ig}: людина недоступна:`, e.description);
      updatePerson(tg, { calc_status: CALC.FAILED, invite_at: person.invite_at || Date.now() });
      return;
    }
    const errors = (getPerson(tg)?.calc_errors || 0) + 1;
    console.error(`Калькулятор @${person.ig}: збій зчитування (${errors}):`, e.message);
    if (errors >= MAX_READ_ERRORS) {
      updatePerson(tg, { calc_errors: errors });
      await finishFailed(getPerson(tg), json(person.calc_values, {})).catch((err) =>
        console.error('Не вдалося повідомити людину:', err.message),
      );
    } else {
      updatePerson(tg, { calc_errors: errors, calc_process_at: Date.now() + 2 * MIN });
    }
  }
}

// Людина мовчить: надсилаємо запрошення з аудиту.
async function sendDeadlineInvite(person) {
  const tg = person.tg_id;
  const gotSomething = person.calc_asks > 0 || Boolean(person.calc_values);
  const calcStatus = person.calc_status === CALC.AWAITING && gotSomething ? CALC.FAILED : CALC.NO_ANSWER;
  try {
    await sendStoredInvite(person);
  } catch (e) {
    if (!isFinal(e)) {
      console.error(`Калькулятор @${person.ig}: збій надсилання запрошення, повтор за 5 хв:`, e.message);
      updatePerson(tg, { calc_deadline: Date.now() + 5 * MIN });
      return;
    }
    console.error(`Калькулятор @${person.ig}: запрошення не доставлено:`, e.description);
  }
  // Якщо людина надішле скрін пізніше, бот однаково порахує (onCalcScreen почне з початку).
  const updated = updatePerson(tg, { invite_at: Date.now(), calc_status: calcStatus, calc_missing: null });
  console.log(`Калькулятор @${person.ig}: відповіді немає, надіслано запрошення`);
  syncRow(updated);
}

let running = false;
let again = false;
export async function tick() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      let p;
      while ((p = nextCalcProcessDue())) await processScreens(p);
      while ((p = nextCalcDeadlineDue())) await sendDeadlineInvite(p);
    } while (again);
  } catch (e) {
    console.error('Помилка циклу калькулятора:', e);
  } finally {
    running = false;
  }
}

export function startCalculator() {
  setInterval(tick, 15_000);
  setTimeout(tick, 5_000);
}

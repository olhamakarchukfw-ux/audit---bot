// Відправка даних у Google-таблицю через опублікований Apps Script.
// Рядок шукається за ніком Instagram: якщо є — оновлюється, якщо немає — додається.
import { config } from './config.js';
import { STATUS, STATUS_LABEL, NOSHOW, CALC, CALC_LABEL } from './db.js';

export function formatKyiv(ms) {
  return new Intl.DateTimeFormat('uk-UA', {
    timeZone: config.timezone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
    .format(new Date(ms))
    .replace(',', '');
}

async function post(payload) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(config.sheetsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        // Google повернув сторінку замість JSON (наприклад, доступ не «Anyone»)
      }
      if (data?.ok) return true;
      console.error(`Таблиця відповіла помилкою (спроба ${attempt}):`, data?.error || text.slice(0, 200));
      if (data?.error === 'wrong secret') return false; // повтор не допоможе
    } catch (e) {
      console.error(`Не вдалося надіслати в таблицю (спроба ${attempt}):`, e.message);
    }
    await new Promise((r) => setTimeout(r, attempt * 3000));
  }
  return false;
}

// Записи йдуть по черзі, щоб статуси не переплуталися місцями.
let queue = Promise.resolve();

// Колонки калькулятора: R | V | F | C | Дірка | Калькулятор. Порожні поля не надсилаються,
// тому таблиця не стирає того, що вже записано.
function calcColumns(person) {
  const out = {};
  if (person.calc_status) out.calc = CALC_LABEL[person.calc_status] || person.calc_status;
  if (person.calc_hole) out.hole = person.calc_hole;
  if (person.calc_status === CALC.DONE && person.calc_values) {
    try {
      const v = JSON.parse(person.calc_values);
      for (const [key, col] of [['R', 'r'], ['V', 'v'], ['F', 'f'], ['C', 'c']]) {
        if (typeof v[key] === 'number') out[col] = v[key];
      }
    } catch {
      // пошкоджений запис — пропускаємо
    }
  }
  return out;
}

// Колонки аналітики: Джерело | Результат | Сума, € | Заперечення
function salesColumns(person) {
  const out = {};
  if (person.source) out.source = person.source;
  if (person.outcome) {
    out.outcome = person.outcome;
    out.amount = typeof person.amount === 'number' ? person.amount : ''; // «відмовилась» стирає суму
  }
  if (person.objection) out.objection = person.objection;
  return out;
}

// Після діагностики статус у таблиці уточнюється відповіддю Ольги «Була / Не прийшла»,
// щоб наступні записи (джерело, пакет, заперечення) не повертали «хоче на діагностику».
function statusLabel(person) {
  if (person.status === STATUS.DIAGNOSTICS) {
    if (person.met) return 'була на діагностиці';
    if (person.noshow === NOSHOW.FLAGGED || person.noshow === NOSHOW.REMINDED) return 'не прийшла на діагностику';
  }
  return STATUS_LABEL[person.status] || person.status;
}

// Крок у продажі «СИСТЕМИ» для тих, хто не натиснув «Діагностика».
function systemaLabel(person) {
  if (person.status !== STATUS.SENT || !person.offer_at) return null;
  if (person.in_system) return 'в СИСТЕМІ';
  if (person.invite_at) return 'запрошено на діагностику';
  if (person.want_at) return 'хоче в СИСТЕМУ';
  return 'запропоновано СИСТЕМУ';
}

// extra: { analysis, text } — додаткові колонки, коли вони з'являються.
export function syncRow(person, extra = {}) {
  if (!config.sheetsUrl || !person?.ig) return Promise.resolve(false);
  const payload = {
    secret: config.sheetsSecret || '',
    date: formatKyiv(person.created_at),
    ig: person.ig,
    name: person.name || '',
    tg: person.tg_username ? '@' + person.tg_username : '',
    status: systemaLabel(person) || statusLabel(person),
    ...calcColumns(person),
    ...salesColumns(person),
    ...extra,
  };
  queue = queue.then(() => post(payload)).catch(() => false);
  return queue;
}

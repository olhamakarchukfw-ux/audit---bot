// База даних SQLite (вбудована в Node). Файл лежить на постійному диску Railway: DB_PATH=/data/bot.db
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from './config.js';

mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;

  -- Короткі коди для переходу з ManyChat: код → нік Instagram
  CREATE TABLE IF NOT EXISTS start_codes (
    code       TEXT PRIMARY KEY,
    ig         TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- Люди, які зайшли в бот
  CREATE TABLE IF NOT EXISTS people (
    tg_id        INTEGER PRIMARY KEY,
    name         TEXT,
    tg_username  TEXT,
    ig           TEXT,
    status       TEXT NOT NULL,
    analysis     TEXT,
    messages     TEXT,      -- JSON-масив повідомлень аудиту
    screenshots  TEXT,      -- JSON-масив file_id скріншотів
    attempts     INTEGER NOT NULL DEFAULT 0,
    next_try_at  INTEGER,   -- коли робити (наступну) спробу аудиту
    send_at      INTEGER,   -- коли надіслати готовий аудит
    sent_at      INTEGER,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );

  -- Повідомлення, переслані Ользі: щоб її Reply дійшов потрібній людині
  CREATE TABLE IF NOT EXISTS owner_messages (
    owner_msg_id INTEGER PRIMARY KEY,
    tg_id        INTEGER NOT NULL,
    created_at   INTEGER NOT NULL
  );
`);

// Нові поля, яких не було в першій версії бази: додаємо, не чіпаючи наявних даних.
function ensureColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
ensureColumn('people', 'started_at', 'INTEGER');            // коли людина дала нік (від цього рахуємо 2–3 год)
ensureColumn('people', 'sent_parts', 'INTEGER NOT NULL DEFAULT 0'); // скільки повідомлень аудиту вже надіслано
ensureColumn('people', 'phone', 'TEXT');                     // номер, якщо людина ним поділилась
ensureColumn('people', 'last_error', 'TEXT');                // причина останньої помилки аудиту
ensureColumn('people', 'diag_at', 'INTEGER');                // коли натиснула «Діагностика»
ensureColumn('people', 'reminder_at', 'INTEGER');            // коли надіслано нагадування про діагностику
ensureColumn('people', 'channel_at', 'INTEGER');             // коли надіслано запрошення в канал
ensureColumn('people', 'noshow', 'INTEGER NOT NULL DEFAULT 0'); // неявка на діагностику (див. NOSHOW)
ensureColumn('people', 'followups', 'TEXT');                 // журнал дотисків
ensureColumn('people', 'asked_at', 'INTEGER');               // коли бот запитав Ольгу, чи людина прийшла
// Калькулятор «Де твій акаунт губить клієнтів» (1.12.2026)
ensureColumn('people', 'invite', 'TEXT');                    // запрошення на діагностику з аудиту (===ЗАПРОШЕННЯ===)
ensureColumn('people', 'invite_at', 'INTEGER');              // коли надіслано запрошення з кнопкою «Діагностика»
ensureColumn('people', 'bio_link', 'TEXT');                  // посилання в шапці за даними аудиту: yes / no / NULL (невідомо)
ensureColumn('people', 'calc_status', 'TEXT');               // див. CALC
ensureColumn('people', 'calc_deadline', 'INTEGER');          // коли надіслати запрошення, якщо людина мовчить
ensureColumn('people', 'calc_screens', 'TEXT');              // JSON-масив file_id скрінів статистики (ще не зчитаних)
ensureColumn('people', 'calc_process_at', 'INTEGER');        // коли зчитувати отримані скріни
ensureColumn('people', 'calc_values', 'TEXT');               // JSON {R, V, F, C}: уже відомі цифри
ensureColumn('people', 'calc_missing', 'TEXT');              // JSON-масив цифр, які бот попросив написати
ensureColumn('people', 'calc_asks', 'INTEGER NOT NULL DEFAULT 0');   // скільки разів бот перепитував
ensureColumn('people', 'calc_errors', 'INTEGER NOT NULL DEFAULT 0'); // збої зчитування підряд
ensureColumn('people', 'calc_hole', 'TEXT');                 // А / Б / В / немає
// Аналітика продажів (6.12.2026)
// Продаж «СИСТЕМИ» після аудиту (16.12.2026, src/systema.js)
ensureColumn('people', 'offer_at', 'INTEGER');               // коли надіслано пропозицію «СИСТЕМИ»
ensureColumn('people', 'want_at', 'INTEGER');                // коли натиснули «Хочу 🔥» (отримали посилання на оплату)
ensureColumn('people', 'check_at', 'INTEGER');               // коли бот спитав «Вдалося приєднатися?»
ensureColumn('people', 'in_system', 'INTEGER');              // 1 — людина відповіла «Так, я вже там»
// «СИСТЕМА» у подарунок (23.12.2026): offer_at — коли надіслано подарунок
ensureColumn('people', 'nudge_at', 'INTEGER');               // коли надіслано нагадування про подарунок
ensureColumn('people', 'met', 'INTEGER');                    // 1 — Ольга відмітила «Була» на діагностиці
ensureColumn('people', 'source', 'TEXT');                    // звідки прийшла: реклама / органіка (відмічає Ольга)
ensureColumn('people', 'src_msg', 'INTEGER');                // повідомлення Ользі з питанням про джерело (щоб не питати двічі)
ensureColumn('people', 'outcome', 'TEXT');                   // після діагностики: назва пакета або «відмовилась»
ensureColumn('people', 'amount', 'INTEGER');                 // сума покупки, €
ensureColumn('people', 'objection', 'TEXT');                 // що відповіла людина, якщо не купила
ensureColumn('people', 'objection_msg', 'INTEGER');          // повідомлення Ользі «Що відповіла?» (на нього вона робить Reply)

// Ті, хто натиснув «Діагностика» до появи дотисків: беремо час останнього оновлення.
db.exec("UPDATE people SET diag_at = updated_at WHERE status = 'diagnostics' AND diag_at IS NULL");

// Неявка на діагностику: через тиждень бот питає Ольгу; «Не прийшла» → бот нагадує людині.
export const NOSHOW = { NONE: 0, FLAGGED: 1, REMINDED: 2, REBOOKED: 3 };

// Внутрішні статуси і як вони пишуться в Google-таблиці
export const STATUS = {
  AWAITING_NICK: 'awaiting_nick',
  IN_WORK: 'in_work',
  AWAITING_SCREENS: 'awaiting_screens',
  READY: 'ready',
  SENT: 'sent',
  DIAGNOSTICS: 'diagnostics',
  ERROR: 'error',
};

// Стан калькулятора і як він пишеться в таблиці (колонка «Калькулятор»)
export const CALC = {
  OFFERED: 'offered',
  AWAITING: 'awaiting',
  DONE: 'done',
  FAILED: 'failed',
  DECLINED: 'declined',
  NO_ANSWER: 'no_answer',
};

export const CALC_LABEL = {
  [CALC.OFFERED]: 'запропоновано',
  [CALC.AWAITING]: 'чекаю скрін',
  [CALC.DONE]: 'пораховано',
  [CALC.FAILED]: 'не пораховано',
  [CALC.DECLINED]: 'не зараз',
  [CALC.NO_ANSWER]: 'без відповіді',
};

export const STATUS_LABEL = {
  [STATUS.IN_WORK]: 'аудит у роботі',
  [STATUS.AWAITING_SCREENS]: 'чекаю скріншоти',
  [STATUS.READY]: 'аудит готовий',
  [STATUS.SENT]: 'аудит надіслано',
  [STATUS.DIAGNOSTICS]: 'хоче на діагностику',
  [STATUS.ERROR]: 'помилка',
};

const now = () => Date.now();
const CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ---------- Коди старту ----------

export function createStartCode(ig) {
  // Telegram дозволяє в параметрі старту лише A–Z, a–z, 0–9, _ і -
  const code = randomBytes(8).toString('base64url');
  db.prepare('INSERT INTO start_codes (code, ig, created_at) VALUES (?, ?, ?)').run(code, ig, now());
  db.prepare('DELETE FROM start_codes WHERE created_at < ?').run(now() - CODE_TTL_MS);
  return code;
}

export function resolveStartCode(code) {
  if (!code) return null;
  const row = db.prepare('SELECT ig, created_at FROM start_codes WHERE code = ?').get(code);
  if (!row || row.created_at < now() - CODE_TTL_MS) return null;
  return row.ig;
}

// ---------- Люди ----------

export function getPerson(tgId) {
  return db.prepare('SELECT * FROM people WHERE tg_id = ?').get(tgId) ?? null;
}

// Створює людину або оновлює її ім'я й нік Telegram (вони можуть змінитися).
export function upsertPerson(from) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || null;
  const tgUsername = from.username || null;
  const existing = getPerson(from.id);
  if (existing) {
    db.prepare('UPDATE people SET name = ?, tg_username = ?, updated_at = ? WHERE tg_id = ?').run(
      name,
      tgUsername,
      now(),
      from.id,
    );
  } else {
    db.prepare(
      'INSERT INTO people (tg_id, name, tg_username, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(from.id, name, tgUsername, STATUS.AWAITING_NICK, now(), now());
  }
  return getPerson(from.id);
}

const UPDATABLE = new Set([
  'ig', 'status', 'analysis', 'messages', 'screenshots', 'attempts',
  'next_try_at', 'send_at', 'sent_at', 'started_at', 'sent_parts', 'phone', 'last_error',
  'diag_at', 'reminder_at', 'channel_at', 'noshow', 'followups', 'asked_at',
  'invite', 'invite_at', 'bio_link', 'calc_status', 'calc_deadline', 'calc_screens', 'calc_process_at',
  'calc_values', 'calc_missing', 'calc_asks', 'calc_errors', 'calc_hole',
  'offer_at', 'want_at', 'check_at', 'in_system', 'nudge_at', 'met', 'source', 'src_msg', 'outcome', 'amount', 'objection', 'objection_msg',
]);

// ---------- Дотиски ----------

// Не натиснули «Діагностика»: нагадування через remindMs після запрошення на діагностику.
// Поки людина в калькуляторі і запрошення ще не отримала, нагадування не надсилається.
// Аудити, надіслані до появи калькулятора (calc_status порожній), рахуються від надсилання аудиту.
export function dueReminders(remindMs) {
  return db
    .prepare(
      `SELECT * FROM people WHERE status = ? AND reminder_at IS NULL AND offer_at IS NULL
         AND (calc_status IS NULL OR invite_at IS NOT NULL)
         AND COALESCE(invite_at, sent_at) <= ?`,
    )
    .all(STATUS.SENT, Date.now() - remindMs);
}

// «СИСТЕМА» у подарунок: нагадування через nudgeMs після подарунка.
// Хто відповів на старе питання «Так, я вже там» (in_system), нагадування не отримує.
export function dueSystemaNudges(nudgeMs) {
  return db
    .prepare(
      `SELECT * FROM people WHERE status = ? AND offer_at IS NOT NULL AND offer_at <= ?
         AND nudge_at IS NULL AND invite_at IS NULL AND in_system IS NULL`,
    )
    .all(STATUS.SENT, Date.now() - nudgeMs);
}

// «СИСТЕМА» у подарунок: запрошення на діагностику через inviteMs після подарунка.
export function dueSystemaDiagInvites(inviteMs) {
  return db
    .prepare('SELECT * FROM people WHERE status = ? AND offer_at IS NOT NULL AND offer_at <= ? AND invite_at IS NULL')
    .all(STATUS.SENT, Date.now() - inviteMs);
}

// Калькулятор: час зчитати отримані скріни
export function nextCalcProcessDue() {
  return (
    db
      .prepare('SELECT * FROM people WHERE calc_status = ? AND calc_process_at <= ? ORDER BY calc_process_at LIMIT 1')
      .get(CALC.AWAITING, now()) ?? null
  );
}

// Калькулятор: людина мовчить, а запрошення ще не надіслано
export function nextCalcDeadlineDue() {
  return (
    db
      .prepare(
        `SELECT * FROM people WHERE calc_status IN (?, ?) AND offer_at IS NULL AND invite_at IS NULL
           AND calc_process_at IS NULL AND calc_deadline <= ? ORDER BY calc_deadline LIMIT 1`,
      )
      .get(CALC.OFFERED, CALC.AWAITING, now()) ?? null
  );
}

// Позначені як «не прийшла», ще без пропозиції іншого часу
export function dueNoshowReminders() {
  return db.prepare('SELECT * FROM people WHERE status = ? AND noshow = ?').all(STATUS.DIAGNOSTICS, NOSHOW.FLAGGED);
}

// Запрошення в канал: без заявки — через afterReminderMs після нагадування (стара схема)
// або через afterOfferMs після подарунка «СИСТЕМИ»; із заявкою — через afterDiagMs
export function dueChannelInvites(afterReminderMs, afterDiagMs, afterOfferMs) {
  const nowMs = Date.now();
  return db
    .prepare(
      `SELECT * FROM people WHERE channel_at IS NULL AND (
         (status = ? AND reminder_at IS NOT NULL AND reminder_at <= ?) OR
         (status = ? AND offer_at IS NOT NULL AND offer_at <= ?) OR
         (status = ? AND diag_at IS NOT NULL AND diag_at <= ?)
       )`,
    )
    .all(
      STATUS.SENT, nowMs - afterReminderMs,   // стара схема: після нагадування про діагностику
      STATUS.SENT, nowMs - afterOfferMs,      // «СИСТЕМА»: через 3 дні після подарунка
      STATUS.DIAGNOSTICS, nowMs - afterDiagMs,
    );
}

// Натиснули «Діагностика» askMs тому, а Ольгу ще не питали, чи людина прийшла
export function dueOwnerQuestions(askMs) {
  return db
    .prepare('SELECT * FROM people WHERE status = ? AND asked_at IS NULL AND diag_at IS NOT NULL AND diag_at <= ?')
    .all(STATUS.DIAGNOSTICS, Date.now() - askMs);
}

// Остання людина з цим ніком Instagram (для команди /retry)
export function getPersonByIg(ig) {
  return db.prepare('SELECT * FROM people WHERE ig = ? ORDER BY updated_at DESC LIMIT 1').get(ig) ?? null;
}

// Наступна людина, для якої настав час робити аудит
export function nextAuditDue() {
  return (
    db
      .prepare('SELECT * FROM people WHERE status = ? AND next_try_at <= ? ORDER BY next_try_at LIMIT 1')
      .get(STATUS.IN_WORK, now()) ?? null
  );
}

// Наступний готовий аудит, який пора надсилати
export function nextSendDue() {
  return (
    db
      .prepare('SELECT * FROM people WHERE status = ? AND send_at <= ? ORDER BY send_at LIMIT 1')
      .get(STATUS.READY, now()) ?? null
  );
}

export function updatePerson(tgId, fields) {
  const keys = Object.keys(fields).filter((k) => UPDATABLE.has(k));
  if (!keys.length) return getPerson(tgId);
  const sql = `UPDATE people SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE tg_id = ?`;
  db.prepare(sql).run(...keys.map((k) => fields[k] ?? null), now(), tgId);
  return getPerson(tgId);
}

export function deletePerson(tgId) {
  db.prepare('DELETE FROM owner_messages WHERE tg_id = ?').run(tgId);
  db.prepare('DELETE FROM people WHERE tg_id = ?').run(tgId);
}

// ---------- Повідомлення Ользі ----------

export function rememberOwnerMessage(ownerMsgId, tgId) {
  db.prepare('INSERT OR REPLACE INTO owner_messages (owner_msg_id, tg_id, created_at) VALUES (?, ?, ?)').run(
    ownerMsgId,
    tgId,
    now(),
  );
}

// Ольга відповіла (Reply) на питання «Що відповіла людина?» — це заперечення, а не відповідь людині.
export function personByObjectionMessage(ownerMsgId) {
  return db.prepare('SELECT * FROM people WHERE objection_msg = ?').get(ownerMsgId) ?? null;
}

export function personByOwnerMessage(ownerMsgId) {
  const row = db.prepare('SELECT tg_id FROM owner_messages WHERE owner_msg_id = ?').get(ownerMsgId);
  return row ? getPerson(row.tg_id) : null;
}

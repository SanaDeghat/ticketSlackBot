/**
 * Past answers: a searchable memory of help-channel threads that staff
 * already answered. When a new question comes in, the most similar past
 * threads are handed to the AI alongside the FAQ (see hcai.ts), so repeat
 * questions get pointed at the earlier answer instead of waiting for staff.
 *
 * Sources:
 *  - Every resolved ticket with at least one staff reply is captured
 *    (recordPastAnswer, called from resolveTicket).
 *  - On startup, older help-channel threads are backfilled from Slack
 *    history (backfillPastAnswers), so the bot is useful from day one.
 */

import { dbQuery, isTicketChannelMember } from './data';
import { rateLimitedCall, CallPriority } from './rateLimiter';
import {
  PAST_ANSWER_BACKFILL_DAYS,
  PAST_ANSWER_BACKFILL_MAX_THREADS,
  PAST_ANSWER_CANDIDATES,
} from './constants';

export interface PastAnswer {
  channel: string;
  originalTs: string;
  question: string;
  answer: string;
}

// In-memory copy of the past_answers table (small enough to search directly)
const pastAnswers = new Map<string, PastAnswer>();

const MAX_QUESTION_CHARS = 1000;
const MAX_ANSWER_CHARS = 1500;
const BACKFILL_META_KEY = 'pastAnswersBackfilledTs';

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export async function initPastAnswersTable(): Promise<void> {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS past_answers (
      original_ts TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      saved_at BIGINT NOT NULL
    );
  `);
}

export async function loadPastAnswers(): Promise<void> {
  await initPastAnswersTable();
  const res = await dbQuery('SELECT * FROM past_answers');
  pastAnswers.clear();
  for (const row of res.rows) {
    pastAnswers.set(row.original_ts, {
      channel: row.channel,
      originalTs: row.original_ts,
      question: row.question,
      answer: row.answer,
    });
  }
  console.log(`✅ Loaded ${pastAnswers.size} past answers`);
}

async function savePastAnswer(pa: PastAnswer): Promise<void> {
  pastAnswers.set(pa.originalTs, pa);
  await dbQuery(
    `INSERT INTO past_answers (original_ts, channel, question, answer, saved_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (original_ts) DO UPDATE SET
       question = EXCLUDED.question, answer = EXCLUDED.answer, saved_at = EXCLUDED.saved_at`,
    [pa.originalTs, pa.channel, pa.question, pa.answer, Date.now()]
  );
}

// ---------------------------------------------------------------------------
// Capturing threads
// ---------------------------------------------------------------------------

/**
 * Reads a help-channel thread and, if staff replied in it, stores the
 * question + staff replies. Returns true if something was stored.
 */
export async function recordPastAnswer(client: any, channel: string, threadTs: string): Promise<boolean> {
  try {
    const result: any = await rateLimitedCall('conversations.replies', () =>
      client.conversations.replies({ channel, ts: threadTs, limit: 100 }),
      CallPriority.Low
    );
    const messages: any[] = result?.messages ?? [];
    if (messages.length < 2) return false;

    const root = messages[0];
    const question = (root.text || '').trim();
    if (!question) return false;

    // Only human staff replies count as an answer (bot messages have bot_id)
    const staffReplies = messages
      .slice(1)
      .filter((m) => !m.bot_id && m.user && m.user !== root.user && isTicketChannelMember(m.user))
      .map((m) => (m.text || '').replace(/!open/gi, '').trim())
      .filter((t) => t.length > 0);

    if (staffReplies.length === 0) return false;

    await savePastAnswer({
      channel,
      originalTs: threadTs,
      question: question.slice(0, MAX_QUESTION_CHARS),
      answer: staffReplies.join('\n').slice(0, MAX_ANSWER_CHARS),
    });
    return true;
  } catch (error: any) {
    console.warn(`⚠️  Could not record past answer for ${threadTs}:`, error?.message ?? error);
    return false;
  }
}

/**
 * Scans help-channel history for answered threads and stores them.
 * Only scans messages newer than the last backfill, so restarts are cheap.
 * Must run after the staff list has been loaded.
 */
export async function backfillPastAnswers(client: any): Promise<void> {
  const helpChannel = process.env.HELP_CHANNEL;
  if (!helpChannel || PAST_ANSWER_BACKFILL_DAYS <= 0) return;

  const metaRes = await dbQuery('SELECT value FROM metadata WHERE key = $1', [BACKFILL_META_KEY]);
  const windowStart = (Date.now() / 1000 - PAST_ANSWER_BACKFILL_DAYS * 86400).toFixed(6);
  const lastDone: string | undefined = metaRes.rows[0]?.value;
  const oldest = lastDone && lastDone > windowStart ? lastDone : windowStart;

  console.log(`📚 Backfilling past answers from help channel history...`);
  const startedAt = (Date.now() / 1000).toFixed(6);
  let cursor: string | undefined;
  let scanned = 0;
  let stored = 0;

  do {
    const page: any = await rateLimitedCall('conversations.history', () =>
      client.conversations.history({ channel: helpChannel, oldest, limit: 200, cursor }),
      CallPriority.Low
    );
    if (!page?.ok) break;

    for (const msg of page.messages ?? []) {
      if (scanned >= PAST_ANSWER_BACKFILL_MAX_THREADS) break;
      if (!msg.reply_count || msg.subtype || pastAnswers.has(msg.ts)) continue;
      scanned++;
      if (await recordPastAnswer(client, helpChannel, msg.ts)) stored++;
    }

    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor && scanned < PAST_ANSWER_BACKFILL_MAX_THREADS);

  await dbQuery(
    `INSERT INTO metadata (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [BACKFILL_META_KEY, startedAt]
  );
  console.log(`✅ Past-answer backfill done: checked ${scanned} threads, stored ${stored}`);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  ('the and for are but not you your with this that have has had was were will would can could ' +
    'how what when where who why which does did doing done its it\'s from into about there their ' +
    'they them then than just like get got any all some been being also our out use using need ' +
    'help please thanks thank anyone know hey hello should my me i im i\'m is to of in on a an ' +
    'or if do be so at as by up no yes')
    .split(/\s+/)
);

function tokenize(text: string): string[] {
  return (text.toLowerCase().replace(/<[^>]*>/g, ' ').match(/[a-z0-9]+/g) ?? [])
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
    .map((w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w));
}

/**
 * Returns the past answers most similar to the question (keyword overlap
 * weighted by rarity). The AI makes the final call on actual relevance.
 */
export function findSimilarPastAnswers(question: string, limit = PAST_ANSWER_CANDIDATES): PastAnswer[] {
  const qTerms = new Set(tokenize(question));
  if (qTerms.size === 0 || pastAnswers.size === 0) return [];

  const docs = [...pastAnswers.values()].map((pa) => ({ pa, terms: new Set(tokenize(pa.question)) }));
  const N = docs.length;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.terms) if (qTerms.has(t)) df.set(t, (df.get(t) ?? 0) + 1);

  return docs
    .map(({ pa, terms }) => {
      let score = 0;
      for (const t of qTerms) if (terms.has(t)) score += Math.log(1 + N / (df.get(t) ?? 1));
      return { pa, score: score / Math.sqrt(terms.size || 1) };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.pa);
}

export function pastAnswerCount(): number {
  return pastAnswers.size;
}

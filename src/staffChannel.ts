/**
 * Staff channel posts: every ticket gets one message in TICKETS_CHANNEL
 * that is edited in place as the ticket moves through its lifecycle
 * (open → claimed → resolved / re-opened).
 */

import { TicketInfo } from './data';
import { rateLimitedCall, CallPriority } from './rateLimiter';
import { getThreadUrl } from './utils';

const MAX_QUESTION_CHARS = 400;

function statusLine(ticket: TicketInfo, resolverId?: string): string {
  if (ticket.resolved) {
    if (ticket.autoAnswered) return '✅ *Answered by the bot* (from the FAQ / an older thread)';
    const by = resolverId && resolverId !== 'system' ? ` by <@${resolverId}>` : '';
    return `✅ *Resolved*${by}`;
  }
  if (ticket.inQueue && ticket.responders.length > 0) {
    return `🔁 *Needs help again* (was: ${ticket.responders.map((id) => `<@${id}>`).join(', ')})`;
  }
  if (ticket.responders.length > 0) {
    return `👀 *Claimed* by ${ticket.responders.map((id) => `<@${id}>`).join(', ')}`;
  }
  return '🆕 *Open*: nobody has replied yet';
}

function render(ticket: TicketInfo, resolverId?: string): string {
  const q = (ticket.questionText || '(no text)').trim();
  const question = q.length > MAX_QUESTION_CHARS ? q.slice(0, MAX_QUESTION_CHARS) + '…' : q;
  const quoted = question.split('\n').map((l) => `> ${l}`).join('\n');
  const asker = ticket.askerId ? `<@${ticket.askerId}>` : 'someone';
  const link = getThreadUrl(ticket.originalChannel, ticket.originalTs);
  return `🎫 Ticket from ${asker}\n${quoted}\n${statusLine(ticket, resolverId)} · <${link}|open thread>`;
}

/**
 * Posts the ticket in the staff channel the first time, then edits that
 * same message on later calls. Never throws (staff-channel problems must
 * not break the ticket flow).
 */
export async function syncStaffMessage(
  ticket: TicketInfo,
  client: any,
  logger: any,
  resolverId?: string
): Promise<void> {
  const channel = process.env.TICKETS_CHANNEL;
  if (!channel) return;
  const text = render(ticket, resolverId);

  try {
    if (ticket.staffMessageTs) {
      await rateLimitedCall('chat.update', () =>
        client.chat.update({ channel, ts: ticket.staffMessageTs, text }),
        CallPriority.Normal
      );
    } else {
      const res: any = await rateLimitedCall('chat.postMessage', () =>
        client.chat.postMessage({ channel, text, unfurl_links: false, unfurl_media: false }),
        CallPriority.Normal
      );
      if (res?.ts) ticket.staffMessageTs = res.ts;
    }
  } catch (error: any) {
    const code = error?.data?.error;
    if (code === 'not_in_channel' || code === 'channel_not_found') {
      logger.warn(`⚠️  Can't post in the tickets channel (${code}). Invite the bot there with /invite.`);
    } else {
      logger.warn('⚠️  Failed to update staff channel post:', code ?? error);
    }
  }
}

// ---------------------------------------------------------------------------
// "Oldest open tickets" summary
// ---------------------------------------------------------------------------
// One summary message lives at the bottom of the staff channel. Whenever the
// open-ticket list changes, the old summary is deleted and a fresh one posted.
// Changes are batched (SUMMARY_DEBOUNCE_MS) so a burst of activity = one repost.

import { tickets, dbQuery } from './data';

const SUMMARY_META_KEY = 'openSummaryTs';
const SUMMARY_DEBOUNCE_MS = 5000;
const SUMMARY_MAX_TICKETS = 15;
const SUMMARY_SNIPPET_CHARS = 50;

let summaryTs: string | null | undefined; // undefined = not loaded from DB yet
let lastSummaryText = '';
let summaryTimer: NodeJS.Timeout | null = null;

function snippet(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').replace(/[<>|*_~`]/g, '').trim();
  return oneLine.length > SUMMARY_SNIPPET_CHARS ? oneLine.slice(0, SUMMARY_SNIPPET_CHARS) : oneLine;
}

export function renderOpenSummary(): string {
  const open = Object.values(tickets)
    .filter((t) => !t.resolved)
    .sort((a, b) => parseFloat(a.originalTs) - parseFloat(b.originalTs));

  if (open.length === 0) return '*Oldest open tickets*\n🎉 no open tickets right now!';

  const lines = open.slice(0, SUMMARY_MAX_TICKETS).map((t) => {
    const unix = Math.floor(parseFloat(t.originalTs));
    const when = `<!date^${unix}^{date_short_pretty} at {time}|${new Date(unix * 1000).toUTCString()}>`;
    const who = t.askerId ? `<@${t.askerId}>` : 'someone';
    const link = getThreadUrl(t.originalChannel, t.originalTs);
    const tag = t.responders.length > 0 && !t.inQueue ? ' 👀' : '';
    return `• ${when} - ${who} - <${link}|"${snippet(t.questionText || 'open thread')}">${tag}`;
  });
  const more = open.length > SUMMARY_MAX_TICKETS ? `\n_…and ${open.length - SUMMARY_MAX_TICKETS} more_` : '';
  const header = `*Oldest open tickets* (${open.length})\n<#${process.env.HELP_CHANNEL}>`;
  return `${header}\n${lines.join('\n')}${more}\n_👀 = someone's on it_`;
}

async function refreshOpenSummary(client: any, logger: any): Promise<void> {
  const channel = process.env.TICKETS_CHANNEL;
  if (!channel) return;

  if (summaryTs === undefined) {
    const res = await dbQuery('SELECT value FROM metadata WHERE key = $1', [SUMMARY_META_KEY]).catch(() => null);
    summaryTs = res?.rows[0]?.value ?? null;
  }

  const text = renderOpenSummary();
  if (text === lastSummaryText && summaryTs) return; // nothing changed

  try {
    if (summaryTs) {
      const oldTs = summaryTs;
      await rateLimitedCall('chat.delete', () => client.chat.delete({ channel, ts: oldTs }), CallPriority.Low)
        .catch(() => {}); // already gone is fine
    }
    const res: any = await rateLimitedCall('chat.postMessage', () =>
      client.chat.postMessage({ channel, text, unfurl_links: false, unfurl_media: false }),
      CallPriority.Low
    );
    summaryTs = res?.ts ?? null;
    lastSummaryText = text;
    await dbQuery(
      `INSERT INTO metadata (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [SUMMARY_META_KEY, summaryTs]
    );
  } catch (error: any) {
    logger.warn('⚠️  Failed to refresh open-tickets summary:', error?.data?.error ?? error);
  }
}

/** Schedules a summary refresh; many calls within a few seconds collapse into one. */
export function scheduleSummaryRefresh(client: any, logger: any, delayMs = SUMMARY_DEBOUNCE_MS): void {
  if (summaryTimer) clearTimeout(summaryTimer);
  summaryTimer = setTimeout(() => {
    summaryTimer = null;
    refreshOpenSummary(client, logger).catch(() => {});
  }, delayMs);
}

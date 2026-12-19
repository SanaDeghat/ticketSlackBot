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

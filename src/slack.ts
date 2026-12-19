import { App } from '@slack/bolt';
import {
  getTicketByOriginalTs,
  saveTicketData,
  setLastProcessedMessageTs,
  setTicketChannelMembers,
  isTicketChannelMember,
} from './data';
import { STARTUP_MESSAGE } from './constants';
import { rateLimitedCall, CallPriority } from './rateLimiter';
import {
  createTicket,
  handleStaffResponse,
  handleUserResponse,
  resolveTicket,
} from './tickets';
import { findAnswer } from './hcai';
import { findSimilarPastAnswers } from './pastAnswers';

// Bot's own user ID to filter out bot messages
let botUserId: string | null = null;

/**
 * Gets and stores the bot's user ID.
 */
export async function getBotUserId(client: any): Promise<void> {
  try {
    const result = await client.auth.test();
    if (result.ok && result.user_id) {
      botUserId = result.user_id;
      console.log(`🤖 Bot user ID: ${botUserId}`);
    }
  } catch (error: any) {
    console.error('❌ Failed to get bot user ID:', error.message);
  }
}

/**
 * Refreshes the cache of ticket channel members by fetching from Slack.
 */
export async function refreshTicketChannelMembers(client: any): Promise<boolean> {
  try {
    const ticketsChannel = process.env.TICKETS_CHANNEL;
    if (!ticketsChannel) {
      console.error('❌ TICKETS_CHANNEL environment variable is not set');
      return false;
    }

    console.log(`📋 Fetching members for channel: ${ticketsChannel}`);
    const result: any = await rateLimitedCall('conversations.members', () =>
      client.conversations.members({
        channel: ticketsChannel,
      }),
      CallPriority.Low
    );

    if (result.ok && result.members) {
      setTicketChannelMembers(result.members);
      console.log(`✅ Found ${result.members.length} members in tickets channel`);
      return true;
    }
    
    console.warn(`⚠️  Failed to fetch members. Response: ${JSON.stringify(result)}`);
    return false;
  } catch (error: any) {
    console.error('❌ Failed to fetch ticket channel members:', error.message);
    console.error('   Make sure the bot has access to the channel and the TICKETS_CHANNEL ID is correct');
    return false;
  }
}

/**
 * Sends a startup notification DM to a specified user.
 */
export async function notifyStartup(client: any, userId: string): Promise<boolean> {
  try {
    await rateLimitedCall('chat.postMessage', () =>
      client.chat.postMessage({
        channel: userId,
        text: STARTUP_MESSAGE,
      }),
      CallPriority.Low
    );
    console.log(`✅ Sent startup notification to <@${userId}>`);
    return true;
  } catch (error: any) {
    console.error(`❌ Failed to send startup notification to ${userId}:`, error.message);
    return false;
  }
}

/**
 * Registers all Slack event handlers with the app.
 */
export function registerSlackHandlers(app: App) {
  const helpChannel = process.env.HELP_CHANNEL;
  const ticketsChannel = process.env.TICKETS_CHANNEL;

  if (!helpChannel || !ticketsChannel) {
    throw new Error('Missing required environment variables: HELP_CHANNEL and TICKETS_CHANNEL');
  }

  // Listen for new messages in the help channel to create tickets
  app.event('message', async ({ event, client, logger }) => {
    // Only process new messages in the help channel (not thread replies)
    if (event.channel !== helpChannel || (event as any).thread_ts) return;
    const subtype = (event as any).subtype;
    if (subtype && subtype !== 'file_share') return;// Skip edited messages, etc.

    const message = event as { text: string; ts: string; channel: string; user: string };
    const ticket = await createTicket(message, client, logger);
    
    // Update last processed message timestamp
    setLastProcessedMessageTs(message.ts);

    // Check FAQ + past answers in background (fire and forget)
    if (ticket && message.text) {
      (async () => {
        try {
          // Look for an answer in the FAQ and in previously answered threads
          const pastCandidates = findSimilarPastAnswers(message.text);
          const faqResult = await findAnswer(message.text, pastCandidates);
          console.log("AI ANSWER RESULT:", faqResult);
          if (faqResult) {
            // Post FAQ as reply in the same thread
            await rateLimitedCall('chat.postMessage', () =>
              client.chat.postMessage({
                channel: message.channel,
                thread_ts: message.ts,
                text: faqResult + '\n\n_still stuck? reply in this thread and a human will help!_',
                unfurl_links: false,
                unfurl_media: false,
              }),
              CallPriority.Normal
            );

            ticket.autoAnswered = true;
            await resolveTicket(ticket, 'system', client, logger); // Auto-resolve (user can reply to reopen)
          }
        } catch (error) {
          logger.warn('Failed to check FAQ:', error);
        }
      })();
    }
  });

  // Listen for thread replies to handle staff responses and user responses
  app.event('message', async ({ event, client, logger }) => {
    // Only process thread replies in the help channel
    if (
      !((event as any).thread_ts) ||
      event.channel !== helpChannel ||
      (event as any).thread_ts === event.ts
    )
      return;
    const subtype = (event as any).subtype;
    if (subtype && subtype !== 'file_share') return; // Skip edited messages, etc.

    const threadReply = event as { thread_ts: string; user: string; text?: string };

    // Check if user is help staff
    if (isTicketChannelMember(threadReply.user)) {
      // Help staff response
      await handleStaffResponse(
        threadReply.user,
        threadReply.thread_ts,
        threadReply.text || '',
        client,
        logger
      );
    } else {
      // Regular user response
      await handleUserResponse(threadReply.thread_ts, client, logger);
    }
  });

  // Handle "Resolve" button from welcome message
  app.action('resolve_ticket_button', async ({ body, ack, client, logger }) => {
    await ack();

    const userId = (body.user || {}).id;
    const messageTs = (body as any).message?.thread_ts || (body as any).message?.ts;

    if (!messageTs) return;

    // Find the ticket by original thread timestamp
    const ticket = getTicketByOriginalTs(messageTs);
    if (!ticket) {
      logger.warn(`No ticket found for thread ${messageTs}`);
      return;
    }

    // Verify user is either thread OP or help staff
    try {
      const messageInfo = await rateLimitedCall('conversations.history', () =>
        client.conversations.history({
          channel: ticket.originalChannel,
          latest: ticket.originalTs,
          limit: 1,
          inclusive: true,
        }),
        CallPriority.High
      );

      const isOriginalAuthor =
        messageInfo.messages &&
        messageInfo.messages[0] &&
        messageInfo.messages[0].user === userId;

      if (isOriginalAuthor || isTicketChannelMember(userId)) {
        const success = await resolveTicket(ticket, userId, client, logger);
        if (success) {
          logger.info(
            `Ticket ${ticket.originalTs} resolved via button by ${userId} (${
              isOriginalAuthor ? 'original author' : 'help staff'
            })`
          );
        }
      } else {
        logger.info(
          `User ${userId} tried to resolve ticket but is neither OP nor help staff`
        );
      }
    } catch (error) {
      logger.error('❌ Error handling resolve button:', error);
    }
  });
}

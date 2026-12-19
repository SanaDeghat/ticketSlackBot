import 'dotenv/config';
import type { PastAnswer } from './pastAnswers';
import { getThreadUrl } from './utils';

const AI_ENDPOINT = 'https://api.groq.com/openai/v1';
const AI_API_KEY = process.env.AI_API_KEY || '';
const FAQ_BASE_URL = process.env.FAQ_BASE_URL || 'https://horizons.hackclub.com/faq';
const FAQ_MARKDOWN_URL = process.env.FAQ_MARKDOWN_URL || 'https://horizons.hackclub.com/content/faq.md';

interface FAQEntry {
  header: string;
  slug: string;
  content: string;
}

let cachedFAQEntries: FAQEntry[] | null = null;

/**
 * Converts a markdown header into a URL-friendly slug.
 */
function slugify(header: string): string {
  return header
    .toLowerCase()
    .replace(/'/g, '-')
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .trim();
}

/**
 * Fetches and parses the FAQ markdown into structured entries.
 * Caches the result to avoid repeated fetches.
 */
async function getFAQEntries(): Promise<FAQEntry[]> {
   if (cachedFAQEntries) return cachedFAQEntries;

   const res = await fetch(FAQ_MARKDOWN_URL);
  if (!res.ok) {
    console.error(`Failed to fetch FAQ: ${res.status}`);
    return [];
  }

  const markdown = await res.text();
  const entries: FAQEntry[] = [];
  const sections = markdown.split(/^## /m).slice(1);

  for (const section of sections) {
    const newlineIndex = section.indexOf('\n');
    const header = section.substring(0, newlineIndex).trim();
    const content = section.substring(newlineIndex + 1).trim();
    entries.push({ header, slug: slugify(header), content });
  }

  cachedFAQEntries = entries;
  return entries;
}

/**
 * Invalidates the cached FAQ entries so they are re-fetched on next call.
 */
export function clearFAQCache(): void {
  cachedFAQEntries = null;
}

/**
 * Uses AI to check whether the FAQ or a previously answered thread answers
 * the user's question. Returns a reply message with links, or null if
 * nothing matches (the ticket then stays open for staff).
 */
export async function findAnswer(userQuestion: string, pastCandidates: PastAnswer[] = []): Promise<string | null> {
  const entries = await getFAQEntries();
  if (entries.length === 0 && pastCandidates.length === 0) return null;

  const faqList = entries
    .map((e) => `[${e.slug}] ${e.header}\n${e.content}`)
    .join('\n\n');

  const pastList = pastCandidates
    .map((p, i) => `[past-${i + 1}] Question: ${p.question.slice(0, 300)}\nStaff answer: ${p.answer.slice(0, 500)}`)
    .join('\n\n');

  const systemPrompt = `You match a user's help question to existing answers. You get FAQ entries (ids like [some-slug]) and previously answered help threads (ids like [past-1]). Return ONLY the ids, without brackets, of entries that directly answer the user's question, separated by commas. Only pick a past thread if it is clearly the same question and its staff answer actually resolves it. If nothing answers it, return "NONE". No explanation.`;

  const userContent =
    (faqList ? `FAQ entries:\n${faqList}\n\n` : '') +
    (pastList ? `Previously answered threads:\n${pastList}\n\n` : '') +
    `User question: ${userQuestion}`;

  console.log('Sending API request');
  const res = await fetch(`${AI_ENDPOINT}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(AI_API_KEY && { 'Authorization': `Bearer ${AI_API_KEY}` }),
    },
    body: JSON.stringify({
      model: 'openai/gpt-oss-20b',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      // Response is only comma-separated ids, so this is generous. Kept well
      // under the Groq on-demand TPM limit (8000) — a larger value gets the
      // whole request rejected with HTTP 413 before the model ever runs.
      max_tokens: 512,
    }),
  });
  if (!res.ok) {
    console.error(`AI request failed: ${res.status}`);
    return null;
  }

  const data: any = await res.json();
  const answer: string = data.choices?.[0]?.message?.content?.trim() ?? '';
  if (!answer || answer.toUpperCase().includes('NONE')) return null;

  const ids = answer.split(',').map((s: string) => s.trim().replace(/^\[|\]$/g, ''));
  const matchedFAQ = entries.filter((e) => ids.includes(e.slug));
  const matchedPast = pastCandidates.filter((_, i) => ids.includes(`past-${i + 1}`));

  if (matchedFAQ.length === 0 && matchedPast.length === 0) return null;

  const parts: string[] = [];
  if (matchedFAQ.length > 0) {
    parts.push(`The following FAQ's should answer your question:\n${matchedFAQ.map((e) => `${FAQ_BASE_URL}#${e.slug}`).join('\n')}`);
  }
  if (matchedPast.length > 0) {
    const lines = matchedPast.map((p) => {
      const snippet = p.answer.split('\n')[0].slice(0, 200);
      return `• <${getThreadUrl(p.channel, p.originalTs)}|This was asked before> — staff said: _${snippet}${p.answer.length > snippet.length ? '…' : ''}_`;
    });
    parts.push(`Looks like this has been answered before:\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

/**
 * FAQ-only check (no past threads). Kept for the tests and the CLI demo.
 */
export async function checkFAQ(userQuestion: string): Promise<string | null> {
  return findAnswer(userQuestion, []);
}

// Run directly with: pnpm tsx src/hcai.ts
if (require.main === module) {
  (async () => {
    const testQuestions = [
      'Can I use ChatGPT to help me code?',
      'How old do I have to be?',
      'What is the airspeed velocity of an unladen swallow?',
    ];

    for (const q of testQuestions) {
      console.log(`\n--- Question: "${q}" ---`);
      const result = await checkFAQ(q);
      console.log(result ?? 'No matching FAQ found.');
    }
  })();
}

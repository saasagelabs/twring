import type { ThreadMessage } from '@twring/contracts';

/**
 * Twring's own message after a call (ADR-084): it asked the agent to start the jobs the call left
 * open. It sits among the person's messages because it runs as a typed turn, but they never wrote it.
 */
export function isFromTwring(
  message: ThreadMessage,
): message is Extract<ThreadMessage, { kind: 'user_text' }> & { auto: 'after_call' } {
  return message.kind === 'user_text' && message.auto === 'after_call';
}

/** "your job" or "your 3 jobs", counted from the message's own list. */
export function afterCallJobs(text: string): string {
  const lines = text.split('\n');
  const more = lines.map((line) => /^And (\d+) more\b/.exec(line)?.[1]).find(Boolean);
  const count = lines.filter((line) => line.startsWith('- ')).length + Number(more ?? 0);
  return count > 1 ? `your ${count} jobs` : 'your job';
}

/** The same jobs as the person's own request, to ask for them again. */
export function askAgainText(text: string): string {
  const jobs = text.split('\n').filter((line) => line.startsWith('- '));
  return ['Please do this now:', ...jobs].join('\n');
}

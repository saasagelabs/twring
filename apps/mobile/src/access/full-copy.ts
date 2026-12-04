/** The Full screen's words. A failed check is never called "full" (spec 5.1). */
export function fullCopy(input: { failed: boolean; opensTime: string }): {
  title: string;
  body: string;
} {
  if (input.failed) {
    return {
      title: "Can't reach Twring",
      body: "Couldn't check your access. Check your connection and try again.",
    };
  }
  return {
    title: 'Twring is full for today',
    body: `We let a set number of new people in each day so every call stays fast. New places open ${
      input.opensTime !== '' ? `at ${input.opensTime} your time` : 'tomorrow'
    }, and Twring checks for you when you come back.`,
  };
}

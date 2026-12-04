/**
 * The typed codes shown when a camera cannot scan. Each flow keeps its own length (the private chat
 * code is 16 characters, the connector and own-server code is 8); the examples, lengths and hint
 * wording live here so the three screens say the same thing the same way.
 */

export const PRIVATE_CODE_EXAMPLE = '7KQ2-M9XD-4HTP-W3RV';

/** Characters in an example, dashes included: the longest a person can type or paste. */
export const PRIVATE_CODE_MAX_LENGTH = PRIVATE_CODE_EXAMPLE.length;

/** "Type the 16 characters your computer shows under the square code." style hint. */
export function codeHint(example: string): string {
  return `For example ${example}`;
}

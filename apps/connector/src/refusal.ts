import {
  CONNECTOR_CLI_NAME,
  MAX_CONNECTOR_AGENTS,
  RELAY_REFUSAL,
  type RelayRefusal,
} from '@twring/contracts';

/**
 * What to tell the person when the server refused this computer's hello (close 4400): first what is
 * wrong, then what to do. `unknown` is an older server, which gives no reason this version knows.
 */
export function refusalLines(refused: RelayRefusal | 'unknown', server: string): [string, string] {
  const script = `${CONNECTOR_CLI_NAME}.mjs`;
  const newest = `Get the newest ${script} and start it again: ${server.replace(/\/+$/, '')}/downloads/${script}`;
  switch (refused) {
    case RELAY_REFUSAL.duplicateAgents:
      return ['Twring refused this computer: two of its agents have the same id.', newest];
    case RELAY_REFUSAL.tooManyAgents:
      return [
        `Twring refused this computer: it offers more than ${MAX_CONNECTOR_AGENTS} agents.`,
        `Get a new code in the Twring app (Add agent), then name the ones to keep: node ${script} --code XXXX-XXXX --agents <ids>`,
      ];
    case RELAY_REFUSAL.invalidAgents:
      return [
        'Twring refused this computer: the name or type of one of its agents is not accepted.',
        `If you added it with --command, run that again with a plain --command-label. If not, unlink with node ${script} --forget, then link again.`,
      ];
    case RELAY_REFUSAL.unsupportedProtocol:
      return ['Twring refused this computer: this version does not work with the server.', newest];
    case RELAY_REFUSAL.invalidHello:
    case 'unknown':
      return [
        'Twring refused this computer: the server could not accept its agents or its version.',
        `${newest} If that does not help, unlink with node ${script} --forget, then link again.`,
      ];
  }
}

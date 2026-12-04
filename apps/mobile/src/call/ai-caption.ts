/** Under the agent's name on the call screen: the person is told they talk to an AI (AI Act 50(1)). */
export function aiCaption(demo: boolean): string {
  return demo ? 'Twring guide, computer voice' : 'AI agent, computer voice';
}

import { IconButton } from './IconButton';

interface Props {
  /** The agent that is offline. */
  name: string;
  onPress: () => void;
}

/** The "?" beside an offline agent: opens what to check, 48 pt like the Call button. */
export function HelpButton({ name, onPress }: Props) {
  return (
    <IconButton
      icon="help"
      size={48}
      accessibilityLabel={`Help: ${name} is offline`}
      onPress={onPress}
    />
  );
}

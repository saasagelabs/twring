import { Image } from 'react-native';

/** An agent's own logo on a rounded tile. Decorative: its name is always nearby. */
export function AgentLogo({ logo, size }: { logo: number; size: number }) {
  return (
    <Image
      source={logo}
      fadeDuration={0}
      accessible={false}
      importantForAccessibility="no"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.27) }}
    />
  );
}

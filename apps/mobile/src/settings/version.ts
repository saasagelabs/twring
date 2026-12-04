/** "0.1.0 (61)": the version, and the build number when the platform reports one. */
export function versionAndBuild(version: string | undefined, build: string | number | undefined) {
  const name = version ?? 'unknown';
  return build === undefined || build === '' ? name : `${name} (${build})`;
}

interface BuildSources {
  /** The app config baked into the binary: set at build time on every build. */
  expoConfig?: { ios?: { buildNumber?: string }; android?: { versionCode?: number } } | null;
  /** Run-time platform manifest: filled only in development builds. */
  platform?: { ios?: { buildNumber?: string | null }; android?: { versionCode?: number | null } };
}

/** The build number for this platform. Release builds carry it only in the baked app config. */
export function buildNumber(os: string, sources: BuildSources): string | number | undefined {
  if (os === 'ios') {
    return sources.expoConfig?.ios?.buildNumber ?? sources.platform?.ios?.buildNumber ?? undefined;
  }
  if (os === 'android') {
    return (
      sources.expoConfig?.android?.versionCode ??
      sources.platform?.android?.versionCode ??
      undefined
    );
  }
  return undefined;
}

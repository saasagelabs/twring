import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/** The iOS workflows' safety settings: who can start them and what they keep. */

const workflows = join(import.meta.dirname, '..', '..', '..', '.github', 'workflows');
const read = (name) => readFileSync(join(workflows, name), 'utf8');

describe('ios-testflight.yml', () => {
  const text = read('ios-testflight.yml');

  it('starts by hand only, never on pull requests or pushes', () => {
    expect(text).toMatch(/^on:\s*\n\s+workflow_dispatch:/m);
    expect(text).not.toMatch(/^\s+(pull_request|pull_request_target|push|schedule):/m);
  });

  it('runs only from main, in the protected testflight environment', () => {
    expect(text).toContain("if: github.ref == 'refs/heads/main' && (");
    expect(text).toMatch(/environment:\s*testflight/);
  });

  it('builds main or a named release branch, and no other branch, tag or pull request', () => {
    expect(text).toMatch(
      /^ {6}from:\n {8}description: .*\n {8}type: choice\n {8}options: \[main(, release\/\d+\.\d+\.\d+)*\]\n {8}default: main$/m,
    );
    expect(text.match(/^ +ref: .*$/gm)).toEqual(['          ref: refs/heads/${{ inputs.from }}']);
    // A release branch has no pull request check, so the owner's account starts its builds.
    expect(text).toContain(
      "&& (inputs.from == 'main' || github.triggering_actor == 'saasagelabs')\n",
    );
  });

  it('gives signing secrets only to the steps that need them, never job-wide', () => {
    const jobEnv = text.slice(text.indexOf('    env:\n'), text.indexOf('    steps:\n'));
    expect(jobEnv).not.toMatch(/secrets\.(ASC_|IOS_)/);
    const steps = text.slice(text.indexOf('    steps:\n')).split(/\n {6}- /);
    for (const step of steps) {
      if (!/secrets\.(ASC_|IOS_)/.test(step)) continue;
      expect(step).toMatch(
        /name: (Check secrets|Signing keychain and profile|Next build number|Upload to App Store Connect)/,
      );
    }
  });

  it('gives the extension profile to the secrets check and the signing step only', () => {
    const steps = text.slice(text.indexOf('    steps:\n')).split(/\n {6}- /);
    const withNse = steps.filter((step) =>
      step.includes('secrets.IOS_APPSTORE_NSE_PROFILE_BASE64'),
    );
    expect(withNse.map((step) => step.split('\n')[0])).toEqual([
      'name: Check secrets',
      'name: Signing keychain and profile',
    ]);
  });

  // Crash reports from the app are unreadable without source maps and debug symbols.
  it('uploads source maps and symbols to Sentry, with the token only where the build runs', () => {
    expect(text).not.toMatch(/SENTRY_DISABLE_AUTO_UPLOAD/);
    expect(text).toContain('SENTRY_ORG: saasage-labs');
    expect(text).toContain('SENTRY_PROJECT: twring-app');
    // A Sentry outage must not stop a release.
    expect(text).toContain("SENTRY_ALLOW_FAILURE: 'true'");
    const steps = text.slice(text.indexOf('    steps:\n')).split(/\n {6}- /);
    const withToken = steps.filter((step) => step.includes('secrets.SENTRY_AUTH_TOKEN'));
    expect(withToken).toHaveLength(1);
    expect(withToken[0]).toMatch(/^name: Archive and export/);
  });

  it('always removes the signing material and never keeps the IPA', () => {
    expect(text).toMatch(
      /if: always\(\)\s*\n\s+run: bash apps\/mobile\/scripts\/ios-testflight\.sh cleanup/,
    );
    expect(text).not.toMatch(/\.ipa/);
  });
});

describe('both iOS workflows', () => {
  it.each(['ios-build-check.yml', 'ios-testflight.yml'])(
    '%s pins the Xcode version, so a runner update cannot change a release build',
    (name) => {
      expect(read(name)).toMatch(/xcode-version: '\d+\.\d+'/);
      expect(read(name)).not.toMatch(/latest-stable/);
    },
  );

  // The iOS 27 SDK (ADR-070). A cache from another Xcode must not be restored into this one.
  it.each(['ios-build-check.yml', 'ios-testflight.yml'])(
    '%s builds with the iOS 27 SDK on the xcode-27 machine, with its own cache',
    (name) => {
      const text = read(name);
      expect(text.match(/^ +runs-on: .*$/gm)).toEqual(['    runs-on: xcode-27']);
      expect(text).toContain("xcode-version: '27.1'");
      expect(text).toMatch(/^ +timeout-minutes: \d+$/m);
      expect(text).not.toMatch(/intel|inputs\.runner/i);
      expect(text).toMatch(/^ +key: .*-xc27-\$\{\{ hashFiles/m);
      expect(text).toMatch(/^ +restore-keys: .*-xc27-$/m);
    },
  );
});

describe('ios-build-check.yml', () => {
  const text = read('ios-build-check.yml');

  it('never uploads to Sentry (pull requests have no Sentry account)', () => {
    expect(text).toMatch(/SENTRY_DISABLE_AUTO_UPLOAD: 'true'/);
  });

  it('uses no secrets and no environment', () => {
    expect(text).not.toMatch(/\$\{\{\s*secrets\./);
    expect(text).not.toMatch(/environment:/);
  });
});

describe('app builds', () => {
  it.each(['android.yml', 'ios-build-check.yml', 'ios-testflight.yml'])(
    '%s starts only by hand, so pull requests never build the app',
    (name) => {
      expect(read(name)).toMatch(/^on:\s*\n\s+workflow_dispatch:/m);
      expect(read(name)).not.toMatch(
        /^\s+(pull_request(_target)?|push|schedule|workflow_run|merge_group):/m,
      );
    },
  );
});

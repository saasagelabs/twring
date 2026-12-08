---
name: twring-patched-deps
description: The pnpm patches Twring carries on livekit-client and react-native-reanimated. Use when upgrading, debugging or editing either package, or when adding, changing or removing a pnpm patch.
---

# Patched dependencies

`patchedDependencies` in the pnpm workspace config lists each patch and the exact version it applies to. Each patch has a test among the mobile app's scripts: `git ls-files '*patch.test.mjs'`.

- **livekit-client:** Metro bundles only its ESM build, so patch only that file. Upgrading livekit-client means checking upstream for each fix and remaking the patch.
  - Android pauses React Native's JS timers while the app is in the background (a call keeps running, its timers do not). On return every overdue timer fires in one batch, so a JS timeout fires before the reply it waits for can arrive. That made livekit's signal ping timeout close a healthy connection and show a false "Reconnecting..." (fixed in the patch: it closes only after pings went unanswered). Suspect this for any status glitch right after a call returns to the screen.
- **react-native-reanimated:** patched for software-mansion/react-native-reanimated#10435 until the app is on 4.8 or newer. An upgrade means checking upstream and remaking or dropping the patch.

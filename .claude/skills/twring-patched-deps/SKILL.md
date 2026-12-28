---
name: twring-patched-deps
description: The pnpm patches Twring carries on livekit-client, react-native-reanimated, expo-modules-core and expo-quick-actions. Use when upgrading, debugging or editing any of them (an Expo SDK upgrade included), or when adding, changing or removing a pnpm patch.
---

# Patched dependencies

`patchedDependencies` in the pnpm workspace config lists each patch and the exact version it applies to. Each patch has a test among the mobile app's scripts: `git ls-files '*patch.test.mjs'`.

A worktree installed before a patch changed still has the old package: its patch tests then run against unpatched code. Run `pnpm install --frozen-lockfile` in the worktree before trusting them.

- **livekit-client:** Metro bundles only its ESM build, so patch only that file. Upgrading livekit-client means checking upstream for each fix and remaking the patch.
  - Android pauses React Native's JS timers while the app is in the background (a call keeps running, its timers do not). On return every overdue timer fires in one batch, so a JS timeout fires before the reply it waits for can arrive. That made livekit's signal ping timeout close a healthy connection and show a false "Reconnecting..." (fixed in the patch: it closes only after pings went unanswered). Suspect this for any status glitch right after a call returns to the screen.
  - A timer the patch re-arms must stop when livekit tears the signal down. The first version of that fix kept re-arming the ping timeout after every hang-up, because a late signal message armed it again (Twring Staging b70 to b73, seen in the moto's logcat as "ping timeout while pings were paused" every 15 s after a call). Test the teardown path for any timer you add.
- **react-native-reanimated:** patched for software-mansion/react-native-reanimated#10435 until the app is on 4.8 or newer. An upgrade means checking upstream and remaking or dropping the patch.
- **expo-modules-core:** patched with expo/expo#49634 (in SDK 58, never backported to 57.x) until the app is on SDK 58 or newer; then drop the patch. Without it, once Android destroys the Activity while the app keeps running (font or display size change, or a new MainActivity resumed before the old one is destroyed), every `registerForActivityResult` launcher (image picker library, camera, crop) rejects with "Attempting to launch an unregistered ActivityResultLauncher" until the app restarts (Sentry TWRING-APP-R). Reproduce on a device with `adb shell settings put system font_scale 1.15`, then tap Photos (restore with `1.0`).
- **expo-quick-actions:** iPhone only. With the UIKit scene life cycle (ADR-070) a home screen shortcut that opens the closed app arrives in `performActionFor`, not in the launch options, so the patch keeps it as `initial` there too. `initial` is read once per JS start, so only a JS reload in development can replay an old shortcut. Drop it once upstream reads the scene's shortcut.

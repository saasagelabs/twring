# Release test list

Run this on one Android phone and one iPhone before every build that goes to users (wave 1 plan, track 2.1). Use a production-like server and a real agent on a real computer. Write the build numbers, the date and any failure in the log at the end. A failure that loses a call, a ring or a message blocks the build.

"Within 2 s" means from the moment you answer or speak to the moment the other side hears it.

## Calls

- [ ] Start a call from the app. Both sides hear each other within 2 s.
- [ ] Stay on a call for 15 minutes. No drop, no audio gap longer than a second.
- [ ] Switch from Wi-Fi to mobile data during a call. The call carries on (a short gap is fine).
- [ ] Put the app in the background during a call. Audio continues both ways.
- [ ] Turn the screen off during a call. Audio continues both ways.
- [ ] Use Bluetooth headphones during a call. Audio goes through them both ways.
- [ ] Talk over the agent while it speaks (barge-in). It stops within about half a second and answers the new words.
- [ ] Hang up from the phone. The call ends on the agent's side.
- [ ] Let the agent end the call. The phone shows the call ended.
- [ ] Open another agent's chat during a call, on iPhone and on Android. The chat fills the screen and the call goes on.
- [ ] From that chat, tap "On a call". The call screen comes back with the right agent's name.
- [ ] Lose a call (airplane mode until it says "Call lost"), go back online and tap Call again. It calls the same agent.
- [ ] On iPhone, answer a ring on the lock screen while a chat or a finished call was open in the app. One call screen shows, with the right name.
- [ ] On Android, answer a ring while a finished call is still on screen, then go back from the call. No ring screen is left behind.

## Rings

- [ ] Ring a locked phone. The phone rings; answering connects.
- [ ] Ring with the app closed. The phone rings; answering connects.
- [ ] Ring with the app open. The ring shows in the app; answering connects.
- [ ] Ring from another agent while on a call. The call is not cut and the phone does not ring; the agent is told Twring will ring when the call ends. About five seconds after hanging up the phone rings once; answering connects.
- [ ] Same, with Do Not Disturb turned on during the call. No ring; a missed call shows in Recents and the chat.
- [ ] Ring from the agent you are on a call with. Nothing rings afterwards.
- [ ] Decline a ring. The agent hears it was declined.
- [ ] Let a ring go unanswered. A missed-call notification appears; Recents shows it.
- [ ] Ring, then cancel it from the agent. The phone stops ringing.
- [ ] Ring two phones on one account and answer on one. The other stops ringing.
- [ ] Turn the computer off, then answer a ring for it. The phone says why it couldn't connect (on iPhone, a notification); the agent hears "Couldn't connect: computer offline".

### Ring me tomorrow (ADR-081)

On Android and iPhone:

- [ ] After a call of 30 seconds or more, plan a ring with one tap. The screen and the agent's page show the time.
- [ ] Change the time, then cancel. Nothing rings at either time.
- [ ] Plan one a few minutes ahead and close the app. It rings once at that time with the agent's own line, and answering opens with it.
- [ ] Same with the computer off. 15 minutes after the time a missed call says its computer was off.
- [ ] Same with Do Not Disturb on. No ring; the missed call says so.
- [ ] Be on a call with another agent at that time. It rings once, after that call.
- [ ] Be on a call with the same agent at that time. Nothing rings afterwards.
- [ ] Restart the server between planning and the time. It still rings once.
- [ ] Delete the agent. Nothing rings.
- [ ] Use the app with a server that does not have this. The old "Ring me when it's done" switch shows.
- [ ] With the phone on 24-hour time, times show as 09:00.
- [ ] With the largest text, and with the screen reader on, the offer and the sheet can be read and used.

### iPhone answers (review finding 11)

These check that the system call screen and the app's audio start in the right order.

- [ ] **Cold start:** force-quit Twring, ring the iPhone, answer. Both sides hear audio within 2 s.
- [ ] **Lock screen:** lock the iPhone, ring it, answer from the lock screen. Both sides hear audio within 2 s, before and after unlocking.
- [ ] **Bluetooth:** with Bluetooth headphones connected, ring the iPhone and answer. Both sides hear audio within 2 s, through the headphones.

If any of these three fails, the fix is to hold `startAudioSession` until CallKit's `didActivate` (`CordRing.swift`, `call/livekit-transport.ts`).

## Chats

- [ ] Send a text. The agent replies in the chat.
- [ ] Send a voice note. The agent replies to what was said.
- [ ] Tap Listen on an agent message. It reads out.
- [ ] Send a file to the agent, and have the agent send one back. Both open.
- [ ] Have the agent send a message while the app is closed. A notification arrives; tapping it opens the chat.
- [ ] Close the app fully and open it from its icon: Twring's logo is there from the first moment, one light runs through its glass and the app opens, with no jump and no black frame. With reduced motion on, it stands still.
- [ ] Long press an agent and pin it: it goes to the top and is still there after closing and opening the app. Unpin it: it goes back.

### Work list (Android and iPhone, with Hermes plugin 0.4.0 or later)

- [ ] Call Hermes, ask for two things and hang up. The call-ended screen says "2 things written down" right under the call's length, seen without scrolling, and a tap opens the chat. With one thing it says "Written down:" and the title. The stars never move once the screen has been up for a second.
- [ ] Open the chat. The bar under the header counts them, and the call's card lists them under "Written down on this call".
- [ ] Open the list and tap a row, then "Open in chat". The chat goes to the call card and tints it. Do it for a task asked long ago too.
- [ ] Tap "Fix this" with an empty message box, then with something already typed. The keyboard opens, the cursor is at the end, and the typed words are still there.
- [ ] Tap "Ask to stop". The message is shown first; after a second tap it is in the chat and Hermes answers it.
- [ ] Type a request that makes Hermes write a task and keep working. The row offers "Stop", and it stops Hermes.
- [ ] Stop Hermes in the middle of a task and wait an hour. The row says "No update since" with the time as this phone writes it (12 or 24 hours), and Remove takes it off.
- [ ] Change a task with the chat open on two phones. Both show the change within a few seconds.
- [ ] Clear the chat. The bar goes at once and does not come back.
- [ ] Make the chat private. No bar, and nothing on call cards or after a call.
- [ ] Largest text size, a small phone, and a screen reader: nothing is cut off, and the bar, each row and each button are read with their names.
- [ ] Export the chat. The file ends with a "Work list" part.

## Accounts

- [ ] Join with a new email: the code arrives, a wrong code is refused, send-again waits, and the person lands in the app.
- [ ] With the daily limit set to 0, a new person sees the full screen, it re-asks when the app comes to the front, and they get in after the limit is raised. A person who already joined is never shown it.
- [ ] An old app (build 42 or 43) still opens for an existing member and shows the full message on a full day.
- [ ] `POST /v1/me/invite` answers 410 `invites_ended`.
- [ ] A reviewer test login is always in. Self-host needs no sign-up.
- [ ] Sign in with Google.
- [ ] Sign in with Apple (iPhone).
- [ ] Sign out. The ring and chats stop for that account on this phone.
- [ ] Delete an account. The confirmation names the account; after it, signing in starts fresh.

## Computers

- [ ] Take the agent's computer offline. The app shows it offline, and a call says the computer is offline.
- [ ] Bring the computer back. The app shows it online again without pairing again, and calls work.

## Hermes plugin 0.2 (when the release includes the Hermes plugin)

Run these on staging first, then once on production. Link Hermes with `hermes twring link`, and run `hermes gateway` for the call checks.

- [ ] In a Hermes chat (Telegram), ask Hermes to message you. The message arrives in Twring's Hermes chat.
- [ ] In a Hermes chat, ask Hermes to ring you. The phone rings.
- [ ] In the terminal (`hermes`), ask Hermes to message you, then to ring you. Both arrive.
- [ ] Turn on Do Not Disturb (or quiet hours) in Twring and ask Hermes to ring you. The phone does not ring; the news is in Twring's Hermes chat, and Hermes does not retry.
- [ ] Ask Hermes to send you a message marked soon, and leave it: a notification at once, and one ring after 2 minutes. Do it again and read the chat on another phone within 2 minutes: no ring.
- [ ] Ask Hermes to send you an urgent message: the phone rings now. Open the chat on a second phone while it rings: the first phone stops. With Do Not Disturb on, an urgent message makes no ring and no sound.
- [ ] Type to Hermes: "Ask me which city, Chennai or Pune, with your clarify tool." A card with two answers and "Something else" shows. Tap one: Hermes goes on with it. On a second phone the card shows the same answer.
- [ ] Ask again and type the answer in the message box instead: it is taken and the card shows it. Ask again and send a photo: the card closes and Hermes gets the photo.
- [ ] Ask again and leave it. A notification comes at once and the phone rings once (after 2 minutes, or sooner when Hermes waits less). When Hermes stops waiting, the card has nothing left to tap.
- [ ] Ask again, turn on airplane mode and tap an answer: "Couldn't send. Try again." Nothing is sent when the network returns until you tap again.
- [ ] Type "/" in the Hermes chat: its commands show over the message box. Tap one: it is in the box, not sent. In a private chat and with an agent that has no commands, nothing shows.
- [ ] Make a scheduled job stop on a model error. You get a ring (or, with `TWRING_RING_ON_DELIVERY=false`, a message): "A scheduled Hermes job stopped: <error type>." The error text is not in it.
- [ ] Run `hermes twring link`. It asks "Approve Hermes's commands from your phone? [Y/n]", and pressing Enter turns phone approvals on.
- [ ] Run `hermes twring approvals off`, then `status`, then `on`, then `status`. Each `status` reports the setting just made.
- [ ] With phone approvals on, have Hermes raise an approval in the terminal. A card shows in the app and a notification comes at once. Leave it: the phone rings once after 2 minutes. Answer another within 2 minutes: the phone does not ring.
- [ ] Do the same from Telegram. The card says it came from Telegram, and the phone rings after 2 minutes without an answer.
- [ ] Tap Approve on a card. The command runs.
- [ ] Tap Deny on a card. The command does not run.
- [ ] Leave a card unanswered. When Hermes's approval timeout runs out (the plugin gives up 3 s before it), the command is denied and the card closes.
- [ ] With phone approvals off, raise an approval in Telegram and leave it for 2 minutes. The phone rings once: "Hermes is waiting for your OK in Telegram." The command is not in the ring.
- [ ] Raise four approvals at once. Three show on the phone; the fourth waits at Hermes's own prompt.
- [ ] Raise an approval for a command over 500 characters. It goes to Hermes's own prompt at the computer, not the phone.
- [ ] In the Twring app, set the Hermes chat to private, then raise an approval. It goes to Hermes's own prompt at the computer, not the phone.
- [ ] Block the Twring server from the computer and raise an approval. It goes to Hermes's own prompt at the computer.
- [ ] On a call, have Hermes raise an approval and say "yes". The command runs. Repeat and say "no". It does not run.
- [ ] On a call, have Hermes raise an approval and hang up before answering. The approval is denied; no card for it appears on the phone.

## Server (when the release includes a server deploy)

- [ ] Deploy with a call live. The deploy waits for the call to end before restarting.
- [ ] Start a call during the restart. The app refuses it plainly, and a call a minute later works.

## Log

| Date | Android build | iPhone build | Server release | Result and notes |
| ---- | ------------- | ------------ | -------------- | ---------------- |
| 2026-10-21 | 9 | 9, 10, 11 | 4b496b0, then 7f3d037 | Rings only (owner, iPhone 18 Pro and Android). **Failed on 9:** after answering on the iPhone call screen, Twring's own ring screen got stuck over the call (fixed in PR #118, build 10). **Failed on 10:** Hermes could not cancel a ring (computer tool: `ring --cancel`, stop signals cancel; published 2026-10-21); first words rushed and unclear (1 s pause before the opening line, server 7f3d037); Sentry showed the keychain unreadable when a ring woke Twring on a locked phone (build 11). **Passed on 11 and 7f3d037:** my rings force-quit and locked; Hermes rings force-quit, locked, locked with Twring force-quit, Bluetooth; Hermes cancels; first words clear. Android build 9: locked ring and the rest of the owner's ring checks passed. Not run yet: the 15-minute call, network switch, chats, files, accounts. |
| 2026-10-22 | 10 | 11 | 4ab036a | Short pass after the week's changes (owner). Passed: iPhone sign out and back in with Google (keychain change); a call from the app on each phone; a text, a photo to Hermes and a file back on each phone; a deploy with a call live waited about 75 s, restarted 4 s after the hang-up, and Hermes reconnected by itself. Covered by earlier passes and unchanged since: barge-in, network switch, Google and Apple sign-in, account deletion, computer offline and back. Not run: the 15-minute call. |

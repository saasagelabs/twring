# Privacy notice

**Operator:** {{OPERATOR}}\
**Contact:** {{CONTACT_EMAIL}}\
**Effective:** 31 December 2026; the parts about plans and purchases apply from 1 February 2027

Twring is a voice layer for an AI agent you already use. You connect your agent, then call it or type to it in a chat. Twring handles the audio and the chat; your agent does the thinking.

## 1. What Twring processes during a call

| Data                        | Where it goes                                           | Kept?                                               |
| --------------------------- | ------------------------------------------------------- | --------------------------------------------------- |
| Your voice (call audio)     | Streamed through LiveKit to Deepgram for speech-to-text | **Never stored** by Twring                          |
| Text of what you say        | Sent to **your own agent** (the endpoint you connected) | Not kept by Twring unless you turn on call transcripts (section 2); your agent's own policy applies |
| Your agent's replies (text) | Streamed to the speech provider to become audio         | Not kept by Twring unless you turn on call transcripts (section 2) |
| Reply audio                 | Streamed back to your phone                             | Not kept                                            |

Speech providers: **Deepgram** (speech-to-text and text-to-speech). Some deployments may use **Cartesia** for text-to-speech instead; if so, it receives only the reply text. If you add your own voice account key, **xAI** can also do your listening and voice, but only for you and only with your own key: it receives your call audio (for listening), your agent's reply text (for voice), the audio of voice notes you send, and the reply text when you tap Listen. **LiveKit** carries the real-time audio between your phone and the Twring server.

**The Twring guide:** Twring has a built-in line, the Twring guide, that answers questions about Twring and helps you connect your agent. When you call it, the text of what you say on that call goes to **Anthropic**, which runs the AI behind the guide, and the guide's replies go to the speech provider to become audio. Twring does not keep that call's words. Anthropic processes them under its commercial terms.

## 2. What Twring stores

- **Your account:** you sign in with a code sent to your email address, with Google, or with Apple. Twring's sign-in service, **Supabase** (Supabase Auth), keeps your email address and sign-in times, plus, when you use Google or Apple, that account's id and the name (and for Google, the profile picture link) it shares. Sign-in codes and other app emails are sent through **ZeptoMail** (by Zoho). Product news emails are sent through **Resend**, and each one has an unsubscribe link. As an account holder you may get occasional product-update emails; you can unsubscribe from any of them. Twring never sees your Google or Apple password. Your agents and call summaries are tied to this account so only you can reach them.
- **Agent settings:** name, endpoint address, protocol, chosen voice, and the words to listen for.
- **Agent credential (API key):** encrypted with AES-256-GCM on the Twring server. It is never shown again, never logged, and decrypted only in the server process when a call or connection test connects to your agent.
- **Your own voice account keys (optional):** if you add a Deepgram, Cartesia or xAI key, it is encrypted with AES-256-GCM on the Twring server, never shown again (only its last four characters), never logged, and used only for your own calls, voice notes, replies read aloud and previews of voices Twring doesn't offer itself. Delete it any time in Settings; Delete my data removes it.
- **Chats with your agents:** the messages you type to an agent and its written replies, plus short entries for calls and rings (when, how long, the outcome, an agent's ring reason, and your decline note). They are encrypted on the Twring server (AES-256-GCM), never written to logs, and only your account can read them. If you star a message, Twring stores which message and when, and deletes that with the message; private chats have no stars. A call appears in the chat as a card. Twring keeps no call audio. It keeps a transcript of what was said on a call only if you ask for it: turn on call transcripts on the call-ended screen or in Settings. Turning it on from the call-ended screen also sends the call that just ended. The transcript is then kept on the call's card in the chat, encrypted like your other messages, and leaves out Twring's own short lines. Private chats never keep call transcripts. After a call, Twring holds its transcript in memory for 10 minutes so you can still send it; it is never written to disk or logs, and is gone after that time. At most 2,000 messages per agent are kept; older ones are removed. When a new message arrives, the notification shows the agent's name and the first line of the message, sealed on the Twring server for your phone: Google's and Apple's push services (Firebase Cloud Messaging, Apple Push Notification service) pass it on and cannot read it, and your phone opens it to show the preview. The Twring server writes this preview, as it stores your chats. If your app version cannot open sealed notifications, or your phone cannot open one, the notification says only "New message" (with the title "Your agent" on Android), and the agent's name and the message text are not sent through Google's or Apple's push services at all. Rings are different: a ring still shows which agent is calling (see Ringing below). Private chats work differently (section 3).
- **Work list:** what an agent on your computer, or an AI app you connected, writes down as its tasks for you: a short title, a state (working, needs you, done, stopped), an optional one-line note, when it changed, and which call or message it came from. The title and note are encrypted on the Twring server like your messages and never written to logs. Done and stopped tasks are deleted after 7 days, and any task after 30 days without an update. When you remove a task its words are deleted at once; Twring keeps only a mark without words for up to 30 days, so the task does not come back unless the agent starts on it again. After a call, Twring may write one message in the chat itself that gives the agent the titles of the tasks from that call it has not finished; it starts with "From Twring" and is stored like your messages. Private chats have no work list and no such message.
- **Permission requests:** when an agent asks for your OK, its short question and your answer stay in the chat, encrypted like your messages. If the request is too long for the card, its full text is held in the Twring server's memory only while the request waits, so your phone can show it. It is never written to disk or logs, and is gone once you answer, the request ends, or the server restarts; only its length and an encrypted fingerprint of it stay with the card. So that agents know whether to send a full text, Twring also notes whether the app you used last can show one; Delete my data removes that note.
- **Questions with answers to pick:** when an agent asks you a question and offers answers to tap, the question, the offered answers and your answer stay in the chat, encrypted like your messages, and never go to logs; Twring also notes whether the app you used last can show such questions, and Delete my data removes that note.
- **Chat search on your phone:** to let you search your chats, the app keeps a copy of your chat text on this phone (except private chats, section 3); it never leaves the phone, and it is removed when you sign out or delete your data.
- **Recents and Settings on your phone:** so these screens open at once, the app keeps a copy of your call list, usage and call settings from last time in its own storage on this phone; it never leaves the phone, and it is removed when you sign out or delete your data.
- **Pinned agents:** which agents you pinned to the top is kept in the app's own storage on this phone; it never leaves the phone, and it is removed when you sign out or delete your data.
- **The agent you said you use:** when you pick an agent to connect, the app keeps that choice on this phone until an agent is connected, you pick another, you sign out or you delete your data. Its name is also sent with the request for a connect code, and we count it without your account.
- **Call summaries:** agent, start time, duration, outcome, end reason, which speech service ran (for example Deepgram or Cartesia, and whether on your own key or Twring's), and usage counts (seconds of speech, characters spoken, interruptions, reconnects, an optional cost estimate). No audio, no transcript (a transcript you ask for is kept in the chat, see above). Only your most recent 200 calls are kept.
- **Speech counters:** for each day, how many voice notes you sent and how many seconds of audio were transcribed, and how many replies were read aloud (Listen) and how many characters were spoken, by speech service and whose key ran it. Counts, seconds and characters only: no audio, no text, no message or agent. Kept 90 days; deleted with your data.
- **Call ratings:** if you rate a call, the stars, the issues you picked and your optional note, kept with that call to improve Twring. A note, or a rating of 3 stars or fewer, is also emailed to our support inbox so a person reads it (without your account details). Deleted with your data.
- **Notes you send from Settings (Send feedback):** your note, your account's email address (so we can reply) and the app version. Emailed to our support inbox so a person reads it. Deleted with your data.
- **Files in chats:** photos, PDFs, Word, Excel and text files you send to an agent, or an agent sends you (up to 10 MB each). They are stored encrypted on the Twring server (AES-256-GCM) and reach the agent through short-lived links. Photos are re-encoded on your phone first, which removes location data. They are deleted when you clear the chat, delete the agent, or delete your data.
- **Ringing (when an agent rings you):** each phone's push token (from Google's Firebase Cloud Messaging on Android, Apple's push service on iPhone), platform, and app variant, so Twring can make it ring; for a phone that opens sealed notifications, a sealing key for that phone, encrypted on the Twring server (AES-256-GCM); your Do Not Disturb and quiet-hours settings; and each ring's reason, agent, time, and outcome (answered, declined with your short note, missed, or cancelled). A missed ring also appears in your call summaries. To make the phone ring, the agent's name and the ring's reason pass through Google's or Apple's push service. Lock screens show only that an agent is calling; the reason appears once the phone is unlocked or the call is answered. When a message from an agent rings your phone, the message's first sentence travels as that ring's reason, in the same way. When you ask an agent to ring you at a time you pick, Twring keeps the agent and the time. Shortly before, it asks your agent one question and uses the start of the answer as the ring's reason. If the answer is longer and you miss or decline the ring, or your phone cannot ring then, the whole answer goes to your chat; otherwise the rest is not kept.
- **Linked computers (agents on your computer):** each linked computer's name (as it reports it, e.g. its hostname), the agents it found (such as Claude Code or Codex), whether it is online, and a hashed connection token. Remove a computer in the app to delete these.
- **Plans and purchases (from 1 February 2027):** your plan (Free, trial, Plus or Pro), when it renews or ends, how many voice minutes you used this month, and your top-up balance. When you buy a plan or a top-up, **RevenueCat**, **Apple** (App Store) and **Google** (Google Play) receive the purchase: the product, its price, the store's transaction id and your Twring account id. Twring never sees your card or bank details; Apple or Google takes the payment.
- **One trial and one free account per person:** a keyed hash of your email address (with Gmail dots and + parts removed first) and a keyed hash of your phone's app install id. A keyed hash can't be turned back into the email address or the id. Twring keeps these hashes after you delete your account, so a new account can't get a second trial or a second set of free minutes; no readable email address or phone id is kept. If you got the founding price, a keyed hash of the email address the offer went to is kept the same way.
- **Daily usage counters:** how many calls you started and how many seconds you called today (UTC), to apply the daily calling allowance. Kept for two days at most.
- **Emails about getting started:** the time you first joined or opened the app, whether that was on our website or in the app, the time you first signed in in the app, and for a while your account's email address. We use them for two emails, each sent at most once, through our email provider, ZeptoMail by Zoho. If you join on our website and have not opened the app an hour later, one with the link to the app. If you have not connected an agent or made a call a day after you first joined or opened the app, one showing how; if you joined on our website, the day may count from when you first open the app. The email address is removed from this record once the email it waits for is sent or no longer needed: after about a day at the latest for the first, and two days after that day starts for the second. If it was removed after the first, it is put back when you first sign in in the app, for the second. Delete my data clears this record too, so it starts afresh if you open the app again. To get neither, write to {{CONTACT_EMAIL}}: we then keep your account id on a list that both emails check.
- **Emails you ask for:** when you tap "Email me the link" on our website, or "Email it to me" in the app, we send that one email to your account's address, through ZeptoMail. The second holds the line or message for your agent, with its code, which works once and for 10 minutes. We keep no copy.
- **Your place:** when you join Twring, your account id, email address and the time you joined, so we can tell who has joined and apply a daily limit on new people. Delete account removes this record; Delete my data keeps it, so you keep your place. We keep no waitlist or invite-request emails any more.
- **Your Twring ID and username:** a random code for your account (like TW-7K4M-9XQ2) that you can give us when you ask for help, made the first time the app shows it, and a username if you choose one. If you change your username, we keep the old one for a year, so nobody else can take it and pose as you (not if you correct your first choice within a day). Only you and Twring support can see them. Delete my data keeps them; Delete account removes them. After Delete account, only a keyed hash of your username (and of any old one from the past year) stays, for at most a year, for the same reason; it can't be turned back into the name.
- **Operational logs:** request and call events with ids and error codes, with credentials, tokens, and URL query strings redacted. For each call they also note your phone's system version, its model (Android only), the app build, and where the sound plays (for example speaker or Bluetooth), so we can find out why a call sounded wrong. Crash reports and performance traces (Sentry) carry the same redacted information: no transcripts, no tokens, no email addresses, and your user id only in hashed form. In app versions before 1.1.1, the report after a hard crash on an iPhone also holds the last web addresses the app used, which can include the name of a file you just sent. Each time the app starts, it also tells Sentry its version and whether the last run crashed, with a random id for that install.
- **Web server logs:** when your phone, computer or browser contacts Twring, our web server notes the IP address, the time, the address requested and the type of app or browser. We use this to keep Twring secure and working, not to follow you or work out where you live. Passwords, sign-in tokens and cookies are left out. Deleted after 30 days.
- **Backups:** every night we copy what the Twring server stores, and Amazon Web Services keeps a copy of the whole server, so we can bring it back if something breaks. Only Twring's operator can open these copies. What you delete goes from Twring at once, but can stay in the copies for up to 30 days, until they are deleted too. Call audio is never in them, because we never store it.

The camera is used to scan the code your computer shows when you link it, and to take a photo you choose to send in a chat. A scanned code is read on your phone: the picture is never stored or sent, only the code it contains. A photo you send is handled like any file in a chat (above).

Twring does not sell data, show ads, or use your calls to train models. Twring also tells Deepgram, on every request, not to keep your audio or text to train its models (Deepgram's model improvement opt-out).

When you send a voice note in a chat, its audio goes to Deepgram for transcription. Twring does not keep the audio. The transcript is kept as a chat message until you clear it.

## 3. Private chats (agents on your computer)

A chat with an agent on your computer (one you linked with the Twring connector) can be made private. Private chats are being tested and may not be available on your account yet.

- **What is private:** the messages you type, your agent's written replies, the quotes in them, and your agent's requests for approval with your answers. They are encrypted on your phone or your computer before they leave it, and only the phones and computers you paired for that chat can open them. The Twring server stores and passes on encrypted messages; it does not hold the keys and cannot read them.
- **What the Twring server still sees:** which agent you chat with and when, how many messages there are and how large they are, whether you have read them, and the public key, kind and name of each phone and computer you paired (a phone is named "iPhone" or "Android phone"; a computer by the name it reports).
- **What is not private:** calls, voice notes and Listen, because speech is turned into text or into a voice on Twring's server. In a private chat, a voice note is sent only after a warning, and it is marked "Sent through Twring". The chat says "Private: only your phone and your computer can read this" only while that is true. Photos and files cannot be sent in a private chat yet.
- **Your agent still reads your messages:** the agent on your computer opens each message to answer it, and may send it to its own AI model provider under that provider's terms. Private chats keep Twring and its service providers out; they do not change what your agent does.
- **Notifications:** a notification for a private chat never shows the message text; it says "New message". The text never reaches the Twring server, so it never passes through Google's or Apple's push services either.
- **Your keys:** each phone and each computer makes its own key. A phone keeps its private key in the phone's secure storage (Android Keystore or the iPhone Keychain); a computer keeps its private key in the connector's settings file on that computer. When you pair, both screens show the same code, so you can check that nobody swapped a key.
- **Another phone:** a phone you already paired can approve a new one. It then shares the keys of your earlier private messages with the new phone, encrypted for that phone; the Twring server stores them and cannot open them.
- **Recovery key (optional):** 12 words, shown once on your phone. They encrypt a backup of your phone's private key, which the Twring server stores. The words never leave your phone, so Twring cannot open the backup. Anyone who has the words and can sign in to your account can read your private chats, so keep them safe.
- **Removing a phone or computer** (in the app, on the devices screen for private chats): your other devices stop encrypting new messages for it at once. It can still read what it received before. Anyone who gets a device's private key can read the private messages encrypted for that device until you remove it.
- **On your phone:** text from private chats, including drafts, is never written to your phone's storage. Search finds a private chat's messages only after you open that chat, and only until the app closes.
- **AI apps you connected online** (section 4) cannot read private chats.

## 4. Connected AI apps (the Twring connector)

When you add the Twring connector to an AI app (such as Claude or ChatGPT) and approve it, that app can ring your phone with a short reason, send messages and files to its own Twring chat, and read the replies you write in that chat. It cannot reach your other chats, agents, calls, or account details.

Twring stores a contact for each connected app, with its name and last-used time. Messages and files in that app's chat are kept and deleted like other chats. If you remove an app, Twring keeps a record that it is blocked so it cannot contact you again until you allow it.

Sign-in is handled by Twring's sign-in provider, Supabase. Twring never sees your password. The app receives a token limited to the connector.

To remove an app, go to Settings, Connected AI apps, Remove. This deletes its chat and blocks the app. Delete my data removes everything, including connected apps and blocked records.

## 5. Retention

| Data                             | Retention                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| Call audio                       | Not retained                                                                             |
| Call transcripts (opt-in)        | In the chat until you clear it; held 10 minutes in memory after a call otherwise         |
| Chat messages                    | Until you clear the chat, delete the agent, or delete your data; at most 2,000 per agent |
| Work list (tasks your agent writes down) | Done and stopped tasks 7 days, any task 30 days without an update, or until you clear the chat, delete the agent, or delete your data |
| Files in chats                   | Until you clear the chat, delete the agent, or delete your data                          |
| Private chats: paired phones and computers | Until you remove the device or delete your data |
| Private chats: message keys shared with another phone | Until you clear the chat, remove either phone, or delete your data |
| Private chats: recovery key backup | Until you save a new one or delete your data |
| Call ratings                     | Until you delete your data                                                               |
| Notes from Settings              | Until you delete your data                                                               |
| Account (email, Google or Apple profile) | Until you ask us to delete your account                                                  |
| Agent settings and encrypted key | Until you delete the agent or your data                                                  |
| Your own voice account keys      | Until you remove them, or delete your data or account                                    |
| Call summaries                   | Last 200 calls per user, or until you delete your data                                   |
| Daily usage counters             | Two days                                                                                 |
| Plan, minutes used, top-up balance | Until you delete your account |
| Purchase records (product, price, store transaction id) | Until you delete your account, or longer where tax law requires it |
| Keyed hashes of email and phone id (one trial and one free account per person; founding price) | Kept after account deletion, with no readable email or phone id |
| Hashes of the store receipt numbers of top-ups already used (so one purchase is never counted twice) | Kept after your data or account is deleted, with nothing that names you |
| Speech counters (voice notes, Listen) | 90 days, or until you delete your data                                              |
| Your place (email, join time)    | Until you delete your account                                                            |
| Your Twring ID and username      | Until you delete your account; an old username one year after you change it |
| Keyed hash of a deleted account's username | One year at most, with nothing that names you |
| Emails about getting started     | Email address: until the email is sent or not needed, about a day (the app's link) or two days (the reminder) at most; the times and the record that it was handled, until you delete your data; your account id on the no-emails list, until you ask us to remove it |
| Push tokens, notification keys, ring settings | Until you remove the phone (sign out), switch its notifications off (Android), or delete your data |
| Ring history                     | One day for the ring itself; a missed ring stays with your call summaries                |
| Planned call                     | The agent and the time: until it rings, you cancel it, or you delete the agent or your data |
| Server logs and crash reports    | 30 days                                                                                  |
| Web server logs (IP address, app or browser type) | 30 days |
| Backups | Up to 30 days; what you delete is gone from them by then |

## 6. Deletion

- **Clear chat** (agent info → Clear chat): removes your messages with that agent, and its work list, from Twring. The agent keeps its own memory, which Twring does not control.
- **Delete an agent** (agent screen → Delete agent): removes its settings, key and chat at once, and ends any call using it.
- **Delete my data** (Settings → Delete my data): removes all your agents, keys, chats (with their files and any call transcripts you kept), call summaries, call ratings, notes you sent from Settings, linked computers, connected AI apps, your own voice account keys, speech counters, push tokens, notification keys, ring settings, rings, planned calls, and your private chat devices, approvals and recovery key backup, and ends any call in progress. The app shows what was deleted.
- **Delete account** (Settings → Delete account): removes all of the above, your place, your Twring ID and username, and your sign-in account (email and Google or Apple profile at Supabase), your plan and any top-up minutes, then signs you out. Deleting your account does not cancel a store subscription: cancel it in the App Store or Google Play. The keyed hashes used for one trial and one free account per person are kept, and a keyed hash of your username for a year (section 2). Signing out alone (Settings → Sign out) removes the session from your phone but keeps the account.
- **Without the app:** the account deletion page (`/account-deletion` on the Twring server) explains how to ask by email; write to {{CONTACT_EMAIL}} from the address you sign in with. We delete within 30 days and reply to confirm.
- **Backups:** deleted data can stay in our nightly backups for up to 30 days (section 2). We don't use it there, and if we ever had to bring back a backup, we would delete it again.

## 7. Security

TLS for every connection; agent endpoints must be public `https://` or `wss://` addresses; server-side SSRF protection; encrypted credentials; short-lived call tokens; rate limits.

## 8. Children

Twring is for adults: you must be 18 or older to use it. We do not knowingly collect data from anyone under 18. If you think someone under 18 is using Twring, write to {{CONTACT_EMAIL}} and we will delete the account.

## 9. Changes

We will update this notice and its effective date when data handling changes.

## 10. Self-hosted servers

Anyone can run Twring on their own server. On a self-hosted server, the person who runs it is responsible for the data on it; this section covers only what Twring itself receives from such a server.

- **At install:** the email address given at install (to confirm the server, to send notices about it, and to know who uses Twring's ring service), whether that person agreed to receive news, and the server's address (so Twring can check it can be reached). The server's key for Twring's ring service is kept only as a hash.
- **To ring a phone:** the phone's push token, so Apple or Google can deliver the ring, and daily counts of rings and notifications sent, for fair limits and to see how much each server uses the service.
- **Notification contents:** sealed on the server for the receiving phone. Twring passes them on and cannot read them.
- **Call audio:** only for servers that use Twring's audio service (common in cloud sandboxes). The audio passes through it, encrypted in transit, and is never stored. Twring keeps daily call minutes and a record of each call (its time and length) for 90 days.
- **Access logs:** the ring service's web server keeps access logs with the IP addresses of servers and phones that contact it, for 30 days, to keep it secure and working.
- **Update check:** once a day the server asks twring.com for the public list of Twring versions, so its admins can be told when a newer one is out. `twring status` asks for the same list. The request says it comes from a Twring server but carries no version, server id or personal data; like any web request it shows the server's IP address, which stays in our web server logs for 30 days. The person who runs the server can turn it off with `TWRING_UPDATE_CHECK=off`.
- **Reports from the app:** the Twring app is the same whichever server you use, and it reports to Twring (through Sentry), not to your server. Each time it starts, it sends the app version and whether the last run crashed, with a random id for that install. When it crashes or something goes wrong in it, it sends what went wrong, the phone's model, system version and general state (such as language, time zone, free memory and battery), and the last screens and call steps. In app versions before 1.1.1, the report after a hard crash on an iPhone also holds the last web addresses the app used: they include your server's address, and can include the name of a file you just sent. Reports carry no messages, call audio, transcripts, passwords or email addresses, and your user id only in hashed form. They are deleted after 30 days.

**How long, and how to delete it:** Twring keeps these while the server is registered; per-call records are deleted after 90 days. Running `twring uninstall` on the server deletes the server's registration, its phones, counts and call records from Twring. One thing stays for a day: a scrambled form (a hash) of the email address with the times we wrote to it, so nobody can use a new registration to have us send someone more emails than our daily limit. You can also write to {{CONTACT_EMAIL}} with the server's address or the email given at install and we delete them within 30 days.

Everything else stays on the self-hosted server: accounts, people and their phones, agents and their keys, chats, files, call summaries and speech account keys. Twring never sees them.

## 11. Who receives data

Twring does not sell data or share it for advertising. These service providers process data only to run Twring:

| Provider | What it receives | Why |
| --- | --- | --- |
| Amazon Web Services | Everything the Twring server stores (section 2), encrypted where stated | Hosts the Twring server |
| Supabase | Your email address, sign-in times, and your Google or Apple profile (section 2) | Sign-in |
| LiveKit | Call audio, in transit only | Carries real-time call audio |
| Deepgram | Call audio and voice notes; your agent's reply text | Speech-to-text and voice |
| Cartesia | Your agent's reply text, on deployments that use it | Voice |
| xAI | Only with your own xAI key: your call audio, voice notes and reply text | Speech-to-text and voice |
| Anthropic | What you say on a call with the Twring guide | Runs the Twring guide |
| Firebase Cloud Messaging, Apple Push Notification service | Push tokens and sealed notifications; for a ring, the agent's name and ring reason | Rings and notifications |
| ZeptoMail (Zoho) | Your email address and the email's text; call ratings and notes you send, on their way to our support inbox | Sign-in codes, the emails about getting started and those you ask for (section 2), and support |
| Resend | Your email address and the email's text | Product news emails (each with an unsubscribe link) |
| RevenueCat | For a purchase: the product, its price, the store's transaction id and your Twring account id | Checks purchases and plan status with Apple and Google |
| Apple (App Store), Google (Google Play) | For a purchase: the product, its price, the transaction id and your Twring account id; they also hold your payment details under their own policies | Sell and renew plans and top-ups, and handle refunds |
| Sentry | Redacted crash reports and performance traces, your user id only in hashed form | Fixing crashes and slow requests |

Data also goes where you send it: the text of what you say on a call goes to your own agent, and messages in a connected AI app's chat go to that app (section 4). Their own policies apply.

## Google Play Data safety answers

Under Play's definitions, data sent to a service provider that processes it for Twring (Supabase, LiveKit, Deepgram, Cartesia, Anthropic for the Twring guide, Firebase Cloud Messaging, Sentry, ZeptoMail, Resend, RevenueCat, Apple and Google for purchases), or sent where the user directs (their own agent, or an AI app they connected), is not "shared". So every row is "Shared: No".

| Data type (Play category) | Collected | Shared | Purpose | Optional | Notes |
| --- | --- | --- | --- | --- | --- |
| Audio → Voice or sound recordings | Yes (processed in transit, not stored) | No | App functionality | Required to make a call; voice notes optional | Call audio and voice notes go to Deepgram (or xAI with the user's own key) for speech-to-text; never stored |
| Personal info → Email address | Yes | No | App functionality, account management, developer communications | No (sign-in is required) | From sign-in (an email code, Google or Apple); also on notes sent from Settings; one email with the app's link after joining on the website, one reminder email to connect an agent, and emails you ask for |
| Personal info → Name | Yes | No | Account management | Yes (only with Google or Apple sign-in) | Profile name from Google or Apple sign-in; email code sign-in has none |
| Personal info → User IDs | Yes | No | App functionality, account management | No | Sign-in account id, Twring user id, Twring ID and username (optional) |
| Personal info → Other info | Yes | No | App functionality | Yes | User-entered agent name and address, linked computer name |
| Device or other IDs | Yes | No | App functionality, fraud prevention | Yes (sent only once the user allows notifications) | Push token per phone, so an agent can ring it; withdrawn again if notifications are switched off. From 1 February 2027, a keyed hash of the app install id, for one trial and one free account per phone |
| Messages → Other in-app messages | Yes (stored, encrypted at rest) | No | App functionality | Yes (chats are optional) | Chats with the user's agents and connected AI apps; deletable (Clear chat, Delete agent, Delete my data) |
| App activity → Other user-generated content | Yes | No | App functionality | Required for calls | Text of what the user says, sent to their own agent; stored only as opt-in call transcripts in the chat (deletable) |
| App activity → App interactions | Yes | No | App functionality, analytics (usage counts) | No | Call summaries (last 200 calls), ring history |
| App activity → Other actions | Yes | No | Analytics (improving call quality) | Yes | Call ratings and notes sent from Settings |
| Photos and videos → Photos | Yes (only photos the user sends) | No | App functionality | Yes | Encrypted at rest; location data removed |
| Files and docs → Files and docs | Yes (only files the user sends) | No | App functionality | Yes | Encrypted at rest |
| App info and performance → Crash logs, Diagnostics | Yes | No | App functionality, Analytics | No | Redacted (no transcripts, tokens or email addresses) |
| Financial info → Purchase history | Yes (from 1 February 2027) | No | App functionality | Yes (only if the user buys a plan or top-up) | Product, price and store transaction id, through RevenueCat; no card or bank details |
| Location, contacts, other financial info, health, calendar, web browsing | No | No | Not applicable | Not applicable | Not collected |

Agent API keys and the user's own speech account keys are stored encrypted, but Play has no category for credentials the user enters for their own services; they are covered by "Personal info → Other info" if the form asks.

- Data encrypted in transit: **Yes**.
- Users can request that data be deleted: **Yes** (in app: Settings → Delete my data or Delete account; on the web: `/account-deletion`; or {{CONTACT_EMAIL}}).
- Independent security review: **No**.
- Account: **Yes**, sign-in with an email code, Google or Apple through Supabase Auth (ADR-021). Account deletion: in the app (Settings → Delete account) and on the web (`/account-deletion`).

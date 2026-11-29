# Sign-in code emails

Templates are pasted by hand: the dashboard is the live copy, this folder is the source.

| File | Dashboard field (Auth, Email Templates) |
| --- | --- |
| `signup-code.html` | "Confirm signup" |
| `signin-code.html` | "Magic Link" |

The subject of both is `{{ .Token }} is your Twring code`.

The only template variable is `{{ .Token }}`. The logos load from `https://twring.com/email/` (the files live in `apps/site/email/`, published with the site).

Settings (Auth, SMTP and Providers):

- SMTP host `smtp.resend.com`, port `465`, username `resend`.
- SMTP password: a Resend API key with sending access for twring.com only. Never store it in the repo.
- Sender email `hello@twring.com`, sender name `Twring`.
- Email OTP length 6, expiry 600 seconds.
- Emails per hour 120.
- "Allow new users to sign up" on, and the Email provider enabled.

`preview-signup.png` and `preview-signin.png` show each email with the code `482913`.

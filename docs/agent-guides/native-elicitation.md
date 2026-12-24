# Native private forms

Set `SEAM_NATIVE_ELICITATION_ENABLED=true` on the controller to enable the
optional native elicitation plugin. It uses the existing Discord and Google Chat
connections. It does not require a web form or a new public endpoint.

When a task needs private text, use `request_native_input` from the requester's
live conversation. Give the form a short reason and one to five named fields.
For example:

```json
{
  "reason": "Details for your report",
  "fields": [
    { "name": "summary", "label": "Summary", "style": "paragraph" },
    { "name": "date", "label": "Preferred date", "required": false }
  ]
}
```

The original requester opens a Discord modal or a private Google Chat card.
The shared request card carries neither the reason nor the answers.

## Which fields are allowed where

Give each field a `kind`: `text` (default), `password` or `code` (a one-time
code). An authenticator setup key is a `password`.

- **Google Chat:** logins are allowed: username, password, one-time code and
  authenticator setup key. Google Chat has no masked text box, so the form says
  that what is typed is visible on screen.
- **Discord:** logins are refused (passwords, codes and setup keys). Discord's
  policy bars apps from asking for credentials. A username alone is accepted.
- **Everywhere:** API keys, access tokens and private keys are refused.

`SEAM_NATIVE_ELICITATION_LOGIN_PLATFORMS` (default `google-chat`) names the
platforms where logins may be asked for. When one is refused, use the
provider's own sign-in or the credential store.

```json
{
  "reason": "Sign in to the demo site",
  "fields": [
    { "name": "username", "label": "Username" },
    { "name": "password", "label": "Password", "kind": "password" },
    { "name": "otp", "label": "One-time code", "kind": "code" }
  ]
}
```

## After the request

End your turn after creating the request. Submitting answers, declining, or
letting the request expire queues one continuation in the original session when
it is still bound to the same host. `cancel_native_input({requestId})` only
closes the card. Requests expire after 15 minutes. A submitted answer runs next, ahead
of waiting reports and directives; a person's waiting message still goes first.
A follow-up to a restricted turn stays restricted.

On submission, the continuation receives a path to a JSON file on its execution
host. Every value is a string, so a code keeps its leading zeros. The bridge
removes the file about an hour after submission, or about five minutes after
when the form had a `code` field.

Use the values from inside a script that reads the file. Never print them, and
keep them and the file path out of chat and logs:

```bash
python3 -c 'import json,sys; v=json.load(open(sys.argv[1])); ...' <path>
```

## Where the typed text goes

- Seam writes it to the file on the agent's host and nowhere else: not the
  database, the dispatch spool, the prompt or the logs.
- Google Chat replaces the private card with a status card after submit,
  decline, cancel or expiry. The click event, with the typed text, stays in the
  Pub/Sub subscription until Seam acknowledges it. That happens once Seam has
  handled the click, whether the file was written or the write failed.
- Discord sends a modal submission once and does not queue it.

A form submitted just after a restart waits up to a minute for the host to
reconnect. One submitted while Seam is restarting is saved and continues after.
If delivery fails, the request stays open and the person can submit again.

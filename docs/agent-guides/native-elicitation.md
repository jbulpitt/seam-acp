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
The shared request card carries neither the reason nor the answers. Discord and
Google Chat carry the submission to Seam as interaction data. Use the
provider's own sign-in or the credential store for passwords, tokens and login
codes.

End your turn after creating the request. Submitting answers, declining,
cancelling with `cancel_native_input({requestId})`, or letting the request expire
queues one continuation in the original session when it is still bound to the
same host. Requests expire after 15 minutes. On submission, the continuation
receives a path to a JSON file on its execution host. The bridge removes the
file about an hour after submission. Read the file only when the task needs it,
and keep its data out of chat and logs.

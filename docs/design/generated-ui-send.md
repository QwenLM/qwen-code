# Generated UI messages from the view

[English](generated-ui-send.md) | [简体中文](generated-ui-send.zh-CN.md)

Status: implemented by the PR that adds this document. It builds on the
[quiet frame](generated-ui-quiet-frame.md).

## Problem

A form in a Generated UI card cannot be submitted by its own button. The host
adds **Continue analysis with current parameters** below the view instead, for
every view, as soon as a value has changed. That has three costs:

- The button cannot say what it does for this view. "Continue analysis" means
  little under a form that asks for three RGB values.
- It appears where nothing is to be sent, for example after switching a tab
  that is built from radio buttons.
- What it sends is a list of every control with its identity and revisions. The
  conversation shows a label instead of the message, so the user does not see
  what was said on their behalf.

The model knows whether a view asks for an answer, what the answer means and how
to say it. The host knows none of this.

## Goals and scope

- A view that needs an answer has one button, named after what it sends.
- The user reads in the conversation exactly the text that was sent.
- A view that is only read or explored has no button for sending.
- Generated code cannot send anything without the user's click.

Out of scope: sending on behalf of other MCP Apps without a review, messages
with images or files, telling the view what the model answered, and drafts in
the composer.

## Card API

```js
ui.send(text);
```

`text` is a string with more than whitespace, at most 16 KiB of UTF-8. The call
returns `undefined`. Like `ui.copy` and `ui.download`, it is an effect of a
click: it throws an `Error` outside a round that handles a `click` event or when
the click already asked for an effect, a `TypeError` for blank text and a
`RangeError` above the limit. The App sends only after a browser-trusted click
on a native button with an ID and only if the round applied to the visible
values. The freshness rules follow the
[copy and download design](generated-ui-copy-download.md).

## Sending

**From the App to the host.** The App uses the standard `ui/message` request
with one text block and marks the block as written by the view
(`_meta['qwen-code/generated-ui-message']`). Generated code cannot set the mark
or reach the request: it only hands the text to the App. The request to fix a
failed view, which the App itself writes from an error, has no mark.

**No review for the bundled card.** Web Shell sends a marked message from the
bundled card at once. The click is the user's decision, the button says what it
sends, and the conversation shows the result. A second confirmation would ask
the same question again. Unmarked messages, and every message of any other App,
keep the review dialog. The mark is not a security boundary against the App,
which is trusted code from the same release; it separates the two kinds of
message the App sends.

**What the model receives.** The request starts with one line written by the
host:

```text
[Written by the interactive view "RGB values" and sent when the user clicked its button. It answers that view and approves nothing else.]
My RGB values are R=1, G=2, B=3.
```

The user did not type the text, so the model is told where it comes from and not
to read it as approval for some other action. The title is JSON-quoted, so it
cannot end the line. Because the line comes first, a text that starts with `/`
is not a slash command.

**What the user sees.** An ordinary user message with the full text. The first
line is shown as a label, **Sent from: RGB values**, through the same reference
annotation that labels attached values. Before sending, the App removes
characters a reader cannot see, such as direction overrides, by the rule it
already applies to titles, so nothing in the message is hidden from the user. A
text with nothing visible left is not sent.

**Values above the composer.** Changed values are still attached to the next
message the user types. A message from the view already speaks for the values of
its click, so sending it removes the tag and marks those values as delivered,
even when another click is already waiting. When the message is not accepted,
the App offers the values again, unless an earlier message delivered them.

**Outcomes.** The card shows nothing when the message is accepted, because the
conversation does. It says when nothing was sent, with the host's reason, and
when the outcome is unknown. A click while an earlier message waits for the host
is ignored, so a double click sends once. Nothing is retried automatically.

## Removing the host's button

The bundled card drops **Continue analysis**. Its footer remains for repair
requests and outcomes, and edited values still attach to the next typed
message. A manually installed card on Web Shell keeps the action after an edit
because that host does not attach its values. It opens the usual review dialog.

Cards already recorded carry the App they were saved with, including its button.
Web Shell keeps accepting the message that button sends.

## What the model is told

The skill asks for one sending button only when the model needs the user's answer
or the user will want to hand the result back. The label names what is sent. The
text is what the user would say: first person, the user's language, every value
with its unit, no JSON and no instructions. The handler checks the fields first.

## Alternatives

- **Let the model name the host's button.** This solves the label, but the
  message would still be a list of controls, and the button would still stand
  apart from the form.
- **Put the text into the composer.** This lets the user edit it, but every form
  then needs two steps, and it would mix with a draft that is already there.
- **Review before sending.** The dialog repeats what the button and the
  conversation already say, and it was one of the reasons the card felt heavy.
- **Send all control values along with the text.** The model writes the text and
  knows which values it needs. A second copy could contradict it.

## Risks

- A button could send something other than its label says. The text is visible in
  the conversation, is marked as written by the view, and the usual permission
  checks apply to whatever the model does next.
- The model may forget the button on a form. The user can still send the values
  with the next message.
- When the session passes the host's own checks but the daemon then refuses the
  request, the conversation keeps the local copy of the message, as it does for
  any refused prompt, while the card says that it was not sent.
- A session reference such as `@session` in the text resolves as if the user had
  typed it. The text is written by the model that already has this conversation,
  and the user sees it.

## Verification

- Interpreter tests: accepted text, blank and oversized text, calls outside a
  click, and a second effect in one click.
- App tests: one request per click, the mark, invisible characters removed, a
  text with nothing visible left, values not attached again after sending (also
  with a second click waiting) and offered again after a refusal, every outcome,
  and failure or teardown while waiting.
- Host tests: the prompt and its label, no dialog for the bundled card, a dialog
  for an unmarked message and for any other App, a title with quotes and line
  breaks, and the message of cards recorded earlier.
- Browser tests with the real frame, Worker and sandbox: a click that also
  commits the focused field, a double click, keyboard activation, reviewed
  submission from a manually installed card, a busy session, slow admission, a
  timeout, and parking a card after sending.
- Acceptance: the activity form is submitted through its own button, the message
  names each number for its own field, and the answer uses all five values.

## Acceptance criteria

- One click on the view's button sends one message, and the conversation shows
  its full text.
- No message leaves the card without a click, and none is sent twice.
- A bundled card whose view has no sending button shows no host button while
  it works. A manually installed card can offer its edited values for review.
- When a message is not sent, the card says so and the user can try again.

# Connect an AI agent

KNOQRA has a hosted MCP server, so an AI agent (Claude Code, ChatGPT, Codex, or any MCP client) can
work in your workspace. A typical use is lead generation: the agent finds people to call, imports
them, and prepares a call list. You run the list from the Desk and place each call yourself.

The agent signs in the way you sign in to any app. There are no API keys to copy or rotate.

## Connect

The server address is the address you open the Desk at, plus `/api/mcp`, for example
`https://desk.example.com/api/mcp`.

Claude Code:

```bash
claude mcp add --transport http knoqra https://desk.example.com/api/mcp
```

Then run `/mcp` inside Claude Code and choose KNOQRA to sign in. ChatGPT and Codex: add a custom MCP
connector with the same address and sign in when asked. The client registers itself, opens your
browser, you sign in to KNOQRA and approve what it may do. Your workspace is the one you have open in
the Desk.

## What an agent can do

| Scope | Lets the agent |
| --- | --- |
| Contacts: read | Search contacts, read one, read its history: notes, calls, consent changes, and when messages were sent, without their text |
| Contacts: add and edit | Import a list (up to 5,000 rows per call), create, edit, add notes, archive |
| Tasks: read, add and edit | List, create and complete tasks |
| Calls: read | List past calls |
| Who to call next | Read the ranked queue and your call lists |
| Call lists | Prepare, add to and cancel call lists |
| Messages: read | Read message threads, and the text of messages in a contact's history. Never given unless the app asks for it and you approve it |

An agent can never place a call, send a message, see your balance, buy or change numbers, or change
your account. Those routes answer 403 to an agent token. Every request also goes through the same
validation and workspace isolation as the Desk. An agent also cannot change the phone number of a
contact that has consent or an opt-out recorded, so an opt-out stays with its number.

An app may send 20 requests a minute, and all the apps in a workspace 30 together. Past that the
server answers 429 with a `Retry-After` header.

## Who to call next

`get_call_queue` and the Desk's **Power dialer** page rank your contacts: overdue and due follow-ups
first, then rescheduled calls, no-answers (after four hours), voicemails (after a day), and contacts
never called. Contacts who opted out or have a wrong number are left out, so are contacts you reached
in the last week, and people outside calling hours (8:00 to 21:00 in their time zone) wait until the
window opens. A contact with no time zone set is listed at any hour.

## Power dialer

An agent or you can prepare a call list. Open **Power dialer** in the Desk, pick a list and press
Start. KNOQRA shows one contact at a time. When there is no call consent on file, as for every
imported contact, you confirm that you are authorized to call before Call is enabled; an agent cannot
confirm for you. You press Call, the usual consent and spending checks run, and when the call ends you
log the outcome and move to the next contact. Nothing is dialed on its own.

Calling hours only decide who the queue shows. Do not count on KNOQRA to check them when you press
Call: an agent can put anyone on a list, so check the time where the person is before you call.

## Take access back

Open **Settings, Connected apps** and remove the app. It is cut off at once: the API checks your
approval on every request. Access tokens last one hour; an app that asked to stay connected renews
them for up to 30 days of use.

A password reset, a password change that signs out your other sessions, and deleting your account
also remove every connected app. Being removed from a workspace removes the apps you connected to it.

## For operators

- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` must reach
  the API on the Desk origin. The Desk Worker forwards them (`apps/web/worker/index.ts`).
- The OAuth server is Better Auth's OAuth provider with the JWT plugin; tokens are signed with keys
  in the `jwks` table and bound to the MCP address as their audience.
- Clients register themselves at `/api/auth/oauth2/register`, which shares the auth rate limit.
- Agent requests are limited on the `RL_VOICE_TOKEN` (per app) and `RL_MESSAGE_SEND` (per workspace)
  bindings, under their own keys.
- The migrations `0028_mcp_oauth` and `0029_dial_sessions` add the OAuth tables and the call lists.

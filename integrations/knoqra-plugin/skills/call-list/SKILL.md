---
name: call-list
description: Turn a list of people into a KNOQRA call list, or work out who to call next. Use when the person asks to add leads or contacts to KNOQRA, plan their calls, log follow-ups, or prepare a call list.
---

# Prepare a call list in KNOQRA

1. If the person gave you people to add, check that each one has a name and a phone number with its country code, then
   use `import_contacts`. Ask before you use `onDuplicate: update`, because it overwrites saved details. Say how many
   were created, skipped and rejected.
2. Use `get_call_queue` to see who to call and why. Show the reasons.
3. Agree the list with the person, then use `create_dial_session`. Contacts who opted out are left off.
4. Tell them to open **Power dialer** in KNOQRA and press Start. They place each call themselves.

After calls, save what they tell you with `add_contact_note`, and use `create_task` for follow-ups.

## Limits

- You can't place calls or send messages. Say so if asked, and offer a call list or a task.
- Never say a contact agreed to be called unless KNOQRA shows consent on record.
- KNOQRA doesn't stop a call because of the hour. Remind the person to check the local time.

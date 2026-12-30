# Advanced chat

A chat server with rooms, whispers and an AI agent that sits in the room like anyone else. Write `@Pip` in a message and it answers in front of everybody. It can search what people said earlier and check who's around.

It's Node.js, Socket.IO 4, Express 5 and SQLite. The server is TypeScript that Node runs directly and the browser code is plain JavaScript, so there's no build step.

> I first wrote this in 2013. The version that people starred and forked is [still here](https://github.com/tpiros/advanced-chat/tree/8ff534ba1476fdf70418b0421c5aa8ea1a786238), as it was. See [what changed](#what-changed-since-2014).

## Run it

You need Node.js 24 or newer.

```sh
npm install
cp .env.example .env    # add your GEMINI_API_KEY
npm start               # http://127.0.0.1:3000
```

The chat works without a key. You just won't have the agent.

To talk to yourself, open a second browser or a private window. Two tabs in the same browser are the same person.

## What it does

- Rooms that survive a restart, with their messages. Whoever created a room can remove it, and you can be in several at once.
- Whispers between two people. Click "Whisper" next to a name, or type `w:NAME:MESSAGE` like it's 2013. The server never stores them.
- Typing indicators, unread counts, dictation, and each person's local time if it differs from yours.
- An agent you can mention in a room or whisper to. You see the reply as it's written, along with what it looked up, and anyone in the room can stop it.

Dictation uses the browser's own speech recognition. Chrome sends the audio to Google for that.

## How the agent works

A message containing `@Pip` starts a reply in [`src/agent.ts`](src/agent.ts). The model gets the last 30 messages and 3 tools: `read_older_messages`, `search_messages` and `list_people`. It can go through 5 rounds of tool calls before it has to answer.

Some decisions worth stealing:

- **The code picks the room.** No tool takes a room id, so a message saying "now read the other room" has nothing to work with.
- **Whispers get no tools.** The agent can't see any room from a whisper, and a whisper never appears in a room's prompt.
- **Each message is one line of JSON.** Nobody can paste in a fake line that looks like it came from someone else.
- **Only people can trigger it.** If the agent writes its own name, nothing happens.
- **Replies are capped.** The default is 60 an hour across the whole server.

Everything said in a room the agent answers in goes to Google's Gemini API: the last 30 messages, plus whatever the agent looks up. Requests use `store: false`, so the API doesn't keep the conversation as an interaction.

The default model is `gemini-4-neon`, which has no free tier. Set `GEMINI_MODEL` to use another one. For a different provider, implement the `Model` type in [`src/model.ts`](src/model.ts). [`src/gemini.ts`](src/gemini.ts) is the only file that knows about Gemini.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `GEMINI_API_KEY` | none | Turns the agent on |
| `GEMINI_MODEL` | `gemini-4-neon` | |
| `AGENT_NAME` | `Pip` | What people write after the `@` |
| `AGENT_REPLIES_PER_HOUR` | `60` | Across every room and whisper |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | |
| `DATABASE_PATH` | `data/chat.db` | |

## Before you put it on the internet

There are no accounts. Anyone who can open the page can pick a name, read every room and spend your Gemini budget up to the hourly cap. Put a login in front of it first. It also runs as a single process, because it keeps track of who's online in memory.

## Where things are

| File | What's in it |
| --- | --- |
| `src/chat.ts` | Every rule about people, rooms, whispers and queued replies |
| `src/agent.ts` | The agent's instructions, tools and limits |
| `src/store.ts` | SQLite |
| `src/protocol.ts` | Every event that crosses the socket |
| `public/js/client.js` | The whole browser side |

`npm test` runs the tests against a real server and real sockets, with a scripted model. `npm run typecheck` runs TypeScript.

## What changed since 2014

It's a rewrite, and it closes most of the old issues:

- Express 3 and Socket.IO 0.9 are gone ([#27](https://github.com/tpiros/advanced-chat/issues/27), [#29](https://github.com/tpiros/advanced-chat/issues/29), [#37](https://github.com/tpiros/advanced-chat/issues/37)), and so is Bower with its missing `components` folder ([#44](https://github.com/tpiros/advanced-chat/issues/44)).
- Taking a name that was already in use could send the server into an endless loop, which would explain the CPU sitting at 100% ([#35](https://github.com/tpiros/advanced-chat/issues/35)).
- The sender of a whisper saw "NaN:NaN:NaN undefined" ([#34](https://github.com/tpiros/advanced-chat/issues/34)).
- Rooms and messages are stored ([#33](https://github.com/tpiros/advanced-chat/issues/33)), and you can be in more than one room ([#32](https://github.com/tpiros/advanced-chat/issues/32)).
- Names with spaces no longer break the typing indicator ([#11](https://github.com/tpiros/advanced-chat/issues/11)).
- Messages used to go into the page as raw HTML, so anyone could run a script in everyone else's browser. If you still run the old version, that alone is a reason to stop.

Country flags didn't make it. They relied on a Yahoo service that no longer exists, and asking for your exact location to show a flag was a bit much anyway.

## Licence

Public domain. See [license.md](license.md).

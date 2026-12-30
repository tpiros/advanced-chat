# Working on this repo

Run `npm test` and `npm run typecheck` before you call a change done. The tests need no API key and no network.

## Rules the code can't show you

- No build step. Node runs `src/*.ts` directly, so use erasable TypeScript only (no enums, no parameter properties) and `.ts` in import paths. Files in `public/` are served as they are.
- Keep dependencies out unless there's no reasonable way without one. People read this repo to learn how a chat works.
- `src/chat.ts` treats every payload as hostile. Validate it there and throw `Refusal` with a message a person can act on.
- In the browser, text only reaches the page through `el()`, which uses `textContent` and `append`. Never use `innerHTML`.
- Agent tools must not accept a room id. The room comes from the message that triggered the reply.
- Whispers are never stored, never logged and never added to a room's prompt.
- Agent messages must never trigger the agent.
- Only `src/gemini.ts` may import `@google/genai`. Look up its types in `node_modules/@google/genai/dist/genai.d.ts`, because the API changes often.
- Changing an event means changing `src/protocol.ts` first, then the server, then `public/js/client.js`, which isn't type-checked.

## Testing the agent

Use `scriptedModel()` in `test/helpers.ts` to play back model turns and inspect the prompt and tool results it received.

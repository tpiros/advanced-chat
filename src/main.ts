import type { AddressInfo } from 'node:net';
import { createApp } from './app.ts';
import { gemini } from './gemini.ts';

const { env } = process;
const apiKey = env.GEMINI_API_KEY;
const model = env.GEMINI_MODEL || 'gemini-4-neon';
const name = env.AGENT_NAME || 'Pip';
const repliesPerHour = Number(env.AGENT_REPLIES_PER_HOUR || 60);
if (!Number.isInteger(repliesPerHour) || repliesPerHour < 0) throw new Error('AGENT_REPLIES_PER_HOUR must be a whole number');

const app = createApp({
  databasePath: env.DATABASE_PATH || 'data/chat.db',
  agent: apiKey ? { name, model: gemini(apiKey, model), repliesPerHour } : null,
});

app.http.listen(Number(env.PORT || 3000), env.HOST || '127.0.0.1', () => {
  const { address, port } = app.http.address() as AddressInfo;
  console.log(`Chat is running on http://${address}:${port}`);
  console.log(apiKey ? `${name} is in the room, using ${model}.` : 'No GEMINI_API_KEY, so the agent is off.');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}

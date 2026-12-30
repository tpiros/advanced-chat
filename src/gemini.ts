import { GoogleGenAI, type Interactions } from '@google/genai';
import type { Model, ToolCall } from './model.ts';

type Step = Interactions.Step;

/**
 * Gemini over the Interactions API. `store: false` keeps the conversation off
 * Google's servers, so we resend every step ourselves, thought signatures included.
 */
export function gemini(apiKey: string, model: string): Model {
  const ai = new GoogleGenAI({ apiKey });

  return ({ system, prompt, tools }) => {
    const history: Step[] = [{ type: 'user_input', content: [{ type: 'text', text: prompt }] }];

    return {
      async *turn(results, signal) {
        for (const { call, result, failed } of results) {
          history.push({ type: 'function_result', call_id: call.id, name: call.name, result, is_error: failed });
        }

        const stream = await ai.interactions.create(
          {
            model,
            system_instruction: system,
            input: history,
            tools: tools.map((tool) => ({ type: 'function' as const, ...tool })),
            generation_config: { max_output_tokens: 4096, thinking_level: 'low' },
            store: false,
            stream: true,
          },
          { signal },
        );

        const steps = new Map<number, Step>();
        const args = new Map<number, string>();
        let completed = false;

        for await (const event of stream) {
          if (event.event_type === 'step.start') {
            steps.set(event.index, structuredClone(event.step));
            if (event.step.type === 'model_output') {
              for (const part of event.step.content ?? []) if (part.type === 'text') yield part.text;
            }
          } else if (event.event_type === 'step.delta') {
            const step = steps.get(event.index);
            const { delta } = event;
            if (delta.type === 'text' && step?.type === 'model_output') {
              step.content ??= [];
              const last = step.content.at(-1);
              if (last?.type === 'text') last.text += delta.text;
              else step.content.push({ type: 'text', text: delta.text });
              yield delta.text;
            } else if (delta.type === 'arguments_delta') {
              args.set(event.index, (args.get(event.index) ?? '') + (delta.arguments ?? ''));
            } else if (delta.type === 'thought_signature' && step?.type === 'thought') {
              step.signature = (step.signature ?? '') + (delta.signature ?? '');
            }
          } else if (event.event_type === 'error') {
            throw new Error(`Gemini: ${event.error?.message ?? 'the stream failed'}`);
          } else if (event.event_type === 'interaction.completed') {
            completed = true;
          }
        }
        if (!completed) throw new Error('Gemini: the stream ended early');

        const calls: ToolCall[] = [];
        for (const [index, step] of [...steps].sort(([a], [b]) => a - b)) {
          if (step.type === 'function_call') {
            const json = args.get(index);
            if (json) step.arguments = JSON.parse(json);
            calls.push({ id: step.id, name: step.name, args: step.arguments ?? {} });
          }
          history.push(step);
        }
        return calls;
      },
    };
  };
}

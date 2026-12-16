import { AIMessage, HumanMessage } from '@langchain/core/messages';

/**
 * Scripted fake chat models for tests and offline e2e (AGENT_STUB=1).
 * Duck-types the sliver of BaseChatModel the graph uses: bindTools, invoke,
 * stream. Keeps Groq out of the test path entirely.
 */
export type StubScript = {
  intent?: string;
  args?: Record<string, unknown>;
  answer?: string;
};

function stubRouter(script: StubScript) {
  const seen: any[][] = [];
  return {
    _lastMessages: seen,
    bindTools(_tools: unknown[], _opts?: unknown) {
      return this;
    },
    async invoke(messages: BaseMessageLike[]) {
      seen.push(messages);
      return new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'route',
            args: { query: undefined, ...script.args, intent: script.intent ?? 'smalltalk' },
            id: `stub-route-${Date.now()}`,
            type: 'tool_call',
          },
        ],
      });
    },
  };
}

function stubAnswer(script: StubScript) {
  const seen: BaseMessageLike[][] = [];
  return {
    _lastMessages: seen,
    async invoke(messages: BaseMessageLike[]) {
      seen.push(messages);
      return new AIMessage(script.answer ?? 'Let me find something for you.');
    },
    async *stream(messages: BaseMessageLike[]) {
      seen.push(messages);
      const content = script.answer ?? 'Let me find something for you.';
      // split into 6 chunks to exercise accumulation like real token streaming
      const size = Math.max(1, Math.ceil(content.length / 6));
      for (let i = 0; i < content.length; i += size) {
        await Promise.resolve();
        yield new AIMessage({ content: content.slice(i, i + size) });
      }
    },
  };
}

type BaseMessageLike = { content: string; role?: string } | HumanMessage | AIMessage;

export function createStubModels(script: StubScript = {}) {
  return {
    router: stubRouter(script),
    answer: stubAnswer(script),
  };
}
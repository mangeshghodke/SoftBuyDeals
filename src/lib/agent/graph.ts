import { Annotation, END, START, StateGraph, type BaseChatModel } from '@langchain/langgraph';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatGroq } from '@langchain/groq';
import { ANSWER_SYSTEM_PROMPT, ROUTER_SYSTEM_PROMPT, ROUTER_TOOLS } from './prompts';
import type { AgentToolImpls } from './tools';
import type { PublicProduct } from './public';

const ROUTER_MODEL = 'openai/gpt-oss-20b';
const ANSWER_MODEL = 'openai/gpt-oss-120b';

/**
 * The two production models, both on Groq's free tier. Router is cheap/fast
 * (classification), answer streams (temperature for a natural tone). Model
 * tool-calling validated against Groq for both on 2026-12-16.
 */
export function createGroqModels(apiKey: string): { router: BaseChatModel; answer: BaseChatModel } {
  const router = new ChatGroq({ apiKey, model: ROUTER_MODEL, temperature: 0 });
  const answer = new ChatGroq({ apiKey, model: ANSWER_MODEL, temperature: 0.4, streaming: true });
  return { router: router as unknown as BaseChatModel, answer: answer as unknown as BaseChatModel };
}

/**
 * Graph state: the conversation, plus the shopping slots the router fills and
 * the products tools found. `products` is what the API returns to the client -
 * and it only ever contains real tool results, never LLM text.
 */
export const AgentState = Annotation.Root({
  messages: Annotation<BaseMessage[]>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
  intent: Annotation<string | undefined>,
  args: Annotation<Record<string, unknown> | undefined>,
  products: Annotation<PublicProduct[]>({
    reducer: (_left, right) => right,
    default: () => [],
  }),
});

export type AgentGraphDeps = {
  routerModel: BaseChatModel;
  answerModel: BaseChatModel;
  checkpointer?: any;
};

type RouterArgs = {
  intent: string;
  query?: string;
  category?: string;
  maxBudget?: number;
  ids?: string[];
};

/**
 * Builds the shopping-assistant graph: router classifies, one of four branch
 * nodes fetches (or skips) product data, the answer node writes the reply.
 */
export function buildAgentGraph(deps: AgentGraphDeps, tools: AgentToolImpls) {
  const { routerModel, answerModel, checkpointer } = deps;

  async function router(state: typeof AgentState.State) {
    const bound = routerModel.bindTools(ROUTER_TOOLS as any, { tool_choice: 'route' });
    const res = (await bound.invoke([
      { role: 'system', content: ROUTER_SYSTEM_PROMPT },
      ...state.messages,
    ])) as AIMessage;
    const call = (res.tool_calls ?? [])[0];
    const decision = (call?.args ?? {}) as RouterArgs;
    console.log('ROUTERDBG', JSON.stringify({ intent: decision.intent, query: decision.query, category: decision.category, maxBudget: decision.maxBudget, ids: decision.ids }));
    return { intent: decision.intent || 'smalltalk', args: decision };
  }

  async function recommend(state: typeof AgentState.State) {
    const args = (state.args ?? {}) as RouterArgs;
    // The last user message is the original visitor text; the router may have
    // stripped "under 2000" out of the keywords, so pass it through for the
    // budget fallback in tools.ts.
    const last = state.messages[state.messages.length - 1];
    const originalMessage = typeof last?.content === 'string' ? last.content : '';
    console.log('RECOMMDBG', JSON.stringify({ argsMaxBudget: args.maxBudget, typeofMaxBudget: typeof args.maxBudget, originalMessage, query: args.query }));
    const products = await tools.searchProducts({
      query: args.query,
      category: args.category,
      maxBudget: typeof args.maxBudget === 'number' ? args.maxBudget : undefined,
      originalMessage,
    });
    return { products };
  }

  async function compare(state: typeof AgentState.State) {
    const args = (state.args ?? {}) as RouterArgs;
    // On a first turn the router can't know ids, resolve them via search.
    let ids = args.ids ?? [];
    if (ids.length === 0 && args.query) {
      const matches = await tools.searchProducts({ query: args.query });
      ids = matches.map((p) => p.id);
    }
    const products = await tools.compareProducts(ids);
    return { products };
  }

  async function productDetail(state: typeof AgentState.State) {
    const args = (state.args ?? {}) as RouterArgs;
    const id = args.ids?.[0];
    // Fall back to the best search match when no id was extracted. Only the
    // single best match is kept here (unlike recommend, detail is one product).
    const product = id
      ? await tools.getProductDetails(id)
      : (await tools.searchProducts({ query: args.query }))[0] ?? null;
    return { products: product ? [product] : [] };
  }

  async function smalltalk(_state: typeof AgentState.State) {
    return { products: [] as PublicProduct[] };
  }

  async function answer(state: typeof AgentState.State) {
    let content = '';
    // Grounding context: the tool results travel as a dedicated final user
    // message so history stays a clean conversation (no protocol JSON
    // leaking into the transcript the visitor sees on reload).
    const grounding = state.products.length
      ? `Tool results, discuss ONLY these products, with their links:\n${JSON.stringify(state.products)}`
      : 'Tool results: no products were found for the request.';
    const stream = await answerModel.stream([
      { role: 'system', content: ANSWER_SYSTEM_PROMPT },
      ...state.messages,
      { role: 'user', content: grounding },
    ]);
    for await (const chunk of stream) {
      content += String((chunk as AIMessage).content ?? '');
    }
    return { messages: [new AIMessage(content.trim())] };
  }

  function routeKey(state: typeof AgentState.State): string {
    // state.intent uses the router's enum (snake_case); node names are camelCase.
    switch (state.intent) {
      case 'recommend':
        return 'recommend';
      case 'compare':
        return 'compare';
      case 'product_detail':
        return 'productDetail';
      default:
        return 'smalltalk';
    }
  }

  const graph = new StateGraph(AgentState);
  graph.addNode('router', router);
  graph.addNode('recommend', recommend);
  graph.addNode('compare', compare);
  graph.addNode('productDetail', productDetail);
  graph.addNode('smalltalk', smalltalk);
  graph.addNode('answer', answer);
  graph.addEdge(START, 'router');
  graph.addConditionalEdges('router', routeKey, {
    recommend: 'recommend',
    compare: 'compare',
    productDetail: 'productDetail',
    smalltalk: 'smalltalk',
  });
  graph.addEdge('recommend', 'answer');
  graph.addEdge('compare', 'answer');
  graph.addEdge('productDetail', 'answer');
  graph.addEdge('smalltalk', 'answer');
  graph.addEdge('answer', END);
  return graph.compile(checkpointer ? { checkpointer } : undefined);
}
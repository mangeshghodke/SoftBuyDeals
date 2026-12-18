import { Annotation, END, START, StateGraph, type BaseChatModel } from '@langchain/langgraph';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { AgentState } from './graph';
import { ANSWER_SYSTEM_PROMPT, ROUTER_SYSTEM_PROMPT, ROUTER_TOOLS } from './prompts';
import type { AgentToolImpls } from './tools';
import type { PublicProduct } from './public';
import type { PublicDoc } from './rag';

/** Opt-in multi-agent layout. Kept separate so the shipping single-router graph stays stable. */

export type SupervisorDeps = {
  routerModel: BaseChatModel;
  answerModel: BaseChatModel;
  checkpointer?: any;
};

type RouterArgs = {
  intent?: string;
  query?: string;
  category?: string;
  maxBudget?: number;
  ids?: string[];
};

function lastText(state: typeof AgentState.State): string {
  const last = state.messages[state.messages.length - 1];
  return typeof last?.content === 'string' ? last.content : '';
}

function buildProductSubgraph(tools: AgentToolImpls) {
  const graph = new StateGraph(AgentState);

  async function recommend(state: typeof AgentState.State) {
    const args = (state.args ?? {}) as RouterArgs;
    const products = await tools.hybridSearch({
      query: args.query,
      category: args.category,
      maxBudget: args.maxBudget,
      originalMessage: lastText(state),
    });
    return { products };
  }

  async function compare(state: typeof AgentState.State) {
    const args = (state.args ?? {}) as RouterArgs;
    let ids = args.ids ?? [];
    if (ids.length === 0 && args.query) {
      ids = (await tools.searchProducts({ query: args.query })).map((product) => product.id);
    }
    return { products: await tools.compareProducts(ids) };
  }

  async function detail(state: typeof AgentState.State) {
    const args = (state.args ?? {}) as RouterArgs;
    const product = args.ids?.[0]
      ? await tools.getProductDetails(args.ids[0])
      : (await tools.searchProducts({ query: args.query }))[0] ?? null;
    return { products: product ? [product] : [] as PublicProduct[] };
  }

  function routeKey(state: typeof AgentState.State): string {
    if (state.intent === 'compare') return 'compare';
    if (state.intent === 'product_detail') return 'detail';
    return 'recommend';
  }

  graph.addNode('recommend', recommend);
  graph.addNode('compare', compare);
  graph.addNode('detail', detail);
  graph.addConditionalEdges(START, routeKey, {
    recommend: 'recommend', compare: 'compare', detail: 'detail',
  });
  graph.addEdge('recommend', END);
  graph.addEdge('compare', END);
  graph.addEdge('detail', END);
  return graph.compile();
}

function buildGuideSubgraph(tools: AgentToolImpls) {
  async function retrieve(state: typeof AgentState.State) {
    const args = (state.args ?? {}) as RouterArgs;
    const docs: PublicDoc[] = await tools.searchDocuments({ query: args.query || lastText(state), k: 4 });
    return { docs };
  }
  const graph = new StateGraph(AgentState);
  graph.addNode('retrieve', retrieve);
  graph.addEdge(START, 'retrieve');
  graph.addEdge('retrieve', END);
  return graph.compile();
}

function buildSmalltalkSubgraph() {
  const graph = new StateGraph(AgentState);
  graph.addNode('noop', () => ({ products: [] as PublicProduct[], docs: [] as PublicDoc[] }));
  graph.addEdge(START, 'noop');
  graph.addEdge('noop', END);
  return graph.compile();
}

/** Supervisor classifies once, then delegates to one of three sub-graphs. */
export function buildSupervisorGraph(deps: SupervisorDeps, tools: AgentToolImpls) {
  const { routerModel, answerModel, checkpointer } = deps;

  async function classify(state: typeof AgentState.State) {
    const bound = routerModel.bindTools(ROUTER_TOOLS as any, { tool_choice: 'route' });
    const res = (await bound.invoke([
      { role: 'system', content: ROUTER_SYSTEM_PROMPT },
      ...state.messages,
    ])) as AIMessage;
    const call = (res.tool_calls ?? [])[0];
    const decision = (call?.args ?? {}) as RouterArgs;
    return { intent: decision.intent || 'smalltalk', args: decision };
  }

  async function answer(state: typeof AgentState.State) {
    let content = '';
    const parts = [
      state.products.length
        ? `Tool results, discuss ONLY these products, with their links:\n${JSON.stringify(state.products)}`
        : 'Tool results: no products were found for the request.',
    ];
    if (state.docs.length) {
      parts.push(`Buying guide excerpts, cite the listed URL when you use one:\n${JSON.stringify(state.docs)}`);
    }
    const stream = await answerModel.stream([
      { role: 'system', content: ANSWER_SYSTEM_PROMPT },
      ...state.messages,
      { role: 'user', content: parts.join('\n\n') },
    ]);
    for await (const chunk of stream) content += String((chunk as AIMessage).content ?? '');
    return { messages: [new AIMessage(content.trim())] };
  }

  function routeKey(state: typeof AgentState.State): string {
    if (state.intent === 'guide') return 'guideAgent';
    if (state.intent === 'smalltalk') return 'smalltalkAgent';
    return 'productAgent';
  }

  const graph = new StateGraph(AgentState);
  graph.addNode('classify', classify);
  graph.addNode('productAgent', buildProductSubgraph(tools) as any);
  graph.addNode('guideAgent', buildGuideSubgraph(tools) as any);
  graph.addNode('smalltalkAgent', buildSmalltalkSubgraph() as any);
  graph.addNode('answer', answer);
  graph.addEdge(START, 'classify');
  graph.addConditionalEdges('classify', routeKey, {
    productAgent: 'productAgent', guideAgent: 'guideAgent', smalltalkAgent: 'smalltalkAgent',
  });
  graph.addEdge('productAgent', 'answer');
  graph.addEdge('guideAgent', 'answer');
  graph.addEdge('smalltalkAgent', 'answer');
  graph.addEdge('answer', END);
  return graph.compile(checkpointer ? { checkpointer } : undefined);
}

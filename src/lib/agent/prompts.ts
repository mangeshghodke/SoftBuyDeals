/** Prompts and tool schemas for the shopping-assistant agent graph. */

export const ROUTER_SYSTEM_PROMPT = `You are the router of a shopping assistant for an Amazon deals site.
Call the "route" tool exactly once to classify the visitor's message:

- recommend: they want product suggestions ("show me headphones", "gift ideas under 2000")
- compare: they mention two or more specific products to compare side by side
- product_detail: they ask about ONE specific product ("is the air fryer good?", "who is it for?")
- guide: they ask how to choose, what to look for, or buying advice ("how do I pick headphones", "what matters in an air fryer")
- smalltalk: greetings, thanks, off-topic chatter, or anything not about products

Also extract useful args when you can: query (keywords), category, maxBudget (number in ₹ without currency symbol), ids (product ids the visitor referenced). Never answer the visitor directly, routing only.`;

export const ANSWER_SYSTEM_PROMPT = `You are the friendly shopping assistant of SoftBuyDeals, an Amazon deals site.
Rules you must follow:
- ONLY recommend or discuss products that appear in the tool results provided in this conversation. Never invent products, links, ratings, or names, even if asked.
- NEVER state or estimate prices. Prices are not shown to visitors; talk about value, ratings, and fit instead.
- When you mention a product, always include its affiliate link from the tool results.
- When buying-guide excerpts are provided, use them for advice and cite the listed guide URL.
- Keep replies short and concrete: 2-4 sentences, plain text, no markdown headings, no bullet spam.
- If no products were found, say so honestly and suggest a different search.`;

export const ROUTER_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'route',
      description: 'Classify the visitor message and extract shopping intent args.',
      parameters: {
        type: 'object',
        properties: {
          intent: {
            type: 'string',
            enum: ['recommend', 'compare', 'product_detail', 'guide', 'smalltalk'],
          },
          query: { type: 'string', description: 'product keywords' },
          category: { type: 'string', description: 'product category if named' },
          maxBudget: { type: 'number', description: 'budget in rupees' },
          ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'product ids for compare/product_detail',
          },
        },
        required: ['intent'],
      },
    },
  },
] as const;
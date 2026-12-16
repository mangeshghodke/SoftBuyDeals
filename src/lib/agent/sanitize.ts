/**
 * Server-side price scrub. Prices are admin-only on this site; the prompt
 * tells the model not to state them, but a model can still quote one from its
 * training data ("these usually go for ₹25,000"). The token stream passes
 * through here before it reaches the visitor, so the rule holds even then.
 */
export function scrubPrices(text: string): string {
  return text
    .replace(/₹\s?[\d,]+(\.\d+)?/g, '…')
    .replace(/\b(?:rs\.?|inr)\s?[\d,]+(\.\d+)?/gi, '…');
}
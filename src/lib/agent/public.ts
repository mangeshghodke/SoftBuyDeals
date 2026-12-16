import type { Product } from '../db';

/**
 * The product shape the recommendation agent is allowed to expose publicly.
 * Prices (price/originalPrice) are deliberately absent: this site hides them
 * publicly. Tools may use prices internally for ranking/filtering — this type
 * is the only thing that crosses into the API response and the UI.
 */
export type PublicProduct = {
  id: string;
  title: string;
  category: string;
  rating: string;
  imageUrl: string;
  affiliateUrl: string;
  coupon: string;
};

/** Projects a full Product onto the public shape (no prices, no amazon url, no review). */
export function getPublicProduct(p: Product): PublicProduct {
  return {
    id: p.id,
    title: p.title,
    category: p.category,
    rating: p.rating,
    imageUrl: p.imageUrl,
    affiliateUrl: p.affiliateUrl,
    coupon: p.coupon,
  };
}
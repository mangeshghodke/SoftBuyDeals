import { describe, expect, test } from 'vitest';
import type { Product } from '../../../src/lib/db';
import { getPublicProduct } from '../../../src/lib/agent/public';

const fullProduct: Product = {
  id: 'abc12345',
  title: 'Sony WH-1000XM5 Wireless Headphones',
  price: '₹ 29,990',
  originalPrice: '₹ 34,990',
  imageUrl: 'https://m.media-amazon.com/images/I/71.jpg',
  imageUrl2: '',
  imageUrl3: '',
  amazonUrl: 'https://www.amazon.in/dp/B0ABC',
  affiliateUrl: 'https://www.amazon.in/dp/B0ABC?tag=softbuydeals-21',
  description: 'Industry-leading noise canceling headphones.',
  rating: '4.6 out of 5.0',
  category: 'Electronics',
  coupon: '10% bank cashback',
  review: 'Best in class for travel.',
  createdAt: '2026-12-16T00:00:00.000Z',
};

describe('getPublicProduct', () => {
  test('returns only the public fields of a product', () => {
    const result = getPublicProduct(fullProduct);

    expect(result).toEqual({
      id: 'abc12345',
      title: 'Sony WH-1000XM5 Wireless Headphones',
      category: 'Electronics',
      rating: '4.6 out of 5.0',
      imageUrl: 'https://m.media-amazon.com/images/I/71.jpg',
      affiliateUrl: 'https://www.amazon.in/dp/B0ABC?tag=softbuydeals-21',
      coupon: '10% bank cashback',
    });
  });

  test('excludes prices, description, amazon url and metadata', () => {
    const result = getPublicProduct(fullProduct) as Record<string, unknown>;
    const keys = Object.keys(result);

    expect(keys).not.toContain('price');
    expect(keys).not.toContain('originalPrice');
    expect(keys).not.toContain('description');
    expect(keys).not.toContain('amazonUrl');
    expect(keys).not.toContain('createdAt');
    expect(keys).not.toContain('imageUrl2');
    expect(keys).not.toContain('imageUrl3');
  });

  test('keeps empty strings for absent optional fields', () => {
    const bare = { ...fullProduct, coupon: '', review: '', imageUrl: '' };
    const result = getPublicProduct(bare);

    expect(result.coupon).toBe('');
    expect(result.imageUrl).toBe('');
  });
});
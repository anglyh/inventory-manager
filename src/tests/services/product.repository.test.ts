import { beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../../db/index.js';
import ProductRepository from '../../repositories/product.repository.js';
import { listProductPaginationSchema } from '../../schemas/product.schema.js';

vi.mock('../../db/index.js', () => ({ query: vi.fn(), getClient: vi.fn() }));

const repo = new ProductRepository();
const categoryId = '550e8400-e29b-41d4-a716-446655440000';

describe('Product list category filter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('filters by category ids and products without category in one OR group', async () => {
    const { categoryId: filter } = listProductPaginationSchema.parse({ categoryId: `${categoryId},none` });
    expect(listProductPaginationSchema.safeParse({ categoryId: 'Bebidas' }).success).toBe(false);

    vi.mocked(query).mockResolvedValueOnce({ rows: [] } as never);
    await repo.listAll({ storeId: 's1', ...filter, limit: 12, offset: 0 });

    const sql = vi.mocked(query).mock.calls[0]?.[0] ?? '';
    expect(sql).toContain('(p.category_id = ANY($2::uuid[]) OR p.category_id IS NULL)');
    expect(vi.mocked(query).mock.calls[0]?.[1]).toEqual(['s1', [categoryId], 12, 0]);
  });

  it('lists only products at or below their minimum stock when stock=low', async () => {
    const { stock } = listProductPaginationSchema.parse({ stock: 'low' });
    vi.mocked(query).mockResolvedValueOnce({ rows: [] } as never).mockResolvedValueOnce({ rows: [{ count: '0' }] } as never);
    await repo.listAll({ storeId: 's1', lowStock: stock === 'low', limit: 12, offset: 0 });
    await repo.count({ storeId: 's1', lowStock: stock === 'low' });

    for (const [sql] of vi.mocked(query).mock.calls) {
      expect(sql).toContain('p.stock <= p.min_stock');
    }
  });

  it('orders products by sale_price, cost, or stock when sort is provided', async () => {
    vi.mocked(query).mockResolvedValue({ rows: [] } as never);
    await repo.listAll({ storeId: 's1', sort: 'price_asc', limit: 12, offset: 0 });
    await repo.listAll({ storeId: 's1', sort: 'price_desc', limit: 12, offset: 0 });
    await repo.listAll({ storeId: 's1', sort: 'cost_asc', limit: 12, offset: 0 });
    await repo.listAll({ storeId: 's1', sort: 'cost_desc', limit: 12, offset: 0 });
    await repo.listAll({ storeId: 's1', sort: 'stock_asc', limit: 12, offset: 0 });
    await repo.listAll({ storeId: 's1', sort: 'stock_desc', limit: 12, offset: 0 });

    expect(vi.mocked(query).mock.calls[0]?.[0]).toContain('ORDER BY p.sale_price ASC, p.name ASC');
    expect(vi.mocked(query).mock.calls[1]?.[0]).toContain('ORDER BY p.sale_price DESC, p.name ASC');
    expect(vi.mocked(query).mock.calls[2]?.[0]).toContain('ORDER BY COALESCE(p.unit_cost_avg, 0) ASC, p.name ASC');
    expect(vi.mocked(query).mock.calls[3]?.[0]).toContain('ORDER BY COALESCE(p.unit_cost_avg, 0) DESC, p.name ASC');
    expect(vi.mocked(query).mock.calls[4]?.[0]).toContain('ORDER BY p.stock ASC, p.name ASC');
    expect(vi.mocked(query).mock.calls[5]?.[0]).toContain('ORDER BY p.stock DESC, p.name ASC');
  });
});

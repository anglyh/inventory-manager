import { describe, expect, it, vi } from "vitest";
import ProductService from '../../services/product.service.js';
import { NotFoundError } from '../../errors/app.error.js';
import type { Product, ProductWithStock } from '../../models/product.model.js';
import { mockProductRepo } from './mockProductRepo.js';
vi.mock('../../db/transactions.js', () => ({ withTransaction: (fn: (client: unknown) => unknown) => fn({}) }));

export const fakeProductWithStock: ProductWithStock = {
  id: 'product-123',
  storeId: 'user-456',
  name: 'Jabón de manos',
  salePrice: '5.50',
  barcode: null,
  barcodes: [],
  unitCostAvg: '3.00',
  minStock: 10,
  categoryId: 'cat-789',
  createdAt: new Date('2025-01-01'),
  isActive: true,
  stock: 25,
};

export const fakeDeactivatedProduct: Product = {
  id: 'product-123',
  storeId: 'user-456',
  name: 'Jabón de manos',
  salePrice: '5.50',
  barcode: null,
  barcodes: [],
  unitCostAvg: '3.00',
  minStock: 10,
  categoryId: 'cat-789',
  createdAt: new Date('2025-01-01'),
  isActive: false,
};

describe('ProductService', () => {
  it('it should throw NotFoundError if product does not exist', async () => {
    vi.mocked(mockProductRepo.deactivate).mockRejectedValueOnce(new NotFoundError())
    const service = new ProductService(mockProductRepo)
    await expect(service.deactivate('store', 'false-id')).rejects.toThrow(NotFoundError)
  })
})

describe('ProductService.listAll', () => {
  it('')
})

describe('ProductService.deactivate', () => {
  it('it should deactivate the product', async () => {
    vi.mocked(mockProductRepo.findById).mockResolvedValue(fakeProductWithStock)
    vi.mocked(mockProductRepo.deactivate).mockClear().mockResolvedValue(undefined)

    const service = new ProductService(mockProductRepo)
    await service.deactivate(fakeProductWithStock.storeId, fakeProductWithStock.id)

    expect(mockProductRepo.deactivate).toHaveBeenCalledWith(fakeProductWithStock.storeId, fakeProductWithStock.id)
    expect(mockProductRepo.deactivate).toHaveBeenCalledTimes(1)
  })
})

describe('ProductService.update', () => {
  it('it should update the product correctly', async () => {
    vi.mocked(mockProductRepo.findForStore).mockResolvedValue(fakeProductWithStock)
    vi.mocked(mockProductRepo.update).mockResolvedValue(fakeDeactivatedProduct)

    const service = new ProductService(mockProductRepo)
    const updatedProduct = await service.update(fakeDeactivatedProduct.storeId, fakeDeactivatedProduct.id, {
      name: fakeDeactivatedProduct.name, salePrice: Number(fakeDeactivatedProduct.salePrice), categoryId: null,
    })
    expect(updatedProduct).toEqual(fakeDeactivatedProduct)
  })
})

describe('ProductService.bulkCreate', () => {
  it('creates new products, auto-creates missing categories, and skips duplicates', async () => {
    vi.mocked(mockProductRepo.findExistingNamesAndBarcodes).mockResolvedValueOnce({
      names: new Set(['agua mineral']),
      barcodes: new Set(['7501030300050']),
    });
    vi.mocked(mockProductRepo.findCategoriesByStore).mockResolvedValueOnce([
      { id: 'cat-1', name: 'Bebidas' },
    ]);
    vi.mocked(mockProductRepo.createCategory).mockResolvedValueOnce({ id: 'cat-2', name: 'Snacks' });
    vi.mocked(mockProductRepo.create).mockReset();
    vi.mocked(mockProductRepo.create)
      .mockResolvedValueOnce({ ...fakeProductWithStock, id: 'p-1', name: 'Jugo de naranja' })
      .mockResolvedValueOnce({ ...fakeProductWithStock, id: 'p-2', name: 'Galletas de soda' });

    const service = new ProductService(mockProductRepo);
    const result = await service.bulkCreate('store-1', {
      createMissingCategories: true,
      products: [
        { row: 2, name: 'Agua mineral', salePrice: 2.5, minStock: 5 },
        { row: 3, name: 'Jugo de naranja', salePrice: 3.5, minStock: 10, categoryName: 'bebidas' },
        { row: 4, name: 'Galletas de soda', salePrice: 1.5, minStock: 0, categoryName: 'Snacks', barcode: '11111111' },
        { row: 5, name: 'Galletas de soda', salePrice: 1.5, minStock: 0 },
        { row: 6, name: 'Otro producto', salePrice: 4.0, minStock: 0, barcode: '7501030300050' },
      ],
    });

    expect(result.createdCount).toBe(2);
    expect(result.skippedCount).toBe(3);
    expect(result.errorCount).toBe(0);
    expect(result.createdCategories).toEqual(['Snacks']);
    expect(result.results.map(r => [r.row, r.status])).toEqual([
      [2, 'skipped'],
      [3, 'created'],
      [4, 'created'],
      [5, 'skipped'],
      [6, 'skipped'],
    ]);
  });
});

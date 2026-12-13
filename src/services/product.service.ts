import type { Product, ProductListItem, ProductSearchItem } from '../models/product.model.js';
import type { IProductRepository } from '../interfaces/repositories/product.repository.interface.js';
import type { IProductService, ListProductFilters } from '../interfaces/services/product.service.interface.js';
import { NotFoundError } from '../errors/app.error.js';
import type { PaginatedResult } from '../types/api.types.js';
import { withTransaction } from '../db/transactions.js';
import type {
  BulkCreateProductResultItem,
  BulkCreateProductsDTO,
  BulkCreateProductsResult,
  CreateProductDTO,
  UpdateProductDTO,
} from '../schemas/product.schema.js';

export default class ProductService implements IProductService {
  constructor(private productRepo: IProductRepository) { }

  async create(storeId: string, data: CreateProductDTO): Promise<Product> {
    return withTransaction(async client => {
      if (data.categoryId && !await this.productRepo.categoryBelongsToStore(storeId, data.categoryId, client)) {
        throw new NotFoundError('La categoría no existe');
      }
      return this.productRepo.create(storeId, data, client);
    });
  }

  async addBarcode(storeId: string, productId: string, barcode: string) {
    return withTransaction(async client => this.productRepo.addBarcode(storeId, productId, barcode, client));
  }

  /**
   * Crea productos en lote (importación CSV/Excel) dentro de una transacción.
   * Omite duplicados por nombre o código de barras (en la tienda o repetidos en el mismo lote)
   * y puede crear automáticamente las categorías faltantes indicadas por nombre.
   */
  async bulkCreate(storeId: string, data: BulkCreateProductsDTO): Promise<BulkCreateProductsResult> {
    return withTransaction(async client => {
      const { names: existingNames, barcodes: existingBarcodes } =
        await this.productRepo.findExistingNamesAndBarcodes(storeId, client);
      const storeCategories = await this.productRepo.findCategoriesByStore(storeId, client);

      const categoryIds = new Set(storeCategories.map(c => c.id));
      const categoryByName = new Map(storeCategories.map(c => [c.name.trim().toLowerCase(), c]));
      const seenBatchNames = new Set<string>();
      const seenBatchBarcodes = new Set<string>();
      const createdCategories: string[] = [];
      const results: BulkCreateProductResultItem[] = [];

      let createdCount = 0;
      let skippedCount = 0;
      let errorCount = 0;

      const supportsSavepoints = typeof client?.query === 'function';

      for (let i = 0; i < data.products.length; i++) {
        const item = data.products[i]!;
        const row = item.row ?? i + 1;
        const normalizedName = item.name.trim();
        const nameKey = normalizedName.toLowerCase();
        const cleanedBarcode = item.barcode?.trim() || undefined;

        if (existingNames.has(nameKey)) {
          skippedCount++;
          results.push({ row, name: normalizedName, status: 'skipped', reason: 'Ya existe un producto con ese nombre' });
          continue;
        }
        if (seenBatchNames.has(nameKey)) {
          skippedCount++;
          results.push({ row, name: normalizedName, status: 'skipped', reason: 'Nombre duplicado en el archivo' });
          continue;
        }
        if (cleanedBarcode && existingBarcodes.has(cleanedBarcode)) {
          skippedCount++;
          results.push({ row, name: normalizedName, status: 'skipped', reason: 'Ya existe un producto con ese código de barras' });
          continue;
        }
        if (cleanedBarcode && seenBatchBarcodes.has(cleanedBarcode)) {
          skippedCount++;
          results.push({ row, name: normalizedName, status: 'skipped', reason: 'Código de barras duplicado en el archivo' });
          continue;
        }

        let resolvedCategoryId: string | null = null;
        if (item.categoryId) {
          if (!categoryIds.has(item.categoryId)) {
            errorCount++;
            results.push({ row, name: normalizedName, status: 'error', reason: 'La categoría indicada no existe' });
            continue;
          }
          resolvedCategoryId = item.categoryId;
        } else if (item.categoryName?.trim()) {
          const cleanCatName = item.categoryName.trim();
          const catKey = cleanCatName.toLowerCase();
          let cat = categoryByName.get(catKey);
          if (!cat) {
            if (!data.createMissingCategories) {
              errorCount++;
              results.push({ row, name: normalizedName, status: 'error', reason: `La categoría "${cleanCatName}" no existe` });
              continue;
            }
            cat = await this.productRepo.createCategory(storeId, cleanCatName, client);
            categoryByName.set(catKey, cat);
            categoryIds.add(cat.id);
            createdCategories.push(cat.name);
          }
          resolvedCategoryId = cat.id;
        }

        try {
          if (supportsSavepoints) await client.query('SAVEPOINT bulk_product_item');
          const created = await this.productRepo.create(
            storeId,
            {
              name: normalizedName,
              salePrice: item.salePrice,
              minStock: item.minStock,
              barcode: cleanedBarcode,
              categoryId: resolvedCategoryId,
            },
            client,
          );
          if (supportsSavepoints) await client.query('RELEASE SAVEPOINT bulk_product_item');

          seenBatchNames.add(nameKey);
          if (cleanedBarcode) seenBatchBarcodes.add(cleanedBarcode);
          createdCount++;
          results.push({ row, name: normalizedName, status: 'created', productId: created.id });
        } catch (err: unknown) {
          if (supportsSavepoints) await client.query('ROLLBACK TO SAVEPOINT bulk_product_item');
          const pgErr = err as { code?: string; constraint?: string } | null;
          if (pgErr?.code === '23505') {
            skippedCount++;
            const reason = pgErr.constraint === 'product_store_barcode_unique'
              ? 'Ya existe un producto con ese código de barras'
              : 'Ya existe un producto con ese nombre';
            results.push({ row, name: normalizedName, status: 'skipped', reason });
          } else {
            throw err;
          }
        }
      }

      return {
        createdCount,
        skippedCount,
        errorCount,
        createdCategories,
        results,
      };
    });
  }

  async getById(storeId: string, id: string) {
    const product = await this.productRepo.findForStore(storeId, id);
    if (!product) throw new NotFoundError('El producto no existe');
    return product;
  }

  async listAll(filters: ListProductFilters): Promise<PaginatedResult<ProductListItem>> {
    const { storeId, categoryIds, withoutCategory, lowStock, sort, search, limit, page } = filters

    const offset = (page - 1) * limit;

    const [products, totalProducts] = await Promise.all([
      this.productRepo.listAll({ storeId, categoryIds, withoutCategory, lowStock, sort, search, limit, offset }),
      this.productRepo.count({ storeId, categoryIds, withoutCategory, lowStock, search })
    ])

    const totalPages = Math.ceil(totalProducts / limit)

    return {
      data: products,
      totalItems: totalProducts,
      totalPages,
    }
  }

  async update(storeId: string, id: string, data: UpdateProductDTO): Promise<Product> {
    return withTransaction(async client => {
      if (!await this.productRepo.findForStore(storeId, id, client)) {
        throw new NotFoundError('El producto no existe');
      }
      if (data.categoryId && !await this.productRepo.categoryBelongsToStore(storeId, data.categoryId, client)) {
        throw new NotFoundError('La categoría no existe');
      }
      return this.productRepo.update(storeId, id, data, client);
    });
  }

  async deactivate(storeId: string, productId: string): Promise<void> {
    await this.productRepo.deactivate(storeId, productId);
  }

  async listProductOptions(storeId: string) {
    return this.productRepo.listProductOptions(storeId);
  }

  async getByName(storeId: string, searchTerm: string): Promise<ProductSearchItem[]> {
    const products = await this.productRepo.getByName(storeId, searchTerm)
    return products
  }
}

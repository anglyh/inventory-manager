import type { Product, ProductWithStock, ProductListItem, ProductSearchItem, ProductOption } from '../../models/product.model.js';
import type { BulkCreateProductsDTO, BulkCreateProductsResult, CreateProductDTO, ProductSort, UpdateProductDTO } from '../../schemas/product.schema.js';

export type ListProductFilters = {
  storeId: string;
  search?: string | undefined;
  categoryIds?: string[] | undefined;
  withoutCategory?: boolean | undefined;
  /** Solo productos con stock en o bajo el mínimo. */
  lowStock?: boolean | undefined;
  sort?: ProductSort | undefined;
  page: number;
  limit: number;
}
import type { PaginatedResult } from '../../types/api.types.js';

export interface IProductService {
  create(storeId: string, productData: CreateProductDTO): Promise<Product>;
  bulkCreate(storeId: string, data: BulkCreateProductsDTO): Promise<BulkCreateProductsResult>;
  addBarcode(storeId: string, productId: string, barcode: string): Promise<ProductWithStock>;
  getById(storeId: string, id: string): Promise<ProductWithStock>;
  listAll(filters: ListProductFilters): Promise<PaginatedResult<ProductListItem>>;
  update(storeId: string, id: string, data: UpdateProductDTO): Promise<Product>;
  deactivate(storeId: string, productId: string): Promise<void>;
  listProductOptions(storeId: string): Promise<ProductOption[]>;
  getByName(storeId: string, searchTerm: string): Promise<ProductSearchItem[]>;
}

import type { ExtractProductsFromImageDTO, ExtractProductsFromImageResult } from '../../schemas/product.schema.js';

export interface IProductImageExtractService {
  extract(storeId: string, data: ExtractProductsFromImageDTO): Promise<ExtractProductsFromImageResult>;
}

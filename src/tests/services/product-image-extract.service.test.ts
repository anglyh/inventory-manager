import { describe, expect, it, vi } from 'vitest';
import ProductImageExtractService from '../../services/product-image-extract.service.js';
import type { ICategoryRepository } from '../../interfaces/repositories/category.repository.interface.js';

const mockCategoryRepo = {
  listAll: vi.fn().mockResolvedValue([{ id: 'c1', storeId: 's1', name: 'Bebidas', createdAt: new Date() }]),
} as unknown as ICategoryRepository;

describe('ProductImageExtractService', () => {
  it('throws 503 when neither GEMINI_API_KEY nor request apiKey is provided', async () => {
    const service = new ProductImageExtractService(mockCategoryRepo, { apiKey: undefined });
    await expect(
      service.extract('s1', { imageBase64: 'YWJj', mimeType: 'image/jpeg' }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'SERVICE_UNAVAILABLE' });
  });

  it('falls back to request apiKey when server GEMINI_API_KEY is unset', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"products":[]}' }] } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const service = new ProductImageExtractService(mockCategoryRepo, { apiKey: undefined, fetch: fetchMock });

    await service.extract('s1', {
      imageBase64: 'YWJj',
      mimeType: 'image/jpeg',
      apiKey: 'AIzaSyClientProvidedKey1234',
    });

    const [, init] = fetchMock.mock.calls[0]!;
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('AIzaSyClientProvidedKey1234');
  });

  it('extracts and sanitizes products from Gemini JSON response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      products: [
                        { name: '  Agua San Mateo 600ml  ', salePrice: 2.556, minStock: 5, barcode: '7750182005814', categoryName: 'Bebidas' },
                        { name: 'Agua San Mateo 600ml', salePrice: 2.5, minStock: 5, barcode: null, categoryName: 'Bebidas' },
                        { name: 'Galletas Soda', salePrice: null, minStock: -1, barcode: '', categoryName: 'Snacks' },
                        { name: '   ', salePrice: 1, minStock: 5, barcode: null, categoryName: null },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const service = new ProductImageExtractService(mockCategoryRepo, {
      apiKey: 'test-key',
      model: 'gemini-3.5-flash-lite',
      fetch: fetchMock,
    });

    const result = await service.extract('s1', {
      imageBase64: 'data:image/jpeg;base64,YWJjMTIz',
      mimeType: 'image/jpeg',
    });

    expect(result.model).toBe('gemini-3.5-flash-lite');
    expect(result.products).toEqual([
      { name: 'Agua San Mateo 600ml', salePrice: 2.56, minStock: 5, barcode: '7750182005814', categoryName: 'Bebidas' },
      { name: 'Galletas Soda', salePrice: null, minStock: 5, barcode: null, categoryName: 'Snacks' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
  });

  it('maps Gemini 429 rate-limit response to 429 TOO_MANY_REQUESTS', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 429 }));
    const service = new ProductImageExtractService(mockCategoryRepo, {
      apiKey: 'test-key',
      fetch: fetchMock,
    });

    await expect(
      service.extract('s1', { imageBase64: 'YWJj', mimeType: 'image/png' }),
    ).rejects.toMatchObject({ statusCode: 429, code: 'TOO_MANY_REQUESTS' });
  });
});

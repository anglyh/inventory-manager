import type { ICategoryRepository } from '../interfaces/repositories/category.repository.interface.js';
import type { IProductImageExtractService } from '../interfaces/services/product-image-extract.service.interface.js';
import type {
  ExtractedProductDraft,
  ExtractProductsFromImageDTO,
  ExtractProductsFromImageResult,
} from '../schemas/product.schema.js';
import { AppError, BadRequestError } from '../errors/app.error.js';
import type { FetchLike } from './barcode-lookup.service.js';

export interface ProductImageExtractOptions {
  apiKey?: string | undefined;
  model?: string | undefined;
  fetch?: FetchLike | undefined;
}

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_MIN_STOCK = 5;
const MAX_EXTRACTED_PRODUCTS = 500;
const MAX_NAME_LENGTH = 50;
const MAX_BARCODE_LENGTH = 50;
const MAX_CATEGORY_LENGTH = 100;
const MAX_PRICE = 99999999.99;
const REQUEST_TIMEOUT_MS = 35_000;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    products: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          salePrice: { type: 'NUMBER', nullable: true },
          minStock: { type: 'INTEGER' },
          barcode: { type: 'STRING', nullable: true },
          categoryName: { type: 'STRING', nullable: true },
        },
        required: ['name', 'salePrice', 'minStock', 'barcode', 'categoryName'],
      },
    },
  },
  required: ['products'],
} as const;

type GeminiApiResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  error?: { message?: string };
};

function stripDataUrlPrefix(base64: string): string {
  const commaIdx = base64.indexOf(',');
  if (base64.startsWith('data:') && commaIdx !== -1) {
    return base64.slice(commaIdx + 1).trim();
  }
  return base64.trim();
}

function buildPrompt(existingCategories: string[]): string {
  const categoryHint = existingCategories.length
    ? `Usa preferiblemente estas categorías ya existentes en la tienda cuando correspondan: ${existingCategories.join(', ')}. Si ninguna aplica, sugiere una categoría corta en español (ej. Bebidas, Snacks, Aseo, Abarrotes, Licores) o null.`
    : 'Asigna una categoría corta y consistente en español (ej. Bebidas, Snacks, Aseo, Abarrotes, Licores) o null si no es clara.';

  return [
    'Analiza la imagen y extrae todos los productos visibles (de una lista, catálogo, factura, boleta o foto de estante/etiquetas) para cargarlos al inventario de una tienda/hostal.',
    'Devuelve únicamente el JSON solicitado siguiendo estas reglas:',
    `- name: nombre claro y conciso de máximo ${MAX_NAME_LENGTH} caracteres (incluye marca y tamaño/presentación si se ve, ej. "Agua San Mateo 600ml"). No repitas el mismo producto.`,
    '- salePrice: precio de venta numérico con máximo 2 decimales (sin símbolo de moneda). Si el precio no se ve o no es legible, devuelve null.',
    `- minStock: usa ${DEFAULT_MIN_STOCK} por defecto (número entero >= 0).`,
    '- barcode: solo si un código de barras numérico es claramente legible (máximo 50 caracteres). Si no se ve, devuelve null. Nunca inventes códigos.',
    `- categoryName: ${categoryHint}`,
    '- Ignora totales, subtotales, IGV, fechas o encabezados que no sean productos.',
  ].join('\n');
}

function sanitizeDraft(raw: unknown): ExtractedProductDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;

  const rawName = typeof item.name === 'string' ? item.name.replace(/\s+/g, ' ').trim() : '';
  if (!rawName) return null;
  const name = rawName.slice(0, MAX_NAME_LENGTH).trim();

  let salePrice: number | null = null;
  if (typeof item.salePrice === 'number' && Number.isFinite(item.salePrice) && item.salePrice >= 0 && item.salePrice <= MAX_PRICE) {
    salePrice = Math.round(item.salePrice * 100) / 100;
  }

  let minStock = DEFAULT_MIN_STOCK;
  if (typeof item.minStock === 'number' && Number.isInteger(item.minStock) && item.minStock >= 0) {
    minStock = item.minStock;
  }

  const rawBarcode = typeof item.barcode === 'string' ? item.barcode.trim() : '';
  const barcode = rawBarcode ? rawBarcode.slice(0, MAX_BARCODE_LENGTH) : null;

  const rawCategory = typeof item.categoryName === 'string' ? item.categoryName.replace(/\s+/g, ' ').trim() : '';
  const categoryName = rawCategory ? rawCategory.slice(0, MAX_CATEGORY_LENGTH) : null;

  return { name, salePrice, minStock, barcode, categoryName };
}

/**
 * Extrae una lista borrador de productos a partir de una foto usando Google Gemini API (visión + JSON Schema).
 * La clave se lee de `GEMINI_API_KEY` en el servidor y nunca se expone al cliente.
 */
export default class ProductImageExtractService implements IProductImageExtractService {
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly fetchFn: FetchLike;

  constructor(
    private categoryRepo: ICategoryRepository,
    options: ProductImageExtractOptions = {},
  ) {
    this.apiKey = options.apiKey;
    this.model = options.model || DEFAULT_MODEL;
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  }

  async extract(storeId: string, data: ExtractProductsFromImageDTO): Promise<ExtractProductsFromImageResult> {
    const effectiveApiKey = this.apiKey || data.apiKey?.trim();
    if (!effectiveApiKey) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'Falta configurar la clave de Gemini. Ingresa tu API Key de Google AI Studio o configúrala en el servidor.',
        503,
      );
    }

    const cleanedBase64 = stripDataUrlPrefix(data.imageBase64);
    if (!cleanedBase64 || !/^[A-Za-z0-9+/=\s]+$/.test(cleanedBase64)) {
      throw new BadRequestError('La imagen enviada no tiene un formato base64 válido.', 'imageBase64');
    }

    const categories = await this.categoryRepo.listAll(storeId);
    const categoryNames = categories.map(c => c.name).sort((a, b) => a.localeCompare(b));
    const prompt = buildPrompt(categoryNames);

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': effectiveApiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: data.mimeType, data: cleanedBase64 } },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: RESPONSE_SCHEMA,
          },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'No se pudo conectar con el servicio de reconocimiento de imágenes. Inténtalo de nuevo.',
        503,
      );
    }

    if (response.status === 429) {
      throw new AppError(
        'TOO_MANY_REQUESTS',
        'Se alcanzó el límite temporal de consultas a Gemini. Espera un momento e inténtalo de nuevo.',
        429,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'La clave GEMINI_API_KEY no es válida o no tiene permisos para este modelo.',
        503,
      );
    }
    if (!response.ok) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'El servicio de reconocimiento devolvió un error al analizar la foto. Inténtalo de nuevo.',
        503,
      );
    }

    let body: GeminiApiResponse;
    try {
      body = (await response.json()) as GeminiApiResponse;
    } catch {
      throw new AppError('SERVICE_UNAVAILABLE', 'Respuesta inválida del servicio de reconocimiento.', 503);
    }

    const rawText = body.candidates?.[0]?.content?.parts
      ?.map(part => part.text ?? '')
      .join('')
      .trim();

    if (!rawText) {
      return { products: [], model: this.model };
    }

    let parsed: { products?: unknown[] };
    try {
      parsed = JSON.parse(rawText) as { products?: unknown[] };
    } catch {
      throw new AppError('SERVICE_UNAVAILABLE', 'No se pudieron interpretar los productos de la imagen. Intenta con una foto más nítida.', 503);
    }

    const rawList = Array.isArray(parsed.products) ? parsed.products : [];
    const seenNames = new Set<string>();
    const products: ExtractedProductDraft[] = [];

    for (const entry of rawList) {
      if (products.length >= MAX_EXTRACTED_PRODUCTS) break;
      const draft = sanitizeDraft(entry);
      if (!draft) continue;
      const key = draft.name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      products.push(draft);
    }

    return { products, model: this.model };
  }
}

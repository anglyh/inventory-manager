import type { PoolClient } from 'pg';
import { query } from '../db/index.js';
import { withTransaction } from '../db/transactions.js';
import { TABLES, VIEWS } from '../db/tables.js';
import type { Product, ProductWithStock, ProductListItem, ProductSearchItem, ProductOption } from '../models/product.model.js';
import type { CreateProductDTO, UpdateProductDTO } from '../schemas/product.schema.js';
import { snakeToCamel } from '../utils/mapper.js';
import { ConflictError, NotFoundError } from '../errors/app.error.js';
import type { IProductRepository, ListProductQuery, ProductCountQuery } from '../interfaces/repositories/product.repository.interface.js';

const BARCODES_SELECT = `COALESCE(
  (SELECT array_agg(pb.barcode ORDER BY pb.created_at ASC, pb.barcode ASC)
   FROM ${TABLES.PRODUCT_BARCODE} pb
   WHERE pb.product_id = p.id),
  CASE WHEN p.barcode IS NOT NULL THEN ARRAY[p.barcode] ELSE ARRAY[]::varchar[] END
) AS barcodes`;

/** Normaliza y deduplica códigos preservando el orden. Si `barcodes` viene definido tiene prioridad sobre `barcode`. */
function normalizeBarcodes(barcode?: string | null, barcodes?: string[]): string[] {
  const rawList = barcodes !== undefined ? barcodes : barcode ? [barcode] : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of rawList) {
    const cleaned = raw.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

export default class ProductRepository implements IProductRepository {
  async findById(productId: string, client?: PoolClient): Promise<ProductWithStock | null> {
    const text = `SELECT p.*, COALESCE(p.unit_cost_avg, 0) AS unit_cost_avg, ${BARCODES_SELECT} FROM ${VIEWS.PRODUCT_WITH_STOCK} p WHERE p.id = $1`
    const params = [productId]
    const { rows } = client
      ? await client.query(text, params)
      : await query(text, params);
    
    return rows[0] ? snakeToCamel(rows[0]) : null;
  }

  async findForStore(storeId: string, productId: string, client?: PoolClient): Promise<ProductWithStock | null> {
    const sql = `SELECT p.*, ${BARCODES_SELECT} FROM ${VIEWS.PRODUCT_WITH_STOCK} p WHERE p.store_id = $1 AND p.id = $2`;
    const result = client
      ? await client.query(sql, [storeId, productId])
      : await query(sql, [storeId, productId]);
    return result.rows[0] ? snakeToCamel(result.rows[0]) : null;
  }

  async findByBarcode(storeId: string, barcode: string): Promise<Pick<Product, 'id' | 'name'> | null> {
    // Includes deactivated products and secondary barcodes: every barcode stays unique per store.
    const { rows } = await query(
      `SELECT p.id, p.name
       FROM ${TABLES.PRODUCT} p
       LEFT JOIN ${TABLES.PRODUCT_BARCODE} pb ON pb.product_id = p.id
       WHERE p.store_id = $1 AND (pb.barcode = $2 OR p.barcode = $2)
       LIMIT 1`,
      [storeId, barcode],
    );
    return rows[0] ? snakeToCamel(rows[0]) : null;
  }

  async categoryBelongsToStore(storeId: string, categoryId: string, client: PoolClient): Promise<boolean> {
    const result = await client.query(`
      SELECT id FROM category
      WHERE store_id = $1 AND id = $2
      FOR KEY SHARE
    `, [storeId, categoryId]);
    return result.rows.length > 0;
  }

  /**
   * Devuelve todos los nombres (en minúsculas) y códigos de barras existentes en la tienda
   * (incluidos secundarios y desactivados), ya que los índices únicos aplican sobre toda la tienda.
   */
  async findExistingNamesAndBarcodes(storeId: string, client: PoolClient): Promise<{ names: Set<string>; barcodes: Set<string> }> {
    const [prodRes, bcRes] = await Promise.all([
      client.query<{ lower_name: string; barcode: string | null }>(
        `SELECT lower(name) AS lower_name, barcode FROM ${TABLES.PRODUCT} WHERE store_id = $1`,
        [storeId],
      ),
      client.query<{ barcode: string }>(
        `SELECT barcode FROM ${TABLES.PRODUCT_BARCODE} WHERE store_id = $1`,
        [storeId],
      ),
    ]);
    const names = new Set<string>();
    const barcodes = new Set<string>();
    for (const row of prodRes.rows) {
      names.add(row.lower_name);
      if (row.barcode) barcodes.add(row.barcode);
    }
    for (const row of bcRes.rows) {
      barcodes.add(row.barcode);
    }
    return { names, barcodes };
  }

  async findCategoriesByStore(storeId: string, client: PoolClient): Promise<Array<{ id: string; name: string }>> {
    const { rows } = await client.query<{ id: string; name: string }>(
      `SELECT id, name FROM ${TABLES.CATEGORY} WHERE store_id = $1`,
      [storeId],
    );
    return rows;
  }

  async createCategory(storeId: string, name: string, client: PoolClient): Promise<{ id: string; name: string }> {
    const { rows } = await client.query<{ id: string; name: string }>(
      `INSERT INTO ${TABLES.CATEGORY} (store_id, name) VALUES ($1, $2) RETURNING id, name`,
      [storeId, name.trim()],
    );
    return rows[0]!;
  }

  async listAll(filters: ListProductQuery): Promise<ProductListItem[]> {
    const { limit, offset, ...rest } = filters
    const { conditions, params } = this.buildWhereClause(rest)

    const whereClause = conditions.length 
      ? `WHERE ${conditions.join(' AND ')} AND p.is_active = true`
      : '';

    const orderByMap = {
      price_asc: 'p.sale_price ASC, p.name ASC',
      price_desc: 'p.sale_price DESC, p.name ASC',
      cost_asc: 'COALESCE(p.unit_cost_avg, 0) ASC, p.name ASC',
      cost_desc: 'COALESCE(p.unit_cost_avg, 0) DESC, p.name ASC',
      stock_asc: 'p.stock ASC, p.name ASC',
      stock_desc: 'p.stock DESC, p.name ASC',
    } as const;

    const orderBy = rest.sort
      ? orderByMap[rest.sort]
      : `${rest.lowStock ? 'p.stock - p.min_stock ASC, ' : ''}p.name ASC`;
    
    const text = `
      SELECT 
        p.id,
        p.name,
        p.barcode,
        ${BARCODES_SELECT},
        p.sale_price,
        COALESCE(p.unit_cost_avg, 0) AS unit_cost_avg,
        p.stock,
        p.min_stock,
        p.is_active,
        p.category_id,
        p.created_at,
        c.name AS category_name
      FROM ${VIEWS.PRODUCT_WITH_STOCK} AS p
      LEFT JOIN ${TABLES.CATEGORY} AS c ON p.category_id = c.id
      ${whereClause}
      ORDER BY ${orderBy}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;

    const result = await query(text, [...params, limit, offset]);
    return snakeToCamel(result.rows)
  }

  async create(storeId: string, productData: CreateProductDTO, client: PoolClient): Promise<Product> {
    const { name, salePrice, minStock, barcode, barcodes, categoryId } = productData;
    const normalizedBarcodes = normalizeBarcodes(barcode, barcodes);
    const primaryBarcode = normalizedBarcodes[0] ?? null;

    const result = await client.query(`
      INSERT INTO ${TABLES.PRODUCT} (store_id, name, sale_price, barcode, min_stock, category_id)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
      `, [storeId, name.trim(), salePrice, primaryBarcode, minStock, categoryId ?? null]
    );

    const created = snakeToCamel(result.rows[0]) as Product;
    for (const code of normalizedBarcodes) {
      await client.query(
        `INSERT INTO ${TABLES.PRODUCT_BARCODE} (store_id, product_id, barcode) VALUES ($1, $2, $3)`,
        [storeId, created.id, code],
      );
    }

    return { ...created, barcodes: normalizedBarcodes };
  }

  async update(storeId: string, id: string, productData: UpdateProductDTO, client: PoolClient): Promise<Product> {
    const { name, salePrice, barcode, barcodes, minStock, categoryId } = productData;
    const updateBarcodes = barcodes !== undefined || barcode !== undefined;
    const normalizedBarcodes = updateBarcodes ? normalizeBarcodes(barcode, barcodes) : [];
    const primaryBarcode = normalizedBarcodes[0] ?? null;

    const params = [name.trim(), salePrice, primaryBarcode, minStock ?? null, categoryId ?? null, id, storeId, updateBarcodes, categoryId !== undefined];
    const text = `
      UPDATE ${TABLES.PRODUCT}
        SET name = $1,
        sale_price = $2,
        barcode = CASE WHEN $8 THEN $3 ELSE barcode END,
        min_stock = COALESCE($4, min_stock),
        category_id = CASE WHEN $9 THEN $5::uuid ELSE category_id END
      WHERE id = $6 AND store_id = $7
      RETURNING *
    `;

    const { rows } = await client.query(text, params);
    if (!rows[0]) throw new NotFoundError('El producto no existe');

    let finalBarcodes: string[];
    if (updateBarcodes) {
      await client.query(
        `DELETE FROM ${TABLES.PRODUCT_BARCODE} WHERE store_id = $1 AND product_id = $2`,
        [storeId, id],
      );
      for (const code of normalizedBarcodes) {
        await client.query(
          `INSERT INTO ${TABLES.PRODUCT_BARCODE} (store_id, product_id, barcode) VALUES ($1, $2, $3)`,
          [storeId, id, code],
        );
      }
      finalBarcodes = normalizedBarcodes;
    } else {
      const bcRes = await client.query<{ barcode: string }>(
        `SELECT barcode FROM ${TABLES.PRODUCT_BARCODE} WHERE product_id = $1 ORDER BY created_at ASC, barcode ASC`,
        [id],
      );
      finalBarcodes = bcRes.rows.map(r => r.barcode);
    }

    return { ...(snakeToCamel(rows[0]) as Product), barcodes: finalBarcodes };
  }

  async addBarcode(storeId: string, productId: string, rawBarcode: string, client: PoolClient): Promise<ProductWithStock> {
    const cleanBarcode = rawBarcode.trim();
    const existing = await this.findForStore(storeId, productId, client);
    if (!existing) throw new NotFoundError('El producto no existe');

    // Comprobar si otro producto de la tienda ya usa este código.
    const conflictRes = await client.query<{ product_id: string }>(
      `SELECT product_id FROM ${TABLES.PRODUCT_BARCODE} WHERE store_id = $1 AND barcode = $2 LIMIT 1`,
      [storeId, cleanBarcode],
    );
    if (conflictRes.rows[0] && conflictRes.rows[0].product_id !== productId) {
      throw new ConflictError('Ya existe un producto con ese código de barras');
    }

    await client.query(
      `INSERT INTO ${TABLES.PRODUCT_BARCODE} (store_id, product_id, barcode)
       VALUES ($1, $2, $3)
       ON CONFLICT (store_id, barcode) DO NOTHING`,
      [storeId, productId, cleanBarcode],
    );

    if (!existing.barcode) {
      await client.query(
        `UPDATE ${TABLES.PRODUCT} SET barcode = $1 WHERE store_id = $2 AND id = $3`,
        [cleanBarcode, storeId, productId],
      );
    }

    return (await this.findForStore(storeId, productId, client))!;
  }

  /**
   * Elimina físicamente el producto si no tiene movimientos (p. ej. creado por error,
   * liberando su nombre y código de barras). Si ya tiene historial de inventario, solo
   * lo desactiva para conservar la integridad de ventas, compras y reportes.
   */
  async deactivate(storeId: string, id: string): Promise<void> {
    await withTransaction(async client => {
      const { rows } = await client.query<{ has_movements: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM ${TABLES.INVENTORY_MOVEMENT_ITEM} WHERE product_id = p.id
        ) AS has_movements
        FROM ${TABLES.PRODUCT} p
        WHERE p.store_id = $1 AND p.id = $2
        FOR UPDATE
      `, [storeId, id]);

      if (!rows[0]) throw new NotFoundError('El producto no existe');

      if (rows[0].has_movements) {
        await client.query(
          `UPDATE ${TABLES.PRODUCT} SET is_active = false WHERE store_id = $1 AND id = $2`,
          [storeId, id],
        );
      } else {
        await client.query(
          `DELETE FROM ${TABLES.PRODUCT} WHERE store_id = $1 AND id = $2`,
          [storeId, id],
        );
      }
    });
  }

  async getStock(productId: string, client?: PoolClient): Promise<number> {
    const text = `SELECT get_product_stock($1) AS stock`
    const params = [productId]

    const { rows } = client
      ? await client.query(text, params)
      : await query(text, params)

    return rows[0].stock ?? 0;
  }

  async findByIdForUpdate(productId: string, client: PoolClient): Promise<Product> {
    const result = await client.query(`
      SELECT * FROM ${TABLES.PRODUCT}
      WHERE id = $1 
      FOR UPDATE
      `, [productId]
    )

    if (result.rows.length === 0) {
      throw new NotFoundError("No existe el producto")
    }

    return snakeToCamel(result.rows[0])
  }

  async updateUnitCostAvg(productId: string, newAvg: number, client: PoolClient): Promise<void> {
    await client.query(`
      UPDATE ${TABLES.PRODUCT}
      SET unit_cost_avg = $1
      WHERE id = $2
      `, [newAvg, productId]
    )
  }

  async listProductOptions(storeId: string): Promise<ProductOption[]> {
    const params = [storeId]
    const text = `
    SELECT
      p.id,
      p.name,
      p.sale_price,
      p.barcode,
      ${BARCODES_SELECT},
      p.stock,
      p.category_id,
      c.name AS category_name,
      -- Mismo criterio que la carga inicial: incluye movimientos anulados.
      EXISTS (
        SELECT 1 FROM ${TABLES.INVENTORY_MOVEMENT_ITEM} AS mi WHERE mi.product_id = p.id
      ) AS has_movements
    FROM ${VIEWS.PRODUCT_WITH_STOCK} AS p
    LEFT JOIN ${TABLES.CATEGORY} AS c ON p.category_id = c.id
    WHERE p.store_id = $1 AND p.is_active = true
    ORDER BY p.name ASC
    `
    const result = await query(text, params)
    return snakeToCamel(result.rows)
  }

  async getByName(storeId: string, searchTerm: string): Promise<ProductSearchItem[]> {
    const params = [storeId, `%${searchTerm}%`]
    const text =`
    SELECT 
      p.id,
      p.name,
      p.sale_price
    FROM ${TABLES.PRODUCT} AS p
    WHERE p.store_id = $1 AND p.is_active = true AND unaccent(p.name) ILIKE unaccent($2)
    `

    const result = await query(text, params)
    return snakeToCamel(result.rows)
  }

  async count(filters: ProductCountQuery): Promise<number> {
    const { conditions, params } = this.buildWhereClause(filters)
    const whereClause = conditions.length
      ? `WHERE ${conditions.join(' AND ')} AND p.is_active = true`
      : ''

    const result = await query(`
      SELECT COUNT (*)
      FROM ${VIEWS.PRODUCT_WITH_STOCK} as p
      LEFT JOIN ${TABLES.CATEGORY} AS c ON p.category_id = c.id
      ${whereClause}`,
      params
    )

    return parseInt(result.rows[0].count, 10)
  }

  private buildWhereClause(filters: ProductCountQuery) {
    const { storeId, search, categoryIds, withoutCategory, lowStock } = filters;
    const conditions: string[] = [];
    const params: unknown[] = [];

    params.push(storeId)
    conditions.push(`p.store_id = $${params.length}`)

    if (search) {
      params.push(`%${search}%`)
      conditions.push(`p.name ILIKE $${params.length}`)
    }

    // Categorías elegidas y/o productos sin categoría: basta con cumplir una.
    const categoryParts: string[] = [];
    if (categoryIds?.length) {
      params.push(categoryIds);
      categoryParts.push(`p.category_id = ANY($${params.length}::uuid[])`);
    }
    if (withoutCategory) categoryParts.push('p.category_id IS NULL');
    if (categoryParts.length) conditions.push(`(${categoryParts.join(' OR ')})`);

    // Por reponer: la misma regla que el aviso del reporte (activos, stock en o bajo el mínimo).
    if (lowStock) conditions.push('p.stock <= p.min_stock');

    return { conditions, params }
  }
}

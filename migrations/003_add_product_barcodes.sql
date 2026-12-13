-- Permite asociar múltiples códigos de barras a un mismo producto
-- (p. ej. empaques temporales, ediciones navideñas o cambios de etiqueta).
-- product.barcode se mantiene sincronizado con el código principal por retrocompatibilidad.

CREATE TABLE IF NOT EXISTS product_barcode (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id uuid NOT NULL REFERENCES store(id) ON DELETE CASCADE,
    product_id uuid NOT NULL REFERENCES product(id) ON DELETE CASCADE,
    barcode varchar(50) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, barcode)
);

CREATE INDEX IF NOT EXISTS idx_product_barcode_product_id ON product_barcode (product_id);

-- Migra automáticamente todos los códigos ya registrados en product.barcode.
INSERT INTO product_barcode (store_id, product_id, barcode)
SELECT store_id, id, btrim(barcode)
FROM product
WHERE barcode IS NOT NULL AND btrim(barcode) <> ''
ON CONFLICT (store_id, barcode) DO NOTHING;

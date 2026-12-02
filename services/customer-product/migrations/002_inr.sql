-- The platform trades in Indian Rupees only (amounts in paise).
ALTER TABLE products ALTER COLUMN currency SET DEFAULT 'INR';
UPDATE products SET currency = 'INR' WHERE currency <> 'INR';
ALTER TABLE products ADD CONSTRAINT products_currency_inr CHECK (currency = 'INR');

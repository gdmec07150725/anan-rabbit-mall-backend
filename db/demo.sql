BEGIN;
WITH demo(name, specs) AS (VALUES
  ('提摩西草饼', '[{"name":"60 g","price":1200},{"name":"120 g","price":2200}]'::jsonb),
  ('陶瓷食盆', '[{"name":"浅绿","price":2900},{"name":"米白","price":2900}]'::jsonb)
), products AS (
  INSERT INTO product(name,published)
  SELECT name,true FROM demo WHERE NOT EXISTS (SELECT 1 FROM product)
  RETURNING id,name
)
INSERT INTO sku(product_id,name,price_cents)
SELECT products.id, s.name, s.price FROM products JOIN demo USING(name)
CROSS JOIN LATERAL jsonb_to_recordset(demo.specs) s(name text, price integer);
COMMIT;

BEGIN;
DO $$
DECLARE
  snacks integer;
  supplies integer;
  demo_group integer;
BEGIN
  IF EXISTS(SELECT 1 FROM schema_migration WHERE name='demo_catalog_v2') THEN
    RETURN;
  END IF;
  INSERT INTO category(name,sort_order) VALUES ('零食与牧草',10),('日用小物',20)
    ON CONFLICT (name) DO NOTHING;
  SELECT id INTO snacks FROM category WHERE name='零食与牧草';
  SELECT id INTO supplies FROM category WHERE name='日用小物';
  UPDATE product SET category_id=snacks,home_order=10,category_order=10,recommended=true,
    description='适合作为日常磨牙零食的提摩西草饼，可按需选择规格。',
    image_url='/uploads/demo-hay.jpg'
    WHERE name='提摩西草饼' AND category_id IS NULL;
  UPDATE product SET category_id=supplies,home_order=20,category_order=10,recommended=true,
    description='稳当的矮沿陶瓷食盆，适合盛放爱兔的日常口粮。',
    image_url='/uploads/demo-bowl.jpg'
    WHERE name='陶瓷食盆' AND category_id IS NULL;
  INSERT INTO customer_group(name) VALUES ('体验顾客'),('长期顾客') ON CONFLICT(name) DO NOTHING;
  SELECT id INTO demo_group FROM customer_group WHERE name='体验顾客';
  IF NOT EXISTS(SELECT 1 FROM coupon WHERE group_id=demo_group AND name='初次见面礼') THEN
    INSERT INTO coupon(group_id,name,value_cents,min_spend_cents,starts_at,ends_at,quantity)
    VALUES(demo_group,'初次见面礼',500,2500,now()-interval '1 day',now()+interval '365 days',1000);
  END IF;
  INSERT INTO schema_migration(name) VALUES ('demo_catalog_v2');
END $$;
COMMIT;

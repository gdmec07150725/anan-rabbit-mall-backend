BEGIN;

CREATE TABLE home_content (
  id integer PRIMARY KEY CHECK (id = 1),
  revision integer NOT NULL DEFAULT 1,
  promotion jsonb NOT NULL CHECK (jsonb_typeof(promotion) = 'object'),
  banners jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(banners) = 'array')
);

INSERT INTO home_content (id, promotion)
VALUES (1, '{"enabled":true,"title":"兔兔的\n日常好物","subtitleMode":"shipping","subtitle":"","buttonLabel":"逛逛店铺","productId":null}');

COMMIT;

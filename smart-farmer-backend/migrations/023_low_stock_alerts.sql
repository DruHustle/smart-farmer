-- Low-stock alerts: a manager-set level per stock item, and the start of the current low episode.
-- An episode starts when available stock (quantity - reserved) falls to or below the level, raises one
-- notification per owner/manager, and ends when stock rises above the level again.
CREATE TABLE stock_reorder_levels (
 farm_id uuid NOT NULL REFERENCES farms(id),
 stock_item_id uuid NOT NULL,
 reorder_level numeric(18,6) NOT NULL CHECK (reorder_level >= 0),
 low_since timestamptz,
 updated_by uuid NOT NULL REFERENCES users(id),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (farm_id, stock_item_id),
 FOREIGN KEY (farm_id, stock_item_id) REFERENCES stock_items(farm_id, id)
);
-- The language for messages sent outside the app (email, push, SMS). NULL keeps the account language.
ALTER TABLE notification_preferences ADD COLUMN language text CHECK (language IN ('en','sn','nd'));
-- Model calls per UTC day, so the advisor stays inside a free provider allowance.
CREATE TABLE ai_daily_usage (
 day date PRIMARY KEY,
 requests integer NOT NULL CHECK (requests >= 0)
);

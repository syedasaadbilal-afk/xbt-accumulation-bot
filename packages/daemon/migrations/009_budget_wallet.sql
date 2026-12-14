-- Budget follows the exchange wallet: effective budget = already spent + BTC currently on the exchange.
ALTER TABLE neoxa_config ADD COLUMN budget_from_wallet INTEGER NOT NULL DEFAULT 0;

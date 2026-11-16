-- Seed prices: micro-USD per 1,000,000 tokens (USD x 1,000,000).
-- Every row is inserted with verified = false: VERIFY AGAINST THE PROVIDER'S PRICING PAGE BEFORE PRODUCTION.
-- Prices are a snapshot taken when this file was written. Edit them in the admin console (Price table);
-- adding a row with a later effective_from changes pricing from that moment without rewriting history.
-- Simplifications (see KNOWN_LIMITS.md): one rate per model (no long-context tiers, no batch discount),
-- cache writes are billed at the normal input rate.

insert into price_table (provider, model, input_micro_per_mtok, output_micro_per_mtok, cached_micro_per_mtok, note) values
  -- OpenAI
  ('openai', 'gpt-5',          1250000, 10000000,  125000, 'seed: verify before production'),
  ('openai', 'gpt-5.1',        1250000, 10000000,  125000, 'seed: verify before production'),
  ('openai', 'gpt-5-mini',      250000,  2000000,   25000, 'seed: verify before production'),
  ('openai', 'gpt-5-nano',       50000,   400000,    5000, 'seed: verify before production'),
  ('openai', 'gpt-4.1',        2000000,  8000000,  500000, 'seed: verify before production'),
  ('openai', 'gpt-4.1-mini',    400000,  1600000,  100000, 'seed: verify before production'),
  ('openai', 'gpt-4.1-nano',    100000,   400000,   25000, 'seed: verify before production'),
  ('openai', 'gpt-4o',         2500000, 10000000, 1250000, 'seed: verify before production'),
  ('openai', 'gpt-4o-mini',     150000,   600000,   75000, 'seed: verify before production'),
  ('openai', 'o3',             2000000,  8000000,  500000, 'seed: verify before production'),
  ('openai', 'o3-mini',        1100000,  4400000,  550000, 'seed: verify before production'),
  ('openai', 'o4-mini',        1100000,  4400000,  275000, 'seed: verify before production'),
  -- Anthropic
  ('anthropic', 'claude-fable-5-2',   8000000, 40000000,  200000, 'seed: verify before production'),
  ('anthropic', 'claude-mythos-5-2',  8000000, 40000000,  200000, 'seed: verify before production'),
  ('anthropic', 'claude-fable-5-1',  10000000, 50000000, 1000000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-fable-5',    10000000, 50000000, 1000000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-opus-5-5',    4000000, 20000000,  200000, 'seed: verify before production'),
  ('anthropic', 'claude-opus-5',      5000000, 25000000,  500000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-opus-4-8',    5000000, 25000000,  500000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-opus-4-7',    5000000, 25000000,  500000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-opus-4-6',    5000000, 25000000,  500000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-opus-4-5',    5000000, 25000000,  500000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-sonnet-5-5',  2000000, 10000000,  100000, 'seed: verify before production'),
  ('anthropic', 'claude-sonnet-5',    2000000, 10000000,  200000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-sonnet-4-6',  3000000, 15000000,  300000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-sonnet-4-5',  3000000, 15000000,  300000, 'seed: verify before production (cache rate assumed 10% of input)'),
  ('anthropic', 'claude-haiku-5-5',    100000,   500000,   10000, 'seed: verify before production (prompts up to 100K tokens; cache rate assumed 10% of input)'),
  ('anthropic', 'claude-haiku-4-5',   1000000,  5000000,  100000, 'seed: verify before production (cache rate assumed 10% of input)'),
  -- Google Gemini
  ('gemini', 'gemini-3-pro',          2000000, 12000000,  200000, 'seed: verify before production (prompts up to 200K tokens)'),
  ('gemini', 'gemini-2.5-pro',        1250000, 10000000,  125000, 'seed: verify before production (prompts up to 200K tokens)'),
  ('gemini', 'gemini-2.5-flash',       300000,  2500000,   30000, 'seed: verify before production'),
  ('gemini', 'gemini-2.5-flash-lite',  100000,   400000,   10000, 'seed: verify before production'),
  ('gemini', 'gemini-2.0-flash',       100000,   400000,   25000, 'seed: verify before production'),
  ('gemini', 'gemini-2.0-flash-lite',   75000,   300000,   75000, 'seed: verify before production')
on conflict (provider, model, effective_from) do nothing;

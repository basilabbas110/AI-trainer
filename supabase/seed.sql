-- Optional local seed. Exercise catalogue is already seeded by the first migration.
-- Add example FX rates so consolidated reporting works out of the box (update these daily in production).
insert into public.fx_rates (rate_date, base_currency, quote_currency, rate) values
  (current_date, 'GBP', 'AED', 4.65),
  (current_date, 'USD', 'AED', 3.6725),
  (current_date, 'EUR', 'AED', 3.95)
on conflict do nothing;

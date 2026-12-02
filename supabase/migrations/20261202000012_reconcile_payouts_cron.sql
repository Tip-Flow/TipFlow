-- Every 15 minutes: ask Zum Rails about payouts it didn't confirm in time.
-- Records the ones that went; frees the ones that never arrived.
select cron.unschedule('mise-reconcile-payouts')
where exists (select 1 from cron.job where jobname = 'mise-reconcile-payouts');

select cron.schedule(
  'mise-reconcile-payouts',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := 'https://zbehqpaeauypukxdunqo.supabase.co/functions/v1/reconcile-payouts',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'mise_cron_secret')
    ),
    body := '{}'::jsonb
  );
  $$
);

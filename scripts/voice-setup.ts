/**
 * Sets up the AI calling schedule: pg_cron + pg_net (both free on Supabase) call
 * POST /api/voice/dispatch every minute, but only while AI calling is on in Settings and at least
 * one BDE 1 person has switched their own AI calling on. A call ending also triggers the next one
 * straight away, so the minute tick is only the safety net. The cron secret lives only in Vault and,
 * hashed, in private.ai_dispatch_secret — never in git, the app's env or this script's output.
 *
 *   pnpm voice:setup --target live [--app-url https://…]
 *   pnpm voice:setup --target live --rotate-secret   # new cron secret
 *   pnpm voice:setup --target live --remove          # stop the schedule
 *
 * Re-running is safe.
 */
import { randomBytes } from "node:crypto";
import { parseTarget, projectRef, query } from "./supabase/mgmt";

const DEFAULT_APP_URL = "https://fcs-crm-sales.vercel.app";
const JOB = "crm-ai-dispatch";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

const target = parseTarget(process.argv);
const ref = projectRef(target);

const dq = (text: string) => {
  let tag = "s";
  while (text.includes(`$${tag}$`)) tag += "x";
  return `$${tag}$${text}$${tag}$`;
};

const [table] = await query<{ ok: boolean }>(ref, `select to_regclass('private.ai_dispatch_secret') is not null as ok`, true);
if (!table?.ok) throw new Error(`AI calling tables don't exist on ${target}. Run pnpm db:migrate --target ${target} first.`);

if (flag("remove")) {
  await query(ref, `select cron.unschedule(${dq(JOB)}) where exists (select 1 from cron.job where jobname = ${dq(JOB)});`);
  console.log(`AI calling schedule removed on ${target} (${ref}). No AI calls start until you run pnpm voice:setup again.`);
  process.exit(0);
}

const [current] = await query<{ has_secret: boolean }>(ref, `select secret_sha256 is not null as has_secret from private.ai_dispatch_secret where id = 1`, true);
const secret = !current?.has_secret || flag("rotate-secret") ? randomBytes(32).toString("base64url") : null;

const appUrl = (arg("app-url") ?? DEFAULT_APP_URL).replace(/\/+$/, "");
if (!/^https:\/\/[^/]+$/.test(appUrl)) throw new Error("--app-url must be the site's https:// origin, e.g. https://fcs-crm-sales.vercel.app");
const endpoint = `${appUrl}/api/voice/dispatch`;

const upsertSecret = (name: string, value: string) => `
  if exists (select 1 from vault.secrets where name = ${dq(name)}) then
    perform vault.update_secret((select id from vault.secrets where name = ${dq(name)}), ${dq(value)});
  else
    perform vault.create_secret(${dq(value)}, ${dq(name)});
  end if;`;

// No HTTP call at all while nobody has AI calling on.
const command = `
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'ai_dispatch_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'ai_dispatch_cron_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000)
  where (select ai_calling_enabled from public.business_settings where id = 1)
    and exists (select 1 from public.ai_dialers where enabled)`;

await query(
  ref,
  `create extension if not exists pg_net;
   do $setup$ begin
     ${upsertSecret("ai_dispatch_url", endpoint)}
     ${secret ? upsertSecret("ai_dispatch_cron_secret", secret) : ""}
   end $setup$;
   ${secret ? `update private.ai_dispatch_secret set secret_sha256 = encode(sha256(convert_to(${dq(secret)}, 'UTF8')), 'hex'), updated_at = now() where id = 1;` : ""}
   select cron.schedule(${dq(JOB)}, '* * * * *', ${dq(command)});`,
);

const [settings] = await query<{ enabled: boolean; dialers: number }>(
  ref,
  `select ai_calling_enabled as enabled, (select count(*)::int from public.ai_dialers where enabled) as dialers
     from public.business_settings where id = 1`,
  true,
);
console.log(`AI calling schedule on ${target} (${ref}):`);
console.log(`  Calls:    ${endpoint} (every minute, only while someone has AI calling on)`);
console.log(`  Secret:   ${secret ? "new secret stored in Vault" : "unchanged"}`);
console.log(`  Settings: AI calling ${settings.enabled ? "ON" : "off (an admin turns it on in Settings)"}, ${settings.dialers} BDE 1 dialer(s) on`);
console.log("  Vercel needs VOICE_API_URL, VOICE_API_KEY, AI_AGENT_SERVICE_SECRET (and VOICE_AGENT_ID) for calls to go out.");

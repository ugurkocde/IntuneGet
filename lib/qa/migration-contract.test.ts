import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Waiting customer QA priority backfill', () => {
  it('only raises lower-priority queued candidates linked to awaiting jobs', () => {
    const sql = readFileSync(resolve(process.cwd(),
      'supabase/migrations/20261219010100_raise_waiting_customer_qa_priority.sql'), 'utf8');
    expect(sql.replace(/\s+/g, ' ').trim()).toBe(
      'update public.qa_candidates c set priority = 2050, updated_at = now() '
      + "where c.status = 'queued' and c.priority < 2050 and exists ( "
      + 'select 1 from public.packaging_jobs j '
      + "where j.qa_candidate_id = c.id and j.status = 'awaiting_qa' );"
    );
  });
});

describe('SSMS 22.10.2 exact-payload hold', () => {
  it('holds the shared QA/customer tuple and preserves all dispatched evidence', () => {
    const sql = readFileSync(resolve(process.cwd(),
      'supabase/migrations/20261003115631_quarantine_ssms22_failed_managed_lifecycle.sql'), 'utf8');
    expect(sql).toContain('insert into public.qa_package_blocks');
    expect(sql).toContain("'Microsoft.SQLServerManagementStudio.22', '22.10.2', 'x64'");
    expect(sql).toContain('E7B3885D3A0FEBB83B7A5CB155EFD8410A9A651A1BE16EAAA35D594C4D1D75D2');
    expect(sql).toContain("'failed_managed_lifecycle'");
    expect(sql).toContain('37119022165 returned 60001/1/60001/1');
    expect(sql).toContain("and status = 'queued' and dispatched_at is null and github_run_id is null");
    expect(sql).not.toMatch(/delete from|qa_pipeline_control|package_eligibility_blocks|status = 'passed'/i);
  });
});

describe('OpenBVE unattended removal eligibility', () => {
  it('blocks customer and QA eligibility while preserving dispatched and terminal evidence', () => {
    const sql = readFileSync(resolve(process.cwd(),
      'supabase/migrations/20260919235112_block_openbve_unsupported_managed_uninstall.sql'), 'utf8');
    expect(sql).toContain('insert into public.package_eligibility_blocks');
    expect(sql).toContain("'leezer3.OpenBVE'");
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("and status = 'queued'");
    expect(sql).toContain('and dispatched_at is null');
    expect(sql).toContain('and github_run_id is null');
    expect(sql).not.toMatch(/delete from|qa_pipeline_control|status = 'passed'/i);
  });
});

const migrationPaths = [
  'supabase/migrations/20260807193111_qa_release_gate.sql',
  'supabase/migrations/20260807205000_qa_candidate_terminal_evidence.sql',
  'supabase/migrations/20260808193500_qa_candidate_catalog_promotion.sql',
  'supabase/migrations/20260808194800_harden_qa_catalog_promotion_order.sql',
  'supabase/migrations/20260815004500_preserve_deployment_config_qa_retries.sql',
  'supabase/migrations/20260831111500_pause_qa_pipeline_on_failed_lifecycle.sql',
];

describe.each(migrationPaths)('QA candidate migration contract: %s', (migrationPath) => {
  const sql = readFileSync(resolve(process.cwd(), migrationPath), 'utf8');

  it('only clears per-attempt evidence when another retry will run', () => {
    for (const column of ['dispatched_at', 'started_at', 'github_run_id', 'github_run_url']) {
      expect(sql).toContain(
        `${column} = case when normalized_outcome = 'retry' and attempts < 2 then null else ${column} end`
      );
    }
  });

  it('keeps terminal retry exhaustion distinct from a re-queued retry', () => {
    expect(sql).toContain("when normalized_outcome = 'retry' and attempts < 2 then 'queued'");
    expect(sql).toContain("when normalized_outcome = 'retry' then 'error'");
  });
});

describe('QA candidate catalog promotion migration contract', () => {
  const sql = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/20260808194800_harden_qa_catalog_promotion_order.sql'),
    'utf8'
  );

  it('requires exact passed package evidence before promotion', () => {
    expect(sql).toContain("result.outcome = 'Passed'");
    expect(sql).toContain('result.tested_version = candidate.version');
    expect(sql).toContain('result.installer_sha256 = candidate.installer_sha256');
    expect(sql).toContain('result.package_profile_sha256 = candidate.package_profile_sha256');
  });

  it('uses an optimistic catalog-version guard to prevent rollback', () => {
    expect(sql).toContain('app.latest_version is not distinct from candidate.catalog_version_at_enqueue');
    expect(sql).toContain('later.enqueued_at > candidate.enqueued_at');
    expect(sql).not.toContain('catalog_version_at_enqueue = candidate.version');
  });

  it('supersedes stale retries and records skipped promotions', () => {
    expect(sql).toContain("set status = 'superseded'");
    expect(sql).toContain('Retry superseded because the catalog version changed after enqueue.');
    expect(sql).toContain('Catalog promotion skipped because a newer release candidate exists.');
    expect(sql).toContain('Catalog promotion skipped because the catalog version changed after enqueue.');
  });
});

describe('QA exact deployment-config retry migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260815004500_preserve_deployment_config_qa_retries.sql'
    ),
    'utf8'
  );

  it('limits catalog-drift supersession to catalog-default candidates', () => {
    const retryGuard = sql.slice(
      sql.indexOf("if normalized_outcome = 'retry'"),
      sql.indexOf("if normalized_outcome = 'passed'")
    );
    expect(retryGuard).toContain("candidate.test_config->>'profileKind' = 'catalog-default'");
    expect(retryGuard).not.toContain("candidate.test_config->>'profileKind' = 'deployment-config'");
  });

  it('continues to restrict catalog promotion to catalog-default candidates', () => {
    expect(sql).toContain("candidate.test_config->>'profileKind' = 'catalog-default'");
    expect(sql).toContain('insert into public.version_history');
  });
});

describe('QA failed-lifecycle fail-close migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831111500_pause_qa_pipeline_on_failed_lifecycle.sql'
    ),
    'utf8'
  );

  it('atomically pauses the global dispatcher after a genuine failed lifecycle', () => {
    const terminalUpdate = sql.indexOf('update public.qa_candidates');
    const changedGuard = sql.indexOf('if changed <> 1 then');
    const failureGuard = sql.indexOf("if normalized_outcome = 'failed' then");
    const pauseUpdate = sql.indexOf('update public.qa_pipeline_control');

    expect(terminalUpdate).toBeGreaterThan(-1);
    expect(changedGuard).toBeGreaterThan(terminalUpdate);
    expect(failureGuard).toBeGreaterThan(changedGuard);
    expect(pauseUpdate).toBeGreaterThan(failureGuard);
    expect(sql).toContain("where id = 'global'");
    expect(sql).toContain('and paused = false');
    expect(sql).toContain("updated_by = 'qa-result-fail-close'");
    expect(sql).toContain("coalesce(nullif(p_summary, ''), 'No summary provided.')");
    expect(sql).toContain("raise exception 'Global QA pipeline control is missing or could not be paused'");
  });

  it('does not pause retries, infrastructure errors, or passed lifecycles', () => {
    const failureBlock = sql.slice(
      sql.indexOf("if normalized_outcome = 'failed' then"),
      sql.indexOf('-- Only catalog-default candidates')
    );

    expect(failureBlock).toContain('update public.qa_pipeline_control');
    expect(failureBlock).not.toContain("normalized_outcome = 'retry'");
    expect(failureBlock).not.toContain("normalized_outcome = 'error'");
    expect(failureBlock).not.toContain("normalized_outcome = 'passed'");
  });

  it('preserves the exact catalog promotion and deployment-config retry contracts', () => {
    expect(sql).toContain("candidate.test_config->>'profileKind' = 'catalog-default'");
    expect(sql).toContain('insert into public.version_history');
    expect(sql).toContain("when normalized_outcome = 'retry' and attempts < 2 then 'queued'");
    expect(sql).toContain("when normalized_outcome = 'retry' then 'error'");
  });
});

describe('QA per-application repair requests replace the global pause', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20261006094500_qa_repair_requests_without_global_pause.sql'
    ),
    'utf8'
  );
  const failureBlock = sql.slice(
    sql.indexOf("if normalized_outcome = 'failed' then"),
    sql.indexOf('-- Only catalog-default candidates')
  );

  it('never pauses the global dispatcher for a failed lifecycle', () => {
    expect(failureBlock).not.toContain('qa_pipeline_control');
    expect(sql).not.toContain("updated_by = 'qa-result-fail-close'");
    expect(failureBlock).toContain('insert into public.qa_repair_requests');
    expect(failureBlock).toContain('on conflict (candidate_id) do nothing');
  });

  it('blocks security verdicts and caps repairs at three re-queues per app and architecture', () => {
    expect(failureBlock).toContain("ilike '%VirusTotal%'");
    expect(failureBlock).toContain("earlier.status = 'requeued'");
    expect(failureBlock).toContain('earlier.architecture = candidate.architecture');
    expect(failureBlock).toContain(
      "case when is_security_failure or prior_requeue_count >= 3 then 'blocked' else 'pending' end"
    );
  });

  it('keeps the repair queue private', () => {
    expect(sql).toContain('alter table public.qa_repair_requests enable row level security');
    expect(sql).toContain('revoke all on table public.qa_repair_requests from public, anon, authenticated');
  });

  it('preserves the retry, promotion and credential contracts of the result function', () => {
    expect(sql).toContain("when normalized_outcome = 'retry' and attempts < 2 then 'queued'");
    expect(sql).toContain("when normalized_outcome = 'retry' then 'error'");
    expect(sql).toContain('insert into public.version_history');
    expect(sql).toContain("raise insufficient_privilege using message = 'Invalid QA synchronization credential'");
    expect(sql).toContain('grant execute on function public.report_qa_candidate_result(text, uuid, text, text) to anon');
  });
});

describe('QA repair requests block only with a confirmed root cause', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20261006124500_qa_repair_block_requires_confirmed_root_cause.sql'
    ),
    'utf8'
  );

  it('allows blocked only for security, a spent re-queue budget, or a confirmed root cause', () => {
    expect(sql).toContain('add constraint qa_repair_requests_block_requires_root_cause check');
    expect(sql).toContain("status <> 'blocked'");
    expect(sql).toContain("or failure_class = 'security'");
    expect(sql).toContain('or prior_requeues >= 3');
    expect(sql).toContain("or coalesce(resolution, '') ~ '^Confirmed root cause: .{20,}'");
  });

  it('reopens app failures that were blocked without a confirmed root cause', () => {
    const reopen = sql.slice(sql.indexOf('update public.qa_repair_requests'), sql.indexOf('alter table'));
    expect(reopen).toContain("set status = 'pending'");
    expect(reopen).toContain("failure_class = 'app_lifecycle'");
    expect(reopen).toContain('prior_requeues < 3');
    expect(reopen).toContain("!~ '^Confirmed root cause: '");
    expect(sql.indexOf('update public.qa_repair_requests')).toBeLessThan(sql.indexOf('add constraint'));
  });
});

describe('QA repair requests track retests of the same candidate', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20261006143000_qa_repair_requeue_same_candidate.sql'
    ),
    'utf8'
  );
  const failureBlock = sql.slice(
    sql.indexOf("if normalized_outcome = 'failed' then"),
    sql.indexOf("if normalized_outcome = 'passed' then")
  );

  it('reopens a re-queued request when its candidate fails again and spends the budget', () => {
    expect(failureBlock).toContain('on conflict (candidate_id) do update');
    expect(failureBlock).toContain('set prior_requeues = public.qa_repair_requests.prior_requeues + 1');
    expect(failureBlock).toContain('or public.qa_repair_requests.prior_requeues + 1 >= 3 then \'blocked\'');
    expect(failureBlock).toContain("where public.qa_repair_requests.status = 'requeued'");
    expect(failureBlock).not.toContain('do nothing');
  });

  it('resolves a re-queued request when its retest passes', () => {
    const passBlock = sql.slice(
      sql.indexOf("if normalized_outcome = 'passed' then"),
      sql.indexOf('-- Only catalog-default candidates')
    );
    expect(passBlock).toContain("set status = 'resolved'");
    expect(passBlock).toContain("and status = 'requeued'");
  });

  it('never pauses the dispatcher and keeps the credential and grant contract', () => {
    expect(sql).not.toContain('qa_pipeline_control');
    expect(sql).toContain("raise insufficient_privilege using message = 'Invalid QA synchronization credential'");
    expect(sql).toContain('grant execute on function public.report_qa_candidate_result(text, uuid, text, text) to anon');
  });
});

describe('QA dispatcher schema contract', () => {
  const sql = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/20260807193111_qa_release_gate.sql'),
    'utf8'
  );

  it('defines superseded as terminal and provides its completion timestamp', () => {
    expect(sql).toContain("'error', 'superseded'");
    expect(sql).toContain('finished_at timestamptz');
  });

  it('enforces a non-null integer priority and a single active candidate', () => {
    expect(sql).toContain('priority integer not null default 0');
    expect(sql).toContain('create unique index qa_candidates_single_active_idx');
    expect(sql).toContain("where status in ('dispatched', 'running')");
  });
});

describe('QA live dashboard migration contract', () => {
  const sql = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/20260808165628_qa_live_dashboard.sql'),
    'utf8'
  );

  it('keeps phase writes monotonic and limited to active candidates', () => {
    expect(sql).toContain("status in ('dispatched', 'running')");
    expect(sql).toContain('p_observed_at > phase_updated_at');
    expect(sql).toContain('returns boolean');
  });

  it('preserves User context while stripping public execution provenance', () => {
    expect(sql).toContain("row_data.environment->>'executionContext' = 'User'");
    expect(sql).toContain('test_id = null');
    expect(sql).toContain('github_run_id = null');
  });
});

describe('QA retry phase reset migration contract', () => {
  const sql = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/20260808182702_clear_qa_retry_phase.sql'),
    'utf8'
  );

  it('clears previous-attempt phase evidence only when a retry is re-queued', () => {
    for (const column of ['phase', 'phase_started_at', 'phase_updated_at']) {
      expect(sql).toContain(
        `${column} = case when normalized_outcome = 'retry' and attempts < 2 then null else ${column} end`
      );
    }
  });
});

describe('QA effective configuration migration contract', () => {
  const sql = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/20260809060000_add_qa_effective_configuration.sql'),
    'utf8'
  );

  it('allows only the compact public configuration shape', () => {
    for (const field of [
      'deployMode',
      'vendorSilentArguments',
      'restartBehavior',
      'promptConfiguration',
      'processCloseCount',
      'uiEvidenceExpected',
    ]) {
      expect(sql).toContain(`'${field}'`);
    }
    expect(sql).toContain("effective_configuration - array[");
    expect(sql).not.toMatch(/promptMessage|processName|brandingPath|registryPath|fileSystemPath/);
  });

  it('keeps the legacy helper private while syncing the new column', () => {
    expect(sql).toContain('effective_configuration = excluded.effective_configuration');
    expect(sql).toContain('from public, anon, authenticated, service_role');
  });
});

describe('demanded-app QA backfill migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260809204500_demanded_app_qa_backfill.sql'
    ),
    'utf8'
  );

  it('selects only supported, demanded apps missing current catalog QA', () => {
    expect(sql).toContain('from public.upload_history as history');
    expect(sql).toContain("policy.policy_type = 'auto_update'");
    expect(sql).toContain('policy.is_enabled is true');
    expect(sql).toContain('app.is_verified is true');
    expect(sql).toContain('app.is_winget_verified is true');
    expect(sql).toContain("app.app_source = 'win32'");
    expect(sql).toContain('app.is_locale_variant is false');
    expect(sql).toContain('candidate.version = app.latest_version');
    expect(sql).toContain("candidate.status <> 'superseded'");
    expect(sql).toContain("candidate.test_config @> '{\"profileKind\":\"catalog-default\"}'::jsonb");
  });

  it('keeps selection bounded, indexed, and service-only', () => {
    expect(sql).toContain('limit greatest(1, least(coalesce(p_limit, 3), 100))');
    expect(sql).toContain('qa_candidates_current_catalog_profile_idx');
    expect(sql).toContain("set search_path = ''");
    expect(sql).toContain('from public, anon, authenticated');
    expect(sql).toContain('to service_role');
  });
});

describe('customer-deployed QA campaign migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260810115941_restrict_qa_backfill_to_deployed_apps.sql'
    ),
    'utf8'
  );

  it('requires upload history and uses auto-update only for ordering', () => {
    expect(sql).toContain('from public.upload_history as history');
    expect(sql).toContain("policy.policy_type = 'auto_update'");
    expect(sql).toContain('from deployed');
    expect(sql).not.toContain('union all');
  });
});

describe('QA package compatibility block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260812072500_qa_package_compatibility_blocks.sql'
    ),
    'utf8'
  );

  it('records an exact immutable installer tuple and keeps it private', () => {
    expect(sql).toContain('primary key (winget_id, version, architecture, installer_sha256)');
    expect(sql).toContain("block_code in ('user_scope_machine_dependencies')");
    expect(sql).toContain('enable row level security');
    expect(sql).toContain('from public, anon, authenticated');
    expect(sql).toContain('to service_role');
  });

  it('skips only the blocked version while preserving deployed-only demand', () => {
    expect(sql).toContain('from public.qa_package_blocks as block');
    expect(sql).toContain('block.version = app.latest_version');
    expect(sql).toContain('from public.upload_history as history');
    expect(sql).toContain('from deployed');
    expect(sql).not.toContain('union all');
  });
});

describe('failed QA backfill priority migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260812184500_prioritize_failed_qa_backfill.sql'
    ),
    'utf8'
  );

  it('prioritizes only failures for the current catalog version', () => {
    expect(sql).toContain('current_app.latest_version = candidate.version');
    expect(sql).toContain("candidate.status in ('failed', 'error')");
    expect(sql).toContain('failure.last_failed_at desc nulls last');
    expect(sql.indexOf('failure.last_failed_at desc nulls last')).toBeLessThan(
      sql.indexOf('demand.has_auto_update desc')
    );
  });

  it('preserves the customer-demand, compatibility, and service-only boundaries', () => {
    expect(sql).toContain('from public.upload_history as history');
    expect(sql).toContain('from public.qa_package_blocks as block');
    expect(sql).toContain("candidate.test_config @> '{\"profileKind\":\"catalog-default\"}'::jsonb");
    expect(sql).toContain('limit greatest(1, least(coalesce(p_limit, 3), 100))');
    expect(sql).toContain("set search_path = ''");
    expect(sql).toContain('from public, anon, authenticated');
    expect(sql).toContain('to service_role');
  });
});

describe('retired catalog app migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260812205027_block_retired_catalog_apps.sql'
    ),
    'utf8'
  );

  it('defines a private application-level block and keeps catalog verification false', () => {
    expect(sql).toContain('create table public.package_eligibility_blocks');
    expect(sql).toContain("block_code in ('vendor_retired')");
    expect(sql).toContain('before insert or update on public.curated_apps');
    expect(sql).toContain('new.is_verified := false');
    expect(sql).toContain('enable row level security');
    expect(sql).toContain('from public, anon, authenticated');
    expect(sql).toContain('to service_role');
  });

  it('blocks Autodesk Desktop App from retries and customer-deployed backfill', () => {
    expect(sql).toContain("'Autodesk.DesktopApp'");
    expect(sql).toContain("candidate.status = 'queued'");
    expect(sql).toContain('from public.package_eligibility_blocks as eligibility_block');
    expect(sql).toContain('from public.qa_package_blocks as block');
    expect(sql).toContain('from public.upload_history as history');
    expect(sql).toContain('failure.last_failed_at desc nulls last');
  });
});

describe('unsupported managed uninstall migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260814111854_block_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks Cygwin consistently across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Cygwin.Cygwin'");
    expect(sql).toContain('https://cygwin.com/faq/faq.html#faq.setup.uninstall-all');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status = 'queued'");
  });
});

describe('CapCut managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260814142700_block_capcut_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks CapCut consistently across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'ByteDance.CapCut'");
    expect(sql).toContain('https://github.com/microsoft/winget-pkgs/pull/413669');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Firezone managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260814165000_block_firezone_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks Firezone consistently across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Firezone.Client.GUI'");
    expect(sql).toContain(
      'https://github.com/firezone/firezone/blob/gui-client-1.5.16/rust/gui-client/src-tauri/win_files/sparse-package.wxs'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('AOMEI managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260815054000_block_aomei_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks AOMEI consistently across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'AOMEI.PartitionAssistant'");
    expect(sql).toContain('https://www.diskpart.com/help/install-and-uninstall.html');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('NVIDIA GeForce NOW managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260815063000_block_nvidia_geforce_now_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unreliable bootstrapper across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Nvidia.GeForceNow'");
    expect(sql).toContain(
      'https://github.com/microsoft/winget-pkgs/issues/56299'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Roblox managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260815151000_block_roblox_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unreliable lifecycle across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Roblox.Roblox'");
    expect(sql).toContain(
      'https://github.com/microsoft/winget-pkgs/pull/391567'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Sonos Controller managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260815191000_block_sonos_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported Sonos launcher across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Sonos.Controller'");
    expect(sql).toContain(
      'https://ideas.patchmypc.com/ideas/PATCHMYPC-I-1498'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Nmap managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260816183000_block_nmap_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported Nmap installer across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Insecure.Nmap'");
    expect(sql).toContain(
      'https://github.com/microsoft/winget-pkgs/issues/341747'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('ExpressVPN managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260818162500_block_expressvpn_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the undocumented ExpressVPN 14 installer across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'ExpressVPN.ExpressVPN'");
    expect(sql).toContain(
      'https://github.com/microsoft/winget-pkgs/pull/390529'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Bria managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260818165200_block_bria_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported Bria removal lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Bria.Bria'");
    expect(sql).toContain(
      'https://support.counterpath.com/hc/how-to-fully-uninstall-bria'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Acronis managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260818213904_block_acronis_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported Acronis removal lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Acronis.CyberProtectHomeOffice'");
    expect(sql).toContain(
      'https://dl.acronis.com/u/pdf/ATI2026_userguidewindows_en-US.pdf'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('3CX Phone System managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260818171800_block_3cx_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported 3CX removal lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'3CX.PhoneSystem'");
    expect(sql).toContain('https://www.3cx.com/docs/upgrading-pbx/');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('PotPlayer managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260818183000_block_potplayer_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported PotPlayer LocalSystem install across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Daum.PotPlayer'");
    expect(sql).toContain(
      'https://learn.microsoft.com/en-us/answers/questions/991238/sccm-deployed-apps-failed-with-errors'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Yandex Browser managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260815204500_block_yandex_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the interactive Yandex uninstaller across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Yandex.Browser'");
    expect(sql).toContain(
      'https://browser.yandex.com/help/en/about/install'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Lark EXE managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260815235000_block_lark_exe_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the interactive Lark EXE while preserving the enterprise MSI route', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'ByteDance.Lark'");
    expect(sql).toContain('ByteDance.Lark.MSI');
    expect(sql).toContain(
      'https://www.larksuite.com/hc/en-US/articles/360048487868-deploy-lark-by-using-microsoft-installer'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('DWG FastView managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260816135000_block_dwgfastview_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unreliable vendor uninstaller across catalog, customer packaging, and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Gstarsoft.DWGFastView'");
    expect(sql).toContain('Gstarsoft.DWGFastView.installer.yaml');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Malwarebytes consumer managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260816193746_block_malwarebytes_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the interactive consumer removal flow across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Malwarebytes.Malwarebytes'");
    expect(sql).toContain('31589300070683-Uninstall-Malwarebytes-for-Windows-and-Mac');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Insta360 Link Controller managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260817131620_block_insta360_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unreliable vendor removal flow across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Insta360.Link.Controller'");
    expect(sql).toContain('controller-client-error/crash');
    expect(sql).toContain('{C05A30CA-A10A-4553-9524-5B377F959166}_is1');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Logitech SetPoint managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260817133612_block_setpoint_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the interactive legacy removal flow across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Logitech.SetPoint'");
    expect(sql).toContain('360023237354-Unable-to-customize-my-mouse-or-keyboard-in-SetPoint');
    expect(sql).toContain('exact sp6');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Battle.net managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260817145500_block_battlenet_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the interactive vendor removal flow across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Blizzard.BattleNet'");
    expect(sql).toContain('us.support.blizzard.com/en/article/30304');
    expect(sql).toContain('exact Battle.net registration');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('QA package result duration migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260812114805_qa_package_result_duration.sql'
    ),
    'utf8'
  );

  it('stores measured duration for every exact package profile', () => {
    expect(sql).toContain('add column if not exists overall_duration_seconds numeric');
    expect(sql).toContain('row_data.overall_duration_seconds');
    expect(sql).toContain('overall_duration_seconds = excluded.overall_duration_seconds');
    expect(sql).toContain('overall_duration_seconds is null or overall_duration_seconds >= 0');
  });

  it('retains the authenticated replay guard and restricted RPC grants', () => {
    expect(sql).toContain('QA result rows must share one non-null source synchronization timestamp');
    expect(sql).toContain('Stale or replayed QA synchronization payload');
    expect(sql).toContain('from public, authenticated, service_role');
    expect(sql).toContain('to anon');
  });
});

describe('QA candidate operator recovery migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260812174000_qa_candidate_operator_recovery.sql'
    ),
    'utf8'
  );

  it('uses the bounded synchronization credential and only terminal infrastructure states', () => {
    expect(sql).toContain("extensions.digest(coalesce(p_secret, ''), 'sha256')");
    expect(sql).toContain("test_level = 'psadt-package'");
    expect(sql).toContain("status in ('error', 'superseded')");
    expect(sql).not.toContain("status in ('failed'");
    expect(sql).not.toContain("status in ('dispatched', 'running')");
  });

  it('clears all prior attempt state and exposes only the narrow RPC', () => {
    for (const column of [
      'attempts = 0',
      'dispatched_at = null',
      'started_at = null',
      'finished_at = null',
      'github_run_id = null',
      'github_run_url = null',
      'phase = null',
      'live_activity = null',
      'live_log = null',
      'failure_summary = null',
    ]) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain('from public, authenticated, service_role');
    expect(sql).toContain('to anon');
  });
});

describe('QA package compatibility block expansion contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260814085000_expand_qa_package_compatibility_blocks.sql'
    ),
    'utf8'
  );

  it('keeps every reviewed preflight incompatibility version-specific', () => {
    expect(sql).toContain('alter table public.qa_package_blocks');
    expect(sql).toContain("'user_scope_machine_dependencies'");
    expect(sql).toContain("'user_scope_elevation_required'");
    expect(sql).toContain("'trusted_installer_tuple_unavailable'");
    expect(sql).toContain("'unreviewed_dependency'");
  });
});

describe('Divoom expired signing certificate block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831152500_block_divoom_expired_signing_certificate.sql'
    ),
    'utf8'
  );

  it('blocks only the exact rejected vendor payload', () => {
    expect(sql).toContain("'r12f.DivoomGateway'");
    expect(sql).toContain("'0.1.42.0'");
    expect(sql).toContain("'x64'");
    expect(sql).toContain(
      "'3C76B4F9B0539A6C617E424A333F857B61402BD001FCECB8E325D0134CD3C16A'"
    );
    expect(sql).toContain("'expired_signing_certificate'");
    expect(sql).toContain('0x800B0101');
    expect(sql).toContain(
      'on conflict (winget_id, version, architecture, installer_sha256) do update'
    );
    expect(sql).not.toContain('update public.curated_apps');
  });
});

describe('WeSing user-scope elevation block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831162000_block_wesing_user_scope_elevation.sql'
    ),
    'utf8'
  );

  it('blocks only the exact rejected standard-user payload', () => {
    expect(sql).toContain("'Tencent.WeSingLiveAssistant'");
    expect(sql).toContain("'0.0.0.0'");
    expect(sql).toContain("'x86'");
    expect(sql).toContain(
      "'0D009D4ACEB24BDC8220357E972B4D17B0B9D5BFA8B1E637EBC87BF8C5FADDCC'"
    );
    expect(sql).toContain("'user_scope_elevation_required'");
    expect(sql).toContain('ERROR_CANCELLED');
    expect(sql).toContain(
      'on conflict (winget_id, version, architecture, installer_sha256) do update'
    );
    expect(sql).not.toContain('update public.curated_apps');
  });
});

describe('Kangaroo machine-scope system-profile block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831165500_block_kangaroo_system_profile_install.sql'
    ),
    'utf8'
  );

  it('blocks only the exact unusable machine-scope payload', () => {
    expect(sql).toContain("'Taozuhong.KangarooMultiple'");
    expect(sql).toContain("'9.7.1.801'");
    expect(sql).toContain("'x64'");
    expect(sql).toContain(
      "'EFFD25236CD45111EB28E075C2AF4CD1CF9DEF23B9DEB2F728B355D8C62710E2'"
    );
    expect(sql).toContain("'machine_scope_system_profile_install'");
    expect(sql).toContain('LocalSystem');
    expect(sql).toContain('missing uninstaller');
    expect(sql).toContain(
      'on conflict (winget_id, version, architecture, installer_sha256) do update'
    );
    expect(sql).not.toContain('update public.curated_apps');
  });
});

describe('Crypt missing install identity block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831173000_block_crypt_missing_install_identity.sql'
    ),
    'utf8'
  );

  it('blocks only the exact payload without an authoritative lifecycle', () => {
    expect(sql).toContain("'TheCryptTeam.Crypt'");
    expect(sql).toContain("'1.6.0'");
    expect(sql).toContain("'x64'");
    expect(sql).toContain(
      "'816DE63CB4F8E09C76B932EED6E92577CFCF97BD8FA9D29937BE88EBA49C9CC5'"
    );
    expect(sql).toContain("'missing_authoritative_install_identity'");
    expect(sql).toContain('WebView2 runtime registration');
    expect(sql).toContain('safe removal are impossible');
    expect(sql).toContain(
      'on conflict (winget_id, version, architecture, installer_sha256) do update'
    );
    expect(sql).not.toContain('update public.curated_apps');
  });
});

describe('StudioTrans machine-scope system-profile block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831182500_block_studiotrans_system_profile_install.sql'
    ),
    'utf8'
  );

  it('blocks only the exact payload with an unusable machine lifecycle', () => {
    expect(sql).toContain("'xinpianchang.StudioTrans'");
    expect(sql).toContain("'1.2.4'");
    expect(sql).toContain("'x64'");
    expect(sql).toContain(
      "'67E5BD9AB9774F386BFD4EBE06FC4A3F06EC00E0B8AF68A48FBF5CCB8E0ADD85'"
    );
    expect(sql).toContain("'machine_scope_system_profile_install'");
    expect(sql).toContain('LocalSystem profile');
    expect(sql).toContain('missing uninstaller');
    expect(sql).toContain(
      'on conflict (winget_id, version, architecture, installer_sha256) do update'
    );
    expect(sql).not.toContain('update public.curated_apps');
  });
});

describe('Y8 Browser machine-scope system-profile block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831191500_block_y8browser_system_profile_install.sql'
    ),
    'utf8'
  );

  it('blocks only the exact payload with an unusable machine lifecycle', () => {
    expect(sql).toContain("'Y8Games.Y8Browser'");
    expect(sql).toContain("'1.0.11'");
    expect(sql).toContain("'x86'");
    expect(sql).toContain(
      "'AE0FA64D18AE2423939AC7015A2CC2F6BC781DAD57760B1FED60BD76609991C8'"
    );
    expect(sql).toContain("'machine_scope_system_profile_install'");
    expect(sql).toContain('LocalSystem profile');
    expect(sql).toContain('missing vendor uninstaller');
    expect(sql).toContain('33417125026');
    expect(sql).toContain(
      'on conflict (winget_id, version, architecture, installer_sha256) do update'
    );
    expect(sql).not.toContain('update public.curated_apps');
  });
});

describe('Retoolkit machine-scope system-profile block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260901004000_block_retoolkit_system_profile_install.sql'
    ),
    'utf8'
  );

  it('blocks only the exact payload with an unusable machine lifecycle', () => {
    expect(sql).toContain("'mentebinaria.retoolkit'");
    expect(sql).toContain("'2023.05'");
    expect(sql).toContain("'x64'");
    expect(sql).toContain(
      "'1EB3511E8B816641D3EE6686BFC61329B54532BFD5CD8A65AA20F154EE55D120'"
    );
    expect(sql).toContain("'machine_scope_system_profile_install'");
    expect(sql).toContain('LocalSystem profile');
    expect(sql).toContain('reviewed 45-minute ceiling');
    expect(sql).toContain('33428216044');
    expect(sql).toContain('33434832863');
    expect(sql).toContain('33441897643');
    expect(sql).toContain(
      'on conflict (winget_id, version, architecture, installer_sha256) do update'
    );
    expect(sql).not.toContain('update public.curated_apps');
  });
});

describe('unsupported dependency shape compatibility block contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260814121500_block_unsupported_dependency_shapes.sql'
    ),
    'utf8'
  );

  it('keeps unsupported dependency shapes out of QA and customer packages', () => {
    expect(sql).toContain('alter table public.qa_package_blocks');
    expect(sql).toContain("'unsupported_dependency_shape'");
  });
});

describe('Canon printer driver managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260818194500_block_canon_printer_driver_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the undocumented plain EXE lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Canon.GPCL6_V4_PrinterDriver_V21.00'");
    expect(sql).toContain('d7f86d1703d858d6f7fe0308016a2134f05cc03e');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Wiimms ISO Tools managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260826140000_block_wiimm_iso_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the incomplete publisher lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Wiimm.ISO'");
    expect(sql).toContain('windows-uninstall.sh');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('darktable managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260819113500_block_darktable_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the non-terminating LocalSystem lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'darktable.darktable'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32246509168'
    );
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('FlashPrint managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260821164000_block_flashprint_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the non-terminating nested LocalSystem lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Flashforge.FlashPrint'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32501894421'
    );
    expect(sql).toContain('reviewed 15-minute LocalSystem installation ceiling');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('.NET Framework Developer Pack managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260821180000_block_dotnet_developerpack_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the legacy developer pack after both exact vendor removal identities fail', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Microsoft.DotNet.Framework.DeveloperPack.4.6'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32510508197'
    );
    expect(sql).toContain('exact Burn removal command');
    expect(sql).toContain('exact legacy MSI identity');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('TreeSize managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260821195200_block_treesize_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks TreeSize after both exact Inno install modes fail managed removal', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'JAMSoftware.TreeSize'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32519690272'
    );
    expect(sql).toContain('default current-user mode');
    expect(sql).toContain('reviewed /ALLUSERS administrative mode');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('WPS Office unsupported managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260821212500_block_wps_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks both failed unattended WPS execution contexts', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Kingsoft.WPSOffice'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32527160668'
    );
    expect(sql).toContain('user scope requests elevation and is cancelled');
    expect(sql).toContain('reviewed LocalSystem -S retry stalls without activity');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('SQL Server 2017 Express unsupported managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260821233000_block_sql_server_2017_express_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the deployment-specific SQL Server lifecycle from generic packaging', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Microsoft.SQLServer.2017.Express'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32536238628'
    );
    expect(sql).toContain('features or role, instance identity, and SQL sysadmin accounts');
    expect(sql).toContain('exact manifest command exited -1');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('SQL Server 2025 Express unsupported managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822120000_block_sql_server_2025_express_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the deployment-specific SQL Server lifecycle from generic packaging', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Microsoft.SQLServer.2025.Express'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32566074806'
    );
    expect(sql).toContain('features or role, instance identity, and SQL sysadmin accounts');
    expect(sql).toContain('exact manifest command exited -1');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('QA canonical sync statement timeout migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822000500_extend_qa_sync_statement_timeout.sql'
    ),
    'utf8'
  );

  it('extends only the secret-gated sync RPC instead of the shared anon role', () => {
    expect(sql).toContain(
      'alter function public.sync_qa_results_v2(text, jsonb, jsonb, boolean)'
    );
    expect(sql).toContain("set statement_timeout = '30s'");
    expect(sql).not.toContain('alter role anon');
    expect(sql).not.toContain('alter role authenticator');
  });
});

describe('OpenSCAD unsupported managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822005500_block_openscad_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the vendor-confirmed orphaned uninstall registration lifecycle', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'OpenSCAD.OpenSCAD'");
    expect(sql).toContain('https://github.com/openscad/openscad/issues/5494');
    expect(sql).toContain('documented /S switch');
    expect(sql).toContain('full five-minute completion window');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Open Live Writer unsupported managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822010000_block_openlivewriter_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the Squirrel per-user lifecycle from LocalSystem deployment', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'OpenLiveWriter.OpenLiveWriter'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32541754573'
    );
    expect(sql).toContain('executing user\'s %LocalAppData%');
    expect(sql).toContain('SYSTEM profile instead of employee profiles');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('.NET Native Runtime AppX framework managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260831011500_block_dotnet_native_runtime_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the dependency-bound framework across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Microsoft.DotNet.Native.Runtime'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/33346306805'
    );
    expect(sql).toContain('0x80073CF3 dependency/conflict validation');
    expect(sql).toContain('package remains detected');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('ReSharper EAP host-dependent install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260821104500_block_resharper_eap_host_dependent_install.sql'
    ),
    'utf8'
  );

  it('blocks the Visual Studio-dependent lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'JetBrains.ReSharper.EAP'");
    expect(sql).toContain(
      'https://www.jetbrains.com/help/resharper/Installation_Guide.html'
    );
    expect(sql).toContain('32472961245');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('dotUltimate full-suite install block migration contract', () => {
  it('blocks only the suite across customer packaging and QA', () => {
    const sql = readFileSync(resolve(process.cwd(),
      'supabase/migrations/20261224062819_block_dotultimate_full_suite_install.sql'), 'utf8');
    const statements = sql.replace(/^--.*$/gm, '').replace(/\s+/g, ' ');

    expect(sql).toContain('51498537044');
    expect(statements).toMatch(/insert into public\.package_eligibility_blocks .* values \( 'JetBrains\.dotUltimate', 'unsupported_managed_install',/);
    expect(statements).toContain('on conflict (winget_id) do update');
    expect(statements).toContain(
      "update public.curated_apps set is_verified = false where winget_id = 'JetBrains.dotUltimate';"
    );
    expect(statements).toMatch(/update public\.qa_candidates set status = 'superseded', [^;]* where winget_id = 'JetBrains\.dotUltimate' and status in \('queued', 'failed'\);/);
    expect(statements.trim().split(';').filter(Boolean)).toHaveLength(3);
  });
});

describe('ReSharper stable host-dependent install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822083000_block_resharper_host_dependent_install.sql'
    ),
    'utf8'
  );

  it('blocks the Visual Studio-dependent lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'JetBrains.ReSharper'");
    expect(sql).toContain(
      'https://www.jetbrains.com/help/resharper/Installation_Guide.html'
    );
    expect(sql).toContain('32556611318');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Gather SYSTEM-profile install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822093000_block_gather_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the per-user lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Gather.Gather'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32558961384'
    );
    expect(sql).toContain('systemprofile');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Amazon Music managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822100000_block_amazon_music_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the incomplete vendor removal lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Amazon.Music'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32559549247'
    );
    expect(sql).toContain('fifteen minutes');
    expect(sql).toContain('residual snapshot');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Standard Notes SYSTEM-profile lifecycle block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822104500_block_standard_notes_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unsafe per-user lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'StandardNotes.StandardNotes'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32562682034'
    );
    expect(sql).toContain('LocalSystem profile');
    expect(sql).toContain('2,890');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('superProductivity SYSTEM-profile lifecycle block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822111500_block_superproductivity_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unsafe per-user lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'JohannesMillan.superProductivity'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32564266080'
    );
    expect(sql).toContain('LocalSystem profile');
    expect(sql).toContain('2,914');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('AMD Cloud Edition hardware-dependent install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260821132000_block_amd_cloud_hardware_dependent_install.sql'
    ),
    'utf8'
  );

  it('blocks the Azure AMD GPU-dependent lifecycle across customer packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'AMD.AMDSoftwareCloudEdition'");
    expect(sql).toContain(
      'https://learn.microsoft.com/en-us/azure/virtual-machines/windows/n-series-amd-driver-setup'
    );
    expect(sql).toContain('32484265649');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed')");
  });
});

describe('Teradata TTU Base suite managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822130000_block_teradata_base_suite_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks both suite aliases after the exact vendor removal left the suite installed', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Teradata.TeradataBaseSuite'");
    expect(sql).toContain("'Teradata.TTUBase'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32568333477'
    );
    expect(sql).toContain('all 28 added uninstall entries');
    expect(sql).toContain('6,033');
    expect(sql).toContain('all 18 shortcuts');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Wise Disk Cleaner managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822133000_block_wise_disk_cleaner_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the incomplete vendor removal lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'WiseCleaner.WiseDiskCleaner'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32569486048'
    );
    expect(sql).toContain('Wise Disk Cleaner_is1');
    expect(sql).toContain('both shortcuts');
    expect(sql).toContain('2,967');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Tencent QQ NT managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822170000_block_tencent_qq_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the interactive vendor removal lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Tencent.QQ.NT'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32582110657'
    );
    expect(sql).toContain('exact QQ registration');
    expect(sql).toContain('both shortcuts');
    expect(sql).toContain('4,826');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Git for Windows SDK managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260822173000_block_git_sdk_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the extraction-only SDK lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Git.SDK'");
    expect(sql).toContain(
      'git-sdk-1.0.8/sdk-installer/release.sh'
    );
    expect(sql).toContain('self-extracting .7z archive');
    expect(sql).toContain('zero matching uninstall entries');
    expect(sql).toContain('2,944');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Webroot tenant-provisioned install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260823061000_block_webroot_unlicensed_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unprovisioned generic catalog install across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Webroot.SecureAnywhere'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32620368724'
    );
    expect(sql).toContain('32617479599');
    expect(sql).toContain('GUILIC');
    expect(sql).toContain('CMDLINE=SME,quiet');
    expect(sql).toContain('30-minute');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('QA demand reconciliation migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260823180000_advance_qa_demand_reconciliation.sql'
    ),
    'utf8'
  );

  it('keeps deterministic unavailable observations private and scoped to a WinGet head', () => {
    expect(sql).toContain('create table public.qa_catalog_reconciliations');
    expect(sql).toContain('primary key (winget_id, catalog_version)');
    expect(sql).toContain("observed_head_sha ~ '^[a-f0-9]{40}$'");
    expect(sql).toContain('enable row level security');
    expect(sql).toContain('from public, anon, authenticated');
    expect(sql).toContain('to service_role');
    expect(sql).toContain('poll_state.head_sha = reconciliation.observed_head_sha');
  });

  it('uses captured catalog versions and seeds only exact quarantined tuples', () => {
    expect(sql).toContain('candidate.catalog_version_at_enqueue = app.latest_version');
    expect(sql).toContain('join public.installer_health as health');
    expect(sql).toContain("health.status = 'quarantined'");
    expect(sql).toContain('health.installer_url = candidate.installer_url');
    expect(sql).toContain('health.expected_sha256 = candidate.installer_sha256');
    expect(sql).toContain("'installer_hash_quarantined'");
    expect(sql).not.toContain('health.version = app.latest_version');
    expect(sql).toContain('from public.package_eligibility_blocks as eligibility_block');
    expect(sql).toContain('from public.qa_package_blocks as block');
  });

  it('preserves bounded deployed-only demand and failed-app priority', () => {
    expect(sql).toContain('from public.upload_history as history');
    expect(sql).toContain('failure.last_failed_at desc nulls last');
    expect(sql).toContain('limit greatest(1, least(coalesce(p_limit, 3), 100))');
  });
});

describe('QA live-version reconciliation migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260823195500_recognize_live_qa_version_coverage.sql'
    ),
    'utf8'
  );

  it('recognizes the immutable live version after the curated catalog catches up', () => {
    expect(sql).toContain('candidate.version = current_app.latest_version');
    expect(sql).toContain('candidate.version = app.latest_version');
    expect(sql).toContain('candidate.catalog_version_at_enqueue = app.latest_version');
    expect(sql).not.toContain('candidate.catalog_version_at_enqueue is null');
    expect(sql).toContain("candidate.test_config @> '{\"profileKind\":\"catalog-default\"}'::jsonb");
  });

  it('preserves the production demand, block, and current-head reconciliation guards', () => {
    expect(sql).toContain('from public.upload_history as history');
    expect(sql).toContain('from public.package_eligibility_blocks as eligibility_block');
    expect(sql).toContain('from public.qa_package_blocks as block');
    expect(sql).toContain('poll_state.head_sha = reconciliation.observed_head_sha');
    expect(sql).toContain('failure.last_failed_at desc nulls last');
    expect(sql).toContain('limit greatest(1, least(coalesce(p_limit, 3), 100))');
  });
});

describe('QA idle catalog backfill migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260824101502_add_qa_idle_catalog_backfill.sql'
    ),
    'utf8'
  );

  it('uses idle capacity only and keeps the selector private', () => {
    expect(sql).toContain("waiting_work.status = 'queued'");
    expect(sql).toContain("active_work.status in ('dispatched', 'running')");
    expect(sql).toContain('security invoker');
    expect(sql).toContain('from public, anon, authenticated');
    expect(sql).toContain('to service_role');
    expect(sql).toContain('limit greatest(1, least(coalesce(p_limit, 3), 20))');
  });

  it('selects popular verified Win32 apps without bypassing QA safety state', () => {
    expect(sql).toContain("app.app_source = 'win32'");
    expect(sql).toContain('app.popularity_rank asc nulls last');
    expect(sql).toContain('app.chocolatey_downloads desc nulls last');
    expect(sql).toContain('from public.package_eligibility_blocks as eligibility_block');
    expect(sql).toContain('from public.qa_package_blocks as block');
    expect(sql).toContain('candidate.version = app.latest_version');
    expect(sql).toContain('poll_state.head_sha = reconciliation.observed_head_sha');
  });
});

describe('Retry-aware idle catalog backfill migration contract', () => {
  const sql = readFileSync(resolve(process.cwd(),
    'supabase/migrations/20261008080541_qa_idle_catalog_backfill_due_waiting_work.sql'), 'utf8');
  it('yields to due or active work and preserves private execution', () => {
    expect(sql).toContain("waiting_work.status = 'queued' and waiting_work.next_retry_at <= now()");
    expect(sql).toContain("active_work.status in ('dispatched', 'running')");
    expect(sql).toContain('security invoker');
    expect(sql).toContain("set search_path = ''");
    expect(sql).toContain('from public, anon, authenticated');
    expect(sql).toContain('to service_role');
    expect(sql).not.toContain('alter table');
  });
});

describe('DesktopOK managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260824163000_block_desktopok_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported vendor removal lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'SoftwareOK.DesktopOK'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32747225410'
    );
    expect(sql).toContain('exact DesktopOK registration');
    expect(sql).toContain('three isolated lifecycle runs');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Elgato Stream Deck managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260825203000_block_elgato_streamdeck_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the repeatedly stalled MSI lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Elgato.StreamDeck'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32882785478'
    );
    expect(sql).toContain('five isolated LocalSystem lifecycle runs');
    expect(sql).toContain('CloseApplication custom action');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Speek managed lifecycle block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260824165000_block_speek_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the disproven non-ARP adapter across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Speek.Speek'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32752063718'
    );
    expect(sql).toContain('requests user-level execution');
    expect(sql).toContain('zero new uninstall entries');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('WinSCP Beta installer source block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260825120000_block_winscp_beta_unavailable_installer_source.sql'
    ),
    'utf8'
  );

  it('blocks an installer the packaging service can never fetch', () => {
    expect(sql).toContain("'unsupported_installer_source'");
    expect(sql).toContain("'WinSCP.WinSCP.Beta'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32475327124'
    );
    expect(sql).toContain('HTTP 403');
    expect(sql).toContain('source-access restriction');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });

  it('keeps the new code in the shared block_code constraint', () => {
    expect(sql).toContain('package_eligibility_blocks_block_code_check');
    for (const code of [
      'vendor_retired',
      'upstream_removed',
      'unsupported_managed_install',
      'unsupported_managed_uninstall',
      'unsupported_installer_source',
    ]) {
      expect(sql).toContain(`'${code}'`);
    }
  });

  it('closes any open community request for the blocked id', () => {
    expect(sql).toContain('update public.app_suggestions');
    expect(sql).toContain("status = 'rejected'");
    expect(sql).toContain("status in ('pending', 'approved')");
  });

  it('does not block the reviewed stable WinSCP id', () => {
    expect(sql).not.toContain("'WinSCP.WinSCP',");
  });
});

describe('Ximalaya Live managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260826124500_block_ximalaya_live_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the disproven unattended install across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'Ximalaya.XimalayaLive'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32956188340'
    );
    expect(sql).toContain('default Nullsoft /S argument');
    expect(sql).toContain('added no uninstall registration');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Q-Dir managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260826230401_block_qdir_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the repeatedly disproven vendor removal lifecycle', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'SoftwareOK.Q-Dir'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/33008768166'
    );
    expect(sql).toContain('two isolated LocalSystem lifecycle runs');
    expect(sql).toContain('Press any key to exit');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('MD Editor managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260827180000_block_md_editor_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the disproven Tauri MSI lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'rushabhpasad.MDEditor'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/33100285782'
    );
    expect(sql).toContain('Four isolated LocalSystem strategies');
    expect(sql).toContain('CostFinalize');
    expect(sql).toContain('REMOVE=ALL');
    expect(sql).toContain('ADDLOCAL=MainProgram,Environment,External');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('ROBOTC managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260828003000_block_robotc_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks both disproven ROBOTC removal strategies across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'Robomatter.ROBOTC.LEGOMindstorms'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/33121783325'
    );
    expect(sql).toContain('two isolated LocalSystem lifecycle runs');
    expect(sql).toContain('281-second no-activity timeout');
    expect(sql).toContain('direct exact MSI removal');
    expect(sql).toContain('manifest-hashed InstallShield wrapper');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('League of Legends LA1 managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260828014000_block_league_la1_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the unbounded online bootstrapper across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'RiotGames.LeagueOfLegends.LA1'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/33126223846'
    );
    expect(sql).toContain('272-second no-activity guard');
    expect(sql).toContain('managed detection marker');
    expect(sql).toContain('one unambiguous vendor uninstall registration');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('DirPrintOK managed uninstall block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260829014500_block_dirprintok_unsupported_managed_uninstall.sql'
    ),
    'utf8'
  );

  it('blocks the unsupported vendor removal lifecycle across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_uninstall'");
    expect(sql).toContain("'SoftwareOK.DirPrintOK'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/33226086539'
    );
    expect(sql).toContain('exact registered command');
    expect(sql).toContain('Press any key to exit');
    expect(sql).toContain('bounded five-minute');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

describe('Maestro Arsoppgjor managed install block migration contract', () => {
  const sql = readFileSync(
    resolve(
      process.cwd(),
      'supabase/migrations/20260829064000_block_maestro_aarsoppgjoer_unsupported_managed_install.sql'
    ),
    'utf8'
  );

  it('blocks the non-registering LocalSystem install across packaging and QA', () => {
    expect(sql).toContain("'unsupported_managed_install'");
    expect(sql).toContain("'MaestroSoft.MaestroAarsoppgjoer.2025'");
    expect(sql).toContain(
      'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/33238254434'
    );
    expect(sql).toContain('Two isolated PSADT runs');
    expect(sql).toContain('38.05.21 and 38.05.22');
    expect(sql).toContain('Microsoft Edge/WebView2 registrations');
    expect(sql).toContain('managed detection or removal');
    expect(sql).toContain('set is_verified = false');
    expect(sql).toContain("status = 'superseded'");
    expect(sql).toContain("status in ('queued', 'failed', 'error')");
  });
});

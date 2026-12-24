import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('filters analysis offers before checking submission identity', () => {
  const migrations = new URL('../../supabase/migrations/', import.meta.url);
  const signature = /create or replace function public\.claim_qa_vt_metadata_recheck\(p_secret text,\s*p_public_capable boolean\)/i;
  const definition = readdirSync(migrations)
    .filter((name) => /^\d{14}_.+\.sql$/.test(name))
    .sort()
    .reverse()
    .map((name) => readFileSync(new URL(name, migrations), 'utf8'))
    .find((sql) => signature.test(sql));
  expect(definition).toBeDefined();

  const claim = definition!.split(signature)[1];
  const analysisReturn = claim.indexOf("'nextAnalysis'");
  expect(analysisReturn).toBeGreaterThan(-1);
  const beforeReturn = claim.slice(0, analysisReturn);
  const query = beforeReturn.slice(beforeReturn.lastIndexOf('select i.* into submission')).split(';')[0];

  const fence = query.match(/^select i\.\* into submission from \(\s*([\s\S]+?)\s+offset 0\s*\) i\s+([\s\S]+)$/i);
  expect(fence, 'nextAnalysis must prefilter submission intents with OFFSET 0').not.toBeNull();
  const [, prefilter, outer] = fence!;
  expect(prefilter).toMatch(/not exists\(select 1 from public\.catalog_file_reputation r\s+where r\.sha256=i\.sha256 and r\.status='found'\)/i);
  expect(prefilter).toMatch(/\(select count\(\*\) from public\.qa_vt_requests r\s+where r\.candidate_id=i\.candidate_id and r\.operation='analysis_lookup'\)\s*<\s*3/i);
  expect(prefilter).not.toContain('qa_vt_submission_identity');
  expect(outer).toMatch(/^where public\.qa_vt_submission_identity\(i\.candidate_id,i\.sha256\)/i);
});

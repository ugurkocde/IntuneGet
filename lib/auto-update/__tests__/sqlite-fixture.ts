import { triggerSqliteAutoUpdate } from '../sqlite';
import * as sqlite from '@/lib/db/sqlite';
import type { DatabaseAdapter } from '@/lib/db/types';

// Exercise real admission and expose the persisted rows to packaging assertions.
export async function runSqliteFixture(
  observe: (job: Record<string, unknown>) => void,
  policy: Parameters<typeof triggerSqliteAutoUpdate>[1],
  info: Parameters<typeof triggerSqliteAutoUpdate>[2],
  options: Parameters<typeof triggerSqliteAutoUpdate>[3],
  overrides: {
    hasX64OnlyDeployment?: DatabaseAdapter['jobs']['hasX64OnlyDeployment'];
    curatedLicenceAttestations?: Pick<DatabaseAdapter['curatedLicenceAttestations'], 'get'>;
  } = {},
) {
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = ':memory:';
  try {
    const db = sqlite.sqliteDb;
    const saved = await db.updatePolicies.upsert({ ...policy, winget_id: policy.winget_id ?? info.wingetId });
    const result = await triggerSqliteAutoUpdate({
      ...db,
      jobs: { ...db.jobs, hasX64OnlyDeployment: overrides.hasX64OnlyDeployment ?? db.jobs.hasX64OnlyDeployment },
      curatedLicenceAttestations: { ...db.curatedLicenceAttestations, ...overrides.curatedLicenceAttestations },
    }, saved, info, { catalogDescriptions: new Map(), ...options });
    const jobs = sqlite.getDb().prepare('SELECT id FROM packaging_jobs ORDER BY rowid').all() as { id: string }[];
    for (const { id } of jobs) observe({ ...await db.jobs.getById(id) });
    return result;
  } finally {
    sqlite.closeSqliteDb();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
  }
}

// Run after npm run build with node --test tests/local-deployment.fixture.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { GraphClient, GraphError } = require('../dist/graph-client.js');
const { IntuneUploader, ActivationRejected } = require('../dist/intune-uploader.js');
const { JobProcessor } = require('../dist/job-processor.js');
const { JobPoller } = require('../dist/job-poller.js');
const { repairStepsFromWarnings, skippedAssignments } = require('../dist/configuration-repair.js');

function checkpointResponse(job, body) {
  const marker = body.configurationClaim
    ? require('../dist/activation-checkpoint.js').configurationCheckpoint(body.intuneAppId, body.configurationClaim)
    : {};
  return { ...job, ...marker };
}

test('activation retries only an unchanged unpublished app after a definite throttle', async t => {
  t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
  for (const delay of ['0', '31']) {
    for (const outcome of ['newer', 'wrong marker', 'wrong id', 'incomplete', 'missing', 'missing state',
      'processing', 'already active', 'unchanged', 'approval', 'read approval', 'retry throttled']) {
      const calls = [];
      const app = { id: 'app', notes: 'IntuneGet job job', publishingState: 'notPublished', committedContentVersion: null };
      const uploader = new IntuneUploader({ azure: { useManagedIdentity: true }, proxy: { fetch: async (url, init) => {
        assert.ok(url.endsWith('/mobileApps/app'));
        calls.push(init.method);
        if (init.method === 'GET') {
          if (outcome === 'read approval') return new Response('', { status: 403, headers: { 'x-msft-approval-code': 'private' } });
          return outcome === 'missing' ? new Response('', { status: 404 }) : Response.json(app);
        }
        assert.equal(init.method, 'PATCH');
        if (calls.length === 1 || outcome === 'retry throttled') {
          if (outcome === 'newer') app.committedContentVersion = '2';
          if (outcome === 'already active') app.committedContentVersion = '1';
          if (outcome === 'wrong marker') app.notes = 'another job';
          if (outcome === 'wrong id') app.id = 'other';
          if (outcome === 'incomplete') delete app.committedContentVersion;
          if (outcome === 'processing') app.publishingState = 'processing';
          if (outcome === 'missing state') delete app.publishingState;
          return new Response('', { status: 429, headers: { 'Retry-After': calls.length === 1 ? delay : '31',
            ...(outcome === 'approval' && { 'x-msft-approval-code': 'private' }) } });
        }
        app.committedContentVersion = JSON.parse(init.body).committedContentVersion;
        return new Response(null, { status: 204 });
      } } });
      for (const method of ['createWin32App', 'createContentVersion', 'createContentFile', 'waitForAzureStorageUri',
        'uploadFileChunks', 'commitFile', 'waitForFileProcessing']) {
        t.mock.method(uploader, method, async () => ({ id: method === 'createWin32App' ? 'app' : '1' }));
      }
      const sleep = t.mock.method(uploader, 'sleep', async () => {});
      const configure = t.mock.fn(async () => {});
      const run = uploader.uploadToIntune({ id: 'job', tenant_id: 'tenant', package_config: { forceCreate: true } },
        'file', 'inert', {}, { encryptedSize: 1, unencryptedSize: 1 }, undefined, undefined, configure);
      const retry = delay === '0' && ['unchanged', 'retry throttled'].includes(outcome);
      if ((retry && outcome === 'unchanged') || outcome === 'already active') {
        assert.equal((await run).id, 'app');
        assert.equal(app.committedContentVersion, '1');
        assert.equal(configure.mock.callCount(), 1);
      } else {
        await assert.rejects(run, ['unchanged', 'retry throttled'].includes(outcome) ? ActivationRejected
          : outcome.includes('approval') ? /approval is required/ : /Verify the saved version/);
        assert.equal(configure.mock.callCount(), 0);
      }
      if (outcome === 'newer') assert.equal(app.committedContentVersion, '2');
      assert.deepEqual(sleep.mock.calls.map(call => call.arguments), delay === '0' && outcome !== 'approval' ? [[0]] : []);
      assert.deepEqual(calls, ['PATCH', ...(outcome === 'approval' ? [] : ['GET']),
        ...(retry ? ['PATCH'] : []), ...(retry && outcome === 'retry throttled' ? ['GET'] : [])], outcome);
    }
  }
});

for (const step of ['requirements', 'relationships']) {
  test('a throttled ' + step + ' repair verifies live app state before writing again', async t => {
    t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
    for (const outcome of ['edit', 'version', 'identity', 'unchanged', 'approval']) {
      const job = {
        id: 'job', tenant_id: 'tenant', intune_app_id: 'app', package_config: {
          localConfigurationRepair: true, localRepairSteps: step === 'relationships' ? [step] : [step, 'assignments'],
          assignments: [{ type: 'group', groupId: 'A', intent: 'required' }],
          requirementRules: [{ ruleType: 'requirement', path: 'expected' }],
          relationships: [{ relationshipType: 'dependency', targetId: 'dependency' }],
        },
      };
      const app = { id: 'app', notes: 'IntuneGet job job', committedContentVersion: '1',
        rules: [{ ruleType: 'detection', path: 'original' }] };
      const manual = [{ ruleType: 'detection', path: 'custom' }, { ruleType: 'requirement', path: 'custom' }];
      let relationships = [], assignments = [], posts = 0, checks = 0;
      const uploader = new IntuneUploader({ azure: { useManagedIdentity: true }, proxy: { fetch: async (url, init) => {
        if (url.endsWith('/assignments')) return Response.json({ value: assignments });
        if (url.endsWith('/relationships')) return Response.json({ value: relationships });
        if (init.method === 'GET') {
          if (posts) checks++;
          return Response.json(app);
        }
        const body = JSON.parse(init.body);
        if (url.endsWith('/assign')) {
          assignments = body.mobileAppAssignments;
          return new Response(null, { status: 204 });
        }
        if (++posts === 1) {
          if (outcome === 'version') app.committedContentVersion = '2';
          if (outcome === 'identity') app.notes = 'another job';
          if (outcome === 'edit' && step === 'requirements') app.rules = manual;
          if (outcome === 'edit' && step === 'relationships') relationships = [{ targetId: 'custom' }];
          return new Response('', { status: 429, headers: { 'Retry-After': '0',
            ...(outcome === 'approval' && { 'x-msft-approval-code': 'private' }) } });
        }
        if (step === 'requirements') app.rules = body.rules;
        else relationships = body.relationships;
        return new Response(null, { status: 204 });
      } } });
      const result = await uploader.resumePublished(job);
      assert.equal(posts, outcome === 'unchanged' ? 2 : 1, outcome);
      assert.equal(assignments.length, outcome === 'unchanged' && step === 'requirements' ? 1 : 0, outcome);
      if (outcome === 'unchanged') {
        assert.ok(checks > 0);
        assert.deepEqual(result.warnings, []);
      } else {
        assert.match(result.warnings[0], outcome === 'approval' ? /requires Intune approval/ : /Configuration stopped/);
        assert.equal(repairStepsFromWarnings(job.package_config, result.warnings), null);
      }
      if (outcome === 'edit' && step === 'requirements') assert.deepEqual(app.rules, manual);
      if (outcome === 'edit' && step === 'relationships') assert.deepEqual(relationships, [{ targetId: 'custom' }]);
    }
  });
}

for (const stage of ['destination retry', 'source retry', 'first removal']) {
  test(stage + ' requires the original publication even with unchanged assignments', async t => {
    t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
    for (const change of [{ id: 'other' }, { notes: 'IntuneGet job other' }, { committedContentVersion: '10' },
      { committedContentVersion: null }, {}]) {
      const job = { id: 'job', tenant_id: 'tenant', intune_app_id: 'new', package_config: {
        sourceIntuneAppId: 'old', carryOverAssignments: true, removeAssignmentsFromPreviousApp: true,
      } };
      const app = { id: 'new', notes: 'IntuneGet job job', committedContentVersion: '9', rules: [] };
      const group = { intent: 'required', target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'A' } };
      const lists = { new: [], old: [group] };
      const posts = [];
      let throttled = false;
      const config = { azure: { useManagedIdentity: true }, proxy: { fetch: async (url, init) => {
        if (url.endsWith('/mobileApps/new')) return Response.json(app);
        const id = url.includes('/old/') ? 'old' : 'new';
        if (init.method === 'GET') return Response.json({ value: lists[id] });
        posts.push(id);
        if (!throttled && stage === (id === 'old' ? 'source retry' : 'destination retry')) {
          throttled = true;
          Object.assign(app, change);
          return new Response('', { status: 429, headers: { 'Retry-After': '0' } });
        }
        lists[id] = JSON.parse(init.body).mobileAppAssignments;
        if (stage === 'first removal' && id === 'new') Object.assign(app, change);
        return new Response(null, { status: 204 });
      } } };
      const result = await new IntuneUploader(config).resumePublished(job);
      const unchanged = Object.keys(change).length === 0;
      const initial = stage === 'source retry' ? ['new', 'old'] : ['new'];
      const remaining = stage === 'destination retry' ? ['new', 'old'] : ['old'];
      assert.deepEqual(posts, unchanged ? initial.concat(remaining) : initial, JSON.stringify(change));
      assert.deepEqual(lists.old, unchanged ? [] : [group]);
      assert.equal(lists.new.length, !unchanged && stage === 'destination retry' ? 0 : 1);
      if (unchanged) assert.deepEqual(result.warnings, []);
      else {
        assert.equal(result.warnings.length, 1);
        assert.match(result.warnings[0], stage === 'destination retry' ? /Assignment of the published/ : /Removal of previous/);
        assert.equal(repairStepsFromWarnings(job.package_config, result.warnings), null);
      }
    }
  });
}

test('assignment retries require a definitive throttle and unchanged requirements', async t => {
  t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
  for (const outcome of ['auth text', 'ambiguous', 'approval', 'changed rules', 'limit', 'long delay']) {
    let writes = 0;
    const job = { id: 'job', package_config: { assignments: [{ type: 'group', groupId: 'A', intent: 'required' }] } };
    const config = { azure: { useManagedIdentity: true }, proxy: { fetch: async (url, init) => {
      if (init.method === 'GET') return Response.json(url.endsWith('/assignments') ? { value: [] } :
        { id: 'app', notes: 'IntuneGet job job', committedContentVersion: '9',
          rules: outcome === 'changed rules' ? [{ ruleType: 'requirement' }] : [] });
      writes++;
      if (outcome === 'auth text') throw new Error('401 Unauthorized InvalidAuthenticationToken');
      if (outcome === 'ambiguous') return new Response('', { status: 503 });
      return new Response(outcome === 'approval' ? 'ApprovalRequired' : '', {
        status: 429, headers: { 'Retry-After': outcome === 'long delay' ? '31' : '0' },
      });
    } } };
    const result = await new IntuneUploader(config).configurePublished(new GraphClient(config, 'tenant'), job, 'app', '9');
    assert.equal(writes, outcome === 'limit' ? 3 : 1, outcome);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], outcome === 'approval' ? /requires Intune approval/ : /Review assignments/);
    assert.equal(repairStepsFromWarnings(job.package_config, result.warnings), null);
  }
});

for (const mode of ['api', 'supabase']) {
  for (const interruption of ['approval', 'destination', 'source', 'missing acknowledgement', 'claim rejected']) {
    test(mode + ' never repeats configuration after lost report at ' + interruption, async t => {
      const job = {
        id: 'job', display_name: 'fixture', tenant_id: 'tenant', intune_app_id: 'new',
        status: 'uploading', claimed_at: new Date().toISOString(), error_code: 'WORKFLOW_RESULT_UNKNOWN',
        error_details: { localActivationAppId: 'new', localActivationVersion: '9' },
        package_config: { sourceIntuneAppId: 'old', carryOverAssignments: true, removeAssignmentsFromPreviousApp: true },
      };
      const group = groupId => ({ intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId } });
      const lists = { old: [group('A')], new: [] };
      const calls = [], reports = [];
      let saved, version = '9';
      const config = {
        mode, packagerId: 'worker', polling: { staleJobTimeout: 300000 },
        api: { url: 'https://fixture.invalid', key: 'fixture' },
        supabase: { url: 'https://fixture.invalid', serviceRoleKey: 'fixture' },
        azure: { useManagedIdentity: true },
        proxy: {
          enabled: true,
          webFetch: async (url, init) => {
            const { pathname, searchParams } = new URL(url);
            if (pathname.endsWith('/upload_history')) return Response.json([]);
            const body = JSON.parse(init.body);
            if (body.status === 'deployed') {
              reports.push(body);
              if (reports.length === 1) return new Response('', { status: 400 });
            } else if (body.status === 'uploading') {
              if (mode === 'api') assert.equal(body.claimedAt, job.claimed_at);
              else {
                assert.equal(searchParams.get('claimed_at'), 'eq.' + job.claimed_at);
                assert.equal(searchParams.get('intune_app_id'), 'eq.new');
                assert.match(searchParams.get('or'), /localActivationVersion.eq.9/);
              }
              if (interruption === 'claim rejected') return Response.json({ error: 'Rejected' }, { status: 400 });
              saved = mode === 'api' ? checkpointResponse(job, body) : { ...job, ...body };
              if (interruption === 'missing acknowledgement') return Response.json(mode === 'api' ? { updated: true, job } : job);
            }
            return Response.json(mode === 'api' ? { updated: true, job: saved } : { ...saved, ...body });
          },
          fetch: async (url, init) => {
            const path = new URL(url).pathname;
            calls.push(init.method + ' ' + path.split('/').slice(-2).join('/'));
            if (path.endsWith('/new')) return Response.json({
              id: 'new', notes: 'IntuneGet job job', publishingState: 'published', committedContentVersion: version,
            });
            const id = path.includes('/old/') ? 'old' : 'new';
            if (init.method === 'GET') return Response.json({ value: lists[id] });
            assert.equal(saved?.error_details.localConfigurationVersion, '9');
            if (interruption === 'approval') return new Response('ApprovalRequired', { status: 412 });
            lists[id] = JSON.parse(init.body).mobileAppAssignments;
            if (interruption === 'destination') lists.new = [];
            return new Response(null, { status: 204 });
          },
        },
      };
      t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
      const processor = new JobProcessor(config, new JobPoller(config));
      await processor.processJob(job);
      assert.equal(reports.length, 1);
      if (interruption === 'missing acknowledgement' || interruption === 'claim rejected') {
        assert.deepEqual(calls, ['GET mobileApps/new']);
        assert.match(reports[0].warnings[0], /did not start configuration because it could not confirm the checkpoint/);
        assert.equal(repairStepsFromWarnings(job.package_config, reports[0].warnings), null);
        if (interruption === 'claim rejected') {
          assert.equal(saved, undefined);
          return;
        }
      }
      assert.equal(saved.error_details.localConfigurationVersion, '9');
      assert.ok(saved.error_details.localConfigurationToken);
      const posts = calls.filter(c => c.startsWith('POST'));
      assert.deepEqual(posts, interruption === 'missing acknowledgement' ? [] :
        interruption === 'source' ? ['POST new/assign', 'POST old/assign'] : ['POST new/assign']);
      if (interruption === 'approval') assert.match(reports[0].warnings[0], /requires Intune approval/);
      lists.new = [];
      lists.old.push(group('B'));
      const before = structuredClone(lists);
      const recovered = { ...saved, claimed_at: new Date(Date.now() + 1000).toISOString() };
      calls.length = 0;
      version = '10';
      await assert.rejects(processor.processJob(recovered), /saved content version/);
      version = '9';
      await processor.processJob(recovered);
      assert.deepEqual(calls, ['GET mobileApps/new', 'GET mobileApps/new']);
      assert.deepEqual(lists, before);
      assert.equal(reports.length, 2);
      assert.match(reports[1].warnings[0], /Review assignments, pending approvals/);
      assert.equal(repairStepsFromWarnings(job.package_config, reports[1].warnings), null);
    });
  }

  for (const target of ['destination', 'source']) {
    test(mode + ' preserves a concurrent ' + target + ' assignment after throttling', async t => {
      const id = '11111111-2222-3333-4444-555555555555';
      const rule = { ruleType: 'requirement', path: 'original' };
      const job = {
        id: 'job', display_name: 'fixture', tenant_id: 'tenant', intune_app_id: id, claimed_at: new Date().toISOString(),
        error_code: 'WORKFLOW_RESULT_UNKNOWN',
        error_details: { localActivationAppId: id, localActivationVersion: '9' },
        package_config: { sourceIntuneAppId: 'old', carryOverAssignments: true,
          removeAssignmentsFromPreviousApp: true, requirementRules: [rule] },
      };
      const group = groupId => ({ intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId } });
      const lists = { source: [group('A')], destination: [] };
      const reports = [], posts = [], reads = [];
      let refused = false;
      const config = {
        mode, packagerId: 'worker', polling: { staleJobTimeout: 300000 },
        api: { url: 'https://fixture.invalid', key: 'fixture' },
        supabase: { url: 'https://fixture.invalid', serviceRoleKey: 'fixture' },
        azure: { useManagedIdentity: true },
        proxy: {
          enabled: true,
          webFetch: async (url, init) => {
            if (new URL(url).pathname.endsWith('/upload_history')) return Response.json([]);
            const body = JSON.parse(init.body);
            if (body.status === 'deployed') reports.push(body);
            return Response.json(mode === 'api' ? { updated: true, job: checkpointResponse(job, body) } : { ...job, ...body });
          },
          fetch: async (url, init) => {
            const { pathname, search } = new URL(url);
            if (pathname.endsWith('/' + id)) {
              if (refused) reads.push('rules');
              return Response.json({ id, notes: 'IntuneGet job job', publishingState: 'published',
                committedContentVersion: '9', rules: [rule] });
            }
            const app = pathname.includes('/old/') ? 'source' : 'destination';
            if (init.method === 'GET') {
              if (refused) reads.push(app + search);
              const rows = lists[app];
              if (refused && app === target && !search) return Response.json({
                value: rows.slice(0, -1), '@odata.nextLink': url + '?page=2',
              });
              return Response.json({ value: search ? rows.slice(-1) : rows });
            }
            posts.push(app);
            if (!refused && app === target) {
              refused = true;
              lists[app].push(group('B'));
              return new Response('', { status: 429, headers: { 'Retry-After': '0' } });
            }
            lists[app] = JSON.parse(init.body).mobileAppAssignments;
            return new Response(null, { status: 204 });
          },
        },
      };
      t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
      const poller = new JobPoller(config);
      t.mock.method(poller, 'recoverStaleJobs', async () => {});
      t.mock.method(poller, 'claimNextJob', async () => ({ claimed: true, job }));
      const processor = new JobProcessor(config, poller);
      await poller.poll(claim => processor.processJob(claim));
      assert.deepEqual(posts, target === 'source' ? ['destination', 'source'] : ['destination']);
      assert.deepEqual(reads, ['rules', target === 'source' ? 'destination' : 'source', target, target + '?page=2']);
      assert.deepEqual(lists.source.map(row => row.target.groupId), target === 'source' ? ['A', 'B'] : ['A']);
      assert.deepEqual(lists.destination.map(row => row.target.groupId), target === 'source' ? ['A'] : ['B']);
      assert.deepEqual(reports.map(row => row.status), ['deployed']);
      assert.equal(reports[0].warnings.length, 1);
      assert.match(reports[0].warnings[0], target === 'source' ? /Removal of previous/ : /Assignment of the published/);
      assert.equal(repairStepsFromWarnings(job.package_config, reports[0].warnings), null);
    });
  }

  for (const step of ['Assignments', 'Enrollment Status Page P']) {
    test(mode + ' keeps verified publication when approval blocks ' + step, async t => {
      const id = '11111111-2222-3333-4444-555555555555';
      const job = {
        id: 'job', display_name: 'fixture', tenant_id: 'tenant', intune_app_id: id, claimed_at: new Date().toISOString(),
        error_code: 'WORKFLOW_RESULT_UNKNOWN',
        error_details: { localActivationAppId: id, localActivationVersion: '9' },
        package_config: {
          assignments: step === 'Assignments' ? [{ type: 'group', groupId: 'A', intent: 'required' }] : [],
          espProfiles: [{ id: 'P' }, { id: 'Q' }],
        },
      };
      const writes = [], history = [], calls = [];
      const config = {
        mode, packagerId: 'worker', polling: { staleJobTimeout: 300000 },
        api: { url: 'https://fixture.invalid', key: 'fixture' },
        supabase: { url: 'https://fixture.invalid', serviceRoleKey: 'fixture' },
        azure: { useManagedIdentity: true },
        proxy: {
          enabled: true,
          webFetch: async (url, init) => {
            const path = new URL(url).pathname;
            if (path.endsWith('/esp-lease')) return Response.json({ changed: true });
            if (path.endsWith('/esp_profile_lease')) return Response.json(true);
            if (path.endsWith('/upload_history')) {
              if (init.method === 'POST') history.push(JSON.parse(init.body));
              return Response.json([]);
            }
            const body = JSON.parse(init.body);
            if (body.status === 'deployed') writes.push(body);
            return Response.json(mode === 'api' ? { updated: true, job: checkpointResponse(job, body) } : { ...job, ...body });
          },
          fetch: async (url, init) => {
            const path = new URL(url).pathname;
            calls.push(init.method + ' ' + path.split('/').pop());
            if (init.method !== 'GET') return new Response('private diagnostic', {
              status: 412, headers: { 'X-MSFT-Approval-Code': 'private header' },
            });
            if (path.endsWith('/' + id)) return Response.json({
              id, notes: 'IntuneGet job job', publishingState: 'published', committedContentVersion: '9',
            });
            if (path.endsWith('/assignments')) return Response.json({ value: step === 'Assignments' ? [] : [
              { intent: 'required', target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'A' } },
            ] });
            return Response.json({
              '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
              selectedMobileAppIds: [],
            });
          },
        },
      };
      t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
      const poller = new JobPoller(config);
      t.mock.method(poller, 'recoverStaleJobs', async () => {});
      t.mock.method(poller, 'claimNextJob', async () => ({ claimed: true, job }));
      const processor = new JobProcessor(config, poller);
      await poller.poll(claim => processor.processJob(claim));
      assert.deepEqual(calls, ['GET ' + id, 'GET assignments',
        ...(step === 'Assignments' ? ['POST assign'] : ['GET P', 'PATCH P'])]);
      assert.deepEqual(writes.map(body => body.status), ['deployed']);
      const [body] = writes;
      assert.equal(body.intuneAppId ?? body.intune_app_id, id);
      assert.equal(body.progressPercent ?? body.progress_percent, 100);
      assert.match(body.progressMessage ?? body.status_message, /configuration warnings/);
      assert.equal(body.warnings.length, 1);
      assert.ok(body.warnings[0].startsWith(step + ' requires Intune approval.'));
      assert.doesNotMatch(JSON.stringify(body), /private|INTUNE_APPROVAL_REQUIRED|retained_existing_app|WORKFLOW_RESULT_UNKNOWN/);
      assert.equal(repairStepsFromWarnings(job.package_config, body.warnings), null);
      if (mode === 'supabase') {
        assert.equal(body.error_code, null);
        assert.equal(body.error_category, null);
        assert.equal(body.error_details, null);
        assert.deepEqual(history.map(row => row.intune_app_id), [id]);
      }
    });
  }

  test(mode + ' worker proves no app only before create or on definite refusal', async t => {
    const fs = require('node:fs');
    const work = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'create-'));
    t.after(() => fs.rmdirSync(work));
    let outcome, job;
    const id = '11111111-2222-3333-4444-555555555555';
    const approval = () => new Response('private diagnostic', {
      status: 400, headers: { 'X-MSFT-Approval-Code': 'private header' },
    });
    const writes = [], graph = [];
    const config = {
      mode, packagerId: 'worker', paths: { work }, polling: { staleJobTimeout: 300000 },
      api: { url: 'https://fixture.invalid', key: 'fixture' },
      supabase: { url: 'https://fixture.invalid', serviceRoleKey: 'fixture' },
      azure: { useManagedIdentity: true },
      proxy: {
        enabled: true,
        webFetch: async (url, init) => {
          const body = JSON.parse(init.body);
          if (body.intuneAppId || body.intune_app_id) job.intune_app_id = body.intuneAppId || body.intune_app_id;
          if (body.activationVersion) {
            job.error_code = 'WORKFLOW_RESULT_UNKNOWN';
            job.error_details = { localActivationAppId: id, localActivationVersion: body.activationVersion };
          } else if (body.error_code) {
            job.error_code = body.error_code;
            job.error_details = body.error_details;
          }
          if (body.status) writes.push({ body, filters: new URL(url).searchParams });
          return Response.json(mode === 'api' ? { updated: true, job } : job);
        },
        fetch: async (_url, init) => {
          graph.push(init.method);
          if (outcome === 'long throttle' || outcome === 'long conflict') {
            if (init.method === 'POST') return Response.json({ id });
            if (init.method === 'PATCH') return new Response('', { status: 429, headers: { 'Retry-After': '31' } });
            return Response.json({ id, notes: 'IntuneGet job job', publishingState: 'notPublished',
              committedContentVersion: outcome === 'long throttle' ? '' : '10' });
          }
          if (outcome === 'activation' && init.method === 'POST') return Response.json({ id });
          if (['header', 'activation', 'retained'].includes(outcome)) return approval();
          if (outcome === 'detail') return Response.json({ error: {
            details: [{ code: 'ApprovalRequired', message: 'private detail' }],
          } }, { status: 412 });
          if (outcome === 'echo') return new Response('x-msft-approval-justification: private', { status: 412 });
          if (outcome === 'empty') {
            if (init.method === 'GET') return Response.json({ value: [] });
            throw new Error('private network error');
          }
          if (init.method === 'GET') return new Response(null, { status: 403 });
          if (outcome === 'timeout') throw new Error('Graph API POST failed: 403');
          return new Response(null, { status: outcome });
        },
      },
    };
    t.mock.method(GraphClient.prototype, 'getAccessToken', async () => {
      if (outcome === 'token') throw new Error('No token');
      return 'fixture';
    });
    const poller = new JobPoller(config);
    t.mock.method(poller, 'recoverStaleJobs', async () => {});
    t.mock.method(poller, 'claimNextJob', async () => ({ claimed: true, job }));
    const processor = new JobProcessor(config, poller);
    for (const method of ['ensureToolsAvailable', 'downloadInstaller', 'createPsadtPackage']) {
      t.mock.method(processor, method, async () => work);
    }
    t.mock.method(processor, 'createIntunewinPackage', async () => ({
      intunewinPath: 'fixture.intunewin', encryptedContentPath: 'encrypted.intunewin',
    }));
    for (const method of ['createContentVersion', 'createContentFile', 'waitForAzureStorageUri',
      'uploadFileChunks', 'commitFile', 'waitForFileProcessing']) {
      t.mock.method(processor.uploader, method, async () => ({ id: '9' }));
    }
    for (outcome of ['token', 'duplicate', 403, 408, 503, 'timeout', 201, 'empty',
      'header', 'detail', 'echo', 'activation', 'retained', 'prior', 'long throttle', 'long conflict']) {
      writes.length = graph.length = 0;
      job = { id: 'job', display_name: 'fixture', tenant_id: 'tenant', installer_type: 'exe', claimed_at: new Date().toISOString(),
        installer_url: 'https://fixture.invalid/setup.exe', detection_rules: [],
        package_config: { forceCreate: outcome !== 'duplicate' } };
      if (outcome === 'retained') Object.assign(job, {
        intune_app_id: id, error_code: 'WORKFLOW_RESULT_UNKNOWN',
        error_details: { localActivationAppId: id, localActivationVersion: '9' },
      });
      if (outcome === 'prior') job.error_code = 'INTUNE_APPROVAL_REQUIRED';
      await poller.poll(claim => processor.processJob({ ...claim }));
      assert.doesNotMatch(JSON.stringify(writes), /private/);
      if (outcome === 'long throttle' || outcome === 'long conflict') {
        const rejected = outcome === 'long throttle';
        assert.deepEqual(graph, ['POST', 'PATCH', 'GET']);
        assert.deepEqual(writes.map(write => write.body.status), ['uploading', 'uploading', 'uploading', 'failed']);
        const { body, filters } = writes.at(-1);
        assert.equal(body.intuneAppId ?? body.intune_app_id, id);
        assert.equal(body.noAppCreated, undefined);
        assert.equal(body.upload_started_at, undefined);
        if (mode === 'api') {
          assert.equal(body.rejectedActivationVersion, rejected ? '9' : undefined);
          assert.equal(body.errorCode, undefined);
          assert.equal(body.errorDetails, undefined);
        } else {
          assert.equal(body.error_code, rejected ? null : undefined);
          assert.equal(body.error_details, rejected ? null : undefined);
          if (rejected) {
            assert.equal(filters.get('intune_app_id'), 'eq.' + id);
            assert.equal(filters.get('error_code'), 'eq.WORKFLOW_RESULT_UNKNOWN');
            assert.equal(filters.get('error_details->>localActivationVersion'), 'eq.9');
          }
        }
        continue;
      }
      if (outcome === 'prior') {
        assert.deepEqual(graph, []);
        assert.equal(writes.length, 1);
        assert.equal(writes[0].body.status, 'failed');
        assert.equal(writes[0].body.upload_started_at, undefined);
        assert.equal(writes[0].body.noAppCreated, undefined);
        continue;
      }
      const safe = ['token', 'duplicate', 403].includes(outcome);
      const pending = ['header', 'detail', 'echo', 'activation', 'retained'].includes(outcome);
      const known = ['activation', 'retained'].includes(outcome);
      assert.deepEqual(graph, outcome === 'token' ? [] : outcome === 'duplicate' || outcome === 'retained' ? ['GET'] :
        outcome === 'activation' ? ['POST', 'PATCH'] : safe || pending ? ['POST'] : ['POST', 'GET'], String(outcome));
      assert.deepEqual(writes.map(write => write.body.status), outcome === 'activation'
        ? ['uploading', 'uploading', 'uploading', 'failed'] : outcome === 'retained' ? ['failed'] : ['uploading', 'failed']);
      const { body, filters } = writes.at(-1);
      assert.equal(body.rejectedActivationVersion, undefined);
      assert.equal(mode === 'api' ? body.errorCode : body.error_code,
        safe ? undefined : pending ? 'INTUNE_APPROVAL_REQUIRED' : 'WORKFLOW_RESULT_UNKNOWN');
      assert.deepEqual(mode === 'api' ? body.errorDetails : body.error_details, safe ? undefined : known
        ? { intuneAppId: id, intuneResourceState: 'retained_existing_app' }
        : { intuneResourceState: 'reconciliation_failed' });
      if (mode === 'api') {
        assert.equal(body.noAppCreated, safe ? true : undefined);
        assert.equal(body.claimedAt, job.claimed_at);
        assert.equal(body.intuneAppId, known ? id : undefined);
      } else {
        assert.equal(body.noAppCreated, undefined);
        assert.equal(body.claimedAt, undefined);
        if (outcome !== 'retained') assert.ok(writes[0].body.upload_started_at);
        assert.equal(body.upload_started_at, safe ? null : undefined);
        assert.equal(body.error_category, pending ? 'approval' : undefined);
        assert.equal(body.intune_app_id, known ? id : undefined);
        assert.equal(filters.get('claimed_at'), 'eq.' + job.claimed_at);
        if (safe) {
          assert.ok(filters.getAll('status').includes('eq.uploading'));
          assert.equal(filters.get('packager_id'), 'eq.worker');
          assert.equal(filters.get('claimed_at'), 'eq.' + job.claimed_at);
          for (const field of ['intune_app_id', 'intune_app_url', 'error_code']) {
            assert.equal(filters.get(field), 'is.null');
          }
        }
      }
    }
  });
}

test('local activation must be checkpointed before PATCH and verified before configuration', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const work = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'activation-'));
  t.after(() => fs.rmdirSync(work));
  const config = { mode: 'api', packagerId: 'worker', api: { url: 'https://fixture.invalid', key: 'fixture' },
    azure: { useManagedIdentity: true }, paths: { work } };
  const poller = new JobPoller(config);
  const processor = new JobProcessor(config, poller);
  const job = { id: 'job', display_name: 'fixture', tenant_id: 'tenant', installer_type: 'exe',
    installer_url: 'https://fixture.invalid/setup.exe', package_config: { forceCreate: true }, is_auto_update: true };
  const app = { id: 'app', notes: 'IntuneGet job job', publishingState: 'notPublished' };
  let saved, outcome;
  const calls = [];
  t.mock.method(global, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.intuneAppId) saved.intune_app_id = body.intuneAppId;
    if (body.activationVersion && outcome !== 'legacy') {
      saved.error_code = 'WORKFLOW_RESULT_UNKNOWN';
      saved.error_details = { localActivationAppId: body.intuneAppId, localActivationVersion: body.activationVersion };
    }
    if (body.status) saved.status = body.status;
    if (body.rejectedActivationVersion) saved.rejected = body.rejectedActivationVersion;
    return Response.json({ updated: true, job: saved });
  });
  for (const method of ['ensureToolsAvailable', 'downloadInstaller', 'createPsadtPackage']) {
    t.mock.method(processor, method, async () => work);
  }
  t.mock.method(processor, 'createIntunewinPackage', async () => ({
    intunewinPath: 'fixture.intunewin', encryptedContentPath: 'encrypted.intunewin',
  }));
  const uploader = processor.uploader;
  t.mock.method(uploader, 'createWin32App', async () => { calls.push('create'); return app; });
  t.mock.method(uploader, 'createContentVersion', async () => ({ id: '9' }));
  t.mock.method(uploader, 'createContentFile', async () => ({ id: 'file' }));
  for (const method of ['waitForAzureStorageUri', 'uploadFileChunks', 'commitFile', 'waitForFileProcessing']) {
    t.mock.method(uploader, method, async () => {});
  }
  t.mock.method(GraphClient.prototype, 'patch', async () => {
    calls.push(saved.error_details?.localActivationVersion);
    if (outcome === 'reject') throw new GraphError('PATCH', 403);
    throw new Error('Lost activation response');
  });
  t.mock.method(GraphClient.prototype, 'get', async () => {
    if (outcome === 'offline') throw new Error('Unavailable');
    return app;
  });
  for (outcome of ['legacy', 'reject', 'offline', 'stale']) {
    saved = { ...job };
    calls.length = 0;
    await processor.processJob(job);
    assert.equal(saved.status, 'failed');
    assert.deepEqual(calls, outcome === 'legacy' ? ['create'] : ['create', '9']);
    assert.equal(saved.rejected, outcome === 'reject' ? '9' : undefined);
  }
  assert.equal(saved.error_code, 'WORKFLOW_RESULT_UNKNOWN');
  await assert.rejects(processor.processJob(saved), /saved content version/);
  Object.assign(app, { publishingState: 'published', committedContentVersion: '8' });
  await assert.rejects(processor.processJob(saved), /saved content version/);
  app.committedContentVersion = '9';
  await assert.rejects(processor.processJob({ ...saved, id: 'other' }), /does not match/);
  await processor.processJob(saved);
  assert.equal(saved.status, 'deployed');
  assert.deepEqual(calls, ['create', '9']);
});

test('invalid saved assignment filters stop the entire move before any Graph write', async () => {
  const uploader = new IntuneUploader({ azure: { useManagedIdentity: true } });
  for (const [filterId, filterType] of [[undefined, 'exclude'], [' ', 'include'], [42, 'exclude'],
    ['filter', 'none'], ['filter', ['exclude']], [false, undefined], ['filter', false]]) {
    const job = { intune_app_id: 'new', package_config: {
      sourceIntuneAppId: 'old', carryOverAssignments: true, removeAssignmentsFromPreviousApp: true,
      localConfigurationRepair: true,
      assignments: [{ type: 'group', groupId: 'group', intent: 'available' },
        { type: 'allDevices', intent: 'required', filterId, filterType }],
    } };
    const writes = [];
    const graph = { get: async () => ({ value: [] }), post: async path => writes.push(path) };
    await assert.rejects(uploader.applyAssignments(graph, 'new', job), /Invalid assignment filter/);
    assert.deepEqual(writes, []);
  }
});

test('assignment transfer refuses an incomplete source filter before writing either app', async () => {
  const uploader = new IntuneUploader({ azure: { useManagedIdentity: true } });
  const job = { package_config: {
    sourceIntuneAppId: 'old', carryOverAssignments: true, removeAssignmentsFromPreviousApp: true,
  } };
  for (const [id, type] of [[undefined, 'exclude'], [' ', 'include'], [42, 'exclude'], ['filter', 'none'],
    ['filter', undefined], [null, 'unknownFutureValue'], [null, ['none']], [null, false]]) {
    const target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget',
      deviceAndAppManagementAssignmentFilterId: id, deviceAndAppManagementAssignmentFilterType: type };
    const writes = [];
    const graph = {
      get: async () => ({ value: [{ intent: 'required', target }] }),
      post: async path => writes.push(path),
    };
    await assert.rejects(uploader.applyAssignments(graph, 'new', job), /assignment filter/);
    assert.deepEqual(writes, []);
  }
});

test('checkpoint, interrupted commits, paged move, throttling, warning and configuration-only resume', async t => {
  const calls = [];
  const reports = [];
  const app = { id: 'new', rules: [] };
  const profile = {
    '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
    id: 'esp', selectedMobileAppIds: ['other'], showInstallationProgress: false,
  };
  const required = {
    intent: 'required', target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'include',
      deviceAndAppManagementAssignmentFilterId: 'filter', deviceAndAppManagementAssignmentFilterType: 'exclude' },
    settings: { notifications: 'hideAll', deliveryOptimizationPriority: 'foreground',
      installTimeSettings: { deadlineDateTime: '2027-01-03T00:00:00Z', useLocalTime: true },
      restartSettings: { gracePeriodInMinutes: 45, countdownDisplayBeforeRestartInMinutes: 5 } },
  };
  const excluded = { intent: 'required', target: {
    '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget', groupId: 'exclude' }, settings: null };
  let committed = false, moved = false, denied = true, attempts = 0;
  let assignments = [];
  const server = createServer(async (req, res) => {
    const path = req.url.replace(/^\/beta/, '');
    calls.push(req.method + ' ' + path);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const send = data => res.end(JSON.stringify(data));
    if (req.method === 'PUT') return res.end();
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    if (path === '/api/packager/esp-lease') {
      assert.equal(req.headers.authorization, 'Bearer fixture');
      assert.equal(body.tenantId, 'tenant');
      assert.equal(body.profileId, 'esp');
      return send({ changed: true });
    }
    if (path === '/api/packager/jobs') {
      reports.push(body);
      return send({ updated: true, job: checkpointResponse({ intune_app_id: body.intuneAppId }, body) });
    }
    if (path === '/deviceAppManagement/mobileApps') {
      app.notes = body.notes;
      return send(app);
    }
    if (path.endsWith('/contentVersions')) return send({ id: '1' });
    if (path.endsWith('/files')) return send({ id: 'file' });
    if (path.endsWith('/files/file')) return send(committed ? { uploadState: 'commitFileSuccess' }
      : { uploadState: 'azureStorageUriRequestSuccess', azureStorageUri: 'https://storage.invalid/blob?fixture' });
    if (path.endsWith('/commit')) {
      committed = true;
      return res.destroy();
    }
    if (path.endsWith('/new')) {
      if (req.method === 'PATCH') {
        Object.assign(app, body);
        return res.destroy();
      }
      return send(app);
    }
    if (path.endsWith('/old/assignments')) return send(moved ? { value: [] } : {
      value: [required], '@odata.nextLink': 'https://graph.microsoft.com/beta' + path + '?page=2',
    });
    if (path.endsWith('/old/assignments?page=2')) return send({ value: [excluded] });
    if (path.endsWith('/new/assign')) {
      if (++attempts === 1) {
        res.writeHead(429, { 'Retry-After': '0' });
        return res.end();
      }
      assignments = body.mobileAppAssignments;
      return res.destroy();
    }
    if (path.endsWith('/new/assignments')) return send({ value: assignments });
    if (path.endsWith('/old/assign')) {
      moved = body.mobileAppAssignments.length === 0;
      return res.end();
    }
    if (path.endsWith('/esp')) {
      if (req.method === 'PATCH') {
        if (denied) return res.writeHead(403).end();
        Object.assign(profile, body);
      }
      return send(profile);
    }
    if (path.endsWith('/stall')) return;
    res.writeHead(400).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const config = {
    mode: 'api', packagerId: 'fixture', api: { url: base, key: 'fixture' },
    azure: { useManagedIdentity: true }, polling: { interval: 5000, staleJobTimeout: 300000 },
    proxy: { fetch: async (url, init) => {
      const { pathname, search } = new URL(url);
      return (await import('node-fetch')).default(base + pathname + search, init);
    } },
  };
  t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
  const job = {
    id: 'job', display_name: 'fixture', tenant_id: 'tenant', architecture: 'x64', detection_rules: [],
    package_config: { forceCreate: true, sourceIntuneAppId: 'old', allowAvailableUninstall: true,
      carryOverAssignments: true, removeAssignmentsFromPreviousApp: true, espProfiles: [{ id: 'esp' }] },
  };
  const poller = new JobPoller(config);
  const uploader = new IntuneUploader(config);
  const size = require('node:fs').statSync(__filename).size;
  const result = await uploader.uploadToIntune(job, 'fixture.intunewin', __filename, {},
    { unencryptedSize: size, encryptedSize: size }, undefined,
    async app => poller.updateJobStatus(job.id, 'uploading', { intune_app_id: app.id, intune_app_url: app.url }));
  assert.equal(reports[0].intuneAppId, 'new');
  assert.ok(calls.indexOf('PATCH /api/packager/jobs') < calls.findIndex(path => path.endsWith('/contentVersions')));
  assert.equal(calls.filter(path => path.endsWith('/commit')).length, 1);
  assert.equal(attempts, 2);
  assert.equal(moved, true);
  assert.deepEqual(assignments[0].target, required.target);
  assert.deepEqual(assignments[0].settings, { '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings', ...required.settings });
  assert.equal(assignments[1].settings, undefined);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /Enrollment Status Page.*403/);
  const processor = new JobProcessor(config, poller);
  const retry = { ...job, intune_app_id: 'new', claimed_at: new Date().toISOString() };
  await processor.processJob(retry);
  assert.equal(reports.at(-1).status, 'deployed');
  assert.deepEqual(reports.at(-1).warnings, result.warnings);
  denied = false;
  await processor.processJob(retry);
  assert.deepEqual(reports.at(-1).warnings, []);
  assert.deepEqual(profile.selectedMobileAppIds, ['other', 'new']);
  assert.equal(profile.showInstallationProgress, true);
  assert.equal(calls.filter(path => path === 'POST /deviceAppManagement/mobileApps').length, 1);
  assert.equal(calls.filter(path => path.endsWith('/contentVersions')).length, 1);
  assert.equal(attempts, 2);
  await assert.rejects(new GraphClient(config, 'tenant').post('/stall'), /timed out/);
  assert.equal(calls.filter(path => path.endsWith('/stall')).length, 1);
});

test('repair uses only the outstanding steps on the verified app and preserves intervening edits', async t => {
  const calls = [];
  const app = { id: 'app', publishingState: 'published', notes: 'IntuneGet job job', rules: [{ ruleType: 'detection' }] };
  const profiles = Object.fromEntries(['P', 'Q'].map(id => [id, {
    '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
    selectedMobileAppIds: [], showInstallationProgress: true,
  }]));
  let assignments = [], denied = true, configured = false;
  const server = createServer(async (req, res) => {
    const path = req.url.replace(/^\/beta/, '');
    calls.push(req.method + ' ' + path);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const send = value => res.end(JSON.stringify(value));
    if (path === '/api/packager/esp-lease') return send({ changed: true });
    if (path.endsWith('/app')) {
      if (req.method === 'PATCH') Object.assign(app, body);
      return send(app);
    }
    if (path.endsWith('/assignments')) return send({ value: assignments });
    if (path.endsWith('/assign')) { assignments = body.mobileAppAssignments; return res.end(); }
    if (path.endsWith('/categories')) return send({ value: [] });
    if (path.endsWith('/categories/$ref') || path.endsWith('/updateRelationships')) return res.end();
    if (path.endsWith('/relationships')) return send({ value: configured ? [{ targetId: 'admin' }] : [] });
    const profile = profiles[path.split('/').pop()];
    if (!profile) return res.writeHead(404).end();
    if (req.method === 'PATCH') {
      if (profile === profiles.P && denied) return res.writeHead(403).end();
      Object.assign(profile, body);
    }
    return send(profile);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
  const uploader = new IntuneUploader({
    mode: 'api', packagerId: 'fixture', api: { url: base, key: 'fixture' },
    azure: { useManagedIdentity: true },
    proxy: { fetch: async (url, init) => (await import('node-fetch')).default(base + new URL(url).pathname, init) },
  });
  const config = {
    assignments: [{ type: 'group', groupId: 'A', intent: 'required' }],
    requirementRules: [{ ruleType: 'requirement', path: 'original' }],
    categoryIds: ['C', 'D'], relationships: [{ relationshipType: 'dependency', targetId: 'dependency' }],
    espProfiles: [{ id: 'P' }, { id: 'Q' }],
  };
  const run = (extra = {}) => uploader.resumePublished({
    id: 'job', tenant_id: 'tenant', intune_app_id: 'app', package_config: { ...config, ...extra },
  });
  const firstInstall = { updatePolicy: 'auto_update', carryOverAssignments: true, removeAssignmentsFromPreviousApp: true };
  const oldWarnings = ['Assignments could not be confirmed. Check the published app in Intune.'];
  const repaired = await uploader.resumePublished({
    id: 'job', tenant_id: 'tenant', intune_app_id: 'app', warnings: oldWarnings,
    package_config: { ...firstInstall, localConfigurationRepair: true,
      localRepairSteps: repairStepsFromWarnings(firstInstall, oldWarnings) },
  });
  assert.deepEqual(repaired.warnings, []);
  assert.deepEqual(calls, ['GET /deviceAppManagement/mobileApps/app']);
  const first = await run();
  configured = true;
  const steps = repairStepsFromWarnings(config, first.warnings);
  assert.deepEqual(steps, ['esp:P']);
  assert.deepEqual(profiles.Q.selectedMobileAppIds, ['app']);
  assert.equal(assignments[0].target.groupId, 'A');
  assignments.push({ ...assignments[0], target: { ...assignments[0].target, groupId: 'B' } });
  app.rules.push({ ruleType: 'requirement', path: 'manual' });
  const before = structuredClone({ assignments, app });
  const repair = localRepairSteps => run({ localConfigurationRepair: true, localRepairSteps });
  calls.length = 0;
  const repeated = await repair(steps);
  assert.deepEqual(repairStepsFromWarnings(config, repeated.warnings), steps);
  denied = false;
  const saved = assignments;
  assignments = [];
  assert.equal((await repair(steps)).warnings.length, 1);
  assert.deepEqual(profiles.P.selectedMobileAppIds, []);
  assignments = saved;
  assert.deepEqual((await repair(steps)).warnings, []);
  assert.deepEqual((await repair(steps)).warnings, []);
  assert.deepEqual(profiles.P.selectedMobileAppIds, ['app']);
  assert.deepEqual({ assignments, app }, before);
  assert.ok(calls.every(path => path.endsWith('/P') || path.endsWith('/esp-lease') ||
    path.endsWith('/assignments') || path === 'GET /deviceAppManagement/mobileApps/app'));
  calls.length = 0;
  const conflict = await repair(['requirements', 'assignments', 'relationships']);
  assert.ok(conflict.warnings.includes(skippedAssignments));
  assert.deepEqual(repairStepsFromWarnings(config, conflict.warnings), ['requirements', 'assignments', 'relationships']);
  app.rules = app.rules.slice(0, 2);
  assert.deepEqual(repairStepsFromWarnings(config, (await repair(['assignments'])).warnings), ['assignments']);
  app.rules = app.rules.slice(0, 1);
  assert.deepEqual(repairStepsFromWarnings(config, (await repair(['assignments'])).warnings), ['assignments']);
  assert.equal(repairStepsFromWarnings(config, [...first.warnings, 'Unknown warning']), null);
  assert.equal(repairStepsFromWarnings(config, ['Categories could not be confirmed. Check the published app in Intune.']), null);
  await assert.rejects(repair(['esp:unknown']), /pending configuration/);
  await assert.rejects(repair(undefined), /pending configuration/);
  assert.ok(calls.every(path => path.startsWith('GET ')));
  calls.length = 0;
  const categorySteps = repairStepsFromWarnings(config, ['Category D could not be confirmed. Check the published app in Intune.']);
  assert.deepEqual(categorySteps, ['category:D']);
  assert.deepEqual((await repair(categorySteps)).warnings, []);
  assert.deepEqual(calls.filter(path => path.startsWith('POST ')), ['POST /deviceAppManagement/mobileApps/app/categories/$ref']);
  calls.length = 0;
  app.publishingState = 'notPublished';
  await assert.rejects(repair(steps), /publication state/);
  assert.ok(calls.every(path => path.startsWith('GET ')));
});

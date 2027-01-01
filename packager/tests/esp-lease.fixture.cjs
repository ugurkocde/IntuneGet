const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { GraphClient } = require('../dist/graph-client.js');
const { IntuneUploader } = require('../dist/intune-uploader.js');

test('API and direct workers serialize ESP updates and preserve original membership', async t => {
  const profile = {
    '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
    selectedMobileAppIds: ['original'], showInstallationProgress: true,
  };
  let owner, conflicts = 0, reads = 0, fault, delayed;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const send = value => res.end(JSON.stringify(value));
    const api = req.url === '/api/packager/esp-lease';
    if (api || req.url === '/rest/v1/rpc/esp_profile_lease') {
      assert.equal(req.headers.authorization, 'Bearer fixture');
      if (api) {
        assert.equal(body.tenantId, 'Tenant');
        assert.equal(body.profileId, 'ESP');
      } else assert.equal(body.p_key, '["tenant","esp"]');
      const holder = api ? body.holder : body.p_holder;
      const release = api ? body.release : body.p_release;
      const changed = release ? owner === holder : !owner;
      if (changed) owner = release ? undefined : holder;
      else conflicts++;
      return send(api ? { changed } : changed);
    }
    if (req.url.endsWith('/ESP')) {
      assert.ok(owner);
      if (req.method === 'PATCH' && fault === 'refused') return res.writeHead(403).end();
      if (req.method === 'PATCH' && fault) {
        delayed = body;
        if (fault === 'reset') return res.destroy();
        if (fault === 'unavailable') return res.writeHead(503).end();
        if (fault === 'applied') {
          Object.assign(profile, body);
          return res.destroy();
        }
        return res.writeHead(204).end();
      }
      if (req.method === 'PATCH') Object.assign(profile, body);
      else {
        reads++;
        if (reads === 1) {
          for (let i = 0; i < 100 && !conflicts; i++) await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      return send(profile);
    }
    if (req.url.endsWith('/assignments')) return send({ value: [
      { intent: 'required', target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } },
    ] });
    const id = req.url.split('/').pop();
    return send({ id, notes: 'IntuneGet job ' + id, publishingState: 'published' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.mock.method(GraphClient.prototype, 'getAccessToken', async () => 'fixture');
  const run = (mode, id) => new IntuneUploader({
    mode, packagerId: id, api: { url: base, key: 'fixture' },
    supabase: { url: base, serviceRoleKey: 'fixture' }, azure: { useManagedIdentity: true },
    proxy: { fetch: async (url, init) => (await import('node-fetch')).default(base + new URL(url).pathname, init) },
  }).resumePublished({
    id, tenant_id: 'Tenant', intune_app_id: id, package_config: {
      carryOverAssignments: true, sourceIntuneAppId: 'old', espProfiles: [{ id: 'ESP' }],
      localConfigurationRepair: true, localRepairSteps: ['esp:ESP'],
    },
  });
  const results = await Promise.all([run('api', 'A'), run('supabase', 'B')]);
  for (const result of results) assert.deepEqual(result.warnings, []);
  assert.ok(conflicts > 0);
  assert.equal(owner, undefined);
  assert.equal(reads, 4);
  assert.deepEqual(profile.selectedMobileAppIds.sort(), ['A', 'B', 'original']);

  for (const mode of ['api', 'supabase']) {
    for (fault of ['reset', 'unavailable', 'unverified']) {
      profile.selectedMobileAppIds = ['original'];
      delayed = undefined;
      const result = await run(mode, 'A');
      assert.equal(result.warnings.length, 1);
      assert.deepEqual(delayed.selectedMobileAppIds, ['original', 'A']);
      assert.ok(owner, mode + ' must keep the lease after ' + fault);
      // Model Graph committing before the retained lease expires.
      Object.assign(profile, delayed);
      owner = undefined;
      fault = undefined;
      assert.deepEqual((await run(mode, 'B')).warnings, []);
      assert.deepEqual(profile.selectedMobileAppIds, ['original', 'A', 'B']);
      assert.equal(owner, undefined);
    }
    fault = 'refused';
    assert.equal((await run(mode, 'C')).warnings.length, 1);
    assert.equal(owner, undefined);
    fault = 'applied';
    assert.deepEqual((await run(mode, 'C')).warnings, []);
    assert.equal(owner, undefined);
  }
});

test('a late token cannot start an expired ESP PATCH', async t => {
  let sent = false;
  const graph = new GraphClient({ azure: { useManagedIdentity: true }, proxy: {
    fetch: async () => { sent = true; },
  } }, 'tenant');
  const deadline = Date.now() + 30000;
  t.mock.method(graph, 'getAccessToken', async () => {
    t.mock.method(Date, 'now', () => deadline + 1);
    return 'fixture';
  });
  await assert.rejects(graph.patch('/deviceManagement/deviceEnrollmentConfigurations/ESP', {}, deadline), /deadline/);
  assert.equal(sent, false);
});

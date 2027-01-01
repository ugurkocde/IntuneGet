// Run after npm run build with node --test tests/update-only.fixture.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GraphClient } = require('../dist/graph-client.js');
const { IntuneUploader } = require('../dist/intune-uploader.js');

const code = '{12345678-1234-1234-1234-123456789012}';
const rule = {
  '@odata.type': '#microsoft.graph.win32LobAppRegistryRule', ruleType: 'requirement',
  operationType: 'exists', check32BitOn64System: false,
  keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + code,
};
const live = { ...rule, comparisonValue: null, valueName: null, operator: 'notConfigured' };
const assignments = [{ type: 'allDevices', intent: 'updateOnly' }];
const required = [{ type: 'allDevices', intent: 'required' }];

for (const mode of ['upload', 'resume', 'repair']) {
  test(mode + ' verifies Update Only before writing any assignments', async t => {
    const uploader = new IntuneUploader({ azure: { useManagedIdentity: true } });
    for (const method of ['createWin32App', 'createContentVersion', 'createContentFile', 'waitForAzureStorageUri',
      'uploadFileChunks', 'commitFile', 'waitForFileProcessing', 'commitContentVersion']) {
      t.mock.method(uploader, method, async () => ({ id: method === 'createWin32App' ? 'app' : '1' }));
    }
    let app, writes, patches, ignorePatch;
    t.mock.method(GraphClient.prototype, 'get', async path => {
      if (path.endsWith('/source/assignments')) return { value: [
        { intent: 'required', target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } },
      ] };
      if (path.endsWith('/assignments')) return { value: writes[0]?.mobileAppAssignments ?? [] };
      return app;
    });
    t.mock.method(GraphClient.prototype, 'patch', async (_, body) => {
      patches++;
      if (!ignorePatch) app.rules = body.rules;
    });
    t.mock.method(GraphClient.prototype, 'post', async (_, body) => { writes.push(body); });
    async function run(config, rules = [], dropped = false) {
      writes = [];
      patches = 0;
      ignorePatch = dropped;
      app = { id: 'app', notes: 'IntuneGet job job', publishingState: 'published', rules };
      const job = {
        id: 'job', display_name: 'Contoso', tenant_id: 'tenant', detection_rules: [{ type: 'msi', productCode: code }],
        intune_app_id: mode === 'upload' ? null : 'app',
        package_config: { forceCreate: true, assignments, ...config,
          ...(mode === 'repair' ? { localConfigurationRepair: true, localRepairSteps: ['assignments'] } : {}) },
      };
      const result = mode === 'upload'
        ? await uploader.uploadToIntune(job, 'test.intunewin', 'payload.bin', {}, { encryptedSize: 1, unencryptedSize: 1 })
        : await uploader.resumePublished(job);
      return result.warnings;
    }
    for (const requirementRules of [undefined, [], {}, [null], [{ ...rule, ruleType: 'detection' }],
      [{ ...rule, keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Other' }], [{ ...rule, valueName: 'Other' }],
      [{ ...rule, keyPath: rule.keyPath.replace('1234', '9999') }]]) {
      assert.ok((await run({ requirementRules })).length);
      assert.equal(writes.length, 0);
      assert.equal(patches, 0);
    }
    for (const config of [{ assignments: required, updateOnlyCompanion: true },
      { assignments: [], updateOnlyCompanion: true, sourceIntuneAppId: 'source',
        assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: true } },
      { assignments: undefined, assignedGroups: [{ groupId: 'group', assignmentType: 'updateOnly' }] }]) {
      assert.ok((await run(config)).length);
      assert.equal(writes.length, 0);
    }
    assert.ok((await run({ requirementRules: [rule] }, [], true)).length);
    assert.equal(writes.length, 0);
    assert.equal(patches, mode === 'repair' ? 0 : 1);
    assert.ok((await run({ requirementRules: [rule] }, [{ ...live, operationType: 'notExists' }])).length);
    assert.equal(writes.length, 0);
    assert.equal(patches, 0);
    assert.deepEqual(await run({ requirementRules: [rule] }, mode === 'repair' ? [live] : []), []);
    assert.equal(writes[0].mobileAppAssignments[0].intent, 'required');
    assert.deepEqual(await run({ assignments: required }), []);
    assert.equal(writes.length, 1);
    assert.deepEqual(await run({ assignments: [], updateOnlyCompanion: true }), []);
    assert.equal(writes.length, 0);
  });
}

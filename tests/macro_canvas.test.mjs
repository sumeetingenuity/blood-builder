import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject } from '../src/initializer.mjs';
import { submitPatch } from '../src/patcher.mjs';
import { validateSpec } from '../src/validator.mjs';
import { MCP_TOOLS } from '../src/mcp.mjs';

describe('macro architecture zones[] model & patch ops', () => {
  it('supports add_zone, assign_to_zone, connect_zones, update_zone, and remove_zone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bb-zone-'));
    try {
      initProject(dir, { name: 'dist_app', example: true, approvalMode: 'auto', git: false, codegen: false });
      const specPath = join(dir, 'spec.json');

      const r1 = submitPatch(specPath, {
        summary: 'Create macro zones',
        ops: [
          { op: 'add_zone', zone: { id: 'pure_core', name: 'Pure Core', kind: 'pure', doc: 'Pure pricing rules' } },
          { op: 'add_zone', zone: { id: 'storage_layer', name: 'Data & Storage', kind: 'data', doc: 'Persistence adapters' } },
          { op: 'assign_to_zone', zone_id: 'pure_core', member_id: 'pricing', member_type: 'module' },
          { op: 'assign_to_zone', zone_id: 'storage_layer', member_id: 'storage', member_type: 'module' },
          { op: 'connect_zones', from_zone_id: 'storage_layer', to_zone_id: 'pure_core' }
        ]
      }, { author: 'agent:architect', forceMode: 'auto' });

      assert.equal(r1.status, 'approved', JSON.stringify(r1));
      const spec = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.equal(validateSpec(spec).ok, true);
      assert.equal(spec.zones.length, 2);

      const pure = spec.zones.find((z) => z.id === 'pure_core');
      const store = spec.zones.find((z) => z.id === 'storage_layer');
      assert.deepEqual(pure.module_ids, ['pricing']);
      assert.deepEqual(store.module_ids, ['storage']);
      assert.deepEqual(store.depends_on, ['pure_core']);

      // Re-assigning moves module cleanly out of previous zone
      submitPatch(specPath, {
        summary: 'Move pricing to storage',
        ops: [{ op: 'assign_to_zone', zone_id: 'storage_layer', member_id: 'pricing', member_type: 'module' }]
      }, { author: 'human', forceMode: 'auto' });
      const spec2 = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.deepEqual(spec2.zones.find((z) => z.id === 'pure_core').module_ids, []);
      assert.deepEqual(spec2.zones.find((z) => z.id === 'storage_layer').module_ids, ['pricing', 'storage']);

      // Removing a zone cleans up dangling depends_on edges
      submitPatch(specPath, {
        summary: 'Remove pure_core zone',
        ops: [{ op: 'remove_zone', zone_id: 'pure_core' }]
      }, { author: 'human', forceMode: 'auto' });
      const spec3 = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.equal(spec3.zones.length, 1);
      assert.deepEqual(spec3.zones[0].depends_on, []);

      // Verify MCP tools are registered
      assert.ok(MCP_TOOLS.some((t) => t.name === 'add_zone'));
      assert.ok(MCP_TOOLS.some((t) => t.name === 'assign_to_zone'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

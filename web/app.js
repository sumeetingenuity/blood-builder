(() => {
  const STATUS_META = {
    planned: { color: '#64748b', label: 'Planned' },
    awaiting_approval: { color: '#d97706', label: 'Waiting' },
    approved: { color: '#2563eb', label: 'Ready' },
    filling: { color: '#7c3aed', label: 'Writing' },
    verifying: { color: '#ca8a04', label: 'Checking' },
    verified: { color: '#16a34a', label: 'Passing' },
    error: { color: '#dc2626', label: 'Needs fix' }
  };

  const NODE_W = 248;
  const NODE_H = 88;
  const SM_H = 98;
  const TBL_H = 82;
  const DEP_H = 76;
  const PAGE_H = 82;

  const state = {
    projects: [],
    defaultBaseDir: '~/blood-projects',
    activeProjectId: null,
    authToken: sessionStorage.getItem('blood_planner_token') || '',
    theme: localStorage.getItem('blood_planner_theme') || 'light',
    baseRev: null,
    spec: null,
    validation: null,
    layout: { nodes: {}, collapsed_modules: [], viewport: { x: 32, y: 24, zoom: 0.94 } },
    pending: [],
    leases: {},
    branch: null,
    toolchain: null,
    searchQuery: '',
    scale: 'micro',
    activeZoneId: null,
    selectedZoneId: null,
    lastVerify: null,
    selectedNodeId: null,
    draggingNode: null,
    panning: null,
    connecting: null,
    saveLayoutTimer: null,
    eventSource: null
  };

  const $ = (id) => document.getElementById(id);
  const svg = $('graph-svg');
  const viewportG = $('viewport');
  const layerModules = $('layer-modules');
  const layerEdges = $('layer-edges');
  const layerDragEdge = $('layer-drag-edge');
  const layerNodes = $('layer-nodes');

  document.documentElement.setAttribute('data-theme', state.theme);
  $('btn-theme').textContent = state.theme === 'dark' ? '☀️' : '🌙';

  function esc(str) {
    return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }
  function friendlyName(snake) {
    return String(snake ?? '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  function toast(msg, isError = false) {
    const el = $('toast');
    el.textContent = msg;
    el.className = `toast${isError ? ' error' : ''}`;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3600);
  }
  function authHeaders() {
    const h = { 'Content-Type': 'application/json' };
    if (state.authToken) h.Authorization = `Bearer ${state.authToken}`;
    return h;
  }
  function pUrl(subPath) {
    return state.activeProjectId && subPath.startsWith('/api/')
      ? `/api/projects/${encodeURIComponent(state.activeProjectId)}${subPath.slice(4)}`
      : subPath;
  }
  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { ...authHeaders(), ...(opts.headers ?? {}) } });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { promptForToken(); throw new Error('Sign in required'); }
    if (!res.ok && !data.validation && !data.status && !data.conflict) throw new Error(data.error || `Request failed (${res.status})`);
    return { ok: res.ok, status: res.status, data };
  }
  function promptForToken() {
    openModal('Server Access Token', `
      <p class="small muted">This studio is protected by a security token. Paste it below to continue.</p>
      <div class="form-field"><label>Access Token</label><input id="tok-input" type="password" placeholder="Paste token" /></div>
      <button id="tok-save" class="btn btn-primary">Connect</button>
    `);
    $('tok-save').onclick = async () => {
      state.authToken = $('tok-input').value.trim();
      sessionStorage.setItem('blood_planner_token', state.authToken);
      closeModal();
      connectSse();
      await bootstrap();
    };
  }
  function qidOf(modId, fnId) { return fnId.includes('.') ? fnId : `${modId}.${fnId}`; }
  function screenToWorld(cx, cy) {
    const r = svg.getBoundingClientRect();
    const vp = state.layout?.viewport ?? { x: 32, y: 24, zoom: 0.94 };
    return { x: (cx - r.left - vp.x) / vp.zoom, y: (cy - r.top - vp.y) / vp.zoom };
  }
  function applyViewport() {
    if (!state.layout) state.layout = { nodes: {}, collapsed_modules: [], viewport: { x: 32, y: 24, zoom: 0.94 } };
    if (!state.layout.viewport) state.layout.viewport = { x: 32, y: 24, zoom: 0.94 };
    const vp = state.layout.viewport;
    viewportG.setAttribute('transform', `translate(${vp.x}, ${vp.y}) scale(${vp.zoom})`);
    $('zoom-label').textContent = `${Math.round(vp.zoom * 100)}%`;
  }
  function scheduleSaveLayout() {
    clearTimeout(state.saveLayoutTimer);
    state.saveLayoutTimer = setTimeout(async () => {
      try { await api(pUrl('/api/layout'), { method: 'PUT', body: JSON.stringify(state.layout) }); } catch { /* silent */ }
    }, 180);
  }

  async function bootstrap() {
    const authRes = await fetch('/api/auth/status', { headers: authHeaders() }).then((r) => r.json()).catch(() => ({}));
    if (authRes.auth_required && !authRes.authenticated) return promptForToken();
    const { data: projData } = await api('/api/projects');
    state.projects = projData.projects ?? [];
    state.defaultBaseDir = projData.default_base_dir ?? state.defaultBaseDir;
    if (!state.activeProjectId || !state.projects.some((p) => p.id === state.activeProjectId)) {
      state.activeProjectId = projData.default_project ?? state.projects[0]?.id ?? null;
    }
    $('project-select').innerHTML = state.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === state.activeProjectId ? 'selected' : ''}>${esc(friendlyName(p.name))}</option>`).join('');
    if (state.activeProjectId) await loadAll();
    registerWebMcpTools();
  }

  async function loadAll() {
    try {
      const { data } = await api(pUrl('/api/spec'));
      state.baseRev = data.base_rev;
      state.spec = data.spec;
      state.validation = data.validation;
      const rawLayout = data.layout ?? {};
      state.layout = {
        ...rawLayout,
        nodes: rawLayout.nodes && typeof rawLayout.nodes === 'object' ? rawLayout.nodes : {},
        viewport: rawLayout.viewport && typeof rawLayout.viewport.x === 'number'
          ? rawLayout.viewport
          : { x: 32, y: 24, zoom: 0.94 },
        collapsed_modules: Array.isArray(rawLayout.collapsed_modules) ? rawLayout.collapsed_modules : []
      };
      state.pending = data.pending ?? [];
      state.leases = data.leases ?? {};
      state.branch = data.branch;
      state.toolchain = data.toolchain;
      renderHeader();
      renderGraph();
      renderGlobalDiagnostics();
      if (state.selectedNodeId) await renderInspector(state.selectedNodeId);
    } catch (err) { toast(err.message, true); }
  }

  function renderHeader() {
    if (!state.spec) return;
    const db = state.spec.project?.database?.engine ?? 'none';
    $('db-badge').classList.toggle('hidden', db === 'none');
    if (db !== 'none') $('db-badge').textContent = db === 'sqlite' ? '🗄 SQLite' : '🗄 Postgres';

    const fe = state.spec.project?.frontend?.engine ?? 'none';
    $('fe-badge').classList.toggle('hidden', fe === 'none');
    if (fe !== 'none') $('fe-badge').textContent = fe === 'htmx_alpine' ? '🌐 HTMX+Alpine' : `🌐 ${fe}`;

    const mode = state.spec.project.approval_mode;
    $('btn-mode-manual').className = `seg-btn${mode === 'manual' ? ' active-manual' : ''}`;
    $('btn-mode-auto').className = `seg-btn${mode === 'auto' ? ' active-auto' : ''}`;
    $('btn-pending').classList.toggle('hidden', state.pending.length === 0);
    $('pending-count').textContent = String(state.pending.length);
    $('btn-clear-focus').classList.toggle('hidden', !state.selectedNodeId);

    const b = $('validation-banner');
    b.classList.remove('hidden');
    if (state.validation?.ok) {
      b.className = 'health-pill ok';
      const w = state.validation.summary.warning_count;
      b.textContent = w ? `✓ Looks good · ${w} suggestion(s)` : '✓ Architecture looks great';
    } else {
      b.className = 'health-pill';
      b.textContent = `⚠ ${state.validation?.summary?.error_count ?? 0} issue(s) to fix`;
    }
  }

  function computeFocusSet(selectedId) {
    if (!selectedId || !state.spec) return null;
    const set = new Set([selectedId]);
    for (const mod of state.spec.modules ?? []) {
      for (const fn of mod.functions ?? []) {
        const qid = qidOf(mod.id, fn.id);
        for (const dep of fn.depends_on ?? []) {
          const target = dep.includes('.') ? dep : `${mod.id}.${dep}`;
          if (qid === selectedId) set.add(target);
          if (target === selectedId) set.add(qid);
        }
      }
    }
    for (const pg of state.spec.pages ?? []) {
      const pid = `page:${pg.id}`;
      if (pid === selectedId && pg.handler_fn) set.add(pg.handler_fn);
      if (pg.handler_fn === selectedId) set.add(pid);
    }
    for (const jb of state.spec.jobs ?? []) {
      const jid = `job:${jb.id}`;
      if (jid === selectedId && jb.handler_fn) set.add(jb.handler_fn);
      if (jb.handler_fn === selectedId) set.add(jid);
    }
    return set;
  }

  function matchesSearch(text) {
    return !state.searchQuery || String(text ?? '').toLowerCase().includes(state.searchQuery);
  }

  function renderScaleControls() {
    $('btn-scale-macro').className = `seg-btn${state.scale === 'macro' ? ' active-manual' : ''}`;
    $('btn-scale-micro').className = `seg-btn${state.scale === 'micro' ? ' active-manual' : ''}`;
    const bc = $('canvas-breadcrumb');
    if (state.scale === 'macro') {
      bc.classList.remove('hidden');
      bc.innerHTML = `<strong style="color:#f8fafc">System</strong> <span style="color:#64748b">• Macro Architecture (drag zones, double-click to drill in)</span>`;
    } else if (state.activeZoneId) {
      const { zones } = window.BloodMacro.getEffectiveZones(state.spec);
      const z = zones.find((x) => x.id === state.activeZoneId);
      bc.classList.remove('hidden');
      bc.innerHTML = `<a href="#" id="bc-system" style="color:#60a5fa;text-decoration:none;font-weight:700">System</a> <span style="color:#64748b">›</span> <strong style="color:#f8fafc">${esc(z?.name || state.activeZoneId)}</strong> <a href="#" id="bc-all" style="margin-left:10px;color:#94a3b8;text-decoration:none;font-size:11.5px">(show all)</a>`;
      $('bc-system').onclick = (ev) => { ev.preventDefault(); state.scale = 'macro'; state.activeZoneId = null; renderGraph(); };
      $('bc-all').onclick = (ev) => { ev.preventDefault(); state.activeZoneId = null; renderGraph(); };
    } else {
      bc.classList.add('hidden');
    }
  }

  function renderZoneInspector(zone, inferred) {
    $('insp-title').textContent = zone.name;
    $('insp-subtitle').textContent = `Macro Zone • ${zone.kind}${inferred ? ' (auto-grouped)' : ''}`;
    const allMods = (state.spec.modules ?? []).map((m) => m.id);
    const allZones = window.BloodMacro.getEffectiveZones(state.spec).zones;
    const assigned = new Set(zone.module_ids ?? []);
    const deps = new Set(zone.depends_on ?? []);
    $('tab-contract').innerHTML = `
      <div class="card">
        <p class="small muted" style="margin-bottom:10px">${esc(zone.doc || 'Architectural service layer grouping related modules, tables, pages & jobs.')}</p>
        <div class="row" style="gap:8px;margin-bottom:10px">
          <button class="btn btn-primary btn-sm" id="zi-drill">Drill into Micro View →</button>
          ${inferred ? `<button class="btn btn-soft btn-sm" id="zi-commit">Save Zones to spec.json</button>` : `<button class="btn btn-danger btn-sm" id="zi-delete">Delete Zone</button>`}
        </div>
      </div>
      <div class="card">
        <h4>Assigned Modules (${assigned.size})</h4>
        ${allMods.length === 0 ? '<p class="small muted">No modules yet.</p>' : allMods.map((mid) => `
          <label style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:13px;cursor:pointer">
            <input type="checkbox" class="zi-mod" value="${esc(mid)}" ${assigned.has(mid) ? 'checked' : ''} ${inferred ? 'disabled' : ''} style="width:auto" />
            <code>${esc(mid)}</code>
          </label>`).join('')}
      </div>
      <div class="card">
        <h4>Connects To (${deps.size})</h4>
        ${allZones.filter((z) => z.id !== zone.id).map((z) => `
          <label style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:13px;cursor:pointer">
            <input type="checkbox" class="zi-dep" value="${esc(z.id)}" ${deps.has(z.id) ? 'checked' : ''} ${inferred ? 'disabled' : ''} style="width:auto" />
            <span>${esc(z.name)}</span>
          </label>`).join('')}
      </div>
    `;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'contract'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-contract'));
    $('zi-drill').onclick = () => { state.activeZoneId = zone.id; state.scale = 'micro'; renderGraph(); };
    if ($('zi-commit')) {
      $('zi-commit').onclick = () => submitUiPatch('Initialize macro architecture zones', allZones.map((z) => ({ op: 'add_zone', zone: z })));
    }
    if ($('zi-delete')) {
      $('zi-delete').onclick = async () => { await submitUiPatch(`Remove zone ${zone.name}`, [{ op: 'remove_zone', zone_id: zone.id }]); state.selectedZoneId = null; renderGraph(); };
    }
    if (!inferred) {
      document.querySelectorAll('.zi-mod').forEach((cb) => cb.onchange = async () => {
        if (cb.checked) {
          await submitUiPatch(`Assign ${cb.value} to ${zone.name}`, [{ op: 'assign_to_zone', zone_id: zone.id, member_id: cb.value, member_type: 'module' }]);
        } else {
          const nextIds = (zone.module_ids ?? []).filter((id) => id !== cb.value);
          await submitUiPatch(`Unassign ${cb.value} from ${zone.name}`, [{ op: 'update_zone', zone_id: zone.id, changes: { module_ids: nextIds } }]);
        }
      });
      document.querySelectorAll('.zi-dep').forEach((cb) => cb.onchange = async () => {
        const nextDeps = cb.checked
          ? [...new Set([...(zone.depends_on ?? []), cb.value])]
          : (zone.depends_on ?? []).filter((id) => id !== cb.value);
        await submitUiPatch(`Update ${zone.name} connections`, [{ op: 'update_zone', zone_id: zone.id, changes: { depends_on: nextDeps } }]);
      });
    }
  }

  function openAddZoneModal() {
    openModal('Add Macro Architecture Zone', `
      <div class="form-field"><label>Zone Name</label><input id="az-name" placeholder="API Gateway" /></div>
      <div class="form-field"><label>Layer Kind</label>
        <select id="az-kind">
          <option value="client">Client / Entry</option>
          <option value="gateway">API Gateway</option>
          <option value="pure">Pure Core (zero I/O)</option>
          <option value="service" selected>Services / Effectful Adapters</option>
          <option value="data">Data & Storage</option>
          <option value="jobs">Jobs & Timers</option>
          <option value="external">External / Third-Party</option>
          <option value="infra">Infrastructure / Ops</option>
        </select>
      </div>
      <div class="form-field"><label>Description</label><input id="az-doc" placeholder="Handles auth, routing, and rate limiting." /></div>
      <button id="az-create" class="btn btn-primary" style="width:100%">Add Zone</button>
    `);
    $('az-create').onclick = async () => {
      const name = $('az-name').value.trim();
      if (!name) return toast('Zone name is required.', true);
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'zone';
      await submitUiPatch(`Add zone ${name}`, [{ op: 'add_zone', zone: { id, name, kind: $('az-kind').value, doc: $('az-doc').value.trim(), module_ids: [], table_ids: [], page_ids: [], job_ids: [], depends_on: [] } }]);
      state.scale = 'macro';
      closeModal();
      renderGraph();
    };
  }

  function renderGraph() {
    if (!state.spec) return;
    renderScaleControls();
    applyViewport();
    layerModules.innerHTML = ''; layerEdges.innerHTML = ''; layerNodes.innerHTML = '';

    if (state.scale === 'macro' && window.BloodMacro) {
      window.BloodMacro.renderMacroCanvas({
        spec: state.spec,
        layout: state.layout,
        layerModules, layerEdges, layerNodes,
        selectedZoneId: state.selectedZoneId,
        onSelectZone: (zone, inferred) => { state.selectedZoneId = zone.id; renderZoneInspector(zone, inferred); renderGraph(); },
        onDrillZone: (zone) => { state.activeZoneId = zone.id; state.scale = 'micro'; state.selectedNodeId = null; renderGraph(); },
        onSaveLayout: () => scheduleSaveLayout(),
        onCommitZones: async (zones) => {
          await submitUiPatch('Initialize editable macro zones', zones.map((z) => ({ op: 'add_zone', zone: z })));
          renderGraph();
        }
      });
      return;
    }

    const collapsed = new Set(state.layout.collapsed_modules ?? []);
    const activeZone = state.activeZoneId
      ? (window.BloodMacro?.getEffectiveZones(state.spec).zones ?? []).find((z) => z.id === state.activeZoneId)
      : null;
    const zModFilter = activeZone ? new Set(activeZone.module_ids ?? []) : null;
    const zPageFilter = activeZone ? new Set(activeZone.page_ids ?? []) : null;
    const zTableFilter = activeZone ? new Set(activeZone.table_ids ?? []) : null;
    const zJobFilter = activeZone ? new Set(activeZone.job_ids ?? []) : null;
    const zShowDeps = !activeZone || activeZone.kind === 'external';
    const focusSet = computeFocusSet(state.selectedNodeId);
    const posMap = new Map();

    // Frontend screens & cron jobs (left column)
    let pageY = 90;
    for (const pg of state.spec.pages ?? []) {
      if (zPageFilter && !zPageFilter.has(pg.id)) continue;
      const pid = `page:${pg.id}`;
      posMap.set(pid, { ...(state.layout.nodes[pid] ?? { x: 40, y: pageY }), w: NODE_W, h: PAGE_H, modId: '__pages__' });
      pageY += 108;
    }
    for (const jb of state.spec.jobs ?? []) {
      if (zJobFilter && !zJobFilter.has(jb.id)) continue;
      const jid = `job:${jb.id}`;
      posMap.set(jid, { ...(state.layout.nodes[jid] ?? { x: 40, y: pageY }), w: NODE_W, h: PAGE_H, modId: '__jobs__' });
      pageY += 108;
    }

    // Module groups
    for (const mod of state.spec.modules ?? []) {
      if (zModFilter && !zModFilter.has(mod.id)) continue;
      const isCollapsed = collapsed.has(mod.id);
      const pts = [];
      for (const fn of mod.functions ?? []) {
        const qid = qidOf(mod.id, fn.id);
        const p = state.layout.nodes[qid] ?? { x: 340, y: 110 };
        posMap.set(qid, { ...p, w: NODE_W, h: NODE_H, modId: mod.id, collapsed: isCollapsed });
        pts.push({ x: p.x, y: p.y, h: NODE_H });
      }
      for (const sm of (state.spec.state_machines ?? []).filter((s) => s.module_id === mod.id)) {
        const sid = `sm:${sm.id}`;
        const p = state.layout.nodes[sid] ?? { x: 340, y: 360 };
        posMap.set(sid, { ...p, w: NODE_W, h: SM_H, modId: mod.id, collapsed: isCollapsed });
        pts.push({ x: p.x, y: p.y, h: SM_H });
      }
      for (const tbl of (state.spec.tables ?? []).filter((t) => t.module_id === mod.id)) {
        const tid = `tbl:${tbl.id}`;
        const p = state.layout.nodes[tid] ?? { x: 340, y: 490 };
        posMap.set(tid, { ...p, w: NODE_W, h: TBL_H, modId: mod.id, collapsed: isCollapsed });
        pts.push({ x: p.x, y: p.y, h: TBL_H });
      }
      if (!pts.length) continue;

      const pad = 26, top = 50;
      const minX = Math.min(...pts.map((c) => c.x)) - pad;
      const minY = Math.min(...pts.map((c) => c.y)) - top;
      const w = isCollapsed ? NODE_W + pad * 2 : Math.max(...pts.map((c) => c.x + NODE_W)) + pad - minX;
      const h = isCollapsed ? 88 : Math.max(...pts.map((c) => c.y + c.h)) + pad - minY;
      const isPure = (mod.allowed_effects ?? []).length === 0;

      const g = svgEl('g');
      g.appendChild(svgEl('rect', { x: minX, y: minY, width: w, height: h, rx: 16, class: `module-box ${isPure ? 'pure' : 'effectful'}` }));
      const hdr = svgEl('text', { x: minX + 16, y: minY + 23, class: 'module-header' });
      hdr.textContent = `${isCollapsed ? '▸' : '▾'} ${friendlyName(mod.id)}`;
      hdr.addEventListener('mousedown', (ev) => {
        ev.stopPropagation();
        if (collapsed.has(mod.id)) collapsed.delete(mod.id); else collapsed.add(mod.id);
        state.layout.collapsed_modules = [...collapsed];
        renderGraph(); scheduleSaveLayout();
      });
      g.appendChild(hdr);

      const sub = svgEl('text', { x: minX + 16, y: minY + 39, class: 'module-sub' });
      sub.textContent = isPure ? 'Safe logic · no external access' : `Uses: ${mod.allowed_effects.map((e) => e.split('.').pop()).join(', ')}`;
      g.appendChild(sub);

      if (isCollapsed) {
        const anchor = { x: minX + pad, y: minY + 50, w: NODE_W, h: 24, modId: mod.id, collapsed: true };
        for (const fn of mod.functions ?? []) posMap.set(qidOf(mod.id, fn.id), anchor);
      }
      layerModules.appendChild(g);
    }

    // Detached tables & external packages
    let sideY = 90;
    for (const tbl of (state.spec.tables ?? []).filter((t) => !t.module_id)) {
      if (zTableFilter && !zTableFilter.has(tbl.id)) continue;
      const tid = `tbl:${tbl.id}`;
      posMap.set(tid, { ...(state.layout.nodes[tid] ?? { x: 980, y: sideY }), w: NODE_W, h: TBL_H, modId: '__db__' });
      sideY += 108;
    }
    if (zShowDeps) {
      for (const dep of state.spec.dependencies ?? []) {
        const did = `dep:${dep.name}`;
        posMap.set(did, { ...(state.layout.nodes[did] ?? { x: 980, y: sideY }), w: NODE_W, h: DEP_H, modId: '__deps__' });
        sideY += 100;
      }
    }

    // Edges (function dependencies + page -> handler links)
    const drawn = new Set();
    const drawEdge = (fromId, toId) => {
      const a = posMap.get(fromId), b = posMap.get(toId);
      if (!a || !b) return;
      if (a.collapsed && b.collapsed && a.modId === b.modId) return;
      const key = `${a.collapsed ? a.modId : fromId}->${b.collapsed ? b.modId : toId}`;
      if (drawn.has(key)) return;
      drawn.add(key);
      const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2;
      const dx = Math.max(46, Math.abs(x2 - x1) * 0.45);
      const isFocus = focusSet && (fromId === state.selectedNodeId || toId === state.selectedNodeId);
      const dim = focusSet && !isFocus;
      layerEdges.appendChild(svgEl('path', {
        d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
        class: `edge-dep${a.modId !== b.modId ? ' cross-module' : ''}${isFocus ? ' focus-edge' : ''}${dim ? ' dimmed' : ''}`,
        'marker-end': isFocus ? 'url(#arrow-focus)' : 'url(#arrow-dep)'
      }));
    };

    for (const pg of state.spec.pages ?? []) {
      if (pg.handler_fn) drawEdge(`page:${pg.id}`, pg.handler_fn);
    }
    for (const jb of state.spec.jobs ?? []) {
      if (jb.handler_fn) drawEdge(`job:${jb.id}`, jb.handler_fn);
    }
    for (const mod of state.spec.modules ?? []) {
      for (const fn of mod.functions ?? []) {
        const fromId = qidOf(mod.id, fn.id);
        for (const dep of fn.depends_on ?? []) {
          drawEdge(fromId, posMap.has(dep) ? dep : `${mod.id}.${dep}`);
        }
      }
    }

    const diagMap = new Map();
    for (const d of state.validation?.diagnostics ?? []) {
      const a = diagMap.get(d.target_id) ?? []; a.push(d); diagMap.set(d.target_id, a);
    }

    // Draw Page nodes
    for (const pg of state.spec.pages ?? []) {
      if (zPageFilter && !zPageFilter.has(pg.id)) continue;
      const pid = `page:${pg.id}`, pos = posMap.get(pid);
      const dim = (focusSet && !focusSet.has(pid)) || !matchesSearch(`${pg.title} ${pg.route}`);
      const g = svgEl('g', { class: `node-group${state.selectedNodeId === pid ? ' selected' : ''}${dim ? ' dimmed' : ''}`, transform: `translate(${pos.x},${pos.y})`, 'data-id': pid });
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: PAGE_H, rx: 12, class: 'node-card' }));
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: 5, height: PAGE_H, rx: 3, fill: '#7c3aed' }));
      const t = svgEl('text', { x: 16, y: 27, class: 'node-title' }); t.textContent = `🌐 ${pg.title}`; g.appendChild(t);
      const s = svgEl('text', { x: 16, y: 46, class: 'node-sig' }); s.textContent = `${pg.method ?? 'GET'} ${pg.route}`; g.appendChild(s);
      addPill(g, 16, 56, pg.kind === 'fragment' ? 'HTMX Partial' : 'Web Page', '#f5f3ff', '#7c3aed');
      attachDrag(g, pid, pos);
      layerNodes.appendChild(g);
    }

    // Draw Cron / Background Job nodes
    for (const jb of state.spec.jobs ?? []) {
      if (zJobFilter && !zJobFilter.has(jb.id)) continue;
      const jid = `job:${jb.id}`, pos = posMap.get(jid);
      const dim = (focusSet && !focusSet.has(jid)) || !matchesSearch(`${jb.name} ${jb.schedule}`);
      const g = svgEl('g', { class: `node-group${state.selectedNodeId === jid ? ' selected' : ''}${dim ? ' dimmed' : ''}`, transform: `translate(${pos.x},${pos.y})`, 'data-id': jid });
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: PAGE_H, rx: 12, class: 'node-card' }));
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: 5, height: PAGE_H, rx: 3, fill: '#d97706' }));
      const t = svgEl('text', { x: 16, y: 27, class: 'node-title' }); t.textContent = `⏱ ${friendlyName(jb.name)}`; g.appendChild(t);
      const s = svgEl('text', { x: 16, y: 46, class: 'node-sig' }); s.textContent = `${jb.schedule} · ${jb.mode ?? 'cron'}`; g.appendChild(s);
      addPill(g, 16, 56, jb.max_concurrency ? `Up to ${jb.max_concurrency} workers` : 'Scheduled job', '#fffbeb', '#d97706');
      attachDrag(g, jid, pos);
      layerNodes.appendChild(g);
    }

    // Draw Function nodes
    for (const mod of state.spec.modules ?? []) {
      if (zModFilter && !zModFilter.has(mod.id)) continue;
      if (collapsed.has(mod.id)) continue;
      for (const fn of mod.functions ?? []) {
        const qid = qidOf(mod.id, fn.id), pos = posMap.get(qid);
        const hasErr = (diagMap.get(qid) ?? []).some((d) => d.severity === 'error');
        const stKey = hasErr ? 'error' : fn.status;
        const meta = STATUS_META[stKey] ?? STATUS_META.planned;
        const dim = (focusSet && !focusSet.has(qid)) || !matchesSearch(`${qid} ${fn.name} ${friendlyName(fn.name)} ${fn.doc}`);

        const g = svgEl('g', { class: `node-group${state.selectedNodeId === qid ? ' selected' : ''}${dim ? ' dimmed' : ''}`, transform: `translate(${pos.x},${pos.y})`, 'data-id': qid });
        g.appendChild(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: NODE_H, rx: 12, class: 'node-card' }));
        g.appendChild(svgEl('rect', { x: 0, y: 0, width: 5, height: NODE_H, rx: 3, fill: meta.color }));
        const t = svgEl('text', { x: 16, y: 26, class: 'node-title' }); t.textContent = friendlyName(fn.name).slice(0, 26); g.appendChild(t);
        const s = svgEl('text', { x: 16, y: 45, class: 'node-sig' }); s.textContent = (fn.doc || `${fn.params.length} input(s) → ${fn.returns}`).slice(0, 34); g.appendChild(s);

        let bx = 16;
        bx = addPill(g, bx, 58, meta.label, `${meta.color}1a`, meta.color);
        if (fn.is_pure && !(fn.needs ?? []).length) bx = addPill(g, bx, 58, 'Safe', '#ecfdf3', '#16a34a');
        else for (const eff of (fn.needs ?? []).slice(0, 2)) bx = addPill(g, bx, 58, eff.split('.').pop(), '#fffbeb', '#d97706');
        if (fn.max_concurrency) addPill(g, NODE_W - 56, 10, `⚡×${fn.max_concurrency}`, '#eff6ff', '#2563eb');
        else if (state.leases[qid]) addPill(g, NODE_W - 64, 10, `🔒 ${state.leases[qid].owner.split(':').pop().slice(0, 5)}`, '#f5f3ff', '#7c3aed');

        const inP = svgEl('circle', { cx: 0, cy: NODE_H / 2, r: 5, fill: '#fff', stroke: '#94a3b8', 'stroke-width': 1.8, class: 'port' });
        const outP = svgEl('circle', { cx: NODE_W, cy: NODE_H / 2, r: 5, fill: '#2563eb', stroke: '#fff', 'stroke-width': 1.8, class: 'port' });
        outP.addEventListener('mousedown', (ev) => {
          ev.stopPropagation();
          state.connecting = { fromId: qid, modId: mod.id, x1: pos.x + NODE_W, y1: pos.y + NODE_H / 2 };
        });
        g.appendChild(inP); g.appendChild(outP);
        attachDrag(g, qid, pos);
        layerNodes.appendChild(g);
      }
    }

    // State machines
    for (const sm of state.spec.state_machines ?? []) {
      if (zModFilter && sm.module_id && !zModFilter.has(sm.module_id)) continue;
      if (sm.module_id && collapsed.has(sm.module_id)) continue;
      const sid = `sm:${sm.id}`, pos = posMap.get(sid);
      const dim = !matchesSearch(`${sm.id} ${sm.name}`);
      const g = svgEl('g', { class: `node-group${state.selectedNodeId === sid ? ' selected' : ''}${dim ? ' dimmed' : ''}`, transform: `translate(${pos.x},${pos.y})`, 'data-id': sid });
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: SM_H, rx: 12, class: 'node-card' }));
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: 5, rx: 3, fill: '#0891b2' }));
      const t = svgEl('text', { x: 16, y: 28, class: 'node-title' }); t.textContent = `⇄ ${friendlyName(sm.name)}`; g.appendChild(t);
      const s = svgEl('text', { x: 16, y: 48, class: 'node-sig' }); s.textContent = `Starts at ${sm.initial} · ${sm.states.length} stages`; g.appendChild(s);
      addPill(g, 16, 62, `${sm.transitions.length} rules`, '#ecfeff', '#0891b2');
      attachDrag(g, sid, pos);
      layerNodes.appendChild(g);
    }

    // DB Tables
    for (const tbl of state.spec.tables ?? []) {
      if (activeZone) {
        const inMod = tbl.module_id && zModFilter.has(tbl.module_id);
        const inTbl = zTableFilter.has(tbl.id);
        if (!inMod && !inTbl) continue;
      }
      if (tbl.module_id && collapsed.has(tbl.module_id)) continue;
      const tid = `tbl:${tbl.id}`, pos = posMap.get(tid);
      const g = svgEl('g', { class: `node-group boundary${state.selectedNodeId === tid ? ' selected' : ''}`, transform: `translate(${pos.x},${pos.y})`, 'data-id': tid });
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: TBL_H, rx: 12, class: 'node-card' }));
      const t = svgEl('text', { x: 16, y: 27, class: 'node-title' }); t.textContent = `🗄 ${friendlyName(tbl.name)}`; g.appendChild(t);
      const s = svgEl('text', { x: 16, y: 46, class: 'node-sig' }); s.textContent = `${tbl.columns.length} fields saved in database`; g.appendChild(s);
      addPill(g, 16, 56, state.spec.project?.database?.engine ?? 'sql', '#ecfeff', '#0891b2');
      attachDrag(g, tid, pos);
      layerNodes.appendChild(g);
    }

    // External Plugins/Packages
    if (zShowDeps) for (const dep of state.spec.dependencies ?? []) {
      const did = `dep:${dep.name}`, pos = posMap.get(did);
      const g = svgEl('g', { class: `node-group boundary${state.selectedNodeId === did ? ' selected' : ''}`, transform: `translate(${pos.x},${pos.y})`, 'data-id': did });
      g.appendChild(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: DEP_H, rx: 12, class: 'node-card' }));
      const t = svgEl('text', { x: 16, y: 26, class: 'node-title' }); t.textContent = `📦 ${dep.name}`; g.appendChild(t);
      const s = svgEl('text', { x: 16, y: 43, class: 'node-sig' }); s.textContent = dep.hot_reload ? 'Hot-reload plugin' : dep.test_only ? 'Test plugin' : 'App plugin'; g.appendChild(s);
      addPill(g, 16, 51, (dep.caps ?? []).map((c) => c.replace(/^\./, '')).join(', ') || 'No permissions', '#f5f3ff', '#7c3aed');
      attachDrag(g, did, pos);
      layerNodes.appendChild(g);
    }
  }

  function addPill(parent, x, y, text, bg, fg) {
    const w = Math.max(36, text.length * 6.4 + 14);
    parent.appendChild(svgEl('rect', { x, y, width: w, height: 19, rx: 9.5, fill: bg }));
    const t = svgEl('text', { x: x + 7, y: y + 13, fill: fg, class: 'node-badge-text' });
    t.textContent = text; parent.appendChild(t);
    return x + w + 5;
  }

  function attachDrag(g, id, pos) {
    g.addEventListener('mousedown', (ev) => {
      if (ev.target.classList?.contains('port')) return;
      ev.stopPropagation();
      const w = screenToWorld(ev.clientX, ev.clientY);
      state.draggingNode = { id, offsetX: w.x - pos.x, offsetY: w.y - pos.y, moved: false };
      selectNode(id);
    });
  }

  svg.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    state.panning = { sx: ev.clientX - state.layout.viewport.x, sy: ev.clientY - state.layout.viewport.y };
    svg.classList.add('panning');
  });
  window.addEventListener('mousemove', (ev) => {
    if (state.draggingNode) {
      const w = screenToWorld(ev.clientX, ev.clientY);
      state.layout.nodes[state.draggingNode.id] = { x: Math.round(w.x - state.draggingNode.offsetX), y: Math.round(w.y - state.draggingNode.offsetY) };
      state.draggingNode.moved = true;
      renderGraph();
    } else if (state.connecting) {
      const w = screenToWorld(ev.clientX, ev.clientY);
      layerDragEdge.innerHTML = '';
      const dx = Math.max(40, Math.abs(w.x - state.connecting.x1) * 0.45);
      layerDragEdge.appendChild(svgEl('path', { d: `M ${state.connecting.x1} ${state.connecting.y1} C ${state.connecting.x1 + dx} ${state.connecting.y1}, ${w.x - dx} ${w.y}, ${w.x} ${w.y}`, class: 'edge-preview' }));
    } else if (state.panning) {
      state.layout.viewport.x = ev.clientX - state.panning.sx;
      state.layout.viewport.y = ev.clientY - state.panning.sy;
      applyViewport();
    }
  });
  window.addEventListener('mouseup', async (ev) => {
    if (state.draggingNode) { if (state.draggingNode.moved) scheduleSaveLayout(); state.draggingNode = null; }
    if (state.connecting) {
      layerDragEdge.innerHTML = '';
      const { fromId, modId } = state.connecting; state.connecting = null;
      const toId = ev.target.closest?.('.node-group')?.getAttribute('data-id');
      if (toId && toId !== fromId && !/^(sm|tbl|dep|page):/.test(toId)) {
        await submitUiPatch(`Connect ${friendlyName(fromId)} to ${friendlyName(toId)}`, [{ op: 'add_edge', module_id: modId, from: fromId, to: toId }]);
      }
    }
    if (state.panning) { state.panning = null; svg.classList.remove('panning'); scheduleSaveLayout(); }
  });
  svg.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    state.layout.viewport.zoom = Math.min(2.4, Math.max(0.32, state.layout.viewport.zoom * (ev.deltaY < 0 ? 1.09 : 0.91)));
    applyViewport(); scheduleSaveLayout();
  }, { passive: false });

  function selectNode(id) { state.selectedNodeId = id; renderHeader(); renderGraph(); renderInspector(id); }

  async function renderInspector(nodeId) {
    if (nodeId.startsWith('sm:')) {
      const sm = (state.spec.state_machines ?? []).find((s) => s.id === nodeId.slice(3)); if (!sm) return;
      $('insp-title').textContent = friendlyName(sm.name);
      $('insp-subtitle').textContent = `Workflow · starts at ${sm.initial}`;
      const map = new Map((sm.transitions ?? []).map((t) => [`${t.from}\0${t.event}`, t.to]));
      const th = `<tr><th>Stage</th>${sm.events.map((e) => `<th>${esc(e)}</th>`).join('')}</tr>`;
      const tr = sm.states.map((s) => `<tr><th>${esc(s)}</th>${sm.events.map((e) => map.get(`${s}\0${e}`) ? `<td class="handled">→ ${esc(map.get(`${s}\0${e}`))}</td>` : `<td class="missing">—</td>`).join('')}</tr>`).join('');
      $('tab-contract').innerHTML = `<div class="card"><h4>What happens at each stage</h4><div style="overflow-x:auto"><table class="matrix-table">${th}${tr}</table></div></div>`;
      $('tab-hole').innerHTML = '<div class="welcome-card small muted">Workflows generate stage types automatically.</div>';
      return;
    }
    if (nodeId.startsWith('page:')) {
      const pg = (state.spec.pages ?? []).find((p) => p.id === nodeId.slice(5)); if (!pg) return;
      $('insp-title').textContent = `🌐 ${pg.title}`;
      $('insp-subtitle').textContent = `Web route ${pg.method ?? 'GET'} ${pg.route}`;
      $('tab-contract').innerHTML = `<div class="card"><h4>Screen Setup</h4><div class="small">URL: <code>${esc(pg.route)}</code></div><div class="small">Connects to: <code>${esc(pg.handler_fn || 'Not linked yet')}</code></div></div>`;
      return;
    }
    if (nodeId.startsWith('tbl:')) {
      const tbl = (state.spec.tables ?? []).find((t) => t.id === nodeId.slice(4)); if (!tbl) return;
      $('insp-title').textContent = `🗄 ${friendlyName(tbl.name)}`;
      $('insp-subtitle').textContent = `Database table (${state.spec.project?.database?.engine ?? 'sql'})`;
      $('tab-contract').innerHTML = `<div class="card"><h4>Saved Fields</h4>${tbl.columns.map((c) => `<div class="small" style="margin-bottom:4px"><strong>${esc(c.name)}</strong> <span class="muted">${esc(c.type)}</span>${c.primary_key ? ' <span class="chip chip-info">ID</span>' : ''}</div>`).join('')}</div>`;
      return;
    }
    if (nodeId.startsWith('dep:')) {
      const dep = (state.spec.dependencies ?? []).find((d) => d.name === nodeId.slice(4)); if (!dep) return;
      $('insp-title').textContent = `📦 ${dep.name}`;
      $('insp-subtitle').textContent = 'Installed plugin';
      $('tab-contract').innerHTML = `<div class="card"><h4>Permissions</h4><div class="pill-list">${(dep.caps ?? []).map((c) => `<span class="chip chip-purple">${esc(c)}</span>`).join('') || '<span class="muted small">None needed</span>'}</div></div><button class="btn btn-danger btn-sm" id="btn-rm-dep">Remove Plugin</button>`;
      $('btn-rm-dep').onclick = async () => { await api(pUrl('/api/pkg/remove'), { method: 'POST', body: JSON.stringify({ name: dep.name }) }); state.selectedNodeId = null; await loadAll(); };
      return;
    }

    const { ok, data: slice } = await api(pUrl(`/api/slice/${encodeURIComponent(nodeId)}`));
    if (!ok) return;
    const meta = STATUS_META[slice.function.status] ?? STATUS_META.planned;
    $('insp-title').textContent = friendlyName(slice.function.name);
    $('insp-subtitle').textContent = `${friendlyName(slice.module.id)} · ${meta.label}`;
    const lease = state.leases[nodeId];
    $('tab-contract').innerHTML = `
      ${lease ? `<div class="card"><h4>Locked by agent</h4><span class="chip chip-purple">🔒 ${esc(lease.owner)}</span></div>` : ''}
      <div class="card"><h4>What it does</h4><p class="small" style="margin:0">${esc(slice.function.doc || 'No description yet.')}</p></div>
      <div class="card"><h4>Permissions</h4><div class="pill-list">${slice.function.needs.length ? slice.function.needs.map((e) => `<span class="chip chip-amber">${esc(e.split('.').pop())}</span>`).join('') : '<span class="chip chip-green">Safe · no external access</span>'}</div></div>
      <div class="card"><h4>Technical signature</h4><pre class="code-block">${esc(slice.function.signature)}</pre></div>
      <div class="row">
        <button class="btn" id="btn-edit-node">Edit</button>
        <button class="btn btn-primary" id="btn-verify-node">Check Step</button>
        <button class="btn btn-danger" id="btn-delete-node">Remove</button>
      </div>
    `;
    $('btn-edit-node').onclick = () => openEditFunctionModal(slice);
    $('btn-verify-node').onclick = () => verifyNode(nodeId);
    $('btn-delete-node').onclick = async () => {
      if (!confirm(`Remove "${friendlyName(slice.function.name)}"?`)) return;
      await submitUiPatch(`Remove ${nodeId}`, [{ op: 'remove_function', module_id: slice.module.id, fn_id: nodeId.split('.').slice(1).join('.') }]);
      state.selectedNodeId = null;
    };

    $('tab-hole').innerHTML = `
      <div class="card">
        <h4>Safe Code Editor</h4>
        <p class="small muted" style="margin:0 0 8px">Changes stay strictly inside this step — other parts of your app won't be touched.</p>
        <textarea id="hole-editor" class="code-editor" spellcheck="false">${esc(slice.current_body ?? '    // Write implementation here')}</textarea>
        <div class="row" style="margin-top:10px"><button id="btn-save-hole" class="btn btn-primary">Save &amp; Check</button></div>
      </div>
      <div id="hole-result"></div>
    `;
    $('btn-save-hole').onclick = async () => {
      const { data } = await api(pUrl(`/api/hole/${encodeURIComponent(nodeId)}`), { method: 'POST', body: JSON.stringify({ body: $('hole-editor').value, verify: true }) });
      const msg = data.verify?.steps?.blood_check?.skipped ? data.verify.steps.blood_check.reason : data.verify?.steps?.blood_check?.stderr || data.verify?.steps?.blood_check?.stdout || 'All checks passed!';
      $('hole-result').innerHTML = `<div class="card"><h4>Check Result</h4><pre class="code-block">${esc(msg)}</pre></div>`;
      toast(`Saved ${friendlyName(slice.function.name)}`);
      await loadAll();
    };
  }

  function renderGlobalDiagnostics() {
    const staticDiags = state.validation?.diagnostics ?? [];
    const verifyDiags = (state.lastVerify && !state.lastVerify.ok ? (state.lastVerify.diagnostics ?? []) : []);
    const items = [];
    for (const d of staticDiags) {
      items.push(`<div class="diag-item ${d.severity === 'warning' ? 'warning' : ''}"><strong>${esc(d.severity === 'warning' ? 'Suggestion' : 'Needs fix')}</strong><div style="margin-top:2px">${esc(d.message)}</div></div>`);
    }
    for (const d of verifyDiags) {
      const title = state.lastVerify?.stage ? `Check failed (${state.lastVerify.stage})` : 'Needs fix';
      items.push(`<div class="diag-item"><strong>${esc(title)}</strong><pre class="code-block" style="margin-top:6px;white-space:pre-wrap;font-size:11.5px;">${esc(d.message || JSON.stringify(d))}</pre></div>`);
    }
    $('global-diagnostics').innerHTML = items.length
      ? items.join('')
      : '<div class="welcome-card"><span class="chip chip-green">All clear</span><p class="small muted" style="margin:8px 0 0">No cycles, permission leaks, or broken connections.</p></div>';
  }

  async function submitUiPatch(summary, ops) {
    const { ok, status, data } = await api(pUrl('/api/spec/patch'), { method: 'POST', body: JSON.stringify({ author: 'human', summary, base_rev: state.baseRev, ops }) });
    if (status === 409) { toast('Someone else updated this app — refreshing.', true); await loadAll(); return false; }
    if (!ok || data.status === 'rejected') { toast((data.validation?.errors ?? []).map((e) => e.message).join('; ') || data.reason || data.error, true); return false; }
    toast(data.status === 'awaiting_approval' ? `Added to Review queue: ${summary}` : `Saved: ${summary}`);
    await loadAll(); return true;
  }

  async function verifyNode(target = null) {
    const { data } = await api(pUrl('/api/verify'), { method: 'POST', body: JSON.stringify({ target }) });
    state.lastVerify = data;
    toast(data.ok ? 'All checks passed!' : `Found issues (${data.stage || 'verify'}) — opened Checks tab.`, !data.ok);
    await loadAll();
    if (!data.ok) {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'diagnostics'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-diagnostics'));
    }
  }

  function openDrawer(title, html) { $('drawer-title').textContent = title; $('drawer-content').innerHTML = html; $('drawer-backdrop').classList.remove('hidden'); $('drawer').classList.remove('hidden'); }
  function closeDrawer() { $('drawer-backdrop').classList.add('hidden'); $('drawer').classList.add('hidden'); }
  $('drawer-close').onclick = closeDrawer; $('drawer-backdrop').onclick = closeDrawer;

  // --- New / Open Project Modal (Auto path + optional manual override) ---
  function openNewProjectModal() {
    openModal('Start or Open a Project', `
      <div class="modal-tabs">
        <button class="modal-tab active" data-mtab="create">Create New</button>
        <button class="modal-tab" data-mtab="open">Open Existing</button>
      </div>
      <div id="mtab-create">
        <div class="form-field">
          <label>App Name</label>
          <input id="np-name" placeholder="budget-tracker" />
          <div class="hint" id="np-path-preview">Folder: <code>${esc(state.defaultBaseDir)}/my-app</code></div>
        </div>
        <div class="grid-2">
          <div class="form-field">
            <label>Target Language</label>
            <select id="np-lang">
              <option value="blood">Blood (v0.0.26)</option>
              <option value="go">Go (1.22)</option>
              <option value="rust">Rust (2021)</option>
              <option value="kotlin">Android (Kotlin + Gradle)</option>
            </select>
          </div>
          <div class="form-field">
            <label>Starter Blueprint</label>
            <select id="np-template">
              <option value="blank">Clean Starter</option>
              <option value="order_pricing">Order Pricing Example</option>
            </select>
          </div>
          <div class="form-field">
            <label>Database</label>
            <select id="np-db">
              <option value="sqlite">SQLite (best for small servers)</option>
              <option value="none">No database yet</option>
              <option value="postgres">PostgreSQL (pre-alpha)</option>
            </select>
          </div>
        </div>
        <div class="form-field">
          <label>Web Frontend</label>
          <select id="np-fe">
            <option value="htmx_alpine">HTMX + Alpine.js (lightweight, zero build)</option>
            <option value="static">Plain HTML / Static</option>
            <option value="ui_web">Blood ui.web (Wasm)</option>
            <option value="none">Backend / API only</option>
          </select>
        </div>
        <div class="form-field">
          <label style="display:flex;align-items:center;gap:6px;font-weight:500"><input type="checkbox" id="np-custom-toggle" style="width:auto" /> Choose a custom folder path</label>
          <input id="np-custom-path" class="hidden" placeholder="/path/to/my-app" />
        </div>
        <button id="np-create-btn" class="btn btn-primary" style="width:100%">Create Project</button>
      </div>
      <div id="mtab-open" class="hidden">
        <div class="form-field">
          <label>Path to existing spec.json</label>
          <input id="op-spec" placeholder="/home/user/my-app/spec.json" />
        </div>
        <button id="op-open-btn" class="btn btn-primary" style="width:100%">Open Project</button>
      </div>
    `);

    const preview = () => {
      const slug = ($('np-name').value.trim().replace(/[^a-zA-Z0-9_-]+/g, '-') || 'my-app');
      $('np-path-preview').innerHTML = $('np-custom-toggle').checked
        ? `Custom folder: <code>${esc($('np-custom-path').value || '(enter path)')}</code>`
        : `Folder (auto): <code>${esc(state.defaultBaseDir)}/${esc(slug)}</code>`;
    };
    $('np-name').oninput = preview;
    $('np-custom-path').oninput = preview;
    $('np-custom-toggle').onchange = () => { $('np-custom-path').classList.toggle('hidden', !$('np-custom-toggle').checked); preview(); };

    document.querySelectorAll('[data-mtab]').forEach((b) => b.onclick = () => {
      document.querySelectorAll('[data-mtab]').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      $('mtab-create').classList.toggle('hidden', b.dataset.mtab !== 'create');
      $('mtab-open').classList.toggle('hidden', b.dataset.mtab !== 'open');
    });

    $('np-create-btn').onclick = async () => {
      const name = $('np-name').value.trim();
      if (!name) return toast('Please enter an app name.', true);
      const { data } = await api('/api/projects/create', {
        method: 'POST',
        body: JSON.stringify({
          name,
          language: $('np-lang').value,
          template: $('np-template').value,
          database: $('np-db').value,
          frontend: $('np-fe').value,
          custom_path: $('np-custom-toggle').checked ? $('np-custom-path').value.trim() : undefined
        })
      });
      state.activeProjectId = data.project.id;
      closeModal();
      toast(`Created "${name}"!`);
      await bootstrap();
    };
    $('op-open-btn').onclick = async () => {
      const sp = $('op-spec').value.trim(); if (!sp) return;
      const { data } = await api('/api/projects/register', { method: 'POST', body: JSON.stringify({ spec_path: sp, set_default: true }) });
      state.activeProjectId = data.project.id;
      closeModal();
      toast(`Opened "${data.project.name}"`);
      await bootstrap();
    };
  }

  // --- Plugins / Blood Packages Drawer ---
  async function openPackagesDrawer() {
    openDrawer('Plugins & Blood Packages', `
      <div class="row" style="margin-bottom:12px">
        <input id="pkg-search" class="search-input" style="flex:1;width:auto" placeholder="Search: http, sql, json, auth, csv…" />
        <button id="pkg-search-btn" class="btn btn-primary btn-sm">Search</button>
      </div>
      <div id="pkg-results" class="small muted">Type a keyword to browse official Blood packages (offline catalog).</div>
      <div class="card" style="margin-top:14px">
        <h4>Installed in this App</h4>
        <div id="pkg-installed">${(state.spec.dependencies ?? []).length ? (state.spec.dependencies ?? []).map((d) => `<div class="pkg-card"><div><strong>${esc(d.name)}</strong><div class="small muted">${esc((d.caps ?? []).join(', ') || 'No extra permissions')}</div></div><button class="btn btn-danger btn-sm" data-rmpkg="${esc(d.name)}">Remove</button></div>`).join('') : '<span class="small muted">No plugins added yet.</span>'}</div>
      </div>
    `);
    document.querySelectorAll('[data-rmpkg]').forEach((b) => b.onclick = async () => {
      await api(pUrl('/api/pkg/remove'), { method: 'POST', body: JSON.stringify({ name: b.dataset.rmpkg }) });
      toast(`Removed ${b.dataset.rmpkg}`); await loadAll(); openPackagesDrawer();
    });
    const runSearch = async () => {
      const q = $('pkg-search').value.trim();
      const { data } = await api(pUrl(`/api/pkg/search?q=${encodeURIComponent(q)}`));
      if (!data.ok || !data.packages.length) {
        $('pkg-results').innerHTML = `<span class="muted">${esc(data.reason || 'No matching packages found.')}</span>`;
        return;
      }
      $('pkg-results').innerHTML = data.packages.map((p) => `
        <div class="pkg-card">
          <div>
            <strong>${esc(p.name)}</strong> ${p.tag ? `<span class="chip chip-amber">${esc(p.tag)}</span>` : ''}
            <div class="small muted">${esc(p.description)}</div>
          </div>
          <button class="btn btn-soft btn-sm" data-addpkg="${esc(p.name)}" data-caps="${esc(JSON.stringify(p.caps))}">+ Add</button>
        </div>
      `).join('');
      document.querySelectorAll('[data-addpkg]').forEach((b) => b.onclick = async () => {
        const res = await api(pUrl('/api/pkg/add'), { method: 'POST', body: JSON.stringify({ name: b.dataset.addpkg, caps: JSON.parse(b.dataset.caps || '[]') }) });
        toast(res.data.status === 'awaiting_approval' ? `Queued plugin ${b.dataset.addpkg} for Review` : `Added plugin ${b.dataset.addpkg}`);
        await loadAll(); openPackagesDrawer();
      });
    };
    $('pkg-search-btn').onclick = runSearch;
    $('pkg-search').onkeydown = (ev) => { if (ev.key === 'Enter') runSearch(); };
    runSearch();
  }

  async function openPendingDrawer() {
    openDrawer('Pending Changes to Review', state.pending.length === 0 ? '<p class="muted">Nothing waiting right now.</p>' : state.pending.map((p) => `
      <div class="history-entry">
        <div class="row" style="justify-content:space-between"><strong>${esc(p.summary)}</strong><span class="chip chip-purple">${esc(p.author)}</span></div>
        <div class="small muted" style="margin:6px 0">${p.validation.ok ? '✓ Passed architecture checks' : `⚠ ${p.validation.summary.error_count} issue(s)`}</div>
        <div class="row"><button class="btn btn-primary btn-sm" data-approve="${esc(p.id)}">Approve</button><button class="btn btn-danger btn-sm" data-reject="${esc(p.id)}">Decline</button></div>
      </div>
    `).join(''));
    document.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => { await api(pUrl(`/api/pending/${encodeURIComponent(b.dataset.approve)}/approve`), { method: 'POST', body: '{}' }); await loadAll(); openPendingDrawer(); });
    document.querySelectorAll('[data-reject]').forEach((b) => b.onclick = async () => { await api(pUrl(`/api/pending/${encodeURIComponent(b.dataset.reject)}/reject`), { method: 'POST', body: '{}' }); await loadAll(); openPendingDrawer(); });
  }

  async function openDeployDrawer() {
    const [{ data: art }, { data: secrets }] = await Promise.all([api(pUrl('/api/artifacts')), api(pUrl('/api/secrets'))]);
    const tc = art.toolchain;
    openDrawer('Build & Ship', `
      <div class="card">
        <h4>Readiness</h4>
        <div class="pill-list">
          <span class="chip ${tc.can_check ? 'chip-green' : 'chip-red'}">Blood compiler: ${tc.can_check ? 'Ready' : 'Missing'}</span>
          <span class="chip ${tc.can_build_native ? 'chip-green' : 'chip-amber'}">Native builds: ${tc.can_build_native ? 'Ready' : 'Install Clang'}</span>
          <span class="chip ${tc.can_build_wasm ? 'chip-green' : 'chip-amber'}">WebAssembly: ${tc.can_build_wasm ? 'Ready' : 'Install wasm-ld'}</span>
        </div>
      </div>
      <div class="card">
        <h4>Compile App</h4>
        <div class="row">
          <select id="b-target"><option value="linux-x64">Linux (x64)</option><option value="linux-arm64">Linux (ARM64)</option><option value="wasm32-unknown">WebAssembly</option></select>
          <select id="b-emit"><option value="exe">Executable</option><option value="dylib">Hot-Reload Plugin (dylib)</option><option value="ir">LLVM IR</option></select>
          <select id="b-opt"><option value="s">Small (VPS)</option><option value="z">Smallest</option><option value="3">Fastest</option></select>
          <button id="btn-run-build" class="btn btn-primary btn-sm">Build</button>
        </div>
        <div id="b-state-wrap" class="row hidden" style="margin-top:8px"><input id="b-state-type" placeholder="State type (e.g. app.State)" style="flex:1" /><label class="small muted"><input id="b-export-rt" type="checkbox" style="width:auto" /> Export runtime</label></div>
        <div id="build-out" class="small muted" style="margin-top:8px">${art.artifacts.length ? `${art.artifacts.length} build(s) saved.` : 'No builds yet.'}</div>
      </div>
      <div class="card">
        <h4>Server Setup (systemd + nginx)</h4>
        <div class="row">
          <input id="d-port" type="number" value="${state.spec.project?.deploy?.port ?? 8080}" style="width:90px" />
          <input id="d-domain" placeholder="myapp.com" value="${esc(state.spec.project?.deploy?.domain ?? `${state.spec.project.name}.local`)}" style="flex:1" />
          <button id="btn-export-deploy" class="btn btn-primary btn-sm">Generate Files</button>
        </div>
        <div id="deploy-out" style="margin-top:8px"></div>
      </div>
      <div class="card">
        <h4>Secret Keys (.ast-secrets.env)</h4>
        <div class="pill-list">${secrets.keys.length ? secrets.keys.map((k) => `<span class="chip chip-neutral">${esc(k)}</span>`).join('') : '<span class="small muted">Created automatically on first export.</span>'}</div>
      </div>
    `);
    $('b-emit').onchange = () => $('b-state-wrap').classList.toggle('hidden', $('b-emit').value !== 'dylib');
    $('btn-run-build').onclick = async () => {
      const { ok, data } = await api(pUrl('/api/build'), {
        method: 'POST',
        body: JSON.stringify({
          target: $('b-target').value,
          emit: $('b-emit').value,
          opt: $('b-opt').value,
          state_type: $('b-state-type').value.trim() || undefined,
          export_rt: $('b-export-rt').checked
        })
      });
      $('build-out').innerHTML = ok ? `<span class="diff-added">Built ${esc(data.artifact.path)}</span>` : `<span class="diff-removed">${esc(data.reason || data.stage)}</span>`;
    };
    $('btn-export-deploy').onclick = async () => {
      const { data } = await api(pUrl('/api/deploy/export'), { method: 'POST', body: JSON.stringify({ port: Number($('d-port').value), domain: $('d-domain').value.trim() }) });
      $('deploy-out').innerHTML = `<div class="small diff-added" style="margin-bottom:6px">Saved ${data.files.length} config file(s) in deploy/</div><pre class="code-block">${esc(data.systemd_unit)}</pre>`;
    };
  }

  async function openHistoryDrawer() {
    const { data: hist } = await api(pUrl('/api/history'));
    openDrawer('Saved Versions & Undo', hist.entries.length ? hist.entries.map((e) => `
      <div class="history-entry">
        <div class="row" style="justify-content:space-between"><strong>${esc(e.summary)}</strong><span class="chip ${String(e.author).startsWith('agent:') ? 'chip-purple' : 'chip-neutral'}">${esc(e.author)}</span></div>
        <div class="row" style="justify-content:space-between;margin-top:6px"><span class="small muted">${esc(e.rev)} · ${esc(e.timestamp)}</span><button class="btn btn-sm" data-rollback="${esc(e.rev)}">Restore</button></div>
      </div>
    `).join('') : '<p class="muted">No saved versions yet.</p>');
    document.querySelectorAll('[data-rollback]').forEach((b) => b.onclick = async () => {
      if (!confirm(`Restore version ${b.dataset.rollback}? Your hand-written code will be preserved.`)) return;
      await api(pUrl('/api/rollback'), { method: 'POST', body: JSON.stringify({ rev: b.dataset.rollback }) });
      toast('Restored!'); await loadAll(); openHistoryDrawer();
    });
  }

  async function openGuideDrawer() {
    const [{ data: guide }, { data: mcp }] = await Promise.all([api(pUrl('/api/agent/guide')), api('/api/mcp/tools')]);
    openDrawer('Connect AI Agents (MCP & WebMCP)', `
      <div class="card"><h4>Add to Claude / Cursor / Antigravity</h4><pre class="code-block">${esc(JSON.stringify({ mcpServers: { 'blood-planner': { command: 'blood-planner', args: ['mcp'] } } }, null, 2))}</pre></div>
      <div class="card"><h4>Available Tools (${mcp.tools.length})</h4><div class="pill-list">${mcp.tools.map((t) => `<span class="chip chip-purple">${esc(t.name)}</span>`).join('')}</div></div>
      <div class="card"><h4>Full Agent Guide</h4><pre class="code-block">${esc(guide.guide_markdown)}</pre></div>
    `);
  }

  function openModal(title, html) { $('modal-title').textContent = title; $('modal-body').innerHTML = html; $('modal-backdrop').classList.remove('hidden'); }
  function closeModal() { $('modal-backdrop').classList.add('hidden'); }
  $('modal-close').onclick = closeModal; $('modal-backdrop').onclick = (ev) => { if (ev.target === $('modal-backdrop')) closeModal(); };

  function openAddModuleModal() {
    openModal('Add a Section', `
      <div class="form-field"><label>Section Name</label><input id="m-id" placeholder="billing" /></div>
      <div class="form-field"><label>Allowed Access (optional, comma-separated)</label><input id="m-eff" placeholder="Leave blank for safe logic, or: std.sys.Fs, sql.Db" /></div>
      <button id="m-submit" class="btn btn-primary">Add Section</button>
    `);
    $('m-submit').onclick = async () => {
      const id = $('m-id').value.trim(); if (!id) return;
      const allowed_effects = $('m-eff').value.split(',').map((s) => s.trim()).filter(Boolean);
      if (await submitUiPatch(`Add section ${id}`, [{ op: 'add_module', module: { id, path: `src/${id}.blood`, allowed_effects, imports: [], types: [], functions: [] } }])) closeModal();
    };
  }
  function openAddFunctionModal() {
    const modOpts = (state.spec.modules ?? []).map((m) => `<option value="${esc(m.id)}">${esc(friendlyName(m.id))}</option>`).join('');
    openModal('Add a Step', `
      <div class="form-field"><label>Section</label><select id="f-mod">${modOpts}</select></div>
      <div class="form-field"><label>Step Name</label><input id="f-id" placeholder="calculate_total" /></div>
      <div class="form-field"><label>Plain-English Description</label><input id="f-doc" placeholder="Calculates the final order total" /></div>
      <div class="grid-2">
        <div class="form-field"><label>Inputs (name: type)</label><input id="f-params" placeholder="amount: u64" /></div>
        <div class="form-field"><label>Output Type</label><input id="f-ret" value="u64" /></div>
      </div>
      <div class="form-field"><label><input type="checkbox" id="f-pure" checked style="width:auto" /> Safe logic (no file/network/database access)</label></div>
      <button id="f-submit" class="btn btn-primary">Add Step</button>
    `);
    $('f-submit').onclick = async () => {
      const module_id = $('f-mod').value, id = $('f-id').value.trim(); if (!id) return;
      const params = $('f-params').value.split(',').map((s) => s.trim()).filter(Boolean).map((p) => { const [n, ...r] = p.split(':'); return { name: n.trim(), type: (r.join(':') || 'u64').trim() }; });
      if (await submitUiPatch(`Add ${friendlyName(id)}`, [{ op: 'add_function', module_id, function: { id, name: id, params, returns: $('f-ret').value.trim() || '()', doc: $('f-doc').value.trim(), needs: [], depends_on: [], invariants: [], impl_mode: 'hole', is_pure: $('f-pure').checked, status: 'planned' } }])) closeModal();
    };
  }
  function openEditFunctionModal(slice) {
    const fn = slice.function;
    openModal(`Edit ${friendlyName(fn.name)}`, `
      <div class="form-field"><label>Description</label><input id="ef-doc" value="${esc(fn.doc)}" /></div>
      <div class="form-field"><label>Output Type</label><input id="ef-ret" value="${esc(fn.returns)}" /></div>
      <div class="form-field"><label>Permissions (comma-separated)</label><input id="ef-needs" value="${esc(fn.needs.join(', '))}" /></div>
      <button id="ef-submit" class="btn btn-primary">Save Changes</button>
    `);
    $('ef-submit').onclick = async () => {
      const needs = $('ef-needs').value.split(',').map((s) => s.trim()).filter(Boolean);
      if (await submitUiPatch(`Update ${friendlyName(fn.name)}`, [{ op: 'update_function', module_id: slice.module.id, fn_id: fn.id.split('.').slice(1).join('.'), changes: { doc: $('ef-doc').value, returns: $('ef-ret').value.trim(), needs } }])) closeModal();
    };
  }

  async function registerWebMcpTools() {
    if (!navigator.modelContext?.registerTool) return;
    try {
      const { data } = await api('/api/mcp/tools');
      for (const tool of data.tools ?? []) {
        navigator.modelContext.registerTool({
          name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
          execute: async (args) => (await api('/api/mcp/call', { method: 'POST', body: JSON.stringify({ name: tool.name, arguments: args }) })).data.result
        });
      }
    } catch { /* ignore */ }
  }

  function connectSse() {
    if (state.eventSource) state.eventSource.close();
    const es = new EventSource(`/api/events${state.authToken ? `?token=${encodeURIComponent(state.authToken)}` : ''}`);
    es.addEventListener('spec_updated', (ev) => { const m = JSON.parse(ev.data || '{}'); if (!m.project_id || m.project_id === state.activeProjectId) loadAll(); });
    es.addEventListener('workspace_updated', () => bootstrap());
    state.eventSource = es;
  }

  $('project-select').onchange = async (ev) => { state.activeProjectId = ev.target.value; state.selectedNodeId = null; await loadAll(); };
  $('btn-new-project').onclick = openNewProjectModal;
  $('btn-packages').onclick = openPackagesDrawer;
  $('search-input').oninput = (ev) => { state.searchQuery = ev.target.value.trim().toLowerCase(); renderGraph(); };
  $('btn-mode-manual').onclick = async () => { await api(pUrl('/api/approval-mode'), { method: 'POST', body: JSON.stringify({ mode: 'manual' }) }); await loadAll(); };
  $('btn-mode-auto').onclick = async () => { await api(pUrl('/api/approval-mode'), { method: 'POST', body: JSON.stringify({ mode: 'auto' }) }); await loadAll(); };
  $('btn-pending').onclick = openPendingDrawer;
  $('btn-history').onclick = openHistoryDrawer;
  $('btn-deploy').onclick = openDeployDrawer;
  $('btn-guide').onclick = openGuideDrawer;
  $('btn-add-module').onclick = openAddModuleModal;
  $('btn-add-fn').onclick = openAddFunctionModal;
  $('btn-auto-layout').onclick = async () => {
    const { data } = await api(pUrl('/api/layout/auto'), { method: 'POST', body: '{}' });
    const raw = data.layout ?? {};
    state.layout = {
      ...raw,
      nodes: raw.nodes && typeof raw.nodes === 'object' ? raw.nodes : {},
      viewport: raw.viewport && typeof raw.viewport.x === 'number' ? raw.viewport : { x: 32, y: 24, zoom: 0.94 },
      collapsed_modules: Array.isArray(raw.collapsed_modules) ? raw.collapsed_modules : []
    };
    renderGraph();
    toast('Diagram tidied!');
  };
  $('btn-verify').onclick = () => verifyNode(null);
  $('btn-theme').onclick = () => {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem('blood_planner_theme', state.theme);
    $('btn-theme').textContent = state.theme === 'dark' ? '☀️' : '🌙';
  };
  $('btn-zoom-in').onclick = () => { state.layout.viewport.zoom = Math.min(2.4, state.layout.viewport.zoom * 1.15); applyViewport(); scheduleSaveLayout(); };
  $('btn-zoom-out').onclick = () => { state.layout.viewport.zoom = Math.max(0.32, state.layout.viewport.zoom / 1.15); applyViewport(); scheduleSaveLayout(); };
  $('btn-scale-macro').onclick = () => { state.scale = 'macro'; state.activeZoneId = null; renderGraph(); };
  $('btn-scale-micro').onclick = () => { state.scale = 'micro'; renderGraph(); };
  $('btn-add-zone').onclick = openAddZoneModal;
  $('btn-zoom-fit').onclick = () => { state.layout.viewport = { x: 32, y: 24, zoom: 0.94 }; applyViewport(); scheduleSaveLayout(); };
  $('btn-clear-focus').onclick = () => { state.selectedNodeId = null; renderHeader(); renderGraph(); };
  document.querySelectorAll('.tab-btn').forEach((btn) => btn.onclick = () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active'); $(`tab-${btn.dataset.tab}`).classList.add('active');
  });

  connectSse();
  bootstrap();
})();

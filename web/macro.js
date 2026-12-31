/**
 * Interactive Macro ↔ Micro Canvas controller.
 * Renders draggable, editable, connectable Zone cards directly on the live
 * Blood Builder SVG canvas so both humans and AI agents design the complete
 * macro architecture and drill straight down into micro modules & functions.
 */
(function () {
  const ZONE_META = {
    client:   { label: 'Client / Entry',  color: '#38bdf8', bg: 'rgba(14,165,233,0.14)', pos: { x: 40,  y: 90 } },
    gateway:  { label: 'API Gateway',     color: '#818cf8', bg: 'rgba(99,102,241,0.14)', pos: { x: 400, y: 90 } },
    pure:     { label: 'Pure Core',       color: '#34d399', bg: 'rgba(16,185,129,0.14)', pos: { x: 400, y: 90 } },
    service:  { label: 'Services / IO',   color: '#a78bfa', bg: 'rgba(139,92,246,0.14)', pos: { x: 780, y: 90 } },
    data:     { label: 'Data & Storage',  color: '#60a5fa', bg: 'rgba(59,130,246,0.14)', pos: { x: 400, y: 390 } },
    jobs:     { label: 'Jobs & Timers',   color: '#2dd4bf', bg: 'rgba(20,184,166,0.14)', pos: { x: 780, y: 390 } },
    external: { label: 'External / Deps', color: '#fbbf24', bg: 'rgba(245,158,11,0.14)', pos: { x: 1160, y: 90 } },
    infra:    { label: 'Infrastructure',  color: '#94a3b8', bg: 'rgba(100,116,139,0.16)', pos: { x: 1160, y: 390 } }
  };

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  /**
   * Return explicit spec.zones if present; otherwise derive sensible live zones
   * from existing modules, pages, tables, jobs, and dependencies.
   */
  function getEffectiveZones(spec) {
    if (Array.isArray(spec?.zones) && spec.zones.length > 0) {
      return { zones: spec.zones, inferred: false };
    }
    const pureSet = new Set(spec?.project?.policy?.require_pure_modules ?? []);
    const gatewayMods = [];
    const pureMods = [];
    const dataMods = [];
    const svcMods = [];
    for (const m of spec?.modules ?? []) {
      const effs = m.allowed_effects ?? [];
      const nonClockEffs = effs.filter((e) => e !== 'std.sys.Clock');
      if (/^(httpapi|api|gateway|router|server|handler|graphql|rpc)/i.test(m.id)) {
        gatewayMods.push(m.id);
      } else if (/store|db|repo|sql|cache|candle|persist/i.test(m.id)) {
        dataMods.push(m.id);
      } else if (effs.length === 0 || pureSet.has(m.id) || nonClockEffs.length === 0) {
        pureMods.push(m.id);
      } else {
        svcMods.push(m.id);
      }
    }

    const zones = [];
    if ((spec?.pages ?? []).length > 0) {
      zones.push({ id: 'client', name: 'Client & Web UI', kind: 'client', doc: 'Browser routes, HTMX fragments & UI entry.', page_ids: spec.pages.map((p) => p.id), module_ids: [], table_ids: [], job_ids: [], depends_on: gatewayMods.length ? ['gateway'] : pureMods.length ? ['pure_core'] : svcMods.length ? ['services'] : [] });
    }
    if (gatewayMods.length > 0) {
      zones.push({ id: 'gateway', name: 'API Gateway', kind: 'gateway', doc: 'HTTP / API ingress, routing & request orchestration.', module_ids: gatewayMods, table_ids: [], page_ids: [], job_ids: [], depends_on: [...(pureMods.length ? ['pure_core'] : []), ...(svcMods.length ? ['services'] : []), ...(dataMods.length || (spec?.tables ?? []).length ? ['data_layer'] : [])] });
    }
    if (pureMods.length > 0) {
      zones.push({ id: 'pure_core', name: 'Core & Domain Logic', kind: 'pure', doc: 'Pure or clock-only business logic, models & invariants.', module_ids: pureMods, table_ids: [], page_ids: [], job_ids: [], depends_on: [] });
    }
    if (svcMods.length > 0) {
      zones.push({ id: 'services', name: 'Services & Feeds', kind: 'service', doc: 'Effectful HTTP, WS, exchange & integration adapters.', module_ids: svcMods, table_ids: [], page_ids: [], job_ids: [], depends_on: [...(pureMods.length ? ['pure_core'] : []), ...(dataMods.length || (spec?.tables ?? []).length ? ['data_layer'] : [])] });
    }
    if (dataMods.length > 0 || (spec?.tables ?? []).length > 0) {
      zones.push({ id: 'data_layer', name: 'Data & Storage', kind: 'data', doc: 'Relational tables, SQLite/Postgres, caches & persistence.', module_ids: dataMods, table_ids: (spec?.tables ?? []).map((t) => t.id), page_ids: [], job_ids: [], depends_on: [] });
    }
    if ((spec?.jobs ?? []).length > 0) {
      zones.push({ id: 'jobs_layer', name: 'Jobs & Timers', kind: 'jobs', doc: 'Background workers, cron schedules & systemd timers.', module_ids: [], table_ids: [], page_ids: [], job_ids: spec.jobs.map((j) => j.id), depends_on: svcMods.length ? ['services'] : [] });
    }
    if ((spec?.dependencies ?? []).length > 0) {
      zones.push({ id: 'external', name: 'External Packages', kind: 'external', doc: `${spec.dependencies.length} declared package(s) / libraries.`, module_ids: [], table_ids: [], page_ids: [], job_ids: [], depends_on: [] });
    }
    return { zones, inferred: true };
  }

  function computeZoneEdges(spec, zones) {
    const modToZone = new Map();
    for (const z of zones) {
      for (const mid of z.module_ids ?? []) modToZone.set(mid, z.id);
    }
    const edgeSet = new Set();
    const edges = [];
    const addEdge = (from, to) => {
      if (!from || !to || from === to) return;
      const key = `${from}->${to}`;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      edges.push({ from, to });
    };
    for (const z of zones) {
      for (const dep of z.depends_on ?? []) addEdge(z.id, dep);
    }
    for (const m of spec?.modules ?? []) {
      const fz = modToZone.get(m.id);
      for (const imp of m.imports ?? []) {
        addEdge(fz, modToZone.get(imp));
      }
    }
    return edges;
  }

  function zonePosition(layout, zone, idx) {
    const key = `zone:${zone.id}`;
    if (layout?.nodes?.[key]) return layout.nodes[key];
    const preset = ZONE_META[zone.kind]?.pos;
    if (preset && idx < 8) {
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      return { x: 40 + col * 380, y: 118 + row * 280 };
    }
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    return { x: 40 + col * 380, y: 118 + row * 280 };
  }

  window.BloodMacro = {
    ZONE_META,
    getEffectiveZones,
    computeZoneEdges,

    renderMacroCanvas(ctx) {
      const { spec, layout, layerModules, layerEdges, layerNodes, selectedZoneId, onSelectZone, onDrillZone, onSaveLayout, onCommitZones } = ctx;
      layerModules.innerHTML = '';
      layerEdges.innerHTML = '';
      layerNodes.innerHTML = '';

      const { zones, inferred } = getEffectiveZones(spec);
      const ZW = 320;
      const posMap = new Map();

      if (inferred && zones.length > 0) {
        const banner = svgEl('g', { transform: 'translate(40, 62)', style: 'cursor:pointer' });
        banner.appendChild(svgEl('rect', { x: 0, y: 0, width: 470, height: 36, rx: 10, fill: 'rgba(37,99,235,0.22)', stroke: '#3b82f6', 'stroke-width': 1.5 }));
        const bt = svgEl('text', { x: 16, y: 23, fill: '#93c5fd', 'font-size': 13, 'font-weight': 700 });
        bt.textContent = 'Auto-grouped zones — click to save editable zones into spec.json';
        banner.appendChild(bt);
        banner.onclick = (ev) => { ev.stopPropagation(); onCommitZones(zones); };
        layerModules.appendChild(banner);
      }

      // Compute cards & positions
      zones.forEach((z, idx) => {
        const p = zonePosition(layout, z, idx);
        const modCount = (z.module_ids ?? []).length;
        const extraCount = (z.table_ids ?? []).length + (z.page_ids ?? []).length + (z.job_ids ?? []).length;
        const memberRows = Math.min(6, modCount + extraCount);
        const zh = Math.max(152, 86 + memberRows * 24 + 28);
        posMap.set(z.id, { x: p.x, y: p.y, w: ZW, h: zh, zone: z });
      });

      // Draw curved cross-zone flow arrows
      const edges = computeZoneEdges(spec, zones);
      for (const e of edges) {
        const a = posMap.get(e.from);
        const b = posMap.get(e.to);
        if (!a || !b) continue;
        const ax = a.x + a.w;
        const ay = a.y + a.h / 2;
        const bx = b.x;
        const by = b.y + b.h / 2;
        const sameCol = Math.abs(a.x - b.x) < 120;
        let d;
        if (sameCol) {
          const sx = a.x + a.w / 2;
          const sy = a.y < b.y ? a.y + a.h : a.y;
          const ex = b.x + b.w / 2;
          const ey = a.y < b.y ? b.y : b.y + b.h;
          d = `M ${sx} ${sy} C ${sx} ${(sy + ey) / 2}, ${ex} ${(sy + ey) / 2}, ${ex} ${ey}`;
        } else {
          const x1 = a.x < b.x ? ax : a.x;
          const x2 = a.x < b.x ? bx : b.x + b.w;
          const midX = (x1 + x2) / 2;
          d = `M ${x1} ${ay} C ${midX} ${ay}, ${midX} ${by}, ${x2} ${by}`;
        }
        const meta = ZONE_META[a.zone.kind] || ZONE_META.service;
        layerEdges.appendChild(svgEl('path', {
          d,
          fill: 'none',
          stroke: meta.color,
          'stroke-width': 2.6,
          'stroke-opacity': 0.78,
          'marker-end': 'url(#arrow-dep)'
        }));
      }

      // Draw interactive draggable Zone cards
      for (const [zid, info] of posMap.entries()) {
        const { x, y, w, h, zone } = info;
        const meta = ZONE_META[zone.kind] || ZONE_META.service;
        const isSel = selectedZoneId === zid;
        const g = svgEl('g', { transform: `translate(${x}, ${y})`, class: 'zone-card', style: 'cursor:grab' });

        g.appendChild(svgEl('rect', {
          x: 0, y: 0, width: w, height: h, rx: 16,
          fill: 'rgba(15, 23, 42, 0.94)',
          stroke: isSel ? '#ffffff' : meta.color,
          'stroke-width': isSel ? 3 : 2
        }));
        g.appendChild(svgEl('rect', { x: 0, y: 0, width: w, height: 48, rx: 16, fill: meta.bg }));
        g.appendChild(svgEl('rect', { x: 0, y: 32, width: w, height: 16, fill: meta.bg }));
        g.appendChild(svgEl('circle', { cx: 20, cy: 24, r: 5.5, fill: meta.color }));

        const titleEl = svgEl('text', { x: 34, y: 29, fill: '#f8fafc', 'font-size': 15.5, 'font-weight': 800 });
        titleEl.textContent = zone.name;
        g.appendChild(titleEl);

        const kindEl = svgEl('text', { x: w - 14, y: 28, 'text-anchor': 'end', fill: meta.color, 'font-size': 11, 'font-weight': 700 });
        kindEl.textContent = meta.label.toUpperCase();
        g.appendChild(kindEl);

        // Member rows
        const members = [
          ...(zone.module_ids ?? []).map((id) => ({ kind: 'mod', id })),
          ...(zone.page_ids ?? []).map((id) => ({ kind: 'page', id })),
          ...(zone.table_ids ?? []).map((id) => ({ kind: 'table', id })),
          ...(zone.job_ids ?? []).map((id) => ({ kind: 'job', id }))
        ];
        if (members.length === 0) {
          const empty = svgEl('text', { x: 18, y: 78, fill: '#64748b', 'font-size': 12.5 });
          empty.textContent = zone.kind === 'external'
            ? `${(spec.dependencies ?? []).length} declared package(s)`
            : 'No members assigned yet';
          g.appendChild(empty);
        } else {
          members.slice(0, 6).forEach((m, i) => {
            const ry = 66 + i * 24;
            g.appendChild(svgEl('rect', { x: 14, y: ry - 13, width: w - 28, height: 20, rx: 6, fill: 'rgba(30,41,59,0.72)' }));
            const mt = svgEl('text', { x: 24, y: ry + 1, fill: '#e2e8f0', 'font-size': 12, 'font-family': 'ui-monospace,monospace' });
            mt.textContent = `${m.kind === 'mod' ? '◆' : m.kind === 'table' ? '▦' : m.kind === 'job' ? '◷' : '▣'} ${m.id}`;
            g.appendChild(mt);
          });
          if (members.length > 6) {
            const more = svgEl('text', { x: w - 16, y: h - 36, 'text-anchor': 'end', fill: '#94a3b8', 'font-size': 11 });
            more.textContent = `+${members.length - 6} more`;
            g.appendChild(more);
          }
        }

        // Bottom drill-in action hint
        const drillText = svgEl('text', { x: 16, y: h - 14, fill: meta.color, 'font-size': 11.5, 'font-weight': 700, style: 'cursor:pointer' });
        drillText.textContent = 'Double-click to drill into micro view →';
        drillText.onclick = (ev) => { ev.stopPropagation(); onDrillZone(zone); };
        g.appendChild(drillText);

        // Drag support (updates spec.layout.json smoothly!)
        let dragging = false, startX = 0, startY = 0, origX = x, origY = y, moved = false;
        g.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          dragging = true; moved = false;
          startX = ev.clientX; startY = ev.clientY;
          origX = x; origY = y;
          const zoom = layout?.viewport?.zoom || 1;
          const onMove = (me) => {
            if (!dragging) return;
            const dx = (me.clientX - startX) / zoom;
            const dy = (me.clientY - startY) / zoom;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
            const nx = Math.round(origX + dx);
            const ny = Math.round(origY + dy);
            g.setAttribute('transform', `translate(${nx}, ${ny})`);
            layout.nodes = layout.nodes || {};
            layout.nodes[`zone:${zid}`] = { x: nx, y: ny };
          };
          const onUp = () => {
            dragging = false;
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            if (moved) onSaveLayout();
            else onSelectZone(zone, inferred);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        });
        g.addEventListener('dblclick', (ev) => { ev.stopPropagation(); onDrillZone(zone); });

        layerNodes.appendChild(g);
      }
    }
  };
})();

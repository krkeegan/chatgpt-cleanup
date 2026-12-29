/*
 * ChatGPT Cleanup — bulk delete / archive ChatGPT conversations.
 *
 * Run on https://chatgpt.com while logged in, via:
 *   - the bookmarklet (see build.py / install.html), or
 *   - pasting this whole file into the browser DevTools console.
 *
 * Uses ChatGPT's internal (undocumented) web API, the same calls the site
 * itself makes. These can change without notice.
 *
 * Running it again while the panel is open closes the panel.
 *
 * Inspired by PowerDeleteSuite for Reddit: https://github.com/j0be/PowerDeleteSuite
 * MIT License — see LICENSE.
 */
(() => {
  'use strict';

  const APP_ID = 'cgpt-cleanup-root';
  const SETTINGS_KEY = 'cgpt-cleanup-settings';
  const old = document.getElementById(APP_ID);
  if (old) { old.remove(); return; }

  if (!/(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$/.test(location.hostname)) {
    alert('ChatGPT Cleanup: open https://chatgpt.com first, then run this again.');
    return;
  }

  // ------------------------------------------------------------- settings
  // Persisted in this browser's localStorage for chatgpt.com.
  const settings = (() => {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; } catch { /* ignore */ }
    return {
      protectPinned: s.protectPinned !== false,          // default ON
      protectAllProjects: !!s.protectAllProjects,
      protectedProjects: new Set(Array.isArray(s.protectedProjects) ? s.protectedProjects : []),
      includeArchived: !!s.includeArchived,
      deleteGenerated: !!s.deleteGenerated,   // also trash files ChatGPT created
      deleteUploaded: !!s.deleteUploaded,     // also trash files you uploaded
      delay: Number.isFinite(s.delay) ? s.delay : 400,
    };
  })();
  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        ...settings, protectedProjects: [...settings.protectedProjects],
      }));
    } catch { /* ignore */ }
  }

  // ---------------------------------------------------------------- state
  const state = {
    token: null,
    accountId: null,   // workspace id (Team/Enterprise); sent as chatgpt-account-id
    legacyDelete: false, // true once the DELETE endpoint was found unavailable
    convos: [],        // {id, title, created, updated, archived, pinned, projectId}
    projects: new Map(), // projectId -> name
    filtered: [],      // current view (filtered + sorted)
    selected: new Set(),
    lastIdx: null,     // for shift-click range selection
    sortKey: 'updated',
    sortDir: -1,
    busy: false,
    stop: false,
    rowRefs: [],       // [{tr, cb, id}]
  };

  // -------------------------------------------------------------- helpers
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const toDate = (v) => {
    if (v == null || v === '') return null;
    const d = typeof v === 'number' ? new Date(v * 1000) : new Date(v);
    return isNaN(d) ? null : d;
  };
  const fmt = (d) => (d ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' }) : '');
  const cookie = (name) => {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  };
  // Project ids look like "g-p-<hex>", sometimes with a "-slug" suffix.
  const projectIdOf = (gizmoId) => {
    const m = /^g-p-[0-9a-f]+/i.exec(String(gizmoId || ''));
    return m ? m[0] : null;
  };
  const projectName = (pid) => state.projects.get(pid) || `Unknown project (${pid.slice(0, 12)}…)`;

  function isProtected(c) {
    if (settings.protectPinned && c.pinned) return true;
    if (c.projectId && (settings.protectAllProjects || settings.protectedProjects.has(c.projectId))) return true;
    return false;
  }

  // DOM builder (no innerHTML, so it is safe under Trusted Types CSP)
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k in el) el[k] = v;
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : String(kid));
    }
    return el;
  }

  // ------------------------------------------------------------------ API
  async function getToken(force) {
    if (state.token && !force) return state.token;
    const r = await fetch('/api/auth/session', { credentials: 'include' });
    if (!r.ok) throw new Error('Could not read session (HTTP ' + r.status + ')');
    const j = await r.json();
    if (!j || !j.accessToken) throw new Error('No access token. Are you logged in?');
    state.token = j.accessToken;
    state.accountId = (j.account && j.account.id) || null;
    return state.token;
  }

  // The workspace currently selected in the ChatGPT UI. The `_account` cookie
  // reflects the workspace switcher; fall back to the session's account.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function accountId() {
    const c = cookie('_account');
    if (c && UUID_RE.test(c)) return c;
    return state.accountId && UUID_RE.test(state.accountId) ? state.accountId : null;
  }

  async function api(path, opts = {}, attempt = 0) {
    const headers = {
      Authorization: 'Bearer ' + (await getToken()),
      'Content-Type': 'application/json',
    };
    const did = cookie('oai-did');
    if (did) headers['oai-device-id'] = did;
    const acct = accountId();
    if (acct) headers['chatgpt-account-id'] = acct;

    const r = await fetch('/backend-api' + path, {
      ...opts,
      headers: { ...headers, ...(opts.headers || {}) },
      credentials: 'include',
    });

    if (r.status === 401 && attempt < 1) {
      await getToken(true);
      return api(path, opts, attempt + 1);
    }
    if ((r.status === 429 || r.status >= 500) && attempt < 6) {
      const ra = Number(r.headers.get('retry-after'));
      const wait = ra > 0 ? ra * 1000 : Math.min(60000, 2000 * 2 ** attempt);
      log(`HTTP ${r.status} — waiting ${Math.round(wait / 1000)}s then retrying…`);
      await sleep(wait);
      return api(path, opts, attempt + 1);
    }
    if (!r.ok) {
      throw Object.assign(new Error(`${opts.method || 'GET'} ${path} → HTTP ${r.status}`), { status: r.status });
    }
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  }

  // Project names (best effort — if this fails, projects show as "Unknown project").
  async function loadProjects() {
    const map = new Map();
    let cursor = null;
    for (let page = 0; page < 50; page++) {
      const j = await api('/gizmos/snorlax/sidebar?conversations_per_gizmo=0' +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      for (const it of (j && j.items) || []) {
        const g = (it && it.gizmo && it.gizmo.gizmo) || null;
        const pid = g && projectIdOf(g.id);
        if (!pid) continue;
        map.set(pid, (g.display && g.display.name) || g.name || g.short_url || pid);
      }
      cursor = j && (j.cursor || j.next_cursor);
      if (!cursor) break;
    }
    return map;
  }

  async function loadAll() {
    const byId = new Map();
    const limit = 100;
    // The list endpoint omits pinned ("starred") chats unless asked for them,
    // and hides project ("snorlax") chats unless hide_snorlax=false.
    const passes = [];
    for (const archived of settings.includeArchived ? [false, true] : [false]) {
      for (const starred of [false, true]) passes.push({ archived, starred });
    }

    for (const { archived, starred } of passes) {
      let offset = 0;
      for (;;) {
        if (state.stop) return null;
        const q = `/conversations?offset=${offset}&limit=${limit}&order=updated` +
          `&is_archived=${archived}&is_starred=${starred}&hide_snorlax=false`;
        const j = await api(q);
        const items = (j && j.items) || [];
        for (const c of items) {
          const prev = byId.get(c.id);
          const pinned = c.is_starred === true || !!c.pinned_time || (starred && c.is_starred == null);
          byId.set(c.id, {
            id: c.id,
            title: c.title || '(untitled)',
            created: toDate(c.create_time),
            updated: toDate(c.update_time),
            archived: c.is_archived != null ? !!c.is_archived : archived,
            pinned: pinned || !!(prev && prev.pinned),
            projectId: projectIdOf(c.gizmo_id),
          });
        }
        setStatus(`Loading… ${byId.size} conversations found`);
        offset += items.length;
        if (items.length === 0) break;
        if (j.total != null && offset >= j.total) break;
        await sleep(150);
      }
    }
    return [...byId.values()];
  }

  // ------------------------------------------------------------- filtering
  function applyFilters() {
    const field = ui.dateField.value; // 'created' | 'updated'
    const before = ui.before.value ? new Date(ui.before.value + 'T00:00:00') : null;
    const after = ui.after.value ? new Date(ui.after.value + 'T23:59:59.999') : null;
    const q = ui.search.value.trim();
    const show = ui.show.value;
    const proj = ui.projectFilter.value; // '' | '__none' | '__any' | <projectId>
    const hideProt = ui.hideProtected.checked;
    let matcher = null;
    ui.search.classList.remove('bad');
    if (q) {
      if (ui.regex.checked) {
        try { const re = new RegExp(q, 'i'); matcher = (t) => re.test(t); }
        catch { ui.search.classList.add('bad'); matcher = () => true; }
      } else {
        const lq = q.toLowerCase();
        matcher = (t) => t.toLowerCase().includes(lq);
      }
    }

    const list = state.convos.filter((c) => {
      const d = c[field];
      if (before && !(d && d < before)) return false;
      if (after && !(d && d > after)) return false;
      if (show === 'active' && c.archived) return false;
      if (show === 'archived' && !c.archived) return false;
      if (show === 'pinned' && !c.pinned) return false;
      if (proj === '__none' && c.projectId) return false;
      if (proj === '__any' && !c.projectId) return false;
      if (proj && proj[0] !== '_' && c.projectId !== proj) return false;
      if (hideProt && isProtected(c)) return false;
      if (matcher && !matcher(c.title)) return false;
      return true;
    });

    const k = state.sortKey, dir = state.sortDir;
    list.sort((a, b) => {
      let x = a[k], y = b[k];
      if (k === 'title') { x = x.toLowerCase(); y = y.toLowerCase(); }
      else { x = x ? x.getTime() : 0; y = y ? y.getTime() : 0; }
      return x < y ? -dir : x > y ? dir : 0;
    });

    state.filtered = list;
    state.lastIdx = null;
    renderRows();
  }

  // ------------------------------------------------------------ selection
  function setSel(c, on) {
    if (on && !isProtected(c)) state.selected.add(c.id);
    else state.selected.delete(c.id);
  }

  function toggleRow(idx, on, shift) {
    if (shift && state.lastIdx != null) {
      const [a, b] = [Math.min(idx, state.lastIdx), Math.max(idx, state.lastIdx)];
      for (let i = a; i <= b; i++) setSel(state.filtered[i], on);
    } else {
      setSel(state.filtered[idx], on);
    }
    state.lastIdx = idx;
    syncChecks();
  }

  // Drop anything from the selection that became protected.
  function pruneSelection() {
    for (const c of state.convos) if (state.selected.has(c.id) && isProtected(c)) state.selected.delete(c.id);
  }

  function syncChecks() {
    for (const r of state.rowRefs) {
      const on = state.selected.has(r.id);
      r.cb.checked = on;
      r.tr.classList.toggle('sel', on);
    }
    const selectable = state.filtered.filter((c) => !isProtected(c));
    const shownSel = selectable.reduce((n, c) => n + (state.selected.has(c.id) ? 1 : 0), 0);
    const protCount = state.convos.reduce((n, c) => n + (isProtected(c) ? 1 : 0), 0);
    ui.headCb.checked = selectable.length > 0 && shownSel === selectable.length;
    ui.headCb.indeterminate = shownSel > 0 && shownSel < selectable.length;
    ui.counts.textContent =
      `${state.convos.length} loaded · ${state.filtered.length} shown · ${protCount} protected · ${state.selected.size} selected` +
      (state.selected.size !== shownSel ? ` (${state.selected.size - shownSel} hidden by filter)` : '');
    const none = state.selected.size === 0 || state.busy;
    ui.btnDelete.disabled = none;
    ui.btnArchive.disabled = none;
    ui.btnBackup.disabled = none;
  }

  // ------------------------------------------------------------ rendering
  function renderRows() {
    const frag = document.createDocumentFragment();
    state.rowRefs = [];
    state.filtered.forEach((c, idx) => {
      const prot = isProtected(c);
      const cb = h('input', {
        type: 'checkbox',
        disabled: prot,
        title: prot ? 'Protected — change the Protect settings to allow this' : null,
        onclick: (e) => { e.stopPropagation(); toggleRow(idx, cb.checked, e.shiftKey); },
      });
      const tr = h('tr', {
          class: prot ? 'prot' : null,
          onclick: (e) => {
            if (e.target.closest('a')) return;
            if (e.shiftKey) e.preventDefault();
            if (prot && !e.shiftKey) return;
            toggleRow(idx, !state.selected.has(c.id), e.shiftKey);
          },
        },
        h('td', { class: 'c' }, cb),
        h('td', { class: 't' },
          prot ? h('span', { class: 'lock', title: 'Protected' }, '🔒') : null,
          h('a', { href: '/c/' + c.id, target: '_blank', rel: 'noopener', title: c.title }, c.title),
          c.pinned ? h('span', { class: 'tag pin' }, '📌 pinned') : null,
          c.projectId ? h('span', { class: 'tag proj', title: c.projectId }, '📁 ' + projectName(c.projectId)) : null,
          c.archived ? h('span', { class: 'tag' }, 'archived') : null),
        h('td', { class: 'd' }, fmt(c.created)),
        h('td', { class: 'd' }, fmt(c.updated)),
      );
      state.rowRefs.push({ tr, cb, id: c.id });
      frag.append(tr);
    });
    ui.tbody.replaceChildren(frag);
    if (!state.filtered.length) {
      ui.tbody.append(h('tr', {}, h('td', { colSpan: 4, class: 'empty' },
        state.convos.length ? 'No conversations match the filters.' : 'Click “Load conversations” to start.')));
    }
    for (const th of ui.sortHeads) {
      th.el.dataset.sort = th.key === state.sortKey ? (state.sortDir > 0 ? '▲' : '▼') : '';
    }
    syncChecks();
  }

  // Project checkboxes in the Protect section + the project filter dropdown.
  function renderProjects() {
    // Include projects seen on conversations even if the sidebar call missed them.
    const ids = new Set(state.projects.keys());
    for (const c of state.convos) if (c.projectId) ids.add(c.projectId);
    for (const pid of settings.protectedProjects) ids.add(pid);
    const counts = new Map();
    for (const c of state.convos) if (c.projectId) counts.set(c.projectId, (counts.get(c.projectId) || 0) + 1);
    const sorted = [...ids].sort((a, b) => projectName(a).localeCompare(projectName(b)));

    ui.projectBoxes.replaceChildren(...(sorted.length ? sorted.map((pid) => {
      const cb = h('input', {
        type: 'checkbox',
        checked: settings.protectAllProjects || settings.protectedProjects.has(pid),
        disabled: settings.protectAllProjects,
        onchange: () => {
          cb.checked ? settings.protectedProjects.add(pid) : settings.protectedProjects.delete(pid);
          saveSettings(); pruneSelection(); applyFilters();
        },
      });
      return h('label', { class: 'chip', title: pid }, cb, projectName(pid), h('span', { class: 'n' }, String(counts.get(pid) || 0)));
    }) : [h('span', { class: 'hint' }, state.convos.length ? 'No projects found.' : 'Projects appear here after loading.')]));

    const cur = ui.projectFilter.value;
    ui.projectFilter.replaceChildren(
      h('option', { value: '' }, 'any'),
      h('option', { value: '__none' }, 'not in a project'),
      h('option', { value: '__any' }, 'in any project'),
      ...sorted.map((pid) => h('option', { value: pid }, projectName(pid))));
    ui.projectFilter.value = [...ui.projectFilter.options].some((o) => o.value === cur) ? cur : '';
  }

  function setStatus(s) { ui.status.textContent = s; }
  function log(s) {
    ui.log.append(h('div', {}, `[${new Date().toLocaleTimeString()}] ${s}`));
    ui.log.scrollTop = ui.log.scrollHeight;
  }
  function setBusy(b) {
    state.busy = b;
    state.stop = false;
    ui.btnLoad.disabled = b;
    ui.btnStop.disabled = !b;
    syncChecks();
  }
  function showReloadNotice(n) {
    ui.reloadMsg.textContent = `${n} conversation(s) changed. ChatGPT's sidebar won't show this until you reload the page.`;
    ui.reloadBar.hidden = false;
  }

  // -------------------------------------------------------------- actions
  async function doLoad() {
    setBusy(true);
    try {
      try { state.projects = await loadProjects(); }
      catch (e) { log('Could not load project names: ' + e.message); }
      const list = await loadAll();
      if (list) {
        state.convos = list;
        const ids = new Set(list.map((c) => c.id));
        for (const id of [...state.selected]) if (!ids.has(id)) state.selected.delete(id);
        pruneSelection();
        const pinned = list.filter((c) => c.pinned).length;
        const inProj = list.filter((c) => c.projectId).length;
        setStatus(`Loaded ${list.length} conversations (${pinned} pinned, ${inProj} in projects).`);
        log(`Loaded ${list.length} conversations: ${pinned} pinned, ${inProj} in ${state.projects.size} project(s).`);
      } else {
        setStatus('Load stopped.');
      }
    } catch (e) {
      setStatus('Error: ' + e.message);
      log('Load failed: ' + e.message);
    } finally {
      setBusy(false);
      renderProjects();
      applyFilters();
    }
  }

  async function doBulk(kind) {
    pruneSelection();
    const targets = state.convos.filter((c) => state.selected.has(c.id) && !isProtected(c));
    if (!targets.length) { syncChecks(); return; }
    const shownIds = new Set(state.filtered.map((c) => c.id));
    const hidden = targets.filter((c) => !shownIds.has(c.id)).length;
    const verb = kind === 'delete' ? 'DELETE' : 'archive';
    const gen = kind === 'delete' && settings.deleteGenerated;
    const upl = kind === 'delete' && settings.deleteUploaded;
    const fileNote = gen || upl
      ? `\n\nFiles ${gen && upl ? 'created by ChatGPT and uploaded by you' : gen ? 'created by ChatGPT' : 'uploaded by you'} in these chats will be moved to Trash in your Library.`
      : (kind === 'delete' ? '\n\nFiles from these chats will stay in your Library.' : '');
    const msg = `${verb} ${targets.length} conversation(s)?` +
      (hidden ? `\n\nNote: ${hidden} selected conversation(s) are hidden by the current filter and WILL be included.` : '') +
      fileNote +
      (kind === 'delete' ? '\n\nDeleted conversations cannot be recovered from the ChatGPT UI.' : '');
    if (!confirm(msg)) return;

    const delay = Math.max(0, Number(ui.delay.value) || 0);
    // Archive: PATCH is_archived. Delete: the DELETE endpoint ChatGPT's own delete
    // dialog uses (file options as query params). For plain deletes only, fall back
    // to the older PATCH is_visible:false if the DELETE endpoint isn't available.
    const send = async (id) => {
      if (kind === 'archive') {
        return api('/conversation/' + id, { method: 'PATCH', body: JSON.stringify({ is_archived: true }) });
      }
      const legacy = () => api('/conversation/' + id, { method: 'PATCH', body: JSON.stringify({ is_visible: false }) });
      if (!gen && !upl && state.legacyDelete) return legacy();
      const qs = gen || upl ? `?delete_generated_artifacts=${gen}&delete_uploaded_artifacts=${upl}` : '';
      try {
        return await api(`/conversation/id/${id}${qs}`, { method: 'DELETE' });
      } catch (e) {
        if (gen || upl || (e.status !== 404 && e.status !== 405)) throw e;
        log(`DELETE endpoint returned HTTP ${e.status}; falling back to the older delete method.`);
        state.legacyDelete = true;
        return legacy();
      }
    };
    let ok = 0, fail = 0, skipped = 0;
    setBusy(true);
    log(`Starting ${kind} of ${targets.length} conversation(s)` +
      (gen || upl ? ` (also trashing ${[gen && 'generated', upl && 'uploaded'].filter(Boolean).join(' + ')} files)` : '') + '…');
    try {
      for (let i = 0; i < targets.length; i++) {
        if (state.stop) { log('Stopped by user.'); break; }
        const c = targets[i];
        if (isProtected(c)) { skipped++; continue; } // settings changed mid-run
        try {
          await send(c.id);
          ok++;
          state.selected.delete(c.id);
          if (kind === 'delete') c._gone = true; else c.archived = true;
        } catch (e) {
          fail++;
          log(`Failed “${c.title}”: ${e.message}`);
        }
        setStatus(`${kind === 'delete' ? 'Deleting' : 'Archiving'} ${i + 1}/${targets.length} — ok ${ok}, failed ${fail}`);
        if (i < targets.length - 1) await sleep(delay);
      }
    } finally {
      state.convos = state.convos.filter((c) => !c._gone);
      const done = kind === 'delete' ? 'deleted' : 'archived';
      const summary = `Done: ${ok} ${done}, ${fail} failed` + (skipped ? `, ${skipped} skipped (protected)` : '') + '.';
      log(summary);
      setStatus(summary);
      if (ok) showReloadNotice(ok);
      setBusy(false);
      renderProjects();
      applyFilters();
    }
  }

  async function doBackup() {
    const targets = state.convos.filter((c) => state.selected.has(c.id));
    if (!targets.length) return;
    const delay = Math.max(0, Number(ui.delay.value) || 0);
    const out = [];
    setBusy(true);
    log(`Backing up ${targets.length} conversation(s)…`);
    try {
      for (let i = 0; i < targets.length; i++) {
        if (state.stop) { log('Backup stopped by user; saving what was fetched.'); break; }
        const c = targets[i];
        try { out.push(await api('/conversation/' + c.id)); }
        catch (e) { log(`Backup failed “${c.title}”: ${e.message}`); }
        setStatus(`Backing up ${i + 1}/${targets.length}…`);
        if (i < targets.length - 1) await sleep(delay);
      }
      if (out.length) {
        const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = h('a', { href: url, download: `chatgpt-backup-${new Date().toISOString().slice(0, 10)}.json` });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
      log(`Backup saved: ${out.length} conversation(s).`);
      setStatus(`Backup saved: ${out.length} conversation(s).`);
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------------------------- UI
  const CSS = `
    :host { all: initial; }
    .panel { position: fixed; top: 24px; right: 24px; width: min(860px, calc(100vw - 48px));
      height: calc(100vh - 48px); z-index: 2147483647; display: flex; flex-direction: column;
      background: #1e1f22; color: #e6e6e6; border: 1px solid #444; border-radius: 10px;
      box-shadow: 0 10px 40px rgba(0,0,0,.5); font: 13px/1.4 system-ui, -apple-system, Segoe UI, sans-serif; }
    .panel.min { height: auto; }
    .panel.min .body { display: none; }
    header { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid #333; }
    header h1 { font-size: 15px; margin: 0; flex: 1; }
    .body { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid #333; }
    .bar.protect { background: #24262a; }
    .bar.protect b { color: #f0c674; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; max-height: 64px; overflow: auto; flex: 1 1 100%; }
    .chip { background: #2b2d31; border: 1px solid #4a4c52; border-radius: 12px; padding: 1px 8px 1px 4px; }
    .chip .n { color: #888; font-size: 11px; margin-left: 2px; }
    .reload { background: #3b3216; border-bottom: 1px solid #6b5a1e; color: #f5d97a; }
    .reload[hidden] { display: none; }
    label { display: inline-flex; align-items: center; gap: 4px; }
    input, select, button { font: inherit; color: inherit; background: #2b2d31; border: 1px solid #4a4c52;
      border-radius: 6px; padding: 4px 8px; }
    select { max-width: 220px; }
    input[type=checkbox] { padding: 0; width: 15px; height: 15px; accent-color: #10a37f; }
    input[type=number] { width: 64px; }
    input.search { flex: 1; min-width: 160px; }
    input.bad { border-color: #e5484d; }
    button { cursor: pointer; }
    button:hover:not(:disabled) { background: #3a3c42; }
    button:disabled { opacity: .45; cursor: default; }
    button.primary { background: #10a37f; border-color: #10a37f; color: #fff; }
    button.danger { background: #b4232a; border-color: #b4232a; color: #fff; }
    button.warn { background: #c99a1e; border-color: #c99a1e; color: #1e1f22; font-weight: 600; }
    button.x { background: none; border: none; font-size: 18px; padding: 0 6px; }
    .tablewrap { flex: 1; overflow: auto; min-height: 0; }
    table { width: 100%; border-collapse: collapse; font: inherit; color: inherit; }
    thead th { position: sticky; top: 0; z-index: 1; background: #26272b; text-align: left; padding: 6px 8px;
      border-bottom: 1px solid #3a3a3a; user-select: none; white-space: nowrap; }
    th.s { cursor: pointer; }
    th.s::after { content: attr(data-sort); margin-left: 4px; color: #10a37f; }
    td { padding: 4px 8px; border-bottom: 1px solid #2c2c2c; }
    tbody tr { cursor: pointer; user-select: none; }
    tbody tr:hover { background: #2a2b30; }
    tbody tr.sel { background: #1d3b33; }
    tbody tr.prot { cursor: default; opacity: .55; }
    td.c, th.c { width: 24px; }
    td.t { max-width: 0; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    td.t a { color: #e6e6e6; text-decoration: none; }
    td.t a:hover { text-decoration: underline; }
    td.d { white-space: nowrap; color: #aaa; }
    td.empty { text-align: center; color: #888; padding: 30px; cursor: default; }
    .lock { margin-right: 4px; }
    .tag { font-size: 11px; background: #444; border-radius: 4px; padding: 0 5px; margin-left: 6px; color: #ccc; }
    .tag.pin { background: #4a3d1a; color: #f0c674; }
    .tag.proj { background: #1f3a52; color: #9cc8f0; }
    .counts { color: #aaa; flex: 1; }
    footer { border-top: 1px solid #333; padding: 8px 14px; }
    .status { color: #9ad; margin-bottom: 4px; }
    .log { max-height: 90px; overflow: auto; font: 11px/1.4 ui-monospace, monospace; color: #999; }
    .hint { color: #888; font-size: 12px; }
    .files { display: inline-flex; align-items: center; gap: 10px; color: #bbb; }
    .bar.actions { border-bottom: none; padding-top: 0; }
  `;

  const ui = {};
  const host = h('div', { id: APP_ID });
  const root = host.attachShadow({ mode: 'open' });
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
  } catch {
    root.append(h('style', { textContent: CSS }));
  }

  const isoDaysAgo = (n) => {
    const d = new Date(); d.setDate(d.getDate() - n);
    return d.toISOString().slice(0, 10);
  };
  const onProtectChange = () => { saveSettings(); pruneSelection(); renderProjects(); applyFilters(); };

  ui.includeArchived = h('input', { type: 'checkbox', checked: settings.includeArchived,
    onchange: () => { settings.includeArchived = ui.includeArchived.checked; saveSettings(); } });
  ui.btnLoad = h('button', { class: 'primary', onclick: doLoad }, 'Load conversations');
  ui.btnStop = h('button', { disabled: true, onclick: () => { state.stop = true; } }, 'Stop');

  // Protect section
  ui.protectPinned = h('input', { type: 'checkbox', checked: settings.protectPinned,
    onchange: () => { settings.protectPinned = ui.protectPinned.checked; onProtectChange(); } });
  ui.protectAllProjects = h('input', { type: 'checkbox', checked: settings.protectAllProjects,
    onchange: () => { settings.protectAllProjects = ui.protectAllProjects.checked; onProtectChange(); } });
  ui.projectBoxes = h('div', { class: 'chips' });
  ui.hideProtected = h('input', { type: 'checkbox', onchange: applyFilters });

  // Filters
  ui.dateField = h('select', { onchange: applyFilters },
    h('option', { value: 'updated' }, 'last updated'),
    h('option', { value: 'created' }, 'created'));
  ui.before = h('input', { type: 'date', onchange: () => { ui.days.value = ''; applyFilters(); } });
  ui.after = h('input', { type: 'date', onchange: applyFilters });
  ui.days = h('input', {
    type: 'number', min: 0, placeholder: 'days',
    oninput: () => { ui.before.value = ui.days.value === '' ? '' : isoDaysAgo(Number(ui.days.value)); applyFilters(); },
  });
  ui.search = h('input', { class: 'search', type: 'search', placeholder: 'Filter by title…', oninput: applyFilters });
  ui.regex = h('input', { type: 'checkbox', onchange: applyFilters });
  ui.show = h('select', { onchange: applyFilters },
    h('option', { value: 'all' }, 'all'),
    h('option', { value: 'active' }, 'not archived'),
    h('option', { value: 'archived' }, 'archived only'),
    h('option', { value: 'pinned' }, 'pinned only'));
  ui.projectFilter = h('select', { onchange: applyFilters });

  const selectShown = (on) => { for (const c of state.filtered) setSel(c, on); syncChecks(); };
  ui.headCb = h('input', { type: 'checkbox', title: 'Select / deselect all shown',
    onclick: () => selectShown(ui.headCb.checked) });

  ui.counts = h('span', { class: 'counts' });
  ui.delay = h('input', { type: 'number', min: 0, step: 50, value: settings.delay, title: 'Delay between requests (ms)',
    onchange: () => { settings.delay = Math.max(0, Number(ui.delay.value) || 0); saveSettings(); } });
  ui.btnBackup = h('button', { onclick: doBackup, title: 'Download the full content of selected conversations as JSON' }, 'Backup selected');
  ui.btnArchive = h('button', { onclick: () => doBulk('archive') }, 'Archive selected');
  ui.btnDelete = h('button', { class: 'danger', onclick: () => doBulk('delete') }, 'Delete selected');
  ui.delGenerated = h('input', { type: 'checkbox', checked: settings.deleteGenerated,
    onchange: () => { settings.deleteGenerated = ui.delGenerated.checked; saveSettings(); } });
  ui.delUploaded = h('input', { type: 'checkbox', checked: settings.deleteUploaded,
    onchange: () => { settings.deleteUploaded = ui.delUploaded.checked; saveSettings(); } });

  ui.reloadMsg = h('span', { style: 'flex:1' });
  ui.reloadBar = h('div', { class: 'bar reload', hidden: true },
    '⚠️', ui.reloadMsg,
    h('button', { class: 'warn', onclick: () => location.reload() }, 'Reload page'),
    h('button', { class: 'x', title: 'Dismiss', onclick: () => { ui.reloadBar.hidden = true; } }, '×'));

  ui.tbody = h('tbody');
  const sortTh = (key, label, cls) => {
    const el = h('th', { class: 's ' + (cls || ''), onclick: () => {
      if (state.sortKey === key) state.sortDir *= -1;
      else { state.sortKey = key; state.sortDir = key === 'title' ? 1 : -1; }
      applyFilters();
    } }, label);
    return { key, el };
  };
  ui.sortHeads = [sortTh('title', 'Title'), sortTh('created', 'Created'), sortTh('updated', 'Updated')];

  ui.status = h('div', { class: 'status' }, 'Ready.');
  ui.log = h('div', { class: 'log' });

  const panel = h('div', { class: 'panel' },
    h('header', {},
      h('h1', {}, '🧹 ChatGPT Cleanup'),
      h('button', { class: 'x', title: 'Minimize', onclick: () => panel.classList.toggle('min') }, '–'),
      h('button', { class: 'x', title: 'Close', onclick: () => { state.stop = true; host.remove(); } }, '×')),
    h('div', { class: 'body' },
      ui.reloadBar,
      h('div', { class: 'bar' },
        ui.btnLoad, ui.btnStop,
        h('label', {}, ui.includeArchived, 'include archived'),
        h('span', { class: 'hint' }, 'Click rows to select · Shift-click selects a range')),
      h('div', { class: 'bar protect' },
        h('b', {}, '🔒 Protect (never delete/archive):'),
        h('label', {}, ui.protectPinned, 'pinned chats'),
        h('label', {}, ui.protectAllProjects, 'all project chats'),
        h('span', { class: 'hint' }, 'or only these projects:'),
        h('span', { style: 'flex:1' }),
        h('label', {}, ui.hideProtected, 'hide protected'),
        ui.projectBoxes),
      h('div', { class: 'bar' },
        h('label', {}, 'Older than', ui.days, 'days'),
        h('label', {}, 'or before', ui.before),
        h('label', {}, 'after', ui.after),
        h('label', {}, 'by', ui.dateField)),
      h('div', { class: 'bar' },
        ui.search,
        h('label', {}, ui.regex, 'regex'),
        h('label', {}, 'show', ui.show),
        h('label', {}, 'project', ui.projectFilter),
        h('button', { onclick: () => {
          ui.days.value = ui.before.value = ui.after.value = ui.search.value = '';
          ui.show.value = 'all'; ui.projectFilter.value = ''; ui.hideProtected.checked = false; applyFilters();
        } }, 'Clear filters')),
      h('div', { class: 'bar' },
        h('button', { onclick: () => selectShown(true) }, 'Select shown'),
        h('button', { onclick: () => { for (const c of state.filtered) setSel(c, !state.selected.has(c.id)); syncChecks(); } }, 'Invert shown'),
        h('button', { onclick: () => { state.selected.clear(); syncChecks(); } }, 'Select none'),
        ui.counts),
      h('div', { class: 'tablewrap' },
        h('table', {},
          h('thead', {}, h('tr', {}, h('th', { class: 'c' }, ui.headCb), ui.sortHeads.map((s) => s.el))),
          ui.tbody)),
      h('div', { class: 'bar' },
        h('label', { title: 'Delay between API requests, to avoid rate limits' }, 'Delay', ui.delay, 'ms'),
        h('span', { style: 'flex:1' }),
        h('span', { class: 'files', title: 'When deleting, also move files from those chats to Trash in your Library (like ChatGPT’s “Also delete files uploaded or created in this chat”)' },
          'On delete, also trash files:',
          h('label', {}, ui.delGenerated, 'created by ChatGPT'),
          h('label', {}, ui.delUploaded, 'uploaded by me'))),
      h('div', { class: 'bar actions' },
        h('span', { style: 'flex:1' }),
        ui.btnBackup, ui.btnArchive, ui.btnDelete),
      h('footer', {}, ui.status, ui.log)));

  root.append(panel);
  document.body.append(host);
  renderProjects();
  renderRows();
})();

(() => {
  'use strict';

  const STORAGE_KEY = 'alib_console_auth_v1';
  const MODRINTH_API = 'https://api.modrinth.com/v2';

  const state = {
    repo: '5ivesaw/alib',
    distRepo: '5ivesaw/alib-dist',
    pat: '',
    pack: null,
    packSha: null,
    overrides: null,
    overridesSha: null,
    dirtyPack: false,
  };

  const $ = (id) => document.getElementById(id);

  function toast(msg, kind = 'info') {
    const el = document.createElement('div');
    const cls = kind === 'error' ? 'alert-error' : kind === 'success' ? 'alert-success' : 'alert-info';
    el.className = `alert ${cls} text-xs py-2 shadow-lg max-w-sm`;
    el.textContent = msg;
    $('toast-container').appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  function b64EncodeUtf8(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin);
  }

  function b64DecodeUtf8(b64) {
    const bin = atob(b64.replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  async function ghApi(path, opts = {}) {
    const url = path.startsWith('http') ? path : `https://api.github.com${path}`;
    const res = await fetch(url, {
      ...opts,
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${state.pat}`,
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const j = await res.json();
        if (j.message) detail = j.message;
      } catch (_) {}
      throw new Error(detail);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  async function getRepoFile(filePath, ref) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const data = await ghApi(`/repos/${state.repo}/contents/${filePath}${q}`);
    return {
      sha: data.sha,
      text: b64DecodeUtf8(data.content),
    };
  }

  async function putRepoFile(filePath, contentBase64, message, sha) {
    const payload = { message, content: contentBase64 };
    if (sha) payload.sha = sha;
    return ghApi(`/repos/${state.repo}/contents/${filePath}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  function saveAuth() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      repo: state.repo,
      distRepo: state.distRepo,
      pat: state.pat,
    }));
  }

  function loadAuth() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed.pat || !parsed.repo) return false;
      state.repo = parsed.repo;
      state.distRepo = parsed.distRepo || '5ivesaw/alib-dist';
      state.pat = parsed.pat;
      return true;
    } catch (_) {
      return false;
    }
  }

  function showApp() {
    $('auth-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    $('link-latest-jar').href = `https://github.com/${state.repo}/releases/tag/latest-build`;
    $('link-actions-page').href = `https://github.com/${state.repo}/releases/tag/latest-server`;
    $('link-dist-release').href = `https://github.com/${state.distRepo}/releases/tag/latest`;
    lucide.createIcons();
  }

  function showAuth() {
    $('app-view').classList.add('hidden');
    $('auth-view').classList.remove('hidden');
    lucide.createIcons();
  }

  async function loadAllData() {
    try {
      const [packFile, ovFile] = await Promise.all([
        getRepoFile('pack/pack.json'),
        getRepoFile('pack/overrides.json').catch(() => ({ sha: null, text: '{}' })),
      ]);
      state.pack = JSON.parse(packFile.text);
      state.packSha = packFile.sha;
      state.overrides = JSON.parse(ovFile.text);
      state.overridesSha = ovFile.sha;
      state.dirtyPack = false;

      renderPackForm();
      renderOverridesForm();
      await Promise.all([loadWorkflowRuns(), loadRollbackHistory()]);
    } catch (e) {
      toast(`Failed to load repo data: ${e.message}`, 'error');
    }
  }

  function renderPackForm() {
    const p = state.pack || {};
    $('pack-mode').value = p.mode || 'strict';
    $('pack-loader').value = p.loader || 'fabric';
    $('pack-mc').value = p.mc_version || '1.20.1';
    $('pack-required').checked = p.required !== false;
    $('pack-seamless').checked = p.seamless_relaunch !== false;
    $('pack-resolve-deps').checked = p.resolve_dependencies !== false;
    $('pack-skip-test').checked = Boolean(p.skip_server_test);
    $('pack-allowed-local').value = (p.allowed_local_mods || []).join(', ');

    $('header-pack-badge').textContent = `v${p.pack_version || 0}`;
    $('header-mode-badge').textContent = p.mode || 'strict';
    $('search-filter-label').textContent = `${p.loader || 'fabric'} · ${p.mc_version || '1.20.1'}`;
    $('pack-dirty-badge').classList.toggle('hidden', !state.dirtyPack);

    const mods = Array.isArray(p.mods) ? p.mods : [];
    $('pack-mod-count').textContent = String(mods.length);

    const tbody = $('pack-mods-tbody');
    tbody.innerHTML = '';
    if (mods.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center text-xs opacity-60 py-6">No mods in pack yet. Search Modrinth or upload a jar.</td></tr>';
      return;
    }

    mods.forEach((rawMod, idx) => {
      const mod = typeof rawMod === 'string' ? { modrinth: rawMod, side: 'both' } : rawMod;
      const tr = document.createElement('tr');

      let badge = 'modrinth';
      let label = mod.modrinth || '';
      if (mod.url) { badge = 'url'; label = mod.url; }
      else if (mod.custom) { badge = 'custom'; label = mod.custom; }

      const tdName = document.createElement('td');
      tdName.className = 'max-w-[220px] truncate';
      tdName.innerHTML = `<span class="badge badge-xs badge-ghost mr-1.5">${badge}</span><span class="font-mono text-xs" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;

      const tdSide = document.createElement('td');
      const sel = document.createElement('select');
      sel.className = 'select select-bordered select-xs';
      ['both', 'client', 'server'].forEach((s) => {
        const opt = document.createElement('option');
        opt.value = s;
        opt.textContent = s;
        if ((mod.side || 'both') === s) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', () => {
        state.pack.mods[idx] = { ...mod, side: sel.value };
        markDirty();
      });
      tdSide.appendChild(sel);

      const tdOpt = document.createElement('td');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'checkbox checkbox-xs';
      chk.checked = Boolean(mod.optional);
      chk.addEventListener('change', () => {
        state.pack.mods[idx] = { ...mod, optional: chk.checked };
        markDirty();
      });
      tdOpt.appendChild(chk);

      const tdAct = document.createElement('td');
      tdAct.className = 'text-right';
      const del = document.createElement('button');
      del.className = 'btn btn-ghost btn-xs text-error';
      del.textContent = 'Remove';
      del.addEventListener('click', () => {
        state.pack.mods.splice(idx, 1);
        markDirty();
        renderPackForm();
      });
      tdAct.appendChild(del);

      tr.append(tdName, tdSide, tdOpt, tdAct);
      tbody.appendChild(tr);
    });
  }

  function markDirty() {
    state.dirtyPack = true;
    $('pack-dirty-badge').classList.remove('hidden');
  }

  function syncPackInputsToState() {
    state.pack.mode = $('pack-mode').value;
    state.pack.loader = $('pack-loader').value;
    state.pack.mc_version = $('pack-mc').value.trim() || '1.20.1';
    state.pack.required = $('pack-required').checked;
    state.pack.seamless_relaunch = $('pack-seamless').checked;
    state.pack.resolve_dependencies = $('pack-resolve-deps').checked;
    state.pack.skip_server_test = $('pack-skip-test').checked;
    state.pack.allowed_local_mods = $('pack-allowed-local').value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async function savePack() {
    syncPackInputsToState();
    state.pack.pack_version = Number(state.pack.pack_version || 0) + 1;
    const btn = $('btn-save-pack');
    btn.disabled = true;
    try {
      const text = JSON.stringify(state.pack, null, 2) + '\n';
      const res = await putRepoFile(
        'pack/pack.json',
        b64EncodeUtf8(text),
        `pack: update v${state.pack.pack_version} (${(state.pack.mods || []).length} mods)`,
        state.packSha
      );
      state.packSha = res.content.sha;
      state.dirtyPack = false;
      renderPackForm();
      toast(`Committed pack v${state.pack.pack_version}! GitHub Actions is verifying & publishing.`, 'success');
      setTimeout(loadWorkflowRuns, 2500);
    } catch (e) {
      toast(`Save failed: ${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // Modrinth Search
  async function searchModrinth(query) {
    const loader = $('pack-loader').value || 'fabric';
    const mc = $('pack-mc').value.trim() || '1.20.1';
    const facets = JSON.stringify([[`categories:${loader}`], [`versions:${mc}`], ['project_type:mod']]);
    const url = `${MODRINTH_API}/search?query=${encodeURIComponent(query)}&facets=${encodeURIComponent(facets)}&limit=12`;

    const container = $('modrinth-results');
    container.innerHTML = '<div class="flex justify-center py-6"><span class="loading loading-spinner loading-sm"></span></div>';

    try {
      const res = await fetch(url);
      const data = await res.json();
      const hits = data.hits || [];
      container.innerHTML = '';
      if (hits.length === 0) {
        container.innerHTML = `<p class="text-xs opacity-60 text-center py-4">No ${loader} ${mc} mods found for "${escapeHtml(query)}".</p>`;
        return;
      }

      hits.forEach((hit) => {
        const row = document.createElement('div');
        row.className = 'flex items-center gap-3 p-2 rounded-lg bg-base-200/70 border border-base-300';
        const iconSrc = hit.icon_url || '';
        const img = iconSrc
          ? `<img src="${escapeHtml(iconSrc)}" alt="" class="w-9 h-9 rounded object-cover shrink-0 bg-base-300" loading="lazy" />`
          : `<div class="w-9 h-9 rounded bg-base-300 shrink-0 flex items-center justify-center text-xs font-bold">${escapeHtml((hit.title || '?')[0])}</div>`;

        row.innerHTML = `
          ${img}
          <div class="flex-1 min-w-0">
            <div class="text-xs font-semibold truncate">${escapeHtml(hit.title)}</div>
            <div class="text-[11px] opacity-70 truncate">${escapeHtml(hit.description || '')}</div>
            <div class="text-[10px] opacity-50">${escapeHtml(hit.slug)} · ${Number(hit.downloads || 0).toLocaleString()} downloads</div>
          </div>
          <button class="btn btn-xs btn-primary shrink-0">Add</button>
        `;
        row.querySelector('button').addEventListener('click', () => {
          state.pack.mods = state.pack.mods || [];
          const exists = state.pack.mods.some((m) => (typeof m === 'string' ? m : m.modrinth) === hit.slug);
          if (exists) {
            toast(`${hit.title} is already in your pack.`, 'info');
            return;
          }
          state.pack.mods.push({ modrinth: hit.slug, side: 'both', optional: false });
          markDirty();
          renderPackForm();
          toast(`Added ${hit.title} (click Save & Publish to deploy).`, 'success');
        });
        container.appendChild(row);
      });
    } catch (e) {
      container.innerHTML = `<p class="text-xs text-error text-center py-4">Search error: ${escapeHtml(e.message)}</p>`;
    }
  }

  // Custom .jar upload straight to pack/custom/
  async function uploadCustomJar(file) {
    if (!file || !file.name.endsWith('.jar')) {
      toast('Please choose a .jar file.', 'error');
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      toast('File exceeds 25 MB browser API limit. Push via git or use a direct URL.', 'error');
      return;
    }
    const prog = $('upload-progress');
    prog.classList.remove('hidden');
    prog.textContent = `Uploading ${file.name}...`;

    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      const b64 = btoa(bin);
      const targetPath = `pack/custom/${file.name}`;

      let existingSha = null;
      try {
        const ex = await ghApi(`/repos/${state.repo}/contents/${targetPath}`);
        existingSha = ex.sha;
      } catch (_) {}

      await putRepoFile(targetPath, b64, `pack: upload custom jar ${file.name}`, existingSha);

      state.pack.mods = state.pack.mods || [];
      if (!state.pack.mods.some((m) => m.custom === file.name)) {
        state.pack.mods.push({ custom: file.name, side: 'both', optional: false });
        markDirty();
        renderPackForm();
      }
      toast(`Uploaded ${file.name} to pack/custom/! Click Save & Publish to deploy.`, 'success');
    } catch (e) {
      toast(`Upload failed: ${e.message}`, 'error');
    } finally {
      prog.classList.add('hidden');
    }
  }

  // Client Overrides Editor
  function renderOverridesForm() {
    const ov = state.overrides || {};
    $('ov-enabled').checked = Boolean(ov.enabled);
    $('ov-window-title').value = ov.window_title || '';
    $('ov-splashes').value = (ov.splash_texts || []).join('\n');
    $('ov-hide-sp').checked = Boolean(ov.hide_singleplayer);
    $('ov-hide-realms').checked = Boolean(ov.hide_realms);
    $('ov-mp-label').value = ov.multiplayer_label || '';
    $('ov-mp-direct').value = ov.multiplayer_direct_connect || '';

    const srvWrap = $('ov-servers-list');
    srvWrap.innerHTML = '';
    (ov.auto_servers || []).forEach((s) => appendServerRow(s.name, s.address));

    const langWrap = $('ov-lang-list');
    langWrap.innerHTML = '';
    Object.entries(ov.lang_overrides || {}).forEach(([k, v]) => appendLangRow(k, v));
  }

  function appendServerRow(name = '', address = '') {
    const row = document.createElement('div');
    row.className = 'flex gap-2 items-center';
    row.innerHTML = `
      <input type="text" class="input input-bordered input-xs w-1/3 srv-name" placeholder="Server Name" value="${escapeHtml(name)}" />
      <input type="text" class="input input-bordered input-xs flex-1 srv-addr" placeholder="ip:25565" value="${escapeHtml(address)}" />
      <button type="button" class="btn btn-ghost btn-xs text-error">×</button>
    `;
    row.querySelector('button').addEventListener('click', () => row.remove());
    $('ov-servers-list').appendChild(row);
  }

  function appendLangRow(key = '', val = '') {
    const row = document.createElement('div');
    row.className = 'flex gap-2 items-center';
    row.innerHTML = `
      <input type="text" class="input input-bordered input-xs w-2/5 font-mono lang-key" placeholder="menu.multiplayer" value="${escapeHtml(key)}" />
      <input type="text" class="input input-bordered input-xs flex-1 lang-val" placeholder="Replacement text" value="${escapeHtml(val)}" />
      <button type="button" class="btn btn-ghost btn-xs text-error">×</button>
    `;
    row.querySelector('button').addEventListener('click', () => row.remove());
    $('ov-lang-list').appendChild(row);
  }

  async function saveOverrides() {
    const autoServers = [];
    $('ov-servers-list').querySelectorAll('div').forEach((row) => {
      const name = row.querySelector('.srv-name')?.value.trim();
      const address = row.querySelector('.srv-addr')?.value.trim();
      if (address) autoServers.push({ name: name || 'SMP', address, accept_textures: true });
    });

    const langOverrides = {};
    $('ov-lang-list').querySelectorAll('div').forEach((row) => {
      const k = row.querySelector('.lang-key')?.value.trim();
      const v = row.querySelector('.lang-val')?.value;
      if (k) langOverrides[k] = v || '';
    });

    const ov = {
      schema: 1,
      enabled: $('ov-enabled').checked,
      window_title: $('ov-window-title').value.trim(),
      splash_texts: $('ov-splashes').value.split('\n').map((s) => s.trim()).filter(Boolean),
      hide_singleplayer: $('ov-hide-sp').checked,
      hide_realms: $('ov-hide-realms').checked,
      multiplayer_label: $('ov-mp-label').value.trim(),
      multiplayer_direct_connect: $('ov-mp-direct').value.trim(),
      auto_servers: autoServers,
      lang_overrides: langOverrides,
      options_overrides: state.overrides?.options_overrides || {},
    };

    const btn = $('btn-save-overrides');
    btn.disabled = true;
    try {
      const res = await putRepoFile(
        'pack/overrides.json',
        b64EncodeUtf8(JSON.stringify(ov, null, 2) + '\n'),
        'pack: update client overrides',
        state.overridesSha
      );
      state.overrides = ov;
      state.overridesSha = res.content.sha;
      toast('Saved overrides.json! Publishing via GitHub Actions.', 'success');
      setTimeout(loadWorkflowRuns, 2500);
    } catch (e) {
      toast(`Failed to save overrides: ${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // GitHub Actions & Rollback
  async function loadWorkflowRuns() {
    try {
      const data = await ghApi(`/repos/${state.repo}/actions/runs?per_page=10`);
      const tbody = $('actions-runs-tbody');
      tbody.innerHTML = '';
      const runs = data.workflow_runs || [];
      if (runs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center text-xs opacity-60 py-6">No workflow runs yet.</td></tr>';
        return;
      }
      runs.forEach((run) => {
        const status = run.status === 'completed' ? (run.conclusion || 'unknown') : run.status;
        const badgeCls = status === 'success' ? 'badge-success'
          : status === 'failure' ? 'badge-error'
          : 'badge-warning';
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td class="text-xs font-medium">${escapeHtml(run.name)}</td>
          <td><span class="badge badge-xs ${badgeCls}">${escapeHtml(status)}</span></td>
          <td class="text-xs opacity-70">${new Date(run.created_at).toLocaleString()}</td>
          <td class="text-right"><a href="${escapeHtml(run.html_url)}" target="_blank" rel="noopener" class="link link-primary text-xs">Open</a></td>
        `;
        tbody.appendChild(tr);
      });
    } catch (e) {
      toast(`Could not load Actions runs: ${e.message}`, 'error');
    }
  }

  async function triggerWorkflow(workflowFile) {
    try {
      await ghApi(`/repos/${state.repo}/actions/workflows/${workflowFile}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref: 'main' }),
      });
      toast(`Triggered ${workflowFile}!`, 'success');
      setTimeout(loadWorkflowRuns, 2500);
    } catch (e) {
      toast(`Trigger failed: ${e.message}`, 'error');
    }
  }

  async function loadRollbackHistory() {
    const wrap = $('rollback-list');
    try {
      const commits = await ghApi(`/repos/${state.repo}/commits?path=pack/pack.json&per_page=10`);
      wrap.innerHTML = '';
      if (!commits.length) {
        wrap.innerHTML = '<p class="text-xs opacity-60">No history yet.</p>';
        return;
      }
      commits.forEach((c, idx) => {
        const row = document.createElement('div');
        row.className = 'flex items-center justify-between gap-2 p-2 rounded bg-base-200 border border-base-300';
        row.innerHTML = `
          <div class="min-w-0">
            <div class="text-xs font-medium truncate">${escapeHtml(c.commit.message)}</div>
            <div class="text-[10px] opacity-60 font-mono">${escapeHtml(c.sha.slice(0, 7))} · ${new Date(c.commit.author.date).toLocaleString()}</div>
          </div>
          ${idx === 0
            ? '<span class="badge badge-xs badge-success">Current</span>'
            : '<button class="btn btn-xs btn-warning btn-outline shrink-0">Restore</button>'
          }
        `;
        const btn = row.querySelector('button');
        if (btn) {
          btn.addEventListener('click', async () => {
            if (!confirm(`Restore pack.json from commit ${c.sha.slice(0, 7)}?`)) return;
            try {
              const oldFile = await getRepoFile('pack/pack.json', c.sha);
              const parsed = JSON.parse(oldFile.text);
              parsed.pack_version = Number(state.pack?.pack_version || 0) + 1;
              const res = await putRepoFile(
                'pack/pack.json',
                b64EncodeUtf8(JSON.stringify(parsed, null, 2) + '\n'),
                `pack: rollback to ${c.sha.slice(0, 7)} as v${parsed.pack_version}`,
                state.packSha
              );
              state.pack = parsed;
              state.packSha = res.content.sha;
              renderPackForm();
              toast(`Rolled back as v${parsed.pack_version}! Publishing now.`, 'success');
              setTimeout(() => { loadWorkflowRuns(); loadRollbackHistory(); }, 2500);
            } catch (err) {
              toast(`Rollback failed: ${err.message}`, 'error');
            }
          });
        }
        wrap.appendChild(row);
      });
    } catch (e) {
      wrap.innerHTML = `<p class="text-xs text-error">${escapeHtml(e.message)}</p>`;
    }
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Event Wiring
  document.addEventListener('DOMContentLoaded', async () => {
    lucide.createIcons();

    $('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      state.repo = $('input-repo').value.trim();
      state.distRepo = $('input-dist-repo').value.trim();
      state.pat = $('input-pat').value.trim();
      $('auth-error').classList.add('hidden');
      $('auth-submit').disabled = true;
      try {
        await ghApi(`/repos/${state.repo}`);
        saveAuth();
        showApp();
        await loadAllData();
      } catch (err) {
        $('auth-error').textContent = `Access denied: ${err.message}`;
        $('auth-error').classList.remove('hidden');
      } finally {
        $('auth-submit').disabled = false;
      }
    });

    $('btn-logout').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEY);
      state.pat = '';
      $('input-pat').value = '';
      showAuth();
    });

    $('btn-refresh-all').addEventListener('click', loadAllData);
    $('btn-save-pack').addEventListener('click', savePack);
    $('btn-save-overrides').addEventListener('click', saveOverrides);
    $('btn-add-server-row').addEventListener('click', () => appendServerRow());
    $('btn-add-lang-row').addEventListener('click', () => appendLangRow());
    $('btn-trigger-build').addEventListener('click', () => triggerWorkflow('build.yml'));
    $('btn-trigger-publish').addEventListener('click', () => triggerWorkflow('publish-pack.yml'));

    ['pack-mode', 'pack-loader', 'pack-mc', 'pack-required', 'pack-seamless', 'pack-resolve-deps', 'pack-skip-test', 'pack-allowed-local']
      .forEach((id) => $(id).addEventListener('change', () => {
        syncPackInputsToState();
        markDirty();
        $('search-filter-label').textContent = `${state.pack.loader} · ${state.pack.mc_version}`;
      }));

    $('modrinth-search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      searchModrinth($('modrinth-query').value.trim());
    });

    $('url-add-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const url = $('direct-url-input').value.trim();
      if (!url) return;
      state.pack.mods = state.pack.mods || [];
      state.pack.mods.push({ url, side: 'both', optional: false });
      $('direct-url-input').value = '';
      markDirty();
      renderPackForm();
      toast('Added direct URL (click Save & Publish to deploy).', 'success');
    });

    const dz = $('jar-dropzone');
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('border-primary'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('border-primary'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('border-primary');
      if (e.dataTransfer.files?.length) uploadCustomJar(e.dataTransfer.files[0]);
    });
    $('custom-jar-file').addEventListener('change', (e) => {
      if (e.target.files?.length) uploadCustomJar(e.target.files[0]);
      e.target.value = '';
    });

    // Tab switching
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-tab]').forEach((b) => b.classList.remove('tab-active'));
        btn.classList.add('tab-active');
        const target = btn.dataset.tab;
        ['pack', 'overrides', 'actions'].forEach((t) => {
          $(`tab-${t}`).classList.toggle('hidden', t !== target);
        });
      });
    });

    if (loadAuth()) {
      showApp();
      await loadAllData();
    } else {
      showAuth();
    }
  });
})();

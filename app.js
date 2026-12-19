(() => {
  'use strict';

  const STORAGE_KEY = 'alib_console_auth_v1';
  const MSG_HISTORY_KEY = 'alib_msg_history_v1';
  const PROFILES_KEY = 'alib_player_profiles_v1';
  const MODRINTH_API = 'https://api.modrinth.com/v2';
  const PAGE_SIZE = 12;

  const state = {
    repo: '5ivesaw/alib',
    distRepo: '5ivesaw/alib-dist',
    pat: '',
    pack: null,
    packSha: null,
    overrides: null,
    overridesSha: null,
    dirtyPack: false,
    lastSavedModsSig: '',
    openInspectClients: new Set(),
    compatCache: new Map(),
    browse: {
      projectType: 'mod', // 'mod' | 'resourcepack'
      query: '',
      category: '',
      sort: 'downloads',
      page: 0,
      totalHits: 0,
      hits: [],
    },
    relay: {
      url: '',
      adminKey: '',
      fileSha: null,
      connected: false,
      users: [],
      messages: [],
      logs: [],
      chats: [],
    },
    profiles: {}, // username_lower -> saved profile (browser localStorage + optional private GitHub backup; never VPS!)
    profilesFileSha: null,
    activeProfileUser: '',
    logMode: 'client', // 'chat' | 'client' | 'ci'
    ciRuns: [],
    ciStepsHtml: '',
    pollTimer: null,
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

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatCompact(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(num);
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
      cache: 'no-store',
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
    return { sha: data.sha, text: b64DecodeUtf8(data.content) };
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
    startBackgroundPoller();
  }

  function showAuth() {
    stopBackgroundPoller();
    $('app-view').classList.add('hidden');
    $('auth-view').classList.remove('hidden');
    lucide.createIcons();
  }

  function startBackgroundPoller() {
    stopBackgroundPoller();
    state.pollTimer = setInterval(() => {
      if (state.relay.url && state.relay.adminKey) {
        pollRelayState(true);
      }
      if (state.logMode === 'ci' || state.ciRuns.some((r) => r.status !== 'completed')) {
        loadWorkflowRuns(true);
      }
    }, 5000);
  }

  function stopBackgroundPoller() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  async function loadAllData() {
    try {
      const [packFile, ovFile, relayFile, profilesFile] = await Promise.all([
        getRepoFile('pack/pack.json'),
        getRepoFile('pack/overrides.json').catch(() => ({ sha: null, text: '{}' })),
        getRepoFile('private/relay.json').catch(() => ({ sha: null, text: '{}' })),
        getRepoFile('private/profiles.json').catch(() => ({ sha: null, text: '{}' })),
      ]);
      state.pack = JSON.parse(packFile.text);
      state.packSha = packFile.sha;
      state.lastSavedModsSig = JSON.stringify({ mods: state.pack.mods || [], mode: state.pack.mode || 'merge' });
      state.overrides = JSON.parse(ovFile.text);
      state.overridesSha = ovFile.sha;
      state.dirtyPack = false;

      // Load browser-saved player profiles & merge any private GitHub backup (never stored on VPS!)
      state.profilesFileSha = profilesFile.sha;
      loadLocalProfiles();
      try {
        const ghProfs = JSON.parse(profilesFile.text || '{}');
        if (ghProfs && typeof ghProfs === 'object') mergeExternalProfiles(ghProfs);
      } catch (_) {}

      // Auto-load relay URL + Admin Key directly from private 5ivesaw/alib repo (already PAT-protected!)
      const privRelay = JSON.parse(relayFile.text || '{}');
      state.relay.fileSha = relayFile.sha;
      state.relay.url = String(privRelay.relay_url || state.overrides.relay_url || '').trim().replace(/\/+$/, '');
      state.relay.adminKey = String(privRelay.admin_key || '').trim();

      renderPackForm();
      renderOverridesForm();
      renderSavedProfiles();
      renderLiveMessages();
      await Promise.all([
        browseModrinth(),
        loadWorkflowRuns(false),
        loadRollbackHistory(),
        pollRelayState(true),
      ]);
    } catch (e) {
      toast(`Failed to load repo data: ${e.message}`, 'error');
    }
  }

  function isModInPack(slug) {
    if (state.browse.projectType === 'resourcepack') {
      return (state.pack?.resource_packs || []).some((r) => (typeof r === 'string' ? r : r.modrinth) === slug);
    }
    return (state.pack?.mods || []).some((m) => (typeof m === 'string' ? m : m.modrinth) === slug);
  }

  async function checkModCompatibility(slug, loader, mc, projectType = 'mod') {
    const key = `${projectType}:${slug}:${loader}:${mc}`;
    if (state.compatCache.has(key)) return state.compatCache.get(key);
    try {
      let url;
      if (projectType === 'resourcepack') {
        url = `${MODRINTH_API}/project/${encodeURIComponent(slug)}/version?game_versions=${encodeURIComponent(JSON.stringify([mc]))}`;
      } else {
        url = `${MODRINTH_API}/project/${encodeURIComponent(slug)}/version?loaders=${encodeURIComponent(JSON.stringify([loader]))}&game_versions=${encodeURIComponent(JSON.stringify([mc]))}`;
      }
      const res = await fetch(url);
      if (!res.ok) {
        const fail = { ok: false, version: null };
        state.compatCache.set(key, fail);
        return fail;
      }
      const arr = await res.json();
      const result = { ok: Array.isArray(arr) && arr.length > 0, version: (arr && arr[0]) || null };
      state.compatCache.set(key, result);
      return result;
    } catch (_) {
      return { ok: true, version: null };
    }
  }

  async function toggleModInPack(slug, title) {
    if (state.browse.projectType === 'resourcepack') {
      state.pack.resource_packs = state.pack.resource_packs || [];
      const idx = state.pack.resource_packs.findIndex((r) => (typeof r === 'string' ? r : r.modrinth) === slug);
      if (idx >= 0) {
        state.pack.resource_packs.splice(idx, 1);
        toast(`Removed resource pack ${title} from draft.`, 'info');
      } else {
        state.pack.resource_packs.push({ modrinth: slug, force_enable: true });
        toast(`Added resource pack ${title} (Force Enable ON) — click Save & Publish!`, 'success');
      }
      markDirty();
      renderPackForm();
      renderBrowseCards();
      return;
    }

    state.pack.mods = state.pack.mods || [];
    const idx = state.pack.mods.findIndex((m) => (typeof m === 'string' ? m : m.modrinth) === slug);
    if (idx >= 0) {
      state.pack.mods.splice(idx, 1);
      toast(`Removed ${title} from draft pack.`, 'info');
      markDirty();
      renderPackForm();
      renderBrowseCards();
      return;
    }

    const loader = $('pack-loader').value || 'fabric';
    const mc = $('pack-mc').value.trim() || '1.20.1';
    const compat = await checkModCompatibility(slug, loader, mc, 'mod');
    if (!compat.ok) {
      toast(`Blocked: "${title}" has no ${loader} ${mc} release (different loader/version only).`, 'error');
      return;
    }
    const reqDeps = (compat.version?.dependencies || []).filter((d) => d.dependency_type === 'required').length;
    state.pack.mods.push({ modrinth: slug, side: 'both', optional: false });
    toast(
      reqDeps > 0
        ? `Added ${title} (${loader} ${mc}; ${reqDeps} required dep(s) will auto-resolve on publish!)`
        : `Added ${title} (${loader} ${mc}) — click Save & Publish to deploy.`,
      'success'
    );
    markDirty();
    renderPackForm();
    renderBrowseCards();
  }

  // ==================== FULL MODRINTH DISCOVER BROWSER ====================
  async function browseModrinth() {
    const loader = $('pack-loader').value || 'fabric';
    const mc = $('pack-mc').value.trim() || '1.20.1';
    const pType = state.browse.projectType || 'mod';
    const facetsArr = pType === 'resourcepack'
      ? [[`versions:${mc}`], ['project_type:resourcepack']]
      : [[`categories:${loader}`], [`versions:${mc}`], ['project_type:mod']];
    if (state.browse.category && pType === 'mod') {
      facetsArr.push([`categories:${state.browse.category}`]);
    }
    $('search-filter-label').textContent = pType === 'resourcepack'
      ? `resourcepack · ${mc}`
      : `Strict: ${loader} · ${mc}`;
    $('category-chips').classList.toggle('hidden', pType === 'resourcepack');

    const offset = state.browse.page * PAGE_SIZE;
    const url = `${MODRINTH_API}/search?query=${encodeURIComponent(state.browse.query)}`
      + `&facets=${encodeURIComponent(JSON.stringify(facetsArr))}`
      + `&index=${encodeURIComponent(state.browse.sort)}`
      + `&limit=${PAGE_SIZE}&offset=${offset}`;

    const container = $('modrinth-results');
    container.innerHTML = '<div class="col-span-full flex justify-center py-10"><span class="loading loading-spinner loading-md"></span></div>';

    try {
      const res = await fetch(url);
      const data = await res.json();
      let hits = data.hits || [];
      // Strictly verify each mod actually has a matching loader + mc_version build
      // (Modrinth /search matches loader & version independently, which lets Forge-only 1.20.1 mods slip through!)
      if (pType === 'mod' && hits.length > 0) {
        const checks = await Promise.all(hits.map((h) => checkModCompatibility(h.slug, loader, mc, 'mod')));
        hits = hits.filter((_, i) => checks[i].ok);
      }
      state.browse.hits = hits;
      state.browse.totalHits = Number(data.total_hits || 0);
      renderBrowseCards();
    } catch (e) {
      container.innerHTML = `<div class="col-span-full text-xs text-error text-center py-8">Modrinth browse failed: ${escapeHtml(e.message)}</div>`;
    }
  }

  function renderBrowseCards() {
    const container = $('modrinth-results');
    const hits = state.browse.hits || [];
    container.innerHTML = '';

    const totalPages = Math.max(1, Math.ceil(state.browse.totalHits / PAGE_SIZE));
    $('page-indicator').textContent = `Page ${state.browse.page + 1} of ${totalPages} (${state.browse.totalHits.toLocaleString()} mods)`;
    $('btn-page-prev').disabled = state.browse.page <= 0;
    $('btn-page-next').disabled = (state.browse.page + 1) >= totalPages;

    if (hits.length === 0) {
      container.innerHTML = '<p class="col-span-full text-xs opacity-60 text-center py-8">No mods found for those filters.</p>';
      return;
    }

    hits.forEach((hit) => {
      const added = isModInPack(hit.slug);
      const banner = hit.featured_gallery || (Array.isArray(hit.gallery) && hit.gallery[0]) || '';
      const cats = (hit.display_categories || hit.categories || []).slice(0, 3);

      const card = document.createElement('div');
      card.className = 'card card-compact bg-base-200/70 border border-base-300 overflow-hidden hover:border-primary/60 transition-colors';

      const bannerHtml = banner
        ? `<figure class="h-28 w-full bg-base-300 overflow-hidden cursor-pointer mod-open-detail">
             <img src="${escapeHtml(banner)}" alt="" class="w-full h-full object-cover" loading="lazy" />
           </figure>`
        : '';

      const iconHtml = hit.icon_url
        ? `<img src="${escapeHtml(hit.icon_url)}" alt="" class="w-11 h-11 rounded-lg object-cover bg-base-300 shrink-0 cursor-pointer mod-open-detail" loading="lazy" />`
        : `<div class="w-11 h-11 rounded-lg bg-base-300 shrink-0 flex items-center justify-center font-bold text-sm">${escapeHtml((hit.title || '?')[0])}</div>`;

      card.innerHTML = `
        ${bannerHtml}
        <div class="card-body p-3 gap-2">
          <div class="flex items-start gap-2.5">
            ${iconHtml}
            <div class="flex-1 min-w-0">
              <h3 class="font-semibold text-sm leading-tight truncate cursor-pointer hover:text-primary mod-open-detail" title="${escapeHtml(hit.title)}">${escapeHtml(hit.title)}</h3>
              <div class="text-[11px] opacity-65 truncate">by ${escapeHtml(hit.author || 'unknown')} · ${formatCompact(hit.downloads)} dl · ${formatCompact(hit.follows)} ★</div>
            </div>
          </div>
          <p class="text-xs opacity-80 line-clamp-2 min-h-[2rem]">${escapeHtml(hit.description || '')}</p>
          <div class="flex flex-wrap gap-1">
            ${state.browse.projectType === 'mod'
              ? `<span class="badge badge-xs badge-success badge-outline">✓ ${escapeHtml($('pack-loader').value || 'fabric')} ${escapeHtml($('pack-mc').value.trim() || '1.20.1')}</span>`
              : `<span class="badge badge-xs badge-accent badge-outline">Resource Pack</span>`}
            ${cats.map((c) => `<span class="badge badge-xs badge-ghost">${escapeHtml(c)}</span>`).join('')}
          </div>
          <div class="card-actions justify-between items-center pt-1 mt-auto">
            <button type="button" class="btn btn-xs btn-ghost mod-open-detail">Details</button>
            <button type="button" class="btn btn-xs ${added ? 'btn-success btn-outline' : 'btn-primary'} mod-toggle-btn">
              ${added ? '✓ Installed (Remove)' : '+ Install'}
            </button>
          </div>
        </div>
      `;

      card.querySelectorAll('.mod-open-detail').forEach((el) => {
        el.addEventListener('click', () => openModDetailModal(hit));
      });
      card.querySelector('.mod-toggle-btn').addEventListener('click', () => {
        toggleModInPack(hit.slug, hit.title);
      });
      container.appendChild(card);
    });
  }

  async function openModDetailModal(hit) {
    const modal = $('mod-detail-modal');
    const body = $('mod-detail-body');
    body.innerHTML = '<div class="flex justify-center py-8"><span class="loading loading-spinner loading-md"></span></div>';
    modal.showModal();

    try {
      const res = await fetch(`${MODRINTH_API}/project/${encodeURIComponent(hit.slug)}`);
      const proj = await res.json();
      const gallery = (proj.gallery || []).slice(0, 4);
      const added = isModInPack(hit.slug);

      body.innerHTML = `
        <div class="flex items-center gap-3 pr-6">
          ${proj.icon_url ? `<img src="${escapeHtml(proj.icon_url)}" class="w-14 h-14 rounded-xl bg-base-300 object-cover" />` : ''}
          <div class="min-w-0 flex-1">
            <h3 class="font-bold text-lg leading-tight">${escapeHtml(proj.title || hit.title)}</h3>
            <p class="text-xs opacity-70">${escapeHtml(proj.slug)} · Client: <b>${escapeHtml(proj.client_side)}</b> · Server: <b>${escapeHtml(proj.server_side)}</b> · ${formatCompact(proj.downloads)} downloads</p>
          </div>
        </div>
        <p class="text-sm opacity-90">${escapeHtml(proj.description || '')}</p>
        ${gallery.length ? `
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            ${gallery.map((g) => `<img src="${escapeHtml(g.url)}" alt="${escapeHtml(g.title || '')}" class="w-full h-36 object-cover rounded-lg border border-base-300" loading="lazy" />`).join('')}
          </div>
        ` : ''}
        <div class="flex flex-wrap gap-1.5">
          ${(proj.categories || []).map((c) => `<span class="badge badge-sm badge-ghost">${escapeHtml(c)}</span>`).join('')}
        </div>
        <div class="modal-action mt-2">
          <a href="https://modrinth.com/mod/${encodeURIComponent(proj.slug)}" target="_blank" rel="noopener" class="btn btn-sm btn-ghost">Open on Modrinth ↗</a>
          <button id="modal-install-btn" type="button" class="btn btn-sm ${added ? 'btn-error btn-outline' : 'btn-primary'}">
            ${added ? 'Remove from Pack' : 'Install into Pack'}
          </button>
        </div>
      `;

      $('modal-install-btn').addEventListener('click', async () => {
        await toggleModInPack(hit.slug, proj.title || hit.title);
        modal.close();
      });
    } catch (e) {
      body.innerHTML = `<p class="text-xs text-error">Could not load mod details: ${escapeHtml(e.message)}</p>`;
    }
  }

  // ==================== PACK FORM ====================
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
    $('search-filter-label').textContent = state.browse.projectType === 'resourcepack'
      ? `resourcepack · ${p.mc_version || '1.20.1'}`
      : `Strict: ${p.loader || 'fabric'} · ${p.mc_version || '1.20.1'}`;
    $('pack-dirty-badge').classList.toggle('hidden', !state.dirtyPack);
    syncOwnerControls();

    const mods = Array.isArray(p.mods) ? p.mods : [];
    $('pack-mod-count').textContent = String(mods.length);

    const tbody = $('pack-mods-tbody');
    tbody.innerHTML = '';
    if (mods.length === 0) {
      tbody.innerHTML = '<tr><td colspan="3" class="text-center text-xs opacity-60 py-5">No mods in pack yet.</td></tr>';
    } else {
      mods.forEach((rawMod, idx) => {
        const mod = typeof rawMod === 'string' ? { modrinth: rawMod, side: 'both' } : rawMod;
        const tr = document.createElement('tr');
        let badge = 'mr';
        let label = mod.modrinth || '';
        if (mod.url) { badge = 'url'; label = mod.url; }
        else if (mod.custom) { badge = 'jar'; label = mod.custom; }

        const tdName = document.createElement('td');
        tdName.className = 'max-w-[140px] truncate';
        tdName.innerHTML = `<span class="badge badge-xs badge-ghost mr-1">${badge}</span><span class="font-mono text-[11px]" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;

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

        const tdAct = document.createElement('td');
        tdAct.className = 'text-right';
        const del = document.createElement('button');
        del.className = 'btn btn-ghost btn-xs text-error px-1';
        del.textContent = '✕';
        del.addEventListener('click', () => {
          state.pack.mods.splice(idx, 1);
          markDirty();
          renderPackForm();
          renderBrowseCards();
        });
        tdAct.appendChild(del);

        tr.append(tdName, tdSide, tdAct);
        tbody.appendChild(tr);
      });
    }

    // Render Active Resource Packs table
    const rps = Array.isArray(p.resource_packs) ? p.resource_packs : [];
    $('pack-rp-count').textContent = String(rps.length);
    const rpTbody = $('pack-rps-tbody');
    rpTbody.innerHTML = '';
    if (rps.length === 0) {
      rpTbody.innerHTML = '<tr><td colspan="3" class="text-center text-xs opacity-60 py-3">No resource packs added.</td></tr>';
    } else {
      rps.forEach((rawRp, idx) => {
        const rp = typeof rawRp === 'string' ? { modrinth: rawRp, force_enable: false } : rawRp;
        const tr = document.createElement('tr');
        let badge = 'mr';
        let label = rp.modrinth || '';
        if (rp.url) { badge = 'url'; label = rp.url; }
        else if (rp.custom) { badge = 'zip'; label = rp.custom; }

        const tdName = document.createElement('td');
        tdName.className = 'max-w-[140px] truncate';
        tdName.innerHTML = `<span class="badge badge-xs badge-ghost mr-1">${badge}</span><span class="font-mono text-[11px]" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;

        const tdForce = document.createElement('td');
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.className = 'toggle toggle-xs toggle-accent';
        chk.checked = Boolean(rp.force_enable);
        chk.title = 'Force-enable this pack live on all clients';
        chk.addEventListener('change', () => {
          state.pack.resource_packs[idx] = { ...rp, force_enable: chk.checked };
          markDirty();
        });
        tdForce.appendChild(chk);

        const tdAct = document.createElement('td');
        tdAct.className = 'text-right';
        const del = document.createElement('button');
        del.className = 'btn btn-ghost btn-xs text-error px-1';
        del.textContent = '✕';
        del.addEventListener('click', () => {
          state.pack.resource_packs.splice(idx, 1);
          markDirty();
          renderPackForm();
          renderBrowseCards();
        });
        tdAct.appendChild(del);

        tr.append(tdName, tdForce, tdAct);
        rpTbody.appendChild(tr);
      });
    }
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
      .split(',').map((s) => s.trim()).filter(Boolean);
    state.pack.owner_username = ($('pack-owner-select')?.value || '').trim();
  }

  // ==================== OWNER (REFERENCE CLIENT) & MIRROR ====================
  function findOwnerClient() {
    const owner = (state.pack?.owner_username || '').trim().toLowerCase();
    if (!owner) return null;
    return (state.relay.users || []).find((u) => (u.username || '').toLowerCase() === owner) || null;
  }

  function syncOwnerControls() {
    const sel = $('pack-owner-select');
    if (!sel) return;
    const owner = (state.pack?.owner_username || '').trim();
    const users = state.relay.users || [];

    const seen = new Set();
    sel.innerHTML = '<option value="">(None — Manual)</option>';
    if (owner) {
      const match = users.find((u) => (u.username || '').toLowerCase() === owner.toLowerCase());
      const opt = document.createElement('option');
      opt.value = match ? match.username : owner;
      opt.textContent = match
        ? `★ ${match.username} (${match.loader || 'fabric'} ${match.mc_version || '1.20.1'})`
        : `★ ${owner} (offline)`;
      sel.appendChild(opt);
      seen.add(owner.toLowerCase());
    }
    users.forEach((u) => {
      const low = (u.username || '').toLowerCase();
      if (!low || seen.has(low)) return;
      seen.add(low);
      const opt = document.createElement('option');
      opt.value = u.username;
      opt.textContent = `${u.username} (${u.loader || 'fabric'} ${u.mc_version || '1.20.1'}${u.online ? '' : ', idle'})`;
      sel.appendChild(opt);
    });
    if (owner) {
      const matchedOpt = [...sel.options].find((o) => o.value.toLowerCase() === owner.toLowerCase());
      if (matchedOpt) sel.value = matchedOpt.value;
    }

    const ownerUser = findOwnerClient();
    const badge = $('owner-status-badge');
    const pill = $('owner-filter-pill');
    const mirrorBtn = $('btn-mirror-owner');

    if (!owner) {
      badge.className = 'badge badge-xs badge-ghost';
      badge.textContent = 'Not set';
      if (pill) pill.classList.add('hidden');
      if (mirrorBtn) mirrorBtn.disabled = true;
    } else if (ownerUser) {
      const ldr = ownerUser.loader || 'fabric';
      const mc = ownerUser.mc_version || '1.20.1';
      badge.className = ownerUser.online ? 'badge badge-xs badge-success' : 'badge badge-xs badge-warning';
      badge.textContent = `${ldr} ${mc}`;
      if (pill) {
        pill.textContent = `★ Owner: ${ownerUser.username}`;
        pill.classList.remove('hidden');
      }
      if (mirrorBtn) mirrorBtn.disabled = false;
    } else {
      badge.className = 'badge badge-xs badge-ghost';
      badge.textContent = 'Offline';
      if (pill) {
        pill.textContent = `★ Owner: ${owner}`;
        pill.classList.remove('hidden');
      }
      if (mirrorBtn) mirrorBtn.disabled = true;
    }
  }

  function applyOwnerDefaults(triggerBrowse = false) {
    const ownerUser = findOwnerClient();
    if (!ownerUser || !state.pack) return;
    const ldr = (ownerUser.loader || 'fabric').toLowerCase();
    const mc = (ownerUser.mc_version || '').trim();
    let changed = false;

    const loaderEl = $('pack-loader');
    if (ldr && [...loaderEl.options].some((o) => o.value === ldr) && state.pack.loader !== ldr) {
      state.pack.loader = ldr;
      loaderEl.value = ldr;
      changed = true;
    }
    if (mc && state.pack.mc_version !== mc) {
      state.pack.mc_version = mc;
      $('pack-mc').value = mc;
      changed = true;
    }
    if (changed) {
      $('search-filter-label').textContent = state.browse.projectType === 'resourcepack'
        ? `resourcepack · ${state.pack.mc_version}`
        : `Strict: ${state.pack.loader} · ${state.pack.mc_version}`;
      if (triggerBrowse) {
        state.browse.page = 0;
        browseModrinth();
      }
    }
  }

  function setPackOwner(username) {
    if (!state.pack) return;
    const clean = (username || '').trim();
    state.pack.owner_username = clean;
    markDirty();
    syncOwnerControls();
    applyOwnerDefaults(true);
    renderLiveUsers();
    if (clean) {
      const ownerUser = findOwnerClient();
      const info = ownerUser ? ` (${ownerUser.loader || 'fabric'} ${ownerUser.mc_version || '1.20.1'})` : '';
      toast(`Owner set to ${clean}${info}! Loader & Modrinth filter now default to them.`, 'success');
    } else {
      toast('Cleared Owner reference client.', 'info');
    }
  }

  async function mirrorFromOwner() {
    const ownerUser = findOwnerClient();
    if (!ownerUser) {
      toast('Owner must be online in Minecraft to mirror their mods & packs.', 'error');
      return;
    }
    const btn = $('btn-mirror-owner');
    if (btn) btn.disabled = true;
    try {
      const modHashMap = {
        ...(ownerUser.synced_cache_hashes || {}),
        ...(ownerUser.mods_folder_hashes || {}),
      };
      const rpHashMap = { ...(ownerUser.resourcepacks_folder_hashes || {}) };
      const modHashes = [...new Set(Object.values(modHashMap).filter(Boolean))];
      const rpHashes = [...new Set(Object.values(rpHashMap).filter(Boolean))];
      const allHashes = [...new Set([...modHashes, ...rpHashes])];

      if (allHashes.length === 0) {
        toast(`Owner ${ownerUser.username} hasn't reported mod hashes yet (make sure they are running the latest alib-1.0.0.jar!).`, 'error');
        return;
      }

      // Batch lookup SHA-1 hashes directly on Modrinth API
      const vfRes = await fetch(`${MODRINTH_API}/version_files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes: allHashes, algorithm: 'sha1' }),
      });
      if (!vfRes.ok) throw new Error(`Modrinth hash lookup HTTP ${vfRes.status}`);
      const hashToVer = await vfRes.json();

      const projectIds = [...new Set(Object.values(hashToVer).map((v) => v.project_id).filter(Boolean))];
      const projMap = new Map();
      if (projectIds.length > 0) {
        const pRes = await fetch(`${MODRINTH_API}/projects?ids=${encodeURIComponent(JSON.stringify(projectIds))}`);
        if (pRes.ok) {
          const projs = await pRes.json();
          projs.forEach((p) => projMap.set(p.id, p));
        }
      }

      const nextMods = [];
      const seenModSlugs = new Set();
      const unmatchedModFiles = [];
      for (const [fname, sha1] of Object.entries(modHashMap)) {
        const ver = hashToVer[sha1];
        const proj = ver ? projMap.get(ver.project_id) : null;
        if (proj && proj.slug) {
          if (!seenModSlugs.has(proj.slug)) {
            seenModSlugs.add(proj.slug);
            nextMods.push({ modrinth: proj.slug, side: 'both', optional: false });
          }
        } else if (!/^[0-9a-f]{12}\.jar$/i.test(fname)) {
          unmatchedModFiles.push(fname);
        }
      }

      const enabledRpSet = new Set(ownerUser.resource_packs || []);
      const nextRps = [];
      const seenRpSlugs = new Set();
      const unmatchedRpFiles = [];
      for (const [fname, sha1] of Object.entries(rpHashMap)) {
        const ver = hashToVer[sha1];
        const proj = ver ? projMap.get(ver.project_id) : null;
        const isForce = enabledRpSet.has(`file/${fname}`);
        if (proj && proj.slug) {
          if (!seenRpSlugs.has(proj.slug)) {
            seenRpSlugs.add(proj.slug);
            nextRps.push({ modrinth: proj.slug, force_enable: isForce });
          }
        } else if (!/^rp-[0-9a-f]{12}\.zip$/i.test(fname)) {
          unmatchedRpFiles.push(fname);
        }
      }

      // Apply Owner's exact loader, MC version, mods, and resource packs
      state.pack.loader = (ownerUser.loader || 'fabric').toLowerCase();
      state.pack.mc_version = (ownerUser.mc_version || '1.20.1').trim();
      state.pack.mods = nextMods;
      state.pack.resource_packs = nextRps;
      markDirty();
      renderPackForm();
      browseModrinth();

      let summary = `Mirrored ${nextMods.length} mod(s) & ${nextRps.length} resource pack(s) from ${ownerUser.username} (${state.pack.loader} ${state.pack.mc_version}) — click Save & Publish!`;
      if (unmatchedModFiles.length || unmatchedRpFiles.length) {
        const extras = [...unmatchedModFiles, ...unmatchedRpFiles].join(', ');
        summary += ` Note: non-Modrinth local file(s) need manual upload: ${extras}`;
      }
      toast(summary, 'success');
    } catch (e) {
      toast(`Mirror from Owner failed: ${e.message}`, 'error');
    } finally {
      if (btn) btn.disabled = !findOwnerClient();
    }
  }

  async function savePack() {
    syncPackInputsToState();
    const newModsSig = JSON.stringify({ mods: state.pack.mods || [], mode: state.pack.mode || 'merge' });
    const needsFullRelaunch = newModsSig !== state.lastSavedModsSig;
    state.pack.pack_version = Number(state.pack.pack_version || 0) + 1;
    const btn = $('btn-save-pack');
    btn.disabled = true;
    try {
      const res = await putRepoFile(
        'pack/pack.json',
        b64EncodeUtf8(JSON.stringify(state.pack, null, 2) + '\n'),
        `pack: update v${state.pack.pack_version} (${(state.pack.mods || []).length} mods, ${(state.pack.resource_packs || []).length} rps)`,
        state.packSha
      );
      state.packSha = res.content.sha;
      state.lastSavedModsSig = newModsSig;
      state.dirtyPack = false;
      renderPackForm();
      toast(
        needsFullRelaunch
          ? `Committed pack v${state.pack.pack_version}! Watching CI & seamlessly reloading clients when ready...`
          : `Committed pack v${state.pack.pack_version} (resource packs only)! Watching CI & applying LIVE with zero restart...`,
        'success'
      );
      watchPublishAndAutoReload(state.pack.pack_version, needsFullRelaunch);
      setTimeout(() => loadWorkflowRuns(false), 2500);
    } catch (e) {
      toast(`Save failed: ${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function uploadCustomJar(file) {
    const isJar = file && file.name.toLowerCase().endsWith('.jar');
    const isZip = file && file.name.toLowerCase().endsWith('.zip');
    if (!isJar && !isZip) {
      toast('Please choose a .jar (mod) or .zip (resource pack) file.', 'error');
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      toast('File exceeds 25 MB browser API limit. Use a direct URL or git push.', 'error');
      return;
    }
    const prog = $('upload-progress');
    prog.classList.remove('hidden');
    prog.textContent = `Uploading ${file.name}...`;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      const targetPath = isZip ? `pack/resourcepacks/${file.name}` : `pack/custom/${file.name}`;
      let existingSha = null;
      try {
        existingSha = (await ghApi(`/repos/${state.repo}/contents/${targetPath}`)).sha;
      } catch (_) {}

      await putRepoFile(targetPath, btoa(bin), `pack: upload ${file.name}`, existingSha);
      if (isZip) {
        state.pack.resource_packs = state.pack.resource_packs || [];
        if (!state.pack.resource_packs.some((r) => r.custom === file.name)) {
          state.pack.resource_packs.push({ custom: file.name, force_enable: true });
          markDirty();
          renderPackForm();
        }
        toast(`Uploaded resource pack ${file.name}! Click Save & Publish to apply live.`, 'success');
      } else {
        state.pack.mods = state.pack.mods || [];
        if (!state.pack.mods.some((m) => m.custom === file.name)) {
          state.pack.mods.push({ custom: file.name, side: 'both', optional: false });
          markDirty();
          renderPackForm();
        }
        toast(`Uploaded ${file.name}! Click Save & Publish to deploy.`, 'success');
      }
    } catch (e) {
      toast(`Upload failed: ${e.message}`, 'error');
    } finally {
      prog.classList.add('hidden');
    }
  }

  // ==================== LIVE RELAY: USERS, LOGS & TWO-WAY TOASTS ====================
  async function relayFetch(path, opts = {}) {
    if (!state.relay.url || !state.relay.adminKey) {
      throw new Error('Relay URL and Admin Key are required');
    }
    const res = await fetch(`${state.relay.url}${path}`, {
      ...opts,
      headers: {
        'X-Admin-Key': state.relay.adminKey,
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j.error) msg = j.error;
      } catch (_) {}
      throw new Error(msg);
    }
    return res.json();
  }

  async function pollRelayState(silent = false) {
    try {
      const data = await relayFetch('/api/admin/state');
      state.relay.connected = true;
      state.relay.users = data.users || [];
      state.relay.messages = data.messages || [];
      state.relay.logs = data.logs || [];
      state.relay.chats = data.chats || [];

      ingestRelayIntoProfiles(state.relay.users, state.relay.chats);

      $('relay-status-badge').className = 'badge badge-xs badge-success';
      $('relay-status-badge').textContent = 'Connected';
      const syncEl = $('relay-last-sync');
      if (syncEl) syncEl.textContent = `Updated ${new Date().toLocaleTimeString()}`;
      renderLiveUsers();
      renderSavedProfiles();
      syncOwnerControls();
      applyOwnerDefaults(true);
      renderLiveMessages();
      if (state.logMode === 'client' || state.logMode === 'chat') renderLiveLogs();
      if (state.activeProfileUser && $('player-profile-modal')?.open) {
        renderPlayerProfileModal(state.activeProfileUser, false);
      }
      if (!silent) toast('Live status refreshed!', 'success');
    } catch (e) {
      state.relay.connected = false;
      $('relay-status-badge').className = 'badge badge-xs badge-error';
      $('relay-status-badge').textContent = `Offline (${e.message})`;
      if (!silent) toast(`Relay error: ${e.message}`, 'error');
    }
  }

  function renderLiveUsers() {
    const users = state.relay.users || [];
    const onlineCount = users.filter((u) => u.online).length;
    $('live-user-count').textContent = String(onlineCount);
    $('header-online-count').textContent = `${onlineCount} online`;

    // Sync target dropdown while keeping current selection
    const sel = $('toast-target');
    const prevVal = sel.value;
    sel.innerHTML = '<option value="all">Everyone Online</option>';
    users.forEach((u) => {
      const opt = document.createElement('option');
      opt.value = u.username;
      opt.textContent = `${u.username}${u.online ? '' : ' (idle)'}`;
      sel.appendChild(opt);
    });
    if ([...sel.options].some((o) => o.value === prevVal)) sel.value = prevVal;

    const list = $('live-users-list');
    list.innerHTML = '';
    if (users.length === 0) {
      list.innerHTML = '<p class="text-xs opacity-60 py-4 text-center">No players connected yet.</p>';
      return;
    }

    users.forEach((u) => {
      const loadedMods = Array.isArray(u.loaded_mods) ? u.loaded_mods : [];
      const modsFolder = Array.isArray(u.mods_folder) ? u.mods_folder : [];
      const syncedCache = Array.isArray(u.synced_cache) ? u.synced_cache : [];
      const resPacks = Array.isArray(u.resource_packs) ? u.resource_packs : [];
      const rpFolder = Array.isArray(u.resourcepacks_folder) ? u.resourcepacks_folder : [];
      const ago = Math.max(0, Math.round((Date.now() - u.last_seen_ms) / 1000));
      const isOpen = state.openInspectClients.has(u.client_id);
      const isOwner = (state.pack?.owner_username || '').trim().toLowerCase() === (u.username || '').toLowerCase();
      const coordsTxt = u.coords ? `${u.dimension || 'World'} (${u.coords.x}, ${u.coords.y}, ${u.coords.z})` : '';
      const vitalTxt = u.health != null ? ` · ❤ ${u.health}/${u.max_health || 20}${u.gamemode ? ` · ${u.gamemode}` : ''}` : '';

      const card = document.createElement('div');
      card.className = `p-2.5 rounded-lg bg-base-200 border ${isOwner ? 'border-warning/70' : 'border-base-300'} flex flex-col gap-2`;
      card.innerHTML = `
        <div class="flex items-center gap-2.5">
          <img src="https://mc-heads.net/avatar/${encodeURIComponent(u.username)}/32" alt="" class="w-8 h-8 rounded bg-base-300 shrink-0 cursor-pointer profile-btn" loading="lazy" />
          <div class="flex-1 min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="w-2 h-2 rounded-full ${u.online ? 'bg-success' : 'bg-base-content/30'}"></span>
              <span class="text-xs font-semibold truncate cursor-pointer hover:text-primary profile-btn">${escapeHtml(u.username)}</span>
              ${isOwner ? '<span class="badge badge-xs badge-warning">★ Owner</span>' : ''}
              <span class="badge badge-xs badge-primary badge-outline">${escapeHtml(u.loader || 'fabric')} ${escapeHtml(u.mc_version || '1.20.1')}</span>
              <span class="badge badge-xs badge-ghost">v${u.pack_version} · ${escapeHtml(u.sync_mode || '?')}</span>
              <span class="badge badge-xs badge-success badge-outline">${loadedMods.length} mods</span>
            </div>
            <div class="text-[11px] opacity-65 truncate">
              ${escapeHtml(u.server || u.screen || 'In-Game')} · ${u.fps || 0} FPS · ${u.mem_used_mb || 0}/${u.mem_max_mb || 0} MB · ${escapeHtml(u.os || '')} · ${ago}s ago
            </div>
            ${coordsTxt ? `<div class="text-[11px] text-info/90 font-mono truncate">${escapeHtml(coordsTxt)}${escapeHtml(vitalTxt)}</div>` : ''}
          </div>
          <div class="flex gap-1 shrink-0">
            <button class="btn btn-xs btn-info btn-outline profile-btn" title="Open saved Player Profile & Chat Logs">Profile</button>
            <button class="btn btn-xs ${isOwner ? 'btn-warning' : 'btn-ghost'} owner-btn" title="${isOwner ? 'Unset Owner' : 'Set as Owner (defaults loader, MC ver & mods)'}">${isOwner ? '★' : '☆'}</button>
            ${isOwner ? '<button class="btn btn-xs btn-warning btn-outline mirror-btn" title="Mirror Owner\'s exact mods & loader into pack">Mirror</button>' : ''}
            <button class="btn btn-xs btn-ghost msg-btn" title="Send toast message">Msg</button>
            <button class="btn btn-xs btn-ghost reload-btn" title="Trigger seamless reload on this player">↻</button>
          </div>
        </div>
        <details class="inspect-details text-[11px] bg-base-100/70 rounded border border-base-300 px-2.5 py-1.5" ${isOpen ? 'open' : ''}>
          <summary class="cursor-pointer select-none font-medium opacity-80">
            Inspect Client (Loaded: ${loadedMods.length} · mods/: ${modsFolder.length} · Cache: ${syncedCache.length} · Packs: ${resPacks.length})
          </summary>
          <div class="mt-2 flex flex-col gap-2">
            <div>
              <div class="text-[10px] uppercase tracking-wide opacity-55 mb-1">Active Loaded Mods</div>
              <div class="flex flex-wrap gap-1">
                ${loadedMods.length ? loadedMods.map((m) => `<span class="badge badge-xs badge-success badge-outline font-mono">${escapeHtml(m)}</span>`).join('') : '<span class="opacity-50">None reported yet</span>'}
              </div>
            </div>
            <div>
              <div class="text-[10px] uppercase tracking-wide opacity-55 mb-1">Files in Client mods/ Folder</div>
              <div class="flex flex-wrap gap-1">
                ${modsFolder.length ? modsFolder.map((f) => `<span class="badge badge-xs badge-ghost font-mono">${escapeHtml(f)}</span>`).join('') : '<span class="opacity-50">Empty</span>'}
              </div>
            </div>
            <div>
              <div class="text-[10px] uppercase tracking-wide opacity-55 mb-1">Enabled Resource Packs</div>
              <div class="flex flex-wrap gap-1">
                ${resPacks.length ? resPacks.map((r) => `<span class="badge badge-xs badge-info badge-outline font-mono">${escapeHtml(r)}</span>`).join('') : '<span class="opacity-50">Vanilla only</span>'}
              </div>
            </div>
            <div>
              <div class="text-[10px] uppercase tracking-wide opacity-55 mb-1">Files in resourcepacks/ Folder</div>
              <div class="flex flex-wrap gap-1">
                ${rpFolder.length ? rpFolder.map((f) => `<span class="badge badge-xs badge-ghost font-mono">${escapeHtml(f)}</span>`).join('') : '<span class="opacity-50">None</span>'}
              </div>
            </div>
            <div class="text-[10px] opacity-60">
              Java ${escapeHtml(u.java || '?')} · Hidden synced cache (.cache/alib/rt/): ${syncedCache.length} jar(s)
            </div>
          </div>
        </details>
      `;
      const detailsEl = card.querySelector('.inspect-details');
      detailsEl.addEventListener('toggle', () => {
        if (detailsEl.open) state.openInspectClients.add(u.client_id);
        else state.openInspectClients.delete(u.client_id);
      });
      card.querySelectorAll('.profile-btn').forEach((el) => {
        el.addEventListener('click', () => openPlayerProfile(u.username));
      });
      card.querySelector('.owner-btn').addEventListener('click', () => {
        setPackOwner(isOwner ? '' : u.username);
      });
      const mirrorBtn = card.querySelector('.mirror-btn');
      if (mirrorBtn) {
        mirrorBtn.addEventListener('click', () => mirrorFromOwner());
      }
      card.querySelector('.msg-btn').addEventListener('click', () => {
        $('toast-target').value = u.username;
        $('toast-body').focus();
      });
      card.querySelector('.reload-btn').addEventListener('click', () => sendRelayCommand('relaunch', u.username));
      list.appendChild(card);
    });
  }

  function loadBrowserMessageHistory() {
    try {
      const raw = localStorage.getItem(MSG_HISTORY_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (_) {
      return [];
    }
  }

  function mergeAndSaveBrowserMessages(liveMsgs) {
    const map = new Map();
    loadBrowserMessageHistory().forEach((m) => map.set(`${m.ts}-${m.title}-${m.body}`, m));
    liveMsgs.forEach((m) => map.set(`${m.ts}-${m.title}-${m.body}`, m));
    const merged = Array.from(map.values())
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, 100);
    try {
      localStorage.setItem(MSG_HISTORY_KEY, JSON.stringify(merged));
    } catch (_) {}
    return merged;
  }

  function renderLiveMessages() {
    const liveToasts = (state.relay.messages || []).filter((m) => m.kind !== 'command' && m.kind !== 'overrides_push');
    const msgs = mergeAndSaveBrowserMessages(liveToasts);
    const wrap = $('live-messages-list');
    wrap.innerHTML = '';
    if (msgs.length === 0) {
      wrap.innerHTML = '<p class="text-xs opacity-60 py-4 text-center">No notifications sent yet.</p>';
      return;
    }
    msgs.forEach((m) => {
      const card = document.createElement('div');
      card.className = 'p-2.5 rounded-lg bg-base-200 border border-base-300 flex flex-col gap-1.5';
      const repliesHtml = (m.replies || []).map((r) => `
        <div class="flex items-start gap-2 pl-3 border-l-2 border-primary/60 mt-1">
          <img src="https://mc-heads.net/avatar/${encodeURIComponent(r.username)}/20" class="w-5 h-5 rounded shrink-0 mt-0.5" />
          <div class="text-xs min-w-0">
            <span class="font-semibold text-primary">${escapeHtml(r.username)}:</span>
            <span>${escapeHtml(r.text)}</span>
            <span class="text-[10px] opacity-50 ml-1">${new Date(r.ts).toLocaleTimeString()}</span>
          </div>
        </div>
      `).join('');

      card.innerHTML = `
        <div class="flex items-center justify-between gap-2 text-[11px]">
          <span class="font-semibold text-warning">${escapeHtml(m.title)}</span>
          <span class="opacity-60">→ ${escapeHtml(m.target)} · ${new Date(m.ts).toLocaleTimeString()}</span>
        </div>
        <div class="text-xs">${escapeHtml(m.body)}</div>
        ${repliesHtml}
      `;
      wrap.appendChild(card);
    });
  }

  // ==================== SAVED PLAYER PROFILES & MODERATOR INSPECTOR ====================
  function loadLocalProfiles() {
    try {
      const raw = localStorage.getItem(PROFILES_KEY);
      state.profiles = raw ? JSON.parse(raw) : {};
    } catch (_) {
      state.profiles = {};
    }
  }

  function saveLocalProfiles() {
    try {
      localStorage.setItem(PROFILES_KEY, JSON.stringify(state.profiles));
    } catch (_) {}
  }

  function mergeExternalProfiles(ext) {
    Object.entries(ext).forEach(([k, p]) => {
      if (!p || !p.username) return;
      const key = k.toLowerCase();
      const cur = state.profiles[key];
      if (!cur) {
        state.profiles[key] = p;
        return;
      }
      const chatMap = new Map();
      (cur.chats || []).forEach((c) => chatMap.set(`${c.ts}|${c.message}`, c));
      (p.chats || []).forEach((c) => chatMap.set(`${c.ts}|${c.message}`, c));
      cur.chats = Array.from(chatMap.values()).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 200);
      const srvSet = new Map();
      (cur.servers || []).forEach((s) => srvSet.set(s.address, s));
      (p.servers || []).forEach((s) => {
        const prev = srvSet.get(s.address);
        if (!prev || (s.last_seen || 0) > (prev.last_seen || 0)) srvSet.set(s.address, s);
      });
      cur.servers = Array.from(srvSet.values()).sort((a, b) => (b.last_seen || 0) - (a.last_seen || 0)).slice(0, 30);
      cur.first_seen = Math.min(cur.first_seen || Date.now(), p.first_seen || Date.now());
      cur.last_seen = Math.max(cur.last_seen || 0, p.last_seen || 0);
      if (!cur.uuid && p.uuid) cur.uuid = p.uuid;
    });
    saveLocalProfiles();
  }

  function ingestRelayIntoProfiles(users, chats) {
    let changed = false;
    (users || []).forEach((u) => {
      if (!u.username) return;
      const key = u.username.toLowerCase();
      let p = state.profiles[key];
      if (!p) {
        p = {
          username: u.username,
          uuid: u.uuid || '',
          first_seen: u.last_seen_ms || Date.now(),
          last_seen: u.last_seen_ms || Date.now(),
          servers: [],
          chats: [],
        };
        state.profiles[key] = p;
      }
      p.username = u.username;
      if (u.uuid) p.uuid = u.uuid;
      p.last_seen = Math.max(p.last_seen || 0, u.last_seen_ms || Date.now());
      p.last_state = {
        loader: u.loader || 'fabric',
        mc_version: u.mc_version || '1.20.1',
        pack_version: u.pack_version,
        sync_mode: u.sync_mode,
        screen: u.screen,
        server: u.server || '',
        dimension: u.dimension || '',
        coords: u.coords || null,
        health: u.health,
        max_health: u.max_health,
        food: u.food,
        gamemode: u.gamemode || '',
        held_item: u.held_item || '',
        session_start_ms: u.session_start_ms || 0,
        os: u.os || '',
        java: u.java || '',
        fps: u.fps || 0,
        mem_used_mb: u.mem_used_mb || 0,
        mem_max_mb: u.mem_max_mb || 0,
        loaded_mods: u.loaded_mods || [],
        mods_folder: u.mods_folder || [],
        resource_packs: u.resource_packs || [],
      };
      if (u.server) {
        p.servers = p.servers || [];
        const existing = p.servers.find((s) => s.address === u.server);
        if (existing) {
          existing.last_seen = p.last_seen;
        } else {
          p.servers.unshift({ address: u.server, last_seen: p.last_seen });
          if (p.servers.length > 30) p.servers.pop();
        }
      }
      changed = true;
    });

    (chats || []).forEach((c) => {
      if (!c.username || !c.message) return;
      const key = c.username.toLowerCase();
      let p = state.profiles[key];
      if (!p) {
        p = {
          username: c.username,
          uuid: c.uuid || '',
          first_seen: c.ts || Date.now(),
          last_seen: c.ts || Date.now(),
          servers: [],
          chats: [],
        };
        state.profiles[key] = p;
      }
      p.chats = p.chats || [];
      const sig = `${c.ts}|${c.message}`;
      if (!p.chats.some((x) => `${x.ts}|${x.message}` === sig)) {
        p.chats.unshift(c);
        p.chats.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        if (p.chats.length > 200) p.chats = p.chats.slice(0, 200);
        changed = true;
      }
    });

    if (changed) saveLocalProfiles();
  }

  function renderSavedProfiles() {
    const wrap = $('saved-profiles-list');
    if (!wrap) return;
    const entries = Object.values(state.profiles || {})
      .sort((a, b) => (b.last_seen || 0) - (a.last_seen || 0));
    $('saved-profiles-count').textContent = String(entries.length);
    wrap.innerHTML = '';
    if (entries.length === 0) {
      wrap.innerHTML = '<p class="text-xs opacity-60">Profiles are saved automatically as players connect or chat.</p>';
      return;
    }
    const onlineSet = new Set(
      (state.relay.users || []).filter((u) => u.online).map((u) => (u.username || '').toLowerCase())
    );
    entries.forEach((p) => {
      const online = onlineSet.has((p.username || '').toLowerCase());
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-xs btn-ghost border border-base-300 bg-base-200/70 gap-1.5 h-auto py-1';
      btn.innerHTML = `
        <span class="w-1.5 h-1.5 rounded-full ${online ? 'bg-success' : 'bg-base-content/30'}"></span>
        <img src="https://mc-heads.net/avatar/${encodeURIComponent(p.username)}/20" alt="" class="w-4 h-4 rounded" loading="lazy" />
        <span class="font-medium">${escapeHtml(p.username)}</span>
        <span class="badge badge-xs badge-ghost">${(p.chats || []).length}</span>
      `;
      btn.addEventListener('click', () => openPlayerProfile(p.username));
      wrap.appendChild(btn);
    });
  }

  function formatDuration(ms) {
    if (!ms || ms <= 0) return '—';
    const sec = Math.floor(ms / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function openPlayerProfile(username) {
    state.activeProfileUser = username;
    renderPlayerProfileModal(username, true);
    $('player-profile-modal').showModal();
  }

  function renderPlayerProfileModal(username, resetFilter = false) {
    const key = (username || '').toLowerCase();
    const p = state.profiles[key];
    const body = $('player-profile-body');
    if (!p || !body) return;

    const live = (state.relay.users || []).find((u) => (u.username || '').toLowerCase() === key);
    const st = live || p.last_state || {};
    const online = Boolean(live && live.online);
    const isOwner = (state.pack?.owner_username || '').trim().toLowerCase() === key;
    const prevFilter = resetFilter ? '' : ($('profile-chat-filter')?.value || '');
    const coords = st.coords;
    const sessionMs = online && st.session_start_ms ? (Date.now() - st.session_start_ms) : 0;

    body.innerHTML = `
      <div class="grid grid-cols-1 md:grid-cols-12 gap-4">
        <!-- Skin + Identity + Quick Actions -->
        <div class="md:col-span-4 flex flex-col items-center gap-3 p-3 rounded-xl bg-base-200 border border-base-300">
          <img src="https://mc-heads.net/body/${encodeURIComponent(p.username)}/110" alt="${escapeHtml(p.username)}" class="h-44 object-contain drop-shadow" />
          <div class="text-center">
            <div class="flex items-center justify-center gap-1.5">
              <span class="w-2.5 h-2.5 rounded-full ${online ? 'bg-success' : 'bg-base-content/30'}"></span>
              <h3 class="font-bold text-base">${escapeHtml(p.username)}</h3>
              ${isOwner ? '<span class="badge badge-xs badge-warning">★ Owner</span>' : ''}
            </div>
            <div class="text-[10px] font-mono opacity-55 break-all mt-0.5">${escapeHtml(p.uuid || 'Offline / Unverified UUID')}</div>
            <div class="text-[11px] opacity-70 mt-1">
              ${online ? `Online · Session ${formatDuration(sessionMs)}` : `Last seen ${new Date(p.last_seen || Date.now()).toLocaleString()}`}
            </div>
            <div class="text-[10px] opacity-55">First seen ${new Date(p.first_seen || Date.now()).toLocaleDateString()}</div>
          </div>
          <div class="flex flex-wrap justify-center gap-1.5 w-full pt-1">
            <button id="prof-act-msg" class="btn btn-xs btn-primary">Send Toast</button>
            <button id="prof-act-reload" class="btn btn-xs btn-outline">Seamless Reload</button>
            <button id="prof-act-owner" class="btn btn-xs ${isOwner ? 'btn-warning' : 'btn-ghost'}">${isOwner ? '★ Owner' : '☆ Set Owner'}</button>
          </div>
        </div>

        <!-- World State + Moderator Info + Chat Logs -->
        <div class="md:col-span-8 flex flex-col gap-3 min-w-0">
          <!-- World & Coords Card -->
          <div class="p-3 rounded-xl bg-base-200 border border-base-300 flex flex-col gap-2">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-semibold">World &amp; Moderator Status</span>
              <span class="badge badge-xs badge-primary badge-outline">${escapeHtml(st.loader || 'fabric')} ${escapeHtml(st.mc_version || '1.20.1')} · v${st.pack_version ?? '?'}</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
              <div class="bg-base-100/70 rounded p-2">
                <div class="text-[10px] opacity-55">Server / State</div>
                <div class="font-medium truncate" title="${escapeHtml(st.server || st.screen || '—')}">${escapeHtml(st.server || st.screen || '—')}</div>
              </div>
              <div class="bg-base-100/70 rounded p-2">
                <div class="text-[10px] opacity-55">Dimension</div>
                <div class="font-medium truncate">${escapeHtml(st.dimension || 'Menu')}</div>
              </div>
              <div class="bg-base-100/70 rounded p-2">
                <div class="text-[10px] opacity-55 flex items-center justify-between">
                  <span>Coordinates</span>
                  ${coords ? '<button id="prof-copy-tp" class="link link-info text-[10px]">Copy /tp</button>' : ''}
                </div>
                <div class="font-mono text-[11px] font-semibold">${coords ? `${coords.x}, ${coords.y}, ${coords.z}` : '—'}</div>
              </div>
              <div class="bg-base-100/70 rounded p-2">
                <div class="text-[10px] opacity-55">Vitals &amp; Mode</div>
                <div class="font-medium truncate">${st.health != null ? `❤ ${st.health}/${st.max_health || 20} · 🍗 ${st.food ?? '?'}` : '—'}${st.gamemode ? ` (${escapeHtml(st.gamemode)})` : ''}</div>
              </div>
              <div class="bg-base-100/70 rounded p-2">
                <div class="text-[10px] opacity-55">Held Item</div>
                <div class="font-mono text-[11px] truncate" title="${escapeHtml(st.held_item || '—')}">${escapeHtml((st.held_item || '—').replace('minecraft:', ''))}</div>
              </div>
              <div class="bg-base-100/70 rounded p-2">
                <div class="text-[10px] opacity-55">System</div>
                <div class="text-[11px] truncate">${st.fps || 0} FPS · ${st.mem_used_mb || 0}/${st.mem_max_mb || 0} MB · ${escapeHtml(st.os || '')}</div>
              </div>
            </div>
          </div>

          <!-- Server History -->
          <div class="p-2.5 rounded-xl bg-base-200 border border-base-300">
            <div class="text-[11px] font-semibold mb-1.5">Servers Played (${(p.servers || []).length})</div>
            <div class="flex flex-wrap gap-1">
              ${(p.servers || []).length
                ? p.servers.map((s) => `<span class="badge badge-xs badge-ghost font-mono" title="Last seen ${new Date(s.last_seen).toLocaleString()}">${escapeHtml(s.address)}</span>`).join('')
                : '<span class="text-xs opacity-55">No servers recorded yet.</span>'}
            </div>
          </div>

          <!-- Player-Only Chat Logs -->
          <div class="p-3 rounded-xl bg-base-200 border border-base-300 flex flex-col gap-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-semibold">Player Chat Logs (${(p.chats || []).length})</span>
              <div class="flex items-center gap-1.5">
                <input id="profile-chat-filter" type="text" class="input input-bordered input-xs w-40" placeholder="Search chat / server..." value="${escapeHtml(prevFilter)}" />
                <button id="prof-clear-chats" class="btn btn-ghost btn-xs text-error">Clear</button>
              </div>
            </div>
            <div id="profile-chat-list" class="bg-base-300 rounded-lg p-2.5 font-mono text-[11px] max-h-52 overflow-y-auto flex flex-col gap-1"></div>
          </div>

          <!-- Mods Snapshot -->
          <details class="text-[11px] bg-base-200 rounded-xl border border-base-300 px-3 py-2">
            <summary class="cursor-pointer font-semibold">Client Mods (${(st.loaded_mods || []).length}) &amp; mods/ Folder (${(st.mods_folder || []).length})</summary>
            <div class="mt-2 flex flex-wrap gap-1">
              ${(st.loaded_mods || []).map((m) => `<span class="badge badge-xs badge-success badge-outline font-mono">${escapeHtml(m)}</span>`).join('') || '<span class="opacity-50">None</span>'}
            </div>
            <div class="mt-1.5 text-[10px] opacity-60">mods/: ${escapeHtml((st.mods_folder || []).join(', ') || 'Empty')}</div>
          </details>
        </div>
      </div>
    `;

    const renderChats = () => {
      const q = ($('profile-chat-filter')?.value || '').trim().toLowerCase();
      const box = $('profile-chat-list');
      const items = (p.chats || []).filter((c) => !q
        || (c.message || '').toLowerCase().includes(q)
        || (c.server || '').toLowerCase().includes(q));
      if (!items.length) {
        box.innerHTML = '<div class="opacity-55">No chat messages logged yet.</div>';
        return;
      }
      box.innerHTML = items.map((c) => {
        const srv = c.server ? `<span class="text-warning">[${escapeHtml(c.server)}]</span> ` : '';
        const loc = c.x != null ? `<span class="opacity-45">(${c.x},${c.y},${c.z})</span> ` : '';
        return `<div class="leading-snug"><span class="opacity-50">[${new Date(c.ts).toLocaleString()}]</span> ${srv}${loc}${escapeHtml(c.message)}</div>`;
      }).join('');
    };
    renderChats();

    $('profile-chat-filter')?.addEventListener('input', renderChats);
    $('prof-copy-tp')?.addEventListener('click', () => {
      if (coords) {
        navigator.clipboard?.writeText(`/tp ${coords.x} ${coords.y} ${coords.z}`);
        toast(`Copied /tp ${coords.x} ${coords.y} ${coords.z}`, 'success');
      }
    });
    $('prof-act-msg')?.addEventListener('click', () => {
      $('player-profile-modal').close();
      $('toast-target').value = p.username;
      $('toast-body').focus();
    });
    $('prof-act-reload')?.addEventListener('click', () => sendRelayCommand('relaunch', p.username));
    $('prof-act-owner')?.addEventListener('click', () => {
      setPackOwner(isOwner ? '' : p.username);
      renderPlayerProfileModal(p.username, false);
    });
    $('prof-clear-chats')?.addEventListener('click', () => {
      p.chats = [];
      saveLocalProfiles();
      renderChats();
      renderSavedProfiles();
    });
  }

  async function syncProfilesToGitHub() {
    const btn = $('btn-sync-profiles-gh');
    if (btn) btn.disabled = true;
    try {
      // Refresh latest private/profiles.json first to merge rather than overwrite another device
      let sha = state.profilesFileSha;
      try {
        const remote = await getRepoFile('private/profiles.json');
        sha = remote.sha;
        mergeExternalProfiles(JSON.parse(remote.text || '{}'));
      } catch (_) {}

      const res = await putRepoFile(
        'private/profiles.json',
        b64EncodeUtf8(JSON.stringify(state.profiles, null, 2) + '\n'),
        `profiles: sync ${Object.keys(state.profiles).length} player profile(s)`,
        sha
      );
      state.profilesFileSha = res.content.sha;
      renderSavedProfiles();
      toast(`Backed up ${Object.keys(state.profiles).length} player profile(s) & chat logs to private GitHub!`, 'success');
    } catch (e) {
      toast(`Profile GitHub sync failed: ${e.message}`, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderLiveLogs() {
    const box = $('live-logs-box');
    if (state.logMode === 'ci') {
      box.innerHTML = state.ciStepsHtml || '<div class="opacity-60">No CI job steps loaded yet.</div>';
      return;
    }
    if (state.logMode === 'chat') {
      const allChats = [];
      Object.values(state.profiles || {}).forEach((p) => {
        (p.chats || []).forEach((c) => allChats.push(c));
      });
      allChats.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      const top = allChats.slice(0, 120);
      if (top.length === 0) {
        box.innerHTML = '<div class="opacity-60">No online player chat messages yet (system messages & strangers are excluded).</div>';
        return;
      }
      box.innerHTML = top.map((c) => {
        const srv = c.server ? `<span class="text-warning">[${escapeHtml(c.server)}]</span> ` : '';
        return `<div class="leading-snug"><span class="opacity-50">[${new Date(c.ts).toLocaleTimeString()}]</span> ${srv}<span class="text-success font-semibold">&lt;${escapeHtml(c.username)}&gt;</span> ${escapeHtml(c.message)}</div>`;
      }).join('');
      return;
    }
    const logs = state.relay.logs || [];
    if (logs.length === 0) {
      box.innerHTML = '<div class="opacity-60">No client relay events yet.</div>';
      return;
    }
    box.innerHTML = logs.map((l) => {
      const color = l.level === 'reply' ? 'text-success'
        : l.level === 'notify' ? 'text-warning'
        : l.level === 'error' ? 'text-error'
        : 'text-info';
      return `<div class="leading-snug"><span class="opacity-50">[${new Date(l.ts).toLocaleTimeString()}]</span> <span class="${color}">[${escapeHtml(l.source)}]</span> ${escapeHtml(l.message)}</div>`;
    }).join('');
  }

  async function watchPublishAndAutoReload(targetVersion, needsFullRelaunch = true) {
    // Poll GitHub Actions until Verify & Publish Pack finishes, then auto-trigger either live reload or seamless relaunch!
    const startedAt = Date.now();
    for (let attempt = 0; attempt < 36; attempt++) {
      await new Promise((r) => setTimeout(r, 4000));
      try {
        const data = await ghApi(`/repos/${state.repo}/actions/runs?per_page=5`);
        const run = (data.workflow_runs || []).find(
          (r) => r.name === 'Verify & Publish Pack' && new Date(r.created_at).getTime() >= startedAt - 15000
        );
        if (!run) continue;
        if (run.status === 'completed') {
          await loadWorkflowRuns(true);
          if (run.conclusion === 'success') {
            if (state.relay.url && state.relay.adminKey) {
              if (needsFullRelaunch) {
                toast(`Pack v${targetVersion} published! Triggering live Seamless Reload on open clients...`, 'success');
                await sendRelayCommand('relaunch', 'all');
              } else {
                toast(`Pack v${targetVersion} published! Applying resource packs LIVE (no restart)...`, 'success');
                await sendRelayCommand('reload_overrides', 'all');
              }
            }
          } else {
            toast(`Pack v${targetVersion} verification failed (${run.conclusion}) — clients kept safe.`, 'error');
          }
          return;
        }
      } catch (_) {}
    }
  }

  async function sendRelayCommand(command, target = 'all') {
    try {
      await relayFetch('/api/admin/command', {
        method: 'POST',
        body: JSON.stringify({ command, target }),
      });
      toast(`Sent '${command}' to ${target}!`, 'success');
      await pollRelayState(true);
    } catch (e) {
      toast(`Command failed: ${e.message}`, 'error');
    }
  }

  async function sendLiveToast() {
    const body = $('toast-body').value.trim();
    if (!body) {
      toast('Enter a message first.', 'error');
      return;
    }
    try {
      await relayFetch('/api/admin/notify', {
        method: 'POST',
        body: JSON.stringify({
          target: $('toast-target').value || 'all',
          title: $('toast-title').value.trim() || 'Server Notice',
          body,
          duration_seconds: Number($('toast-duration').value || 14),
          allow_reply: $('toast-allow-reply').checked,
        }),
      });
      $('toast-body').value = '';
      toast('Notification sent to Minecraft!', 'success');
      await pollRelayState(true);
    } catch (e) {
      toast(`Send failed: ${e.message}`, 'error');
    }
  }

  async function sendGitHubBroadcastToast() {
    const body = $('toast-body').value.trim();
    if (!body) {
      toast('Enter a message first.', 'error');
      return;
    }
    const ov = {
      ...(state.overrides || { schema: 1 }),
      enabled: true,
      broadcast_toast: {
        id: `bc-${Date.now()}`,
        title: $('toast-title').value.trim() || 'Server Notice',
        body,
        duration_seconds: Number($('toast-duration').value || 14),
        allow_reply: false,
      },
    };
    try {
      const res = await putRepoFile(
        'pack/overrides.json',
        b64EncodeUtf8(JSON.stringify(ov, null, 2) + '\n'),
        'pack: push broadcast toast',
        state.overridesSha
      );
      state.overrides = ov;
      state.overridesSha = res.content.sha;
      $('toast-body').value = '';
      toast('Broadcast toast committed! Actions is publishing to alib-dist.', 'success');
    } catch (e) {
      toast(`Broadcast failed: ${e.message}`, 'error');
    }
  }

  // ==================== OVERRIDES TAB ====================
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

    const widgetWrap = $('ov-widgets-list');
    if (widgetWrap) {
      widgetWrap.innerHTML = '';
      (ov.widget_overrides || []).forEach((w) => appendWidgetRow(w));
    }

    const assetWrap = $('ov-assets-list');
    if (assetWrap) {
      assetWrap.innerHTML = '';
      Object.entries(ov.asset_overrides || {}).forEach(([k, v]) => appendAssetRow(k, v));
    }

    const optWrap = $('ov-options-list');
    if (optWrap) {
      optWrap.innerHTML = '';
      Object.entries(ov.options_overrides || {}).forEach(([k, v]) => appendOptionRow(k, v));
    }
  }

  function appendWidgetRow(rule = {}) {
    const row = document.createElement('div');
    row.className = 'p-2 rounded bg-base-200 border border-base-300 flex flex-col gap-1.5 widget-rule-row';
    row.innerHTML = `
      <div class="flex gap-1.5 items-center">
        <input type="text" class="input input-bordered input-xs w-28 font-mono wr-screen" placeholder="TitleScreen / *" value="${escapeHtml(rule.screen || '*')}" />
        <input type="text" class="input input-bordered input-xs flex-1 font-mono wr-key" placeholder="key (e.g. menu.quit)" value="${escapeHtml(rule.match_key || '')}" />
        <input type="text" class="input input-bordered input-xs flex-1 wr-text" placeholder="or text contains" value="${escapeHtml(rule.match_text || '')}" />
        <button type="button" class="btn btn-ghost btn-xs text-error wr-del">×</button>
      </div>
      <div class="flex flex-wrap gap-1.5 items-center">
        <input type="text" class="input input-bordered input-xs flex-1 wr-label" placeholder="New button label" value="${escapeHtml(rule.label || '')}" />
        <input type="text" class="input input-bordered input-xs flex-1 wr-connect" placeholder="Direct-connect IP (opt)" value="${escapeHtml(rule.action_connect || '')}" />
        <label class="label cursor-pointer gap-1 p-0"><input type="checkbox" class="checkbox checkbox-xs wr-hide" ${rule.hide ? 'checked' : ''} /><span class="text-[11px]">Hide</span></label>
        <label class="label cursor-pointer gap-1 p-0"><input type="checkbox" class="checkbox checkbox-xs wr-disable" ${rule.disable ? 'checked' : ''} /><span class="text-[11px]">Disable</span></label>
      </div>
    `;
    row.querySelector('.wr-del').addEventListener('click', () => row.remove());
    $('ov-widgets-list').appendChild(row);
  }

  function appendAssetRow(assetPath = '', source = '') {
    const row = document.createElement('div');
    row.className = 'flex gap-1.5 items-center asset-ov-row';
    row.innerHTML = `
      <input type="text" class="input input-bordered input-xs w-2/5 font-mono asset-path" placeholder="assets/minecraft/textures/..." value="${escapeHtml(assetPath)}" />
      <input type="text" class="input input-bordered input-xs flex-1 font-mono asset-src" placeholder="https://... or upload file" value="${escapeHtml(source)}" />
      <label class="btn btn-xs btn-ghost border border-base-300 cursor-pointer shrink-0" title="Load local PNG/OGG/JSON inline (≤ 200 KB)">
        ↑
        <input type="file" class="hidden asset-file-in" />
      </label>
      <button type="button" class="btn btn-ghost btn-xs text-error asset-del">×</button>
    `;
    row.querySelector('.asset-del').addEventListener('click', () => row.remove());
    row.querySelector('.asset-file-in').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      if (f.size > 200 * 1024) {
        toast('Inline override asset max is 200 KB (for large textures, upload as a Resource Pack .zip or paste an HTTPS URL).', 'error');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        row.querySelector('.asset-src').value = String(reader.result || '');
        toast(`Loaded ${f.name} inline — click Save & Apply Live!`, 'success');
      };
      reader.readAsDataURL(f);
    });
    $('ov-assets-list').appendChild(row);
  }

  function appendOptionRow(key = '', val = '') {
    const row = document.createElement('div');
    row.className = 'flex gap-2 items-center opt-ov-row';
    row.innerHTML = `
      <input type="text" class="input input-bordered input-xs w-2/5 font-mono opt-key" placeholder="gamma" value="${escapeHtml(key)}" />
      <input type="text" class="input input-bordered input-xs flex-1 font-mono opt-val" placeholder="5.0" value="${escapeHtml(val)}" />
      <button type="button" class="btn btn-ghost btn-xs text-error">×</button>
    `;
    row.querySelector('button').addEventListener('click', () => row.remove());
    $('ov-options-list').appendChild(row);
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

    const widgetOverrides = [];
    $('ov-widgets-list')?.querySelectorAll('.widget-rule-row').forEach((row) => {
      const matchKey = row.querySelector('.wr-key')?.value.trim() || '';
      const matchText = row.querySelector('.wr-text')?.value.trim() || '';
      if (!matchKey && !matchText) return;
      widgetOverrides.push({
        screen: row.querySelector('.wr-screen')?.value.trim() || '*',
        match_key: matchKey,
        match_text: matchText,
        label: row.querySelector('.wr-label')?.value.trim() || '',
        action_connect: row.querySelector('.wr-connect')?.value.trim() || '',
        hide: Boolean(row.querySelector('.wr-hide')?.checked),
        disable: Boolean(row.querySelector('.wr-disable')?.checked),
        x_offset: 0,
        y_offset: 0,
        width: 0,
      });
    });

    const assetOverrides = {};
    $('ov-assets-list')?.querySelectorAll('.asset-ov-row').forEach((row) => {
      const p = row.querySelector('.asset-path')?.value.trim();
      const src = row.querySelector('.asset-src')?.value.trim();
      if (p && src) assetOverrides[p] = src;
    });

    const optionsOverrides = {};
    $('ov-options-list')?.querySelectorAll('.opt-ov-row').forEach((row) => {
      const k = row.querySelector('.opt-key')?.value.trim();
      const v = row.querySelector('.opt-val')?.value.trim();
      if (k) optionsOverrides[k] = v ?? '';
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
      options_overrides: optionsOverrides,
      widget_overrides: widgetOverrides,
      asset_overrides: assetOverrides,
      relay_url: state.overrides?.relay_url || state.relay.url || '',
      ...(state.overrides?.broadcast_toast ? { broadcast_toast: state.overrides.broadcast_toast } : {}),
    };

    const btn = $('btn-save-overrides');
    btn.disabled = true;
    try {
      // 1. Push INSTANTLY via Live Relay so every open Minecraft window updates in <= 2 seconds!
      let pushedLive = false;
      if (state.relay.url && state.relay.adminKey) {
        try {
          await relayFetch('/api/admin/overrides', {
            method: 'POST',
            body: JSON.stringify({ target: 'all', overrides: ov }),
          });
          pushedLive = true;
        } catch (_) {}
      }

      // 2. Also persist to GitHub pack/overrides.json so future launches get it permanently
      const res = await putRepoFile(
        'pack/overrides.json',
        b64EncodeUtf8(JSON.stringify(ov, null, 2) + '\n'),
        'pack: update client overrides',
        state.overridesSha
      );
      state.overrides = ov;
      state.overridesSha = res.content.sha;
      toast(
        pushedLive
          ? 'Applied LIVE to open Minecraft clients (<2s) and saved to GitHub!'
          : 'Saved overrides.json! Publishing via GitHub Actions.',
        'success'
      );
      setTimeout(() => loadWorkflowRuns(false), 2500);
    } catch (e) {
      toast(`Failed to save overrides: ${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // ==================== CI RUNS, LIVE STEPS & ROLLBACK ====================
  async function loadWorkflowRuns(silent = false) {
    try {
      const data = await ghApi(`/repos/${state.repo}/actions/runs?per_page=10`);
      const runs = data.workflow_runs || [];
      state.ciRuns = runs;
      const tbody = $('actions-runs-tbody');
      tbody.innerHTML = '';
      if (runs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center text-xs opacity-60 py-6">No runs yet.</td></tr>';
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
          <td class="text-right flex justify-end gap-2">
            <button class="btn btn-ghost btn-xs step-btn">Steps</button>
            <a href="${escapeHtml(run.html_url)}" target="_blank" rel="noopener" class="btn btn-ghost btn-xs text-primary">GitHub ↗</a>
          </td>
        `;
        tr.querySelector('.step-btn').addEventListener('click', () => loadRunSteps(run));
        tbody.appendChild(tr);
      });

      if (runs[0]) {
        await loadRunSteps(runs[0]);
      }
    } catch (e) {
      if (!silent) toast(`Could not load Actions runs: ${e.message}`, 'error');
    }
  }

  async function loadRunSteps(run) {
    try {
      const data = await ghApi(`/repos/${state.repo}/actions/runs/${run.id}/jobs`);
      const lines = [`<div class="font-semibold text-primary mb-1">${escapeHtml(run.name)} #${run.run_number} (${escapeHtml(run.status)})</div>`];
      (data.jobs || []).forEach((job) => {
        (job.steps || []).forEach((st) => {
          const icon = st.status === 'completed'
            ? (st.conclusion === 'success' ? '<span class="text-success">✓</span>' : st.conclusion === 'skipped' ? '<span class="opacity-40">-</span>' : '<span class="text-error">✗</span>')
            : st.status === 'in_progress'
              ? '<span class="text-warning">⟳</span>'
              : '<span class="opacity-40">•</span>';
          lines.push(`<div>${icon} ${escapeHtml(st.name)}</div>`);
        });
      });
      state.ciStepsHtml = lines.join('');
      $('ci-steps-preview').innerHTML = state.ciStepsHtml;
      if (state.logMode === 'ci') renderLiveLogs();
    } catch (_) {}
  }

  async function triggerWorkflow(workflowFile) {
    try {
      await ghApi(`/repos/${state.repo}/actions/workflows/${workflowFile}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref: 'main' }),
      });
      toast(`Triggered ${workflowFile}!`, 'success');
      setTimeout(() => loadWorkflowRuns(false), 2500);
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
              renderBrowseCards();
              toast(`Rolled back as v${parsed.pack_version}!`, 'success');
              setTimeout(() => { loadWorkflowRuns(false); loadRollbackHistory(); }, 2500);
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

  // ==================== EVENT WIRING ====================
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
    $('pack-owner-select').addEventListener('change', () => setPackOwner($('pack-owner-select').value));
    $('btn-mirror-owner').addEventListener('click', mirrorFromOwner);
    $('btn-save-overrides').addEventListener('click', saveOverrides);
    $('btn-add-server-row').addEventListener('click', () => appendServerRow());
    $('btn-add-lang-row').addEventListener('click', () => appendLangRow());
    $('btn-add-widget-row')?.addEventListener('click', () => appendWidgetRow());
    $('btn-add-asset-row')?.addEventListener('click', () => appendAssetRow());
    $('btn-add-opt-row')?.addEventListener('click', () => appendOptionRow());
    $('btn-sync-profiles-gh')?.addEventListener('click', syncProfilesToGitHub);
    $('btn-trigger-build').addEventListener('click', () => triggerWorkflow('build.yml'));
    $('btn-trigger-publish').addEventListener('click', () => triggerWorkflow('publish-pack.yml'));

    // Browse type toggle (Mods vs Resource Packs)
    $('browse-type-mod').addEventListener('click', () => {
      state.browse.projectType = 'mod';
      state.browse.page = 0;
      $('browse-type-mod').className = 'btn btn-xs join-item btn-primary';
      $('browse-type-rp').className = 'btn btn-xs join-item btn-outline';
      browseModrinth();
    });
    $('browse-type-rp').addEventListener('click', () => {
      state.browse.projectType = 'resourcepack';
      state.browse.page = 0;
      $('browse-type-rp').className = 'btn btn-xs join-item btn-primary';
      $('browse-type-mod').className = 'btn btn-xs join-item btn-outline';
      browseModrinth();
    });

    // Browse controls
    $('modrinth-search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      state.browse.query = $('modrinth-query').value.trim();
      state.browse.page = 0;
      browseModrinth();
    });
    $('modrinth-sort').addEventListener('change', () => {
      state.browse.sort = $('modrinth-sort').value;
      state.browse.page = 0;
      browseModrinth();
    });
    $('category-chips').querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('category-chips').querySelectorAll('button').forEach((b) => {
          b.className = 'btn btn-xs btn-ghost border border-base-300';
        });
        btn.className = 'btn btn-xs btn-primary';
        state.browse.category = btn.dataset.cat || '';
        state.browse.page = 0;
        browseModrinth();
      });
    });
    $('btn-page-prev').addEventListener('click', () => {
      if (state.browse.page > 0) { state.browse.page--; browseModrinth(); }
    });
    $('btn-page-next').addEventListener('click', () => {
      state.browse.page++;
      browseModrinth();
    });

    // Live Relay & Toast controls
    $('btn-poll-live-now').addEventListener('click', () => pollRelayState(false));
    $('btn-cmd-reload-ov').addEventListener('click', async () => {
      if (state.overrides && state.relay.url && state.relay.adminKey) {
        try {
          await relayFetch('/api/admin/overrides', {
            method: 'POST',
            body: JSON.stringify({ target: 'all', overrides: state.overrides }),
          });
          toast('Pushed current overrides LIVE to all open clients (<2s)!', 'success');
          await pollRelayState(true);
          return;
        } catch (_) {}
      }
      sendRelayCommand('reload_overrides', 'all');
    });
    $('btn-cmd-relaunch-all').addEventListener('click', () => sendRelayCommand('relaunch', 'all'));
    $('btn-send-live-toast').addEventListener('click', sendLiveToast);
    $('btn-send-gh-toast').addEventListener('click', sendGitHubBroadcastToast);
    $('btn-clear-relay').addEventListener('click', async () => {
      localStorage.removeItem(MSG_HISTORY_KEY);
      try {
        await relayFetch('/api/admin/clear', { method: 'POST', body: '{}' });
        await pollRelayState(true);
        toast('Cleared relay cache & local message archive.', 'info');
      } catch (e) {
        renderLiveMessages();
        toast(e.message, 'error');
      }
    });

    const setLogMode = (mode) => {
      state.logMode = mode;
      $('log-mode-chat').className = `btn btn-xs join-item ${mode === 'chat' ? 'btn-primary' : 'btn-outline'}`;
      $('log-mode-client').className = `btn btn-xs join-item ${mode === 'client' ? 'btn-primary' : 'btn-outline'}`;
      $('log-mode-ci').className = `btn btn-xs join-item ${mode === 'ci' ? 'btn-primary' : 'btn-outline'}`;
      renderLiveLogs();
    };
    $('log-mode-chat').addEventListener('click', () => setLogMode('chat'));
    $('log-mode-client').addEventListener('click', () => setLogMode('client'));
    $('log-mode-ci').addEventListener('click', () => setLogMode('ci'));

    // Pack setting changes
    ['pack-mode', 'pack-loader', 'pack-mc', 'pack-required', 'pack-seamless', 'pack-resolve-deps', 'pack-skip-test', 'pack-allowed-local']
      .forEach((id) => $(id).addEventListener('change', () => {
        syncPackInputsToState();
        markDirty();
        $('search-filter-label').textContent = state.browse.projectType === 'resourcepack'
          ? `resourcepack · ${state.pack.mc_version}`
          : `Strict: ${state.pack.loader} · ${state.pack.mc_version}`;
        if (id === 'pack-loader' || id === 'pack-mc') {
          state.browse.page = 0;
          browseModrinth();
        }
      }));

    $('url-add-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const url = $('direct-url-input').value.trim();
      if (!url) return;
      if (url.toLowerCase().includes('.zip')) {
        state.pack.resource_packs = state.pack.resource_packs || [];
        state.pack.resource_packs.push({ url, force_enable: true });
        toast('Added resource pack URL (Force Enable ON).', 'success');
      } else {
        state.pack.mods = state.pack.mods || [];
        state.pack.mods.push({ url, side: 'both', optional: false });
        toast('Added direct mod URL.', 'success');
      }
      $('direct-url-input').value = '';
      markDirty();
      renderPackForm();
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
        ['pack', 'live', 'overrides', 'actions'].forEach((t) => {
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

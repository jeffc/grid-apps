/* Kiri:Moto rel-next Bug Audit - standalone interactive helpers */
(function () {
  const THEME_KEY = 'km_audit_theme';

  // Apply saved theme immediately; fall back to OS preference.
  function preferredTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'dark' || saved === 'light') return saved;
    } catch (_) {}
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
  }

  applyTheme(preferredTheme());

  document.addEventListener('DOMContentLoaded', () => {
    const themeBtn = document.getElementById('theme-toggle');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        const current = document.documentElement.getAttribute('data-theme') || 'light';
        const next = current === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
      });
    }

    // Wire Copy buttons on syntax-highlighted code blocks.
    document.querySelectorAll('.copy-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const codeEl = btn.parentElement.querySelector('pre code');
        if (!codeEl) return;
        const text = codeEl.textContent || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(() => {
            btn.textContent = 'Copied';
            setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
          }).catch(() => {});
        }
      });
    });

    // Wire click-to-zoom lightbox for bug screenshots and animated GIFs.
    const zoomImages = document.querySelectorAll('img.zoomable');
    if (zoomImages.length > 0) {
      const lightbox = document.createElement('div');
      lightbox.className = 'lightbox';
      const modalImg = document.createElement('img');
      lightbox.appendChild(modalImg);
      document.body.appendChild(lightbox);

      const closeBox = () => lightbox.classList.remove('open');
      lightbox.addEventListener('click', closeBox);
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closeBox();
      });

      zoomImages.forEach((img) => {
        img.addEventListener('click', () => {
          modalImg.src = img.src;
          modalImg.alt = img.alt;
          lightbox.classList.add('open');
        });
      });
    }

    // Initialize interactive bug explorer when on index.html.
    const dataEl = document.getElementById('bug-data');
    if (dataEl) initIndexExplorer(JSON.parse(dataEl.textContent));

    // Initialize interactive PR Plan explorer when on pr-plan.html.
    const prRoot = document.getElementById('pr-plan-root');
    if (prRoot) initPrPlanExplorer();

    // Initialize interactive Fix Branches directory when on branches.html.
    const branchesRoot = document.getElementById('branches-root');
    if (branchesRoot) initBranchesExplorer();

    // Wire Copy buttons on git branch commands and review-guide code snippets.
    document.querySelectorAll('.branch-copy-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const text = btn.dataset.copy || '';
        if (!text || !navigator.clipboard || !navigator.clipboard.writeText) return;
        const original = btn.textContent;
        navigator.clipboard.writeText(text).then(() => {
          btn.textContent = 'Copied';
          setTimeout(() => { btn.textContent = original; }, 1400);
        }).catch(() => {});
      });
    });

    document.querySelectorAll('.rg-copy-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cell = btn.closest('.rg-code-cell');
        const codeEl = cell ? cell.querySelector('pre.rg-pre code') : null;
        if (!codeEl || !navigator.clipboard || !navigator.clipboard.writeText) return;
        navigator.clipboard.writeText(codeEl.textContent || '').then(() => {
          btn.textContent = 'Copied';
          setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
        }).catch(() => {});
      });
    });
  });

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function initIndexExplorer(bugs) {
    const qInput = document.getElementById('filter-q');
    const catSel = document.getElementById('filter-cat');
    const sevSel = document.getElementById('filter-sev');
    const effSel = document.getElementById('filter-eff');
    const implSel = document.getElementById('filter-impl');
    const prSel = document.getElementById('filter-pr');
    const mediaSel = document.getElementById('filter-media');
    const priorSel = document.getElementById('filter-prior');
    const resetBtn = document.getElementById('filter-reset');
    const countEl = document.getElementById('match-count');
    const tbody = document.getElementById('bug-tbody');
    const presetButtons = Array.from(document.querySelectorAll('.chip-btn[data-preset]'));
    const sortHeaders = Array.from(document.querySelectorAll('th.sortable[data-sort]'));

    const sevRank = { Critical: 0, High: 1, Medium: 2, Low: 3, Trivial: 4 };
    const effRank = { Trivial: 0, Small: 1, Medium: 2, Large: 3 };
    const implRank = { implemented: 0, open: 1, skipped: 2, deferred: 3 };
    let sortKey = 'severity';
    let sortDir = 1;
    let activePreset = 'all';

    // Read initial filters from URL query string so filtered views are shareable.
    const params = new URLSearchParams(window.location.search);
    if (params.get('q')) qInput.value = params.get('q');
    if (params.get('cat')) catSel.value = params.get('cat');
    if (params.get('sev')) sevSel.value = params.get('sev');
    if (params.get('eff')) effSel.value = params.get('eff');
    if (params.get('impl') && implSel) implSel.value = params.get('impl');
    if (params.get('pr')) prSel.value = params.get('pr');
    if (params.get('media')) mediaSel.value = params.get('media');
    if (params.get('prior')) priorSel.value = params.get('prior');
    if (params.get('preset')) activePreset = params.get('preset');

    function syncUrl() {
      const next = new URLSearchParams();
      if (qInput.value.trim()) next.set('q', qInput.value.trim());
      if (catSel.value) next.set('cat', catSel.value);
      if (sevSel.value) next.set('sev', sevSel.value);
      if (effSel.value) next.set('eff', effSel.value);
      if (implSel && implSel.value) next.set('impl', implSel.value);
      if (prSel.value) next.set('pr', prSel.value);
      if (mediaSel.value) next.set('media', mediaSel.value);
      if (priorSel.value) next.set('prior', priorSel.value);
      if (activePreset && activePreset !== 'all') next.set('preset', activePreset);
      const qs = next.toString();
      const target = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
      try { window.history.replaceState(null, '', target); } catch (_) {}
    }

    function applyPreset(preset) {
      activePreset = preset;
      catSel.value = '';
      sevSel.value = '';
      effSel.value = '';
      if (implSel) implSel.value = '';
      prSel.value = '';
      mediaSel.value = '';
      priorSel.value = '';
      if (preset === 'critical') {
        sevSel.value = 'Critical';
      } else if (preset === 'good-first') {
        effSel.value = 'Trivial';
        prSel.value = 'open';
      } else if (preset === 'implemented') {
        if (implSel) implSel.value = 'implemented';
      } else if (preset === 'has-pr') {
        prSel.value = 'any';
      } else if (preset === 'gifs') {
        mediaSel.value = 'gif';
      } else if (preset === 'prior') {
        priorSel.value = 'any';
      }
      presetButtons.forEach((btn) => btn.classList.toggle('active', btn.dataset.preset === preset));
      render();
    }

    function matchesFilters(bug) {
      if (catSel.value && bug.category !== catSel.value) return false;
      if (sevSel.value && bug.severity !== sevSel.value) return false;
      if (effSel.value && bug.effort !== effSel.value) return false;
      if (implSel && implSel.value && bug.impl_status !== implSel.value) return false;
      if (mediaSel.value && bug.media_type !== mediaSel.value) return false;

      if (prSel.value === 'any' && bug.pr_bucket === 'None') return false;
      if (prSel.value === 'open' && !(bug.pr_bucket === 'None' || bug.pr_bucket === 'Partial')) return false;
      if (prSel.value && prSel.value !== 'any' && prSel.value !== 'open' && bug.pr_bucket !== prSel.value) return false;

      if (priorSel.value === 'any' && bug.prior_bucket === 'None') return false;
      if (priorSel.value === 'direct' && !['GitHub', 'Forum', 'Both'].includes(bug.prior_bucket)) return false;
      if (priorSel.value && priorSel.value !== 'any' && priorSel.value !== 'direct' && bug.prior_bucket !== priorSel.value) return false;

      const query = qInput.value.trim().toLowerCase();
      if (query) {
        const hay = `${bug.id} ${bug.title} ${bug.summary} ${bug.category} ${bug.modes} ${bug.pr_label} ${bug.prior_bucket} ${bug.pr_id || ''} ${bug.mass_fix_branch || ''} ${bug.commit_sha || ''} ${bug.impl_label || ''}`.toLowerCase();
        const terms = query.split(/\s+/);
        for (const term of terms) {
          if (!hay.includes(term)) return false;
        }
      }
      return true;
    }

    function render() {
      const filtered = bugs.filter(matchesFilters);
      filtered.sort((a, b) => {
        let cmp = 0;
        if (sortKey === 'severity') {
          cmp = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
          if (cmp === 0) cmp = a.category.localeCompare(b.category);
        } else if (sortKey === 'effort') {
          cmp = (effRank[a.effort] ?? 9) - (effRank[b.effort] ?? 9);
        } else if (sortKey === 'category') {
          cmp = a.category.localeCompare(b.category);
          if (cmp === 0) cmp = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
        } else if (sortKey === 'media') {
          cmp = a.media_type.localeCompare(b.media_type);
        } else if (sortKey === 'branch') {
          cmp = (implRank[a.impl_status] ?? 9) - (implRank[b.impl_status] ?? 9);
          if (cmp === 0) cmp = (a.mass_fix_branch || a.pr_id || '').localeCompare(b.mass_fix_branch || b.pr_id || '');
        } else {
          cmp = a.id.localeCompare(b.id);
        }
        return cmp !== 0 ? cmp * sortDir : a.id.localeCompare(b.id);
      });

      countEl.textContent = `Showing ${filtered.length} of ${bugs.length} issues`;

      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No bugs match the current filters. Try clearing search or clicking Reset.</td></tr>';
      } else {
        const rows = filtered.map((bug) => {
          const mediaBadge = bug.media_type === 'gif'
            ? '<span class="badge badge-gif">GIF</span>'
            : '<span class="badge badge-png">PNG</span>';
          const prBadge = bug.pr_bucket === 'None'
            ? '<span class="badge badge-neutral">None</span>'
            : `<span class="badge badge-pr-${escapeHtml(bug.pr_bucket)}">${escapeHtml(bug.pr_label)}</span>`;
          const priorBadge = bug.prior_bucket === 'None'
            ? '<span class="badge badge-neutral">None</span>'
            : `<span class="badge badge-prior">${escapeHtml(bug.prior_bucket)}</span>`;
          let branchCell = '';
          if (bug.impl_status === 'implemented') {
            branchCell = `<a class="badge-branch" href="branches/${escapeHtml(bug.mass_fix_branch)}.html">${escapeHtml(bug.mass_fix_branch)}</a><div class="bug-summary-sub"><a href="https://github.com/jeffc/grid-apps/tree/${escapeHtml(bug.mass_fix_branch)}" target="_blank" rel="noopener noreferrer">GitHub</a> &middot; <a href="https://github.com/jeffc/grid-apps/commit/${escapeHtml(bug.commit_sha_full)}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(bug.commit_sha)}</code></a></div>`;
          } else if (bug.impl_status === 'skipped') {
            branchCell = `<a class="badge badge-skipped" href="pr-plan.html#${escapeHtml(bug.pr_id)}">Skipped (WASM)</a>`;
          } else if (bug.impl_status === 'deferred') {
            branchCell = `<a class="badge badge-deferred" href="pr-plan.html#${escapeHtml(bug.pr_id)}">Deferred (Large)</a>`;
          } else {
            branchCell = `<a class="badge badge-plan" href="pr-plan.html#${escapeHtml(bug.pr_id)}">Open PR (${escapeHtml(bug.pr_id)})</a>`;
          }
          return `<tr>
            <td>
              <a class="bug-id-link" href="bugs/${escapeHtml(bug.id)}.html">${escapeHtml(bug.id)}</a>
              <div class="bug-title-sub">${escapeHtml(bug.title)}</div>
              <div class="bug-summary-sub">${escapeHtml(bug.summary)}</div>
            </td>
            <td>${escapeHtml(bug.category)}</td>
            <td><span class="badge sev-${escapeHtml(bug.severity)}">${escapeHtml(bug.severity)}</span></td>
            <td>${escapeHtml(bug.effort)}</td>
            <td>${branchCell}</td>
            <td>${mediaBadge}</td>
            <td>${prBadge} ${priorBadge}</td>
          </tr>`;
        });
        tbody.innerHTML = rows.join('');
      }
      syncUrl();
    }

    presetButtons.forEach((btn) => {
      btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
    });

    document.querySelectorAll('.kpi-card[data-preset]').forEach((card) => {
      card.addEventListener('click', () => {
        applyPreset(card.dataset.preset);
        document.getElementById('catalog').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    [catSel, sevSel, effSel, implSel, prSel, mediaSel, priorSel].filter(Boolean).forEach((sel) => {
      sel.addEventListener('change', () => {
        activePreset = 'custom';
        presetButtons.forEach((btn) => btn.classList.remove('active'));
        render();
      });
    });

    qInput.addEventListener('input', () => render());

    resetBtn.addEventListener('click', () => {
      qInput.value = '';
      applyPreset('all');
    });

    sortHeaders.forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (sortKey === key) {
          sortDir = -sortDir;
        } else {
          sortKey = key;
          sortDir = 1;
        }
        render();
      });
    });

    // Keyboard shortcut: press `/` to focus search bar.
    document.addEventListener('keydown', (event) => {
      if (event.key === '/' && document.activeElement !== qInput && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) {
        event.preventDefault();
        qInput.focus();
      }
    });

    // Honor initial preset if supplied via URL query string (without clobbering explicit selects).
    if (params.get('preset') && !params.get('cat') && !params.get('sev') && !params.get('eff') && !params.get('impl') && !params.get('pr') && !params.get('media') && !params.get('prior')) {
      applyPreset(params.get('preset'));
    } else {
      presetButtons.forEach((btn) => btn.classList.toggle('active', btn.dataset.preset === activePreset));
      render();
    }
  }

  function initPrPlanExplorer() {
    const qInput = document.getElementById('pr-q');
    const catSel = document.getElementById('pr-cat');
    const prioSel = document.getElementById('pr-prio');
    const sizeSel = document.getElementById('pr-size');
    const statusSel = document.getElementById('pr-status');
    const resetBtn = document.getElementById('pr-reset');
    const countEl = document.getElementById('pr-match-count');
    const cards = Array.from(document.querySelectorAll('.pr-card'));
    const emptyEl = document.getElementById('pr-empty-state');
    const presetButtons = Array.from(document.querySelectorAll('.chip-btn[data-pr-preset]'));
    let activePreset = 'all';

    // Restore filters from query params so filtered PR views are shareable.
    const params = new URLSearchParams(window.location.search);
    if (params.get('q')) qInput.value = params.get('q');
    if (params.get('cat')) catSel.value = params.get('cat');
    if (params.get('prio')) prioSel.value = params.get('prio');
    if (params.get('size')) sizeSel.value = params.get('size');
    if (params.get('status')) statusSel.value = params.get('status');
    if (params.get('preset')) activePreset = params.get('preset');

    function syncUrl() {
      const next = new URLSearchParams();
      if (qInput.value.trim()) next.set('q', qInput.value.trim());
      if (catSel.value) next.set('cat', catSel.value);
      if (prioSel.value) next.set('prio', prioSel.value);
      if (sizeSel.value) next.set('size', sizeSel.value);
      if (statusSel.value) next.set('status', statusSel.value);
      if (activePreset && activePreset !== 'all') next.set('preset', activePreset);
      const qs = next.toString();
      const target = (qs ? `${window.location.pathname}?${qs}` : window.location.pathname) + (window.location.hash || '');
      try { window.history.replaceState(null, '', target); } catch (_) {}
    }

    function applyPreset(preset) {
      activePreset = preset;
      catSel.value = '';
      prioSel.value = '';
      sizeSel.value = '';
      statusSel.value = '';
      if (preset === 'p0') prioSel.value = 'P0 Critical';
      else if (preset === 'implemented') statusSel.value = 'implemented';
      else if (preset === 'skipped') statusSel.value = 'skipped';
      else if (preset === 'deferred') statusSel.value = 'deferred';
      else if (preset === 'xs') sizeSel.value = 'XS';
      else if (preset === 'ready') statusSel.value = 'ready';
      else if (preset === 'coord') statusSel.value = 'coord';
      else if (preset === 'wasm') statusSel.value = 'wasm';
      else if (preset === 'large') sizeSel.value = 'L';
      presetButtons.forEach((btn) => btn.classList.toggle('active', btn.dataset.prPreset === preset));
      render();
    }

    function render() {
      const query = qInput.value.trim().toLowerCase();
      const terms = query ? query.split(/\s+/) : [];
      let shown = 0;

      cards.forEach((card) => {
        let visible = true;
        if (catSel.value && card.dataset.category !== catSel.value) visible = false;
        if (prioSel.value && card.dataset.priority !== prioSel.value) visible = false;
        if (sizeSel.value && card.dataset.size !== sizeSel.value) visible = false;
        if (statusSel.value === 'implemented' && card.dataset.impl !== 'implemented') visible = false;
        if (statusSel.value === 'skipped' && card.dataset.impl !== 'skipped') visible = false;
        if (statusSel.value === 'deferred' && card.dataset.impl !== 'deferred') visible = false;
        if (statusSel.value === 'ready' && card.dataset.coord === '1') visible = false;
        if (statusSel.value === 'coord' && card.dataset.coord !== '1') visible = false;
        if (statusSel.value === 'wasm' && card.dataset.wasm !== '1') visible = false;
        if (visible && terms.length > 0) {
          const hay = card.dataset.search || '';
          for (const term of terms) {
            if (!hay.includes(term)) {
              visible = false;
              break;
            }
          }
        }
        card.style.display = visible ? '' : 'none';
        if (visible) shown++;
      });

      countEl.textContent = `Showing ${shown} of ${cards.length} proposed PRs`;
      if (emptyEl) emptyEl.style.display = shown === 0 ? '' : 'none';
      syncUrl();
    }

    presetButtons.forEach((btn) => {
      btn.addEventListener('click', () => applyPreset(btn.dataset.prPreset));
    });

    document.querySelectorAll('.kpi-card[data-pr-preset]').forEach((card) => {
      card.addEventListener('click', () => {
        applyPreset(card.dataset.prPreset);
        document.getElementById('pr-catalog').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    document.querySelectorAll('.kpi-card[data-open-panel]').forEach((card) => {
      card.addEventListener('click', () => {
        const panel = document.getElementById(card.dataset.openPanel);
        if (panel) {
          panel.open = true;
          panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    });

    [catSel, prioSel, sizeSel, statusSel].forEach((sel) => {
      sel.addEventListener('change', () => {
        activePreset = 'custom';
        presetButtons.forEach((btn) => btn.classList.remove('active'));
        render();
      });
    });

    qInput.addEventListener('input', () => render());

    resetBtn.addEventListener('click', () => {
      qInput.value = '';
      applyPreset('all');
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === '/' && document.activeElement !== qInput && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) {
        event.preventDefault();
        qInput.focus();
      }
    });

    if (params.get('preset') && !params.get('cat') && !params.get('prio') && !params.get('size') && !params.get('status')) {
      applyPreset(params.get('preset'));
    } else {
      presetButtons.forEach((btn) => btn.classList.toggle('active', btn.dataset.prPreset === activePreset));
      render();
    }

    // Handle deep links like pr-plan.html#PR-CAM-01 or pr-plan.html#OPEN-01.
    function focusHashTarget() {
      const rawHash = window.location.hash ? window.location.hash.slice(1) : '';
      if (!rawHash) return;
      const target = document.getElementById(rawHash) || document.getElementById(rawHash.toUpperCase());
      if (!target) return;

      // Ensure parent <details> panel is expanded for #OPEN-* anchors.
      const parentDetails = target.closest('details');
      if (parentDetails) parentDetails.open = true;

      // Clear filters if the targeted PR card is currently hidden.
      if (target.classList.contains('pr-card') && target.style.display === 'none') {
        qInput.value = '';
        applyPreset('all');
      }

      document.querySelectorAll('.pr-card-highlight').forEach((el) => el.classList.remove('pr-card-highlight'));
      target.classList.add('pr-card-highlight');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => target.classList.remove('pr-card-highlight'), 2600);
    }

    focusHashTarget();
    window.addEventListener('hashchange', focusHashTarget);
  }

  function initBranchesExplorer() {
    const qInput = document.getElementById('br-q');
    const catSel = document.getElementById('br-cat');
    const prioSel = document.getElementById('br-prio');
    const sizeSel = document.getElementById('br-size');
    const mediaSel = document.getElementById('br-media');
    const resetBtn = document.getElementById('br-reset');
    const countEl = document.getElementById('br-match-count');
    const emptyEl = document.getElementById('br-empty-state');
    const cards = Array.from(document.querySelectorAll('.br-card'));

    const params = new URLSearchParams(window.location.search);
    if (params.get('q')) qInput.value = params.get('q');
    if (params.get('cat')) catSel.value = params.get('cat');
    if (params.get('prio')) prioSel.value = params.get('prio');
    if (params.get('size')) sizeSel.value = params.get('size');
    if (params.get('media')) mediaSel.value = params.get('media');

    function syncUrl() {
      const next = new URLSearchParams();
      if (qInput.value.trim()) next.set('q', qInput.value.trim());
      if (catSel.value) next.set('cat', catSel.value);
      if (prioSel.value) next.set('prio', prioSel.value);
      if (sizeSel.value) next.set('size', sizeSel.value);
      if (mediaSel.value) next.set('media', mediaSel.value);
      const qs = next.toString();
      try { window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname); } catch (_) {}
    }

    function render() {
      const q = qInput.value.trim().toLowerCase();
      const terms = q ? q.split(/\s+/) : [];
      let shown = 0;
      cards.forEach((card) => {
        let visible = true;
        if (catSel.value && card.dataset.category !== catSel.value) visible = false;
        if (prioSel.value && card.dataset.priority !== prioSel.value) visible = false;
        if (sizeSel.value && card.dataset.size !== sizeSel.value) visible = false;
        if (mediaSel.value === 'gif' && card.dataset.gif !== '1') visible = false;
        if (visible && terms.length > 0) {
          const hay = card.dataset.search || '';
          for (const term of terms) {
            if (!hay.includes(term)) { visible = false; break; }
          }
        }
        card.style.display = visible ? '' : 'none';
        if (visible) shown++;
      });
      countEl.textContent = `Showing ${shown} of ${cards.length} fix branches`;
      if (emptyEl) emptyEl.style.display = shown === 0 ? '' : 'none';
      syncUrl();
    }

    [catSel, prioSel, sizeSel, mediaSel].forEach((sel) => sel.addEventListener('change', render));
    qInput.addEventListener('input', render);
    resetBtn.addEventListener('click', () => {
      qInput.value = '';
      catSel.value = '';
      prioSel.value = '';
      sizeSel.value = '';
      mediaSel.value = '';
      render();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === '/' && document.activeElement !== qInput && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) {
        event.preventDefault();
        qInput.focus();
      }
    });
    render();
  }
})();

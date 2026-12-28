'use strict';

(() => {
  const state = {
    token: localStorage.getItem('cloudpass_token') || '',
    user: null,
    routes: [],
    passTypes: [],
    currency: 'INR',
    selectedRouteId: null,
    selectedPassType: 'DAILY',
    appliedPromo: '',
    currentQuote: null,
    passes: [],
    passFilter: 'ALL',
    authMode: 'login',
    activeView: 'book',
  };

  function el(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMoney(paise, currency = state.currency) {
    const code = currency || 'INR';
    const numeric = Number(paise || 0);
    const hasFraction = numeric % 100 !== 0;
    const locale = code === 'INR' ? 'en-IN' : 'en-US';
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: code,
      minimumFractionDigits: hasFraction ? 2 : 0,
      maximumFractionDigits: 2,
    }).format(numeric / 100);
  }

  function formatDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatTime(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function showToast(message, type = 'info') {
    const container = el('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 4200);
  }

  function makeIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `idem-${window.crypto.randomUUID()}`;
    }
    return `idem-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  async function api(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    const resp = await fetch(path, {
      ...options,
      headers,
    });
    const instanceId = resp.headers.get('X-Instance-Id');
    if (instanceId) {
      const badge = el('hero-instance-badge');
      if (badge) badge.textContent = `Node: ${instanceId}`;
    }
    const contentType = resp.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await resp.json() : await resp.text();
    if (!resp.ok) {
      const err = new Error((data && data.error) || `Request failed (${resp.status})`);
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // Modal helpers
  function openModal(id) {
    el(id).classList.remove('hidden');
  }

  function closeModal(id) {
    el(id).classList.add('hidden');
  }

  // Navigation
  function switchView(viewName) {
    state.activeView = viewName;
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      const active = btn.dataset.view === viewName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.view').forEach((section) => {
      section.classList.toggle('active', section.id === `view-${viewName}`);
    });

    if (viewName === 'passes') {
      loadMyPasses();
    } else if (viewName === 'verify') {
      renderVerifyGate();
    } else if (viewName === 'cloud') {
      loadCloudDashboard();
      renderScalingSimulator();
    }
  }

  // Auth UI
  function renderAuthArea() {
    const area = el('auth-area');
    const note = el('book-auth-note');
    if (!state.user) {
      area.innerHTML = `<button class="btn btn-secondary btn-sm" id="btn-open-auth">Sign In</button>`;
      el('btn-open-auth').addEventListener('click', () => openModal('auth-modal'));
      if (note) {
        note.textContent = 'Sign in to link passes to your cloud account and prevent ticket loss.';
      }
      return;
    }

    const roleBadge = state.user.role === 'ADMIN' ? 'CONDUCTOR' : state.user.discountProfile;
    area.innerHTML = `
      <div class="user-chip">
        <span>${escapeHtml(state.user.fullName.split(' ')[0])}</span>
        <span class="user-role">${escapeHtml(roleBadge)}</span>
      </div>
      <button class="btn btn-secondary btn-sm" id="btn-logout">Sign Out</button>
    `;
    el('btn-logout').addEventListener('click', () => {
      state.token = '';
      state.user = null;
      state.passes = [];
      localStorage.removeItem('cloudpass_token');
      renderAuthArea();
      fetchQuote();
      if (state.activeView === 'passes') renderPasses();
      if (state.activeView === 'verify') renderVerifyGate();
      if (state.activeView === 'cloud') loadAuditLogs();
      showToast('Signed out securely.', 'info');
    });

    if (note) {
      note.textContent = `Signed in as ${state.user.email} (${state.user.discountProfile} fare profile).`;
    }
    const nameInput = el('passenger-name');
    if (nameInput && !nameInput.value) {
      nameInput.value = state.user.fullName;
    }
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    document.querySelectorAll('.auth-tab').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.authMode === mode);
    });
    el('register-fields').classList.toggle('hidden', mode !== 'register');
    el('btn-auth-submit').textContent = mode === 'register' ? 'Create Account' : 'Sign In';
    el('auth-modal-title').textContent =
      mode === 'register' ? 'Create CloudPass Account' : 'Sign in to CloudPass';
    el('auth-error').classList.add('hidden');
  }

  async function performLogin(email, password) {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('cloudpass_token', data.token);
    renderAuthArea();
    closeModal('auth-modal');
    await fetchQuote();
    if (state.activeView === 'passes') await loadMyPasses();
    if (state.activeView === 'verify') await renderVerifyGate();
    if (state.activeView === 'cloud') await loadAuditLogs();
    showToast(`Welcome back, ${data.user.fullName}!`, 'success');
  }

  async function restoreSession() {
    if (!state.token) return;
    try {
      const data = await api('/api/auth/me');
      state.user = data.user;
    } catch {
      state.token = '';
      state.user = null;
      localStorage.removeItem('cloudpass_token');
    }
  }

  // Routes & Booking
  async function loadRoutes() {
    const data = await api('/api/routes');
    state.routes = data.routes;
    state.passTypes = data.passTypes;
    state.currency = data.currency || 'INR';
    if (!state.selectedRouteId && state.routes.length > 0) {
      state.selectedRouteId = state.routes[0].id;
    }

    renderPassTypeButtons();
    renderRoutesList();
    populateVerifyRoutes();
    await fetchQuote();
  }

  function renderPassTypeButtons() {
    const grid = el('pass-type-grid');
    grid.innerHTML = state.passTypes
      .map(
        (pt) => `
      <button type="button" class="pass-type-btn ${state.selectedPassType === pt.code ? 'selected' : ''}" data-pass-type="${escapeHtml(pt.code)}">
        <div class="pt-name">${escapeHtml(pt.label)}</div>
        <div class="pt-desc">${escapeHtml(pt.maxRides ? '1 ride · 24h' : `${pt.durationHours / 24} day${pt.durationHours > 24 ? 's' : ''} unlimited`)}</div>
      </button>`
      )
      .join('');

    grid.querySelectorAll('.pass-type-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedPassType = btn.dataset.passType;
        renderPassTypeButtons();
        fetchQuote();
      });
    });
  }

  function renderRoutesList() {
    const query = (el('route-search').value || '').trim().toLowerCase();
    const list = el('routes-list');
    const filtered = state.routes.filter((r) => {
      if (!query) return true;
      return (
        r.code.toLowerCase().includes(query) ||
        r.name.toLowerCase().includes(query) ||
        r.origin.toLowerCase().includes(query) ||
        r.destination.toLowerCase().includes(query)
      );
    });

    if (filtered.length === 0) {
      list.innerHTML = `<div class="empty-state"><p class="muted">No routes match "${escapeHtml(query)}".</p></div>`;
      return;
    }

    list.innerHTML = filtered
      .map(
        (r) => `
      <div class="route-card ${state.selectedRouteId === r.id ? 'selected' : ''}" data-route-id="${r.id}" tabindex="0" role="button">
        <div>
          <span class="route-code">${escapeHtml(r.code)}</span>
          <div class="route-title">${escapeHtml(r.name)}</div>
          <div class="route-path">${escapeHtml(r.origin)} &rarr; ${escapeHtml(r.destination)}</div>
          <div class="route-meta">
            <span>${r.distance_km} km</span>
            <span>Every ${r.frequency_min} min</span>
            <span>${r.active_buses} active buses</span>
          </div>
        </div>
        <div class="route-price">
          <div class="amount">${formatMoney(r.base_fare_cents)}</div>
          <div class="unit">base single fare</div>
        </div>
      </div>`
      )
      .join('');

    list.querySelectorAll('.route-card').forEach((card) => {
      const select = () => {
        state.selectedRouteId = Number(card.dataset.routeId);
        renderRoutesList();
        fetchQuote();
      };
      card.addEventListener('click', select);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          select();
        }
      });
    });

    const selected = state.routes.find((r) => r.id === state.selectedRouteId);
    el('selected-route-badge').textContent = selected ? `${selected.code} · ${selected.name}` : 'Select route';
  }

  function populateVerifyRoutes() {
    const select = el('verify-route');
    if (!select) return;
    select.innerHTML =
      `<option value="">Any Route</option>` +
      state.routes
        .map((r) => `<option value="${escapeHtml(r.code)}">${escapeHtml(r.code)} — ${escapeHtml(r.name)}</option>`)
        .join('');
  }

  async function fetchQuote(extraTamperPayload = null) {
    if (!state.selectedRouteId) return;
    try {
      const body = {
        routeId: state.selectedRouteId,
        passType: state.selectedPassType,
        promoCode: state.appliedPromo,
        ...(extraTamperPayload || {}),
      };
      const data = await api('/api/pricing/quote', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      state.currentQuote = data.quote;
      renderQuote(data.quote);

      const promoFeedback = el('promo-feedback');
      if (data.promoApplied) {
        promoFeedback.className = 'field-hint ok';
        promoFeedback.textContent = `Applied ${data.quote.promoCode} (${data.quote.promoLabel})`;
      } else if (data.invalidPromo) {
        promoFeedback.className = 'field-hint err';
        promoFeedback.textContent = 'Promo code not recognized. Try CLOUD10 or COMMUTE5.';
      } else {
        promoFeedback.className = 'field-hint';
        promoFeedback.textContent = '';
      }

      if (data.tamperDetected) {
        showToast(
          `Tamper blocked! Server ignored [${data.ignoredClientFields.join(', ')}] and enforced ${formatMoney(data.quote.totalCents)}.`,
          'warn'
        );
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderQuote(q) {
    const lines = [
      `<div class="quote-line"><span>${escapeHtml(q.passTypeLabel)} (${escapeHtml(q.routeCode)})</span><span>${formatMoney(q.subtotalCents, q.currency)}</span></div>`,
    ];
    if (q.discountCents > 0) {
      lines.push(
        `<div class="quote-line discount"><span>${escapeHtml(q.discountProfileLabel)} (-${Math.round(q.discountRate * 100)}%)</span><span>-${formatMoney(q.discountCents, q.currency)}</span></div>`
      );
    }
    if (q.promoDiscountCents > 0) {
      lines.push(
        `<div class="quote-line discount"><span>Promo ${escapeHtml(q.promoCode)}</span><span>-${formatMoney(q.promoDiscountCents, q.currency)}</span></div>`
      );
    }
    lines.push(
      `<div class="quote-line"><span>GST (${Math.round(q.taxRate * 100)}%)</span><span>${formatMoney(q.taxCents, q.currency)}</span></div>`,
      `<div class="quote-line total"><span>Total Payable</span><span>${formatMoney(q.totalCents, q.currency)}</span></div>`
    );
    el('quote-lines').innerHTML = lines.join('');
    el('quote-hash').textContent = `HMAC pricing hash: ${q.pricingHash.slice(0, 28)}…`;
  }

  function showIssuedPassModal(pass) {
    el('pass-modal-body').innerHTML = `
      <div class="issued-pass">
        <div class="qr-frame qr-frame-lg">${pass.qrSvg}</div>
        <div>
          <div class="mono" style="font-size:15px;font-weight:700;">${escapeHtml(pass.passCode)}</div>
          <div class="muted">${escapeHtml(pass.routeCode)} · ${escapeHtml(pass.routeName)} (${escapeHtml(pass.passType)})</div>
        </div>
        <div class="issued-meta">
          <div><strong>Holder:</strong> ${escapeHtml(pass.passengerName)} (ID ****${escapeHtml(pass.idLast4)})</div>
          <div><strong>Valid Window:</strong> ${formatDateTime(pass.validFrom)} &rarr; ${formatDateTime(pass.validUntil)}</div>
          <div><strong>Server Total Paid:</strong> ${formatMoney(pass.totalCents, pass.currency)} (${escapeHtml(pass.paymentRef)})</div>
          <div><strong>QR Token (v${pass.tokenVersion}):</strong> <span class="mono">${escapeHtml(pass.qrToken)}</span></div>
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-modal-copy-qr">Copy QR Token</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-modal-open-wallet">Open My Passes</button>
        </div>
      </div>
    `;
    el('btn-modal-copy-qr').addEventListener('click', () => copyText(pass.qrToken, 'QR token copied!'));
    el('btn-modal-open-wallet').addEventListener('click', () => {
      closeModal('pass-modal');
      switchView('passes');
    });
    openModal('pass-modal');
  }

  async function copyText(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg, 'success');
    } catch {
      showToast('Copy failed — select token manually.', 'warn');
    }
  }

  // My Passes Wallet
  async function loadMyPasses() {
    if (!state.user) {
      state.passes = [];
      renderPasses();
      return;
    }
    try {
      const data = await api('/api/passes');
      state.passes = data.passes;
      renderPasses();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function statusPillClass(status) {
    if (status === 'ACTIVE') return 'pill-success';
    if (status === 'SUSPENDED') return 'pill-danger';
    if (status === 'USED') return 'pill-slate';
    return 'pill-warn';
  }

  function renderPasses() {
    const container = el('passes-container');
    if (!state.user) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>Sign in to recover your passes</h3>
          <p class="muted">Every ticket purchased on CloudPass is securely stored in the cloud across all your devices.</p>
          <button class="btn btn-primary" id="btn-wallet-signin">Sign In</button>
        </div>`;
      el('btn-wallet-signin').addEventListener('click', () => openModal('auth-modal'));
      return;
    }

    const filtered = state.passes.filter((p) =>
      state.passFilter === 'ALL' ? true : p.status === state.passFilter
    );

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>No ${state.passFilter === 'ALL' ? '' : state.passFilter.toLowerCase() + ' '}passes found</h3>
          <p class="muted">Book your first tamper-proof digital bus pass from the Book Pass tab.</p>
          <button class="btn btn-primary" id="btn-wallet-book">Book a Pass</button>
        </div>`;
      el('btn-wallet-book').addEventListener('click', () => switchView('book'));
      return;
    }

    container.innerHTML = filtered
      .map((p) => {
        const topClass = p.status.toLowerCase();
        const isFrozen = p.status === 'SUSPENDED';
        const isUsable = p.status === 'ACTIVE' || p.status === 'SUSPENDED';
        return `
        <article class="pass-card">
          <div class="pass-card-top ${topClass}">
            <div>
              <div style="font-weight:750;font-size:15px;">${escapeHtml(p.routeCode)} · ${escapeHtml(p.routeName)}</div>
              <div style="font-size:11.5px;opacity:0.85;">${escapeHtml(p.passType)} PASS · Token v${p.tokenVersion}</div>
            </div>
            <span class="pill ${statusPillClass(p.status)}">${escapeHtml(p.status)}</span>
          </div>
          <div class="pass-card-body">
            <div class="qr-frame">${p.qrSvg}</div>
            <div class="pass-details">
              <div class="code">${escapeHtml(p.passCode)}</div>
              <div><strong>Holder:</strong> ${escapeHtml(p.passengerName)} (****${escapeHtml(p.idLast4)})</div>
              <div><strong>Valid:</strong> ${formatDateTime(p.validFrom)} &rarr; ${formatDateTime(p.validUntil)}</div>
              <div><strong>Rides:</strong> ${p.ridesUsed}${p.maxRides ? ` / ${p.maxRides}` : ' (unlimited)'}</div>
              <div><strong>Paid:</strong> ${formatMoney(p.totalCents, p.currency)} · <span class="mono">${escapeHtml(p.paymentRef)}</span></div>
            </div>
          </div>
          <div class="pass-card-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-copy-qr="${escapeHtml(p.qrToken)}">Copy QR</button>
            ${
              isUsable
                ? `<button type="button" class="btn btn-secondary btn-sm" data-rotate-code="${escapeHtml(p.passCode)}">Rotate QR</button>
                   <button type="button" class="btn ${isFrozen ? 'btn-primary' : 'btn-outline-danger'} btn-sm" data-toggle-code="${escapeHtml(p.passCode)}" data-target-status="${isFrozen ? 'ACTIVE' : 'SUSPENDED'}">${isFrozen ? 'Restore' : 'Freeze / Stolen'}</button>`
                : ''
            }
          </div>
        </article>`;
      })
      .join('');

    container.querySelectorAll('[data-copy-qr]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.dataset.copyQr, 'Signed QR token copied!'));
    });

    container.querySelectorAll('[data-rotate-code]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const data = await api(`/api/passes/${btn.dataset.rotateCode}/rotate`, { method: 'POST' });
          showToast(data.message, 'success');
          await loadMyPasses();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    container.querySelectorAll('[data-toggle-code]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/passes/${btn.dataset.toggleCode}/status`, {
            method: 'POST',
            body: JSON.stringify({ status: btn.dataset.targetStatus }),
          });
          showToast(
            btn.dataset.targetStatus === 'SUSPENDED'
              ? 'Pass frozen immediately across all servers!'
              : 'Pass restored and active again.',
            'success'
          );
          await loadMyPasses();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  // Conductor Verify Desk
  async function renderVerifyGate() {
    const isAdmin = state.user && state.user.role === 'ADMIN';
    el('verify-role-gate').classList.toggle('hidden', Boolean(isAdmin));
    el('verify-workspace').classList.toggle('hidden', !isAdmin);
    if (!isAdmin) return;

    await Promise.all([loadVerifyQuickPicks(), loadScans()]);
  }

  async function loadVerifyQuickPicks() {
    try {
      const data = await api('/api/passes?scope=all');
      const list = el('verify-quick-list');
      if (data.passes.length === 0) {
        list.innerHTML = `<div class="muted" style="font-size:12px;">No passes issued yet. Book a pass first to scan it here.</div>`;
        return;
      }
      list.innerHTML = data.passes
        .slice(0, 12)
        .map(
          (p) => `
        <button type="button" class="quick-item" data-load-token="${escapeHtml(p.qrToken)}" data-load-route="${escapeHtml(p.routeCode)}">
          <span><strong class="mono">${escapeHtml(p.passCode)}</strong> · ${escapeHtml(p.routeCode)} (${escapeHtml(p.passType)})</span>
          <span class="pill ${statusPillClass(p.status)}">${escapeHtml(p.status)}</span>
        </button>`
        )
        .join('');

      list.querySelectorAll('.quick-item').forEach((btn) => {
        btn.addEventListener('click', () => {
          el('verify-token').value = btn.dataset.loadToken;
          el('verify-route').value = btn.dataset.loadRoute;
        });
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function loadScans() {
    try {
      const data = await api('/api/scans');
      const tbody = el('scans-tbody');
      if (data.scans.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="muted">No scans recorded yet.</td></tr>`;
        return;
      }
      tbody.innerHTML = data.scans
        .map(
          (s) => `
        <tr>
          <td>${formatTime(s.scanned_at)}</td>
          <td class="mono">${escapeHtml(s.pass_code || '—')}</td>
          <td>${escapeHtml(s.route_code || '—')}</td>
          <td><span class="pill ${s.result === 'VALID' ? 'pill-success' : 'pill-danger'}">${escapeHtml(s.result)}</span></td>
          <td class="mono">${escapeHtml(s.instance_id)}</td>
        </tr>`
        )
        .join('');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function handleVerify(tokenOverride = null) {
    const qrToken = tokenOverride !== null ? tokenOverride : el('verify-token').value.trim();
    const routeCode = el('verify-route').value;
    const boardingStop = el('verify-stop').value.trim();
    const resultBox = el('verify-result');

    try {
      const data = await api('/api/passes/verify', {
        method: 'POST',
        body: JSON.stringify({ qrToken, routeCode, boardingStop }),
      });

      resultBox.classList.remove('hidden', 'valid', 'invalid');
      resultBox.classList.add(data.valid ? 'valid' : 'invalid');
      if (data.valid && data.pass) {
        resultBox.innerHTML = `
          <h3>&#10003; VALID PASS — Boarding Approved</h3>
          <div>${escapeHtml(data.reason)}</div>
          <div style="margin-top:6px;font-size:12.5px;">
            <strong>${escapeHtml(data.pass.passengerName)}</strong> (ID ****${escapeHtml(data.pass.idLast4)}) ·
            ${escapeHtml(data.pass.routeCode)} (${escapeHtml(data.pass.passType)}) ·
            Rides: ${data.pass.ridesUsed}${data.pass.maxRides ? `/${data.pass.maxRides}` : ' (unlimited)'}
          </div>`;
      } else {
        resultBox.innerHTML = `
          <h3>&#10005; REJECTED — ${escapeHtml(data.result)}</h3>
          <div>${escapeHtml(data.reason)}</div>`;
      }
      await Promise.all([loadScans(), loadVerifyQuickPicks()]);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // Cloud & Auto-Scaling Telemetry
  async function loadCloudDashboard() {
    try {
      const data = await api('/api/system/stats');
      const t = data.telemetry;
      const d = data.database;
      el('kpi-instance').textContent = t.instanceId;
      el('kpi-uptime').textContent = `Uptime: ${t.uptimeSeconds}s · ${d.activePasses} active passes`;
      el('kpi-requests').textContent = t.totalRequests.toLocaleString();
      el('kpi-rps').textContent = `${t.requestsPerSecond} req/s live · ${t.activeConnections} active`;
      el('kpi-latency').textContent = `${t.p95LatencyMs} ms`;
      el('kpi-mem').textContent = `Avg ${t.avgLatencyMs} ms · RSS ${t.memoryRssMb} MB`;
      const blocked = t.priceTamperBlocksTotal + t.verificationFailuresTotal + t.rateLimitBlocksTotal;
      el('kpi-blocked').textContent = String(blocked);
      el('kpi-tamper').textContent = `Price tamper: ${d.priceTamperBlocks} · Bad scans: ${d.blockedScans}`;
    } catch (err) {
      showToast(err.message, 'error');
    }
    await loadAuditLogs();
  }

  async function loadAuditLogs() {
    const tbody = el('audit-tbody');
    const badge = el('audit-scope-badge');
    if (!state.user) {
      badge.textContent = 'Sign in to view logs';
      tbody.innerHTML = `<tr><td colspan="7" class="muted">Sign in to inspect security &amp; audit events.</td></tr>`;
      return;
    }

    try {
      const data = await api('/api/audit');
      badge.textContent = data.scope === 'global' ? 'Global Admin Log' : 'My Account Log';
      if (data.logs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="muted">No events logged yet.</td></tr>`;
        return;
      }
      tbody.innerHTML = data.logs
        .map((row) => {
          const sevClass =
            row.severity === 'HIGH'
              ? 'pill-danger'
              : row.severity === 'WARN'
                ? 'pill-warn'
                : 'pill-slate';
          return `
          <tr>
            <td>${formatTime(row.createdAt)}</td>
            <td class="mono">${escapeHtml(row.eventType)}</td>
            <td><span class="pill ${sevClass}">${escapeHtml(row.severity)}</span></td>
            <td>${escapeHtml(row.actorEmail || 'anonymous')}</td>
            <td class="mono">${escapeHtml(row.targetRef || '—')}</td>
            <td class="mono" style="max-width:260px;word-break:break-word;">${escapeHtml(JSON.stringify(row.details))}</td>
            <td class="mono">${escapeHtml(row.instanceId)}</td>
          </tr>`;
        })
        .join('');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // Interactive Scaling Simulator SVG Chart
  function renderScalingSimulator() {
    const peakTraffic = Number(el('sim-traffic').value);
    const maxPods = Number(el('sim-pods').value);
    el('sim-traffic-val').textContent = peakTraffic.toLocaleString();
    el('sim-pods-val').textContent = String(maxPods);

    const perPodCapacity = 180; // req/s per Node.js pod at comfortable ~65% CPU
    const tradCapacity = 360; // 2 fixed legacy servers
    const minPods = 2;

    // 16 time intervals representing morning rush hour curve
    const labels = [
      '06:00', '06:30', '07:00', '07:30', '08:00', '08:30', '09:00', '09:30',
      '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30',
    ];
    const shape = [0.18, 0.28, 0.48, 0.72, 0.95, 1.0, 0.92, 0.76, 0.52, 0.36, 0.28, 0.32, 0.42, 0.34, 0.24, 0.2];

    const tradLatency = [];
    const cloudLatency = [];
    const podsHistory = [];
    let droppedTraditional = 0;
    let totalRequests = 0;

    for (let i = 0; i < shape.length; i += 1) {
      const rps = Math.round(peakTraffic * shape[i]);
      totalRequests += rps * 1800; // 30-min bucket

      const tradUtil = rps / tradCapacity;
      if (tradUtil <= 1) {
        tradLatency.push(Math.round(35 + tradUtil * 80));
      } else {
        tradLatency.push(Math.min(1800, Math.round(140 + (tradUtil - 1) * 950)));
        droppedTraditional += (rps - tradCapacity) * 1800;
      }

      const desiredPods = Math.max(minPods, Math.min(maxPods, Math.ceil(rps / perPodCapacity)));
      podsHistory.push(desiredPods);
      const cloudCap = desiredPods * perPodCapacity;
      const cloudUtil = rps / cloudCap;
      if (cloudUtil <= 1) {
        cloudLatency.push(Math.round(28 + cloudUtil * 34));
      } else {
        cloudLatency.push(Math.min(480, Math.round(62 + (cloudUtil - 1) * 320)));
      }
    }

    const maxLat = Math.max(300, ...tradLatency, ...cloudLatency);
    const w = 860;
    const h = 230;
    const padL = 52;
    const padR = 24;
    const padT = 18;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    const xAt = (i) => padL + (i / (labels.length - 1)) * plotW;
    const yAt = (val) => padT + plotH - (val / maxLat) * plotH;

    const toPolyline = (arr) => arr.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');

    const gridLines = [0, 0.25, 0.5, 0.75, 1]
      .map((f) => {
        const val = Math.round(maxLat * f);
        const y = yAt(val).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="#e2e8f0" stroke-dasharray="3,3"/>
                <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" fill="#64748b" font-size="11">${val}ms</text>`;
      })
      .join('');

    const xLabels = labels
      .filter((_, idx) => idx % 2 === 0)
      .map((lbl, i) => {
        const x = xAt(i * 2).toFixed(1);
        return `<text x="${x}" y="${h - 10}" text-anchor="middle" fill="#64748b" font-size="11">${lbl}</text>`;
      })
      .join('');

    const peakPodsUsed = Math.max(...podsHistory);
    const avgCloudLat = Math.round(cloudLatency.reduce((a, b) => a + b, 0) / cloudLatency.length);
    const peakTradLat = Math.max(...tradLatency);
    const tradAvailability = Math.max(50, ((1 - droppedTraditional / totalRequests) * 100)).toFixed(2);
    const cloudDropped = shape.reduce((sum, f, idx) => {
      const rps = Math.round(peakTraffic * f);
      const cap = podsHistory[idx] * perPodCapacity;
      return sum + Math.max(0, rps - cap) * 1800;
    }, 0);
    const cloudAvailability = Math.max(90, ((1 - cloudDropped / totalRequests) * 100)).toFixed(2);

    el('scaling-chart').innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Latency comparison between Traditional Fixed Server and CloudPass Auto-Scaling">
        ${gridLines}
        ${xLabels}
        <polyline fill="none" stroke="#dc2626" stroke-width="2.5" points="${toPolyline(tradLatency)}" />
        <polyline fill="none" stroke="#0f766e" stroke-width="3" points="${toPolyline(cloudLatency)}" />
        ${cloudLatency
          .map(
            (v, i) =>
              `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(v).toFixed(1)}" r="3.2" fill="#0f766e"><title>${labels[i]} · ${v}ms · ${podsHistory[i]} pods</title></circle>`
          )
          .join('')}
      </svg>`;

    el('sim-summary').innerHTML = `
      <div class="sim-stat">
        <div class="label">Auto-Scaled Pods</div>
        <div class="val" style="color:var(--primary);">${minPods} &rarr; ${peakPodsUsed} pods</div>
      </div>
      <div class="sim-stat">
        <div class="label">CloudPass Avg Latency</div>
        <div class="val" style="color:var(--primary);">${avgCloudLat} ms</div>
      </div>
      <div class="sim-stat">
        <div class="label">Traditional Peak Latency</div>
        <div class="val" style="color:#dc2626;">${peakTradLat} ms</div>
      </div>
      <div class="sim-stat">
        <div class="label">Success Rate (Cloud vs Fixed)</div>
        <div class="val">${cloudAvailability}% <span class="muted" style="font-size:12px;">vs ${tradAvailability}%</span></div>
      </div>`;
  }

  // Event bindings
  function initEvents() {
    document.querySelectorAll('.nav-tab').forEach((tab) => {
      tab.addEventListener('click', () => switchView(tab.dataset.view));
    });

    document.querySelectorAll('[data-close-modal]').forEach((node) => {
      node.addEventListener('click', () => closeModal(node.dataset.closeModal));
    });

    document.querySelectorAll('.auth-tab').forEach((tab) => {
      tab.addEventListener('click', () => setAuthMode(tab.dataset.authMode));
    });

    el('route-search').addEventListener('input', renderRoutesList);

    el('btn-apply-promo').addEventListener('click', () => {
      state.appliedPromo = el('promo-code').value.trim().toUpperCase();
      fetchQuote();
    });

    el('btn-test-tamper').addEventListener('click', () => {
      fetchQuote({ price: 1, totalCents: 100, discountRate: 0.99 });
    });

    el('booking-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.user) {
        openModal('auth-modal');
        showToast('Please sign in first to book a cloud-backed pass.', 'info');
        return;
      }

      const btn = el('btn-book-submit');
      btn.disabled = true;
      btn.textContent = 'Securing Pass…';
      try {
        const data = await api('/api/passes/book', {
          method: 'POST',
          headers: { 'Idempotency-Key': makeIdempotencyKey() },
          body: JSON.stringify({
            routeId: state.selectedRouteId,
            passType: state.selectedPassType,
            startDate: el('start-date').value,
            passengerName: el('passenger-name').value.trim(),
            idLast4: el('id-last4').value.trim(),
            paymentMethod: el('payment-method').value,
            promoCode: state.appliedPromo,
          }),
        });
        showIssuedPassModal(data.pass);
        showToast('Pass booked and backed up to the cloud!', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Book Secure Pass';
      }
    });

    el('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = el('auth-error');
      errBox.classList.add('hidden');
      const email = el('auth-email').value.trim();
      const password = el('auth-password').value;

      try {
        if (state.authMode === 'login') {
          await performLogin(email, password);
        } else {
          const data = await api('/api/auth/register', {
            method: 'POST',
            body: JSON.stringify({
              fullName: el('auth-name').value.trim(),
              email,
              password,
              discountProfile: el('auth-profile').value,
            }),
          });
          state.token = data.token;
          state.user = data.user;
          localStorage.setItem('cloudpass_token', data.token);
          renderAuthArea();
          closeModal('auth-modal');
          await fetchQuote();
          showToast(`Account created! Welcome, ${data.user.fullName}.`, 'success');
        }
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      }
    });

    el('btn-demo-user').addEventListener('click', () => {
      performLogin('alice@cloudpass.io', 'Pass1234!').catch((err) => showToast(err.message, 'error'));
    });

    el('btn-demo-admin').addEventListener('click', () => {
      performLogin('conductor@cloudpass.io', 'Admin1234!').catch((err) => showToast(err.message, 'error'));
    });

    el('btn-switch-conductor').addEventListener('click', () => {
      performLogin('conductor@cloudpass.io', 'Admin1234!').catch((err) => showToast(err.message, 'error'));
    });

    el('pass-filters').querySelectorAll('.filter-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        state.passFilter = pill.dataset.filter;
        el('pass-filters').querySelectorAll('.filter-pill').forEach((p) => {
          p.classList.toggle('active', p === pill);
        });
        renderPasses();
      });
    });

    el('btn-refresh-passes').addEventListener('click', loadMyPasses);
    el('btn-refresh-scans').addEventListener('click', loadScans);
    el('btn-refresh-cloud').addEventListener('click', loadCloudDashboard);

    el('verify-form').addEventListener('submit', (e) => {
      e.preventDefault();
      handleVerify();
    });

    el('btn-test-forged-qr').addEventListener('click', () => {
      const forged = 'BP1.BP-FAKE-9999.1.DEADBEEF00112233';
      el('verify-token').value = forged;
      handleVerify(forged);
    });

    el('sim-traffic').addEventListener('input', renderScalingSimulator);
    el('sim-pods').addEventListener('input', renderScalingSimulator);
  }

  async function init() {
    el('start-date').value = new Date().toISOString().slice(0, 10);
    initEvents();
    await restoreSession();
    renderAuthArea();
    await loadRoutes();
    renderScalingSimulator();
  }

  init().catch((err) => {
    console.error('Initialization failed:', err);
    showToast('Failed to initialize CloudPass.', 'error');
  });
})();

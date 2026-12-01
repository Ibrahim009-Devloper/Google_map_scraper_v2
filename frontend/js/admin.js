let adminToken = localStorage.getItem("adminToken") || null;
const API_BASE = String(window.LEADPULSE_API_BASE || "").trim().replace(/\/+$/, "");

function apiUrl(path) {
  if (!path) return API_BASE || "/";
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

const els = {
  user: document.getElementById("adminUser"),
  pass: document.getElementById("adminPass"),
  form: document.getElementById("adminLoginForm"),
  authTitle: document.getElementById("adminAuthTitle"),
  authSubtitle: document.getElementById("adminAuthSubtitle"),
  userField: document.getElementById("adminUserField"),
  passLabel: document.getElementById("adminPassLabel"),
  loginBtn: document.getElementById("adminLoginBtn"),
  loginLabel: document.getElementById("adminLoginLabel"),
  loginSpinner: document.getElementById("adminLoginSpinner"),
  logoutBtn: document.getElementById("adminLogoutBtn"),
  msg: document.getElementById("adminLoginMsg"),
  actionBanner: document.getElementById("adminActionBanner"),
  loginCard: document.getElementById("adminLoginCard"),
  dashboard: document.getElementById("adminDashboard"),
  status: document.getElementById("adminStatus"),
  storage: document.getElementById("storageBadge"),
  usersTable: document.getElementById("usersTable"),
  jobsTable: document.getElementById("jobsTable"),
  jobProxyCard: document.getElementById("jobProxyCard"),
  jobProxySummary: document.getElementById("jobProxySummary"),
  jobProxiesTable: document.getElementById("jobProxiesTable"),
  jobLeads: document.getElementById("jobLeads"),
  jobLeadCount: document.getElementById("jobLeadCount"),
  userCount: document.getElementById("userCount"),
  jobCount: document.getElementById("jobCount"),
  leadCount: document.getElementById("leadCount"),
  pendingCount: document.getElementById("pendingCount"),
  approvedCount: document.getElementById("approvedCount"),
  proxyModeBadge: document.getElementById("proxyModeBadge"),
  proxyCheckAllBtn: document.getElementById("proxyCheckAllBtn"),
  proxyReviveBtn: document.getElementById("proxyReviveBtn"),
  proxyClearBtn: document.getElementById("proxyClearBtn"),
  proxyTotalCount: document.getElementById("proxyTotalCount"),
  proxyHealthyCount: document.getElementById("proxyHealthyCount"),
  proxyUntestedCount: document.getElementById("proxyUntestedCount"),
  proxyCooldownCount: document.getElementById("proxyCooldownCount"),
  proxyDownCount: document.getElementById("proxyDownCount"),
  proxyBulkInput: document.getElementById("proxyBulkInput"),
  proxyAddAppendBtn: document.getElementById("proxyAddAppendBtn"),
  proxyAddReplaceBtn: document.getElementById("proxyAddReplaceBtn"),
  proxyAutoCheckToggle: document.getElementById("proxyAutoCheckToggle"),
  proxyStatusFilter: document.getElementById("proxyStatusFilter"),
  proxySearchInput: document.getElementById("proxySearchInput"),
  proxyStatusMsg: document.getElementById("proxyStatusMsg"),
  proxiesTable: document.getElementById("proxiesTable"),
  storageDiagnostics: document.getElementById("storageDiagnostics"),
  cloudTableCounts: document.getElementById("cloudTableCounts"),
  diagnosticsNote: document.getElementById("diagnosticsNote"),
  diagRefreshBtn: document.getElementById("diagRefreshBtn"),
  leadAuditTable: document.getElementById("leadAuditTable"),
  leadAuditSummary: document.getElementById("leadAuditSummary"),
  systemLogs: document.getElementById("systemLogs"),
  logFooter: document.getElementById("logFooter"),
  logTabs: document.getElementById("logTabs"),
  logSearch: document.getElementById("logSearch"),
  logRefreshBtn: document.getElementById("logRefreshBtn"),
  logAutoRefresh: document.getElementById("logAutoRefresh")
};

let activeLogLevel = "ALL";
let logAutoRefreshTimer = null;
let needsAdminSetup = false;
let clearConfirmArmed = false;
let clearConfirmTimer = null;
let bannerTimer = null;

function authHeaders(extra = {}) {
  return adminToken ? { ...extra, "Authorization": `Bearer ${adminToken}` } : extra;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, m => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[m]));
}

function showLoginError(message) {
  if (!els.msg) return;
  if (!message) {
    els.msg.classList.add("hidden");
    els.msg.textContent = "";
    return;
  }
  els.msg.textContent = message;
  els.msg.classList.remove("hidden");
}

function showActionBanner(message, tone = "info") {
  if (!els.actionBanner) return;
  if (bannerTimer) {
    clearTimeout(bannerTimer);
    bannerTimer = null;
  }
  if (!message) {
    els.actionBanner.classList.add("hidden");
    els.actionBanner.textContent = "";
    return;
  }
  const styles = {
    success: "border-emerald-200 bg-emerald-50 text-emerald-800",
    error: "border-rose-200 bg-rose-50 text-rose-800",
    warn: "border-amber-200 bg-amber-50 text-amber-800",
    info: "border-blue-200 bg-blue-50 text-blue-800"
  };
  els.actionBanner.className = `rounded-xl border px-4 py-2.5 text-xs font-semibold ${styles[tone] || styles.info}`;
  els.actionBanner.textContent = message;
  els.actionBanner.classList.remove("hidden");
  bannerTimer = setTimeout(() => {
    els.actionBanner.classList.add("hidden");
  }, 6000);
}

function setAdminLoading(loading) {
  if (els.loginBtn) {
    els.loginBtn.disabled = loading;
    els.loginBtn.setAttribute("aria-busy", loading ? "true" : "false");
  }
  if (els.loginSpinner) els.loginSpinner.classList.toggle("hidden", !loading);
  if (els.loginLabel) {
    if (needsAdminSetup) {
      els.loginLabel.textContent = loading ? "Setting up…" : "Set Admin Password & Continue";
    } else {
      els.loginLabel.textContent = loading ? "Signing in…" : "Sign In";
    }
  }
}

async function checkBootstrapStatus() {
  try {
    const res = await fetch(apiUrl("/api/admin/bootstrap-status"));
    if (!res.ok) return;
    const data = await res.json();
    needsAdminSetup = Boolean(data.needs_setup);
    if (needsAdminSetup) {
      if (els.authTitle) els.authTitle.textContent = "Initial Admin Setup";
      if (els.authSubtitle) {
        els.authSubtitle.textContent = "Create a strong password (min 10 characters) to lock this Admin Console. You can also set ADMIN_PASSWORD in environment Secrets.";
      }
      if (els.user && data.admin_username) {
        els.user.value = data.admin_username;
        els.user.readOnly = true;
        els.user.classList.add("bg-slate-50", "text-slate-500");
      }
      if (els.passLabel) els.passLabel.textContent = "New Admin Password (min 10 chars)";
      if (els.pass) {
        els.pass.placeholder = "Create a strong password";
        els.pass.autocomplete = "new-password";
      }
      if (els.loginLabel) els.loginLabel.textContent = "Set Admin Password & Continue";
    } else {
      if (els.authTitle) els.authTitle.textContent = "Admin sign in";
      if (els.authSubtitle) els.authSubtitle.textContent = "Restricted area. Approvals, proxy pools, and limits are applied instantly.";
      if (els.user) {
        els.user.readOnly = false;
        els.user.classList.remove("bg-slate-50", "text-slate-500");
      }
      if (els.passLabel) els.passLabel.textContent = "Password";
      if (els.pass) {
        els.pass.placeholder = "Admin password";
        els.pass.autocomplete = "current-password";
      }
      if (els.loginLabel) els.loginLabel.textContent = "Sign In";
    }
  } catch {}
}

function logoutAdmin() {
  adminToken = null;
  setLogAutoRefresh(false);
  localStorage.removeItem("adminToken");
  if (els.dashboard) els.dashboard.classList.add("hidden");
  if (els.loginCard) els.loginCard.classList.remove("hidden");
  if (els.status) els.status.textContent = "Not logged in";
  if (els.logoutBtn) els.logoutBtn.classList.add("hidden");
  showLoginError("");
  checkBootstrapStatus();
}

async function adminFetch(path, options = {}) {
  const res = await fetch(apiUrl(path), {
    ...options,
    headers: authHeaders(options.headers || {})
  });
  if (res.status === 401 || res.status === 403) {
    logoutAdmin();
    throw new Error("Admin session expired. Please sign in again.");
  }
  return res;
}

async function adminLogin() {
  const endpoint = needsAdminSetup ? "/api/admin/bootstrap" : "/api/admin/login";
  const payload = needsAdminSetup
    ? { password: els.pass.value }
    : { username: els.user.value.trim(), password: els.pass.value };

  const res = await fetch(apiUrl(endpoint), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || (needsAdminSetup ? "Setup failed" : "Login failed"));
  needsAdminSetup = false;
  adminToken = data.access_token;
  localStorage.setItem("adminToken", adminToken);
  els.pass.value = "";
  els.status.textContent = "Logged in";
  els.loginCard.classList.add("hidden");
  els.dashboard.classList.remove("hidden");
  if (els.logoutBtn) els.logoutBtn.classList.remove("hidden");
  await loadAll();
}

async function loadStorage() {
  try {
    const res = await adminFetch("/api/admin/storage");
    if (!res.ok) return;
    const data = await res.json();
    if (!els.storage) return;
    if (data.connected) {
      els.storage.textContent = "Supabase connected";
      els.storage.className = "px-3 py-1.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200";
      els.storage.title = data.supabase_url || "";
    } else {
      els.storage.textContent = "Local fallback";
      els.storage.className = "px-3 py-1.5 rounded-full text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200";
      els.storage.title = data.error || "Supabase unreachable. Data is stored in local SQLite.";
    }
  } catch {}
}

async function loadOverview() {
  const res = await adminFetch("/api/admin/overview");
  if (!res.ok) return;
  const data = await res.json();
  if (els.userCount) els.userCount.textContent = data.total_users ?? 0;
  if (els.jobCount) els.jobCount.textContent = data.total_jobs ?? 0;
  if (els.leadCount) els.leadCount.textContent = data.total_leads_scraped ?? 0;
  if (els.pendingCount) els.pendingCount.textContent = data.pending_users ?? 0;
  if (els.approvedCount) els.approvedCount.textContent = data.approved_users ?? 0;
}

async function loadPending() {
  const res = await adminFetch("/api/admin/pending-users");
  if (!res.ok) return;
  const data = await res.json();
  const pending = data.pending || [];
  const container = document.getElementById("pendingUsers");
  if (!container) return;
  container.innerHTML = pending.length ? pending.map(email => `
    <div class="flex items-center justify-between border border-blue-100 rounded-lg px-3 py-2 gap-3">
      <span class="truncate">${esc(email)}</span>
      <button data-approve="${esc(email)}" class="shrink-0 px-3 py-1 rounded-lg bg-blue-700 text-white text-xs font-bold">Approve</button>
    </div>
  `).join("") : '<span class="text-slate-500">No pending users.</span>';
  container.querySelectorAll("[data-approve]").forEach(btn => {
    btn.addEventListener("click", () => approveUser(btn.dataset.approve));
  });
}

async function approveUser(email) {
  const res = await adminFetch("/api/admin/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email })
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    showActionBanner(data.detail || "Approve failed", "error");
    return;
  }
  showActionBanner(`Approved ${email}.`, "success");
  await loadAll();
}

async function saveLimit(email, value) {
  const limit = parseInt(value, 10);
  if (!Number.isFinite(limit) || limit < 1) {
    showActionBanner("Limit must be a positive number.", "warn");
    return;
  }
  const res = await adminFetch(`/api/admin/users/${encodeURIComponent(email)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, daily_limit: limit, approved: true })
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    showActionBanner(data.detail || "Update failed", "error");
    return;
  }
  showActionBanner(`Updated daily limit for ${email} to ${limit}.`, "success");
  await loadAll();
}

async function loadUsers() {
  const res = await adminFetch("/api/admin/users?limit=200");
  if (!res.ok) return;
  const data = await res.json();
  const users = data.users || [];
  els.usersTable.innerHTML = users.map(u => `
    <tr>
      <td class="px-3 py-2 font-mono text-xs text-slate-500">${esc(u.id)}</td>
      <td class="px-3 py-2">${esc(u.name || "")}</td>
      <td class="px-3 py-2">${esc(u.email || "")}</td>
      <td class="px-3 py-2">
        <span class="px-2 py-0.5 rounded-full text-xs font-bold ${u.approved ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"}">
          ${u.approved ? "Approved" : "Pending"}
        </span>
      </td>
      <td class="px-3 py-2">
        <div class="flex items-center gap-2">
          <input data-limit="${esc(u.email)}" type="number" min="1" max="1000000" value="${Number(u.daily_limit || 200)}"
                 class="w-24 rounded-lg border border-blue-100 px-2 py-1 text-xs" />
          <button data-save="${esc(u.email)}" class="px-2 py-1 rounded-lg bg-blue-700 text-white text-xs font-bold">Save</button>
        </div>
        <div class="text-[11px] text-slate-400 mt-1">${Number(u.daily_limit || 200) >= 1000000 ? "Unlimited" : "Leads / day"}</div>
      </td>
      <td class="px-3 py-2">
        ${u.approved ? '<span class="text-xs text-slate-400">—</span>' : `<button data-approve="${esc(u.email)}" class="px-2 py-1 rounded-lg bg-emerald-600 text-white text-xs font-bold">Approve</button>`}
      </td>
    </tr>
  `).join("") || '<tr><td colspan="6" class="px-3 py-4 text-center text-slate-500">No users yet.</td></tr>';

  els.usersTable.querySelectorAll("[data-save]").forEach(btn => {
    btn.addEventListener("click", () => {
      const email = btn.dataset.save;
      const input = els.usersTable.querySelector(`[data-limit="${CSS.escape(email)}"]`);
      saveLimit(email, input ? input.value : 200);
    });
  });
  els.usersTable.querySelectorAll("[data-approve]").forEach(btn => {
    btn.addEventListener("click", () => approveUser(btn.dataset.approve));
  });
}

function renderJobProxyBadges(summary) {
  if (!summary || !summary.total_requests) {
    return '<span class="text-[11px] text-slate-400">No telemetry</span>';
  }
  const parts = [];
  if (summary.used_count > 0) {
    parts.push(`<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 text-blue-700 border border-blue-200">${Number(summary.used_count)} used</span>`);
  }
  if (summary.blocked_count > 0) {
    parts.push(`<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200">${Number(summary.blocked_count)} blocked</span>`);
  } else if (summary.used_count > 0) {
    parts.push('<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">0 blocked</span>');
  }
  if (summary.direct_requests > 0) {
    parts.push(`<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200">Direct IP (${Number(summary.direct_requests)})</span>`);
  }
  return `<div class="flex flex-wrap items-center gap-1">${parts.join("")}</div>`;
}

async function loadJobs() {
  const res = await adminFetch("/api/admin/jobs?limit=100");
  if (!res.ok) return;
  const data = await res.json();
  const jobs = data.jobs || [];
  els.jobsTable.innerHTML = jobs.map(j => `
    <tr>
      <td class="px-3 py-2 text-xs">${esc(j.user_email || "Guest")}</td>
      <td class="px-3 py-2 font-mono text-xs">${esc(j.job_id || "")}</td>
      <td class="px-3 py-2 max-w-[300px] truncate" title="${esc(j.prompt || "")}">${esc(j.prompt || "")}</td>
      <td class="px-3 py-2 text-xs">${esc(j.status || "")}</td>
      <td class="px-3 py-2 font-semibold">${Number(j.leads_count || 0)}</td>
      <td class="px-3 py-2">${renderJobProxyBadges(j.proxy_summary)}</td>
      <td class="px-3 py-2 whitespace-nowrap">
        <div class="flex items-center gap-2">
          <button data-job="${esc(j.job_id)}" type="button" class="text-blue-700 hover:underline text-xs font-semibold cursor-pointer">View Leads</button>
          <span class="text-slate-300">|</span>
          <button data-job-proxies="${esc(j.job_id)}" type="button" class="text-indigo-700 hover:underline text-xs font-semibold cursor-pointer">Proxies</button>
        </div>
      </td>
    </tr>
  `).join("") || '<tr><td colspan="7" class="px-3 py-4 text-center text-slate-500">No jobs yet.</td></tr>';

  els.jobsTable.querySelectorAll("[data-job]").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.job;
      viewJobLeads(id);
      viewJobProxies(id, false);
    });
  });
  els.jobsTable.querySelectorAll("[data-job-proxies]").forEach(btn => {
    btn.addEventListener("click", () => viewJobProxies(btn.dataset.jobProxies, true));
  });
}

async function viewJobProxies(jobId, scrollToCard = false) {
  if (!els.jobProxiesTable) return;
  if (els.jobProxySummary) els.jobProxySummary.textContent = `Loading proxy audit for ${jobId}...`;
  try {
    const res = await adminFetch(`/api/admin/jobs/${encodeURIComponent(jobId)}/proxies`);
    if (!res.ok) {
      if (els.jobProxySummary) els.jobProxySummary.textContent = `Failed to load proxy audit for ${jobId}`;
      return;
    }
    const data = await res.json();
    const rows = data.used_proxies || [];
    const s = data.summary || { total_requests: 0, used_count: 0, blocked_count: 0, direct_requests: 0 };
    if (els.jobProxySummary) {
      els.jobProxySummary.textContent = `${jobId} · ${s.used_count || 0} proxies used · ${s.blocked_count || 0} blocked · ${s.total_requests || 0} total reqs${s.direct_requests ? ` · ${s.direct_requests} Direct IP` : ""}`;
    }
    if (!rows.length) {
      els.jobProxiesTable.innerHTML = '<tr><td colspan="7" class="px-3 py-4 text-center text-slate-500">No proxy telemetry recorded for this job (older job or zero outbound requests).</td></tr>';
    } else {
      els.jobProxiesTable.innerHTML = rows.map(p => `
        <tr class="${p.blocked ? "bg-rose-50/40" : ""}">
          <td class="px-3 py-2 font-mono text-[11px] text-slate-800">${esc(p.label)}</td>
          <td class="px-3 py-2">
            <span class="px-2 py-0.5 rounded text-[10px] font-semibold ${p.mode === "proxy" ? "bg-blue-50 text-blue-700" : "bg-amber-50 text-amber-800"}">
              ${p.mode === "proxy" ? "Webshare Proxy" : "Direct Server IP"}
            </span>
          </td>
          <td class="px-3 py-2 font-mono text-[11px]">${Number(p.requests || 0)}</td>
          <td class="px-3 py-2 font-mono text-[11px]">
            <span class="text-emerald-700 font-semibold">${Number(p.successes || 0)}</span> /
            <span class="text-rose-600 font-semibold">${Number(p.failures || 0)}</span>
          </td>
          <td class="px-3 py-2">
            ${p.blocked
              ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-700 border border-rose-200">BLOCKED</span>'
              : '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">OK</span>'}
          </td>
          <td class="px-3 py-2 max-w-[240px] truncate text-[11px] text-slate-600" title="${esc((p.block_reasons || []).join(" | "))}">${esc((p.block_reasons || []).join(" | ") || "—")}</td>
          <td class="px-3 py-2 font-mono text-[10px] text-slate-500">${esc(p.last_used_at ? new Date(p.last_used_at).toLocaleTimeString() : "—")}</td>
        </tr>
      `).join("");
    }
    if (scrollToCard && els.jobProxyCard) {
      els.jobProxyCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  } catch (err) {
    if (els.jobProxySummary) els.jobProxySummary.textContent = err.message || "Error loading proxy audit";
  }
}

async function viewJobLeads(jobId) {
  const res = await adminFetch(`/api/admin/jobs/${encodeURIComponent(jobId)}/leads?limit=500`);
  if (!res.ok) {
    els.jobLeads.textContent = "Failed to load leads.";
    return;
  }
  const data = await res.json();
  const leads = data.leads || [];
  if (els.jobLeadCount) els.jobLeadCount.textContent = `${leads.length} leads`;
  els.jobLeads.innerHTML = leads.map(l => `
    <div class="py-1.5 border-b border-blue-50 grid grid-cols-1 md:grid-cols-4 gap-1">
      <span class="font-semibold text-slate-800">${esc(l.name || "")}</span>
      <span>${esc(l.phone || "")}</span>
      <span class="truncate" title="${esc(l.address || "")}">${esc(l.address || l.neighborhood || "—")}</span>
      <span class="truncate">${esc((l.emails || []).join(", "))}</span>
    </div>
  `).join("") || "No leads.";
}

function diagCard(label, value, tone = "blue") {
  const tones = {
    blue: "text-blue-900",
    green: "text-emerald-700",
    red: "text-rose-700",
    amber: "text-amber-700"
  };
  return `<div class="rounded-xl border border-blue-100 bg-blue-50/40 p-3">
    <p class="text-[10px] uppercase tracking-wide text-slate-500">${esc(label)}</p>
    <p class="mt-1 font-semibold ${tones[tone] || tones.blue} break-words">${esc(value)}</p>
  </div>`;
}

async function loadDiagnostics() {
  const res = await adminFetch("/api/admin/diagnostics");
  if (!res.ok) return;
  const data = await res.json();
  const cloud = data.cloud || {};
  const env = data.env_flags || {};
  const runtime = data.runtime_store === "supabase" ? "Supabase / Postgres" : "Local SQLite (fallback)";
  const cloudOk = !!cloud.available;
  const tables = cloud.tables || {};
  const tableSummary = Object.entries(tables).map(([name, info]) => `${name}: ${info.count} rows`).join("\n");

  if (els.storageDiagnostics) {
    els.storageDiagnostics.innerHTML = [
      diagCard("Source of truth", runtime, cloudOk ? "green" : "amber"),
      diagCard("Supabase reachable", cloudOk ? "YES" : "NO", cloudOk ? "green" : "red"),
      diagCard("SQLite file", data.exists ? `${Math.round((data.size_bytes || 0) / 1024)} KB` : "Not created", data.exists ? "blue" : "amber"),
      diagCard("SQLite writable", data.writable ? "YES" : "NO", data.writable ? "green" : "red"),
      diagCard("Admin password env", env.admin_password_configured ? "Configured" : "MISSING", env.admin_password_configured ? "green" : "red"),
      diagCard("Supabase key env", env.supabase_key_configured ? "Configured" : "MISSING", env.supabase_key_configured ? "green" : "red"),
      diagCard("LLM key env", env.groq_api_key_configured || env.gemini_api_key_configured ? "Configured" : "MISSING", env.groq_api_key_configured || env.gemini_api_key_configured ? "green" : "red"),
      diagCard(
        "Webshare proxies",
        data.proxy_pool?.configured
          ? `${data.proxy_pool.count} total · ${data.proxy_pool.healthy ?? 0} healthy (${data.proxy_pool.active_workers ?? 1}w)`
          : "NONE — Server IP fallback",
        data.proxy_pool?.execution_mode === "proxy" ? "green" : "amber"
      ),
      diagCard("Runtime", `PID ${data.runtime?.pid || "?"} · ${data.runtime?.render_detected ? "Render" : "Local"}`, "blue")
    ].join("");
  }
  if (els.cloudTableCounts) {
    els.cloudTableCounts.textContent = tableSummary || "No cloud tables reported.";
    els.cloudTableCounts.classList.toggle("hidden", !cloudOk);
  }
  if (els.diagnosticsNote) {
    const proxyNote = data.proxy_pool?.configured
      ? `Smart Proxy Pool: ${data.proxy_pool.count} proxies configured (${data.proxy_pool.execution_mode === "proxy" ? `Proxy mode · ${data.proxy_pool.active_workers} workers` : "Direct IP fallback active"}).`
      : "No Webshare proxies configured — scraping uses throttled Server Direct IP fallback.";
    els.diagnosticsNote.textContent = `${cloudOk
      ? "Jobs, leads, guest quota and logs are read from Supabase."
      : (cloud.error || "Supabase unavailable — local storage fallback is active.")} ${proxyNote}`;
  }
}

// --- Smart Webshare Proxy Pool Manager ---
function showProxyStatus(message, tone = "info") {
  if (!els.proxyStatusMsg) return;
  if (!message) {
    els.proxyStatusMsg.classList.add("hidden");
    els.proxyStatusMsg.textContent = "";
    return;
  }
  const styles = {
    success: "bg-emerald-50 border border-emerald-200 text-emerald-800",
    error: "bg-rose-50 border border-rose-200 text-rose-700",
    warn: "bg-amber-50 border border-amber-200 text-amber-800",
    info: "bg-blue-50 border border-blue-200 text-blue-800"
  };
  els.proxyStatusMsg.className = `rounded-xl px-3 py-2 text-xs font-medium ${styles[tone] || styles.info}`;
  els.proxyStatusMsg.textContent = message;
  els.proxyStatusMsg.classList.remove("hidden");
}

function proxyStatusBadge(status, cooldownSec) {
  if (status === "healthy") {
    return '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">Healthy</span>';
  }
  if (status === "cooldown") {
    const rem = cooldownSec > 0 ? ` (${cooldownSec}s)` : "";
    return `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200">Cooldown${esc(rem)}</span>`;
  }
  if (status === "down") {
    return '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200">Down</span>';
  }
  return '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-600 border border-slate-200">Untested</span>';
}

function renderProxies(snapshot) {
  if (!snapshot) return;
  if (els.proxyTotalCount) els.proxyTotalCount.textContent = snapshot.total ?? 0;
  if (els.proxyHealthyCount) els.proxyHealthyCount.textContent = snapshot.healthy ?? 0;
  if (els.proxyUntestedCount) els.proxyUntestedCount.textContent = snapshot.untested ?? 0;
  if (els.proxyCooldownCount) els.proxyCooldownCount.textContent = snapshot.cooldown ?? 0;
  if (els.proxyDownCount) els.proxyDownCount.textContent = snapshot.down ?? 0;

  if (els.proxyModeBadge) {
    if (snapshot.execution_mode === "proxy") {
      els.proxyModeBadge.textContent = `Proxy Mode · ${snapshot.active_workers} Workers`;
      els.proxyModeBadge.className = "px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200";
    } else {
      els.proxyModeBadge.textContent = `Server Direct IP Fallback · ${snapshot.active_workers} Workers`;
      els.proxyModeBadge.className = "px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200";
    }
  }

  if (!els.proxiesTable) return;
  const rows = snapshot.proxies || [];
  if (!rows.length) {
    els.proxiesTable.innerHTML = '<tr><td colspan="8" class="px-3 py-5 text-center text-slate-500">No proxies in pool. Paste Webshare proxies above to enable 10-worker proxy rotation, or leave empty to use Server IP fallback.</td></tr>';
    return;
  }

  els.proxiesTable.innerHTML = rows.map(p => `
    <tr>
      <td class="px-3 py-2 font-mono text-[11px] text-slate-800">${esc(p.label)}</td>
      <td class="px-3 py-2">
        <span class="px-2 py-0.5 rounded text-[10px] font-semibold ${p.source === "admin" ? "bg-blue-50 text-blue-700" : "bg-slate-100 text-slate-600"}">
          ${p.source === "admin" ? "Admin CRM" : "Env Secret"}
        </span>
      </td>
      <td class="px-3 py-2 text-[11px] ${p.has_auth ? "text-emerald-700 font-semibold" : "text-slate-400"}">
        ${p.has_auth ? "Auto-Auth" : "IP Auth"}
      </td>
      <td class="px-3 py-2">${proxyStatusBadge(p.status, p.cooldown_remaining_sec)}</td>
      <td class="px-3 py-2 font-mono text-[11px] text-slate-600">${p.latency_ms != null ? `${Number(p.latency_ms)} ms` : "—"}</td>
      <td class="px-3 py-2 font-mono text-[11px]">
        <span class="text-emerald-700 font-semibold">${Number(p.success_count || 0)}</span> /
        <span class="text-rose-600 font-semibold">${Number(p.fail_count || 0)}</span>
      </td>
      <td class="px-3 py-2 max-w-[200px] truncate text-[11px] text-slate-500" title="${esc(p.last_error || "")}">${esc(p.last_error || "—")}</td>
      <td class="px-3 py-2">
        <div class="flex items-center gap-1.5">
          <button data-proxy-check="${esc(p.id)}" type="button" class="px-2 py-1 rounded bg-slate-100 hover:bg-blue-100 text-slate-700 text-[11px] font-semibold cursor-pointer">Test</button>
          ${p.source === "admin"
            ? `<button data-proxy-del="${esc(p.id)}" type="button" class="px-2 py-1 rounded bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold cursor-pointer">Remove</button>`
            : '<span class="text-[10px] text-slate-400">Env</span>'}
        </div>
      </td>
    </tr>
  `).join("");

  els.proxiesTable.querySelectorAll("[data-proxy-check]").forEach(btn => {
    btn.addEventListener("click", () => checkProxies(btn.dataset.proxyCheck));
  });
  els.proxiesTable.querySelectorAll("[data-proxy-del]").forEach(btn => {
    btn.addEventListener("click", () => removeProxy(btn.dataset.proxyDel));
  });
}

async function loadProxies() {
  try {
    const params = new URLSearchParams({ limit: "250" });
    const status = els.proxyStatusFilter?.value || "all";
    const search = (els.proxySearchInput?.value || "").trim();
    if (status && status !== "all") params.set("status", status);
    if (search) params.set("search", search);
    const res = await adminFetch(`/api/admin/proxies?${params.toString()}`);
    if (!res.ok) return;
    const snapshot = await res.json();
    renderProxies(snapshot);
  } catch {}
}

async function addProxies(mode) {
  const raw = (els.proxyBulkInput?.value || "").trim();
  if (!raw) {
    showProxyStatus("Paste at least one Webshare proxy (ip:port:username:password or http://user:pass@ip:port).", "warn");
    return;
  }
  const autoCheck = els.proxyAutoCheckToggle ? els.proxyAutoCheckToggle.checked : true;
  if (els.proxyAddAppendBtn) els.proxyAddAppendBtn.disabled = true;
  if (els.proxyAddReplaceBtn) els.proxyAddReplaceBtn.disabled = true;
  showProxyStatus(autoCheck ? "Adding proxies & running automatic authentication/health checks..." : "Adding proxies...", "info");

  try {
    const res = await adminFetch("/api/admin/proxies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxies: raw, mode, auto_check: autoCheck })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showProxyStatus(data.detail || "Failed to add proxies.", "error");
      return;
    }
    if (els.proxyBulkInput) els.proxyBulkInput.value = "";
    renderProxies(data.snapshot);
    let summary = `Saved (${mode}): +${data.added} added, ${data.invalid} invalid skipped · Total pool: ${data.total}.`;
    if (data.check_summary) {
      summary += ` Health check: ${data.check_summary.healthy}/${data.check_summary.checked} healthy.`;
    } else if (data.background_check_started) {
      summary += " Large pool detected — background health checks are running now.";
      setTimeout(() => loadProxies().catch(() => {}), 5000);
    }
    showProxyStatus(summary, "success");
    await loadDiagnostics();
  } catch (err) {
    showProxyStatus(err.message || "Error saving proxies.", "error");
  } finally {
    if (els.proxyAddAppendBtn) els.proxyAddAppendBtn.disabled = false;
    if (els.proxyAddReplaceBtn) els.proxyAddReplaceBtn.disabled = false;
  }
}

async function checkProxies(proxyId = null) {
  if (els.proxyCheckAllBtn) els.proxyCheckAllBtn.disabled = true;
  showProxyStatus(proxyId ? "Testing selected proxy..." : "Testing proxy pool health & authentication...", "info");
  try {
    const res = await adminFetch("/api/admin/proxies/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(proxyId ? { proxy_id: proxyId } : {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showProxyStatus(data.detail || "Health check failed.", "error");
      return;
    }
    renderProxies(data.snapshot);
    const s = data.summary || { checked: 0, healthy: 0, failed: 0 };
    showProxyStatus(
      `Health check complete: ${s.healthy}/${s.checked} healthy, ${s.failed} down/cooldown.`,
      s.healthy > 0 ? "success" : "warn"
    );
    await loadDiagnostics();
  } catch (err) {
    showProxyStatus(err.message || "Health check error.", "error");
  } finally {
    if (els.proxyCheckAllBtn) els.proxyCheckAllBtn.disabled = false;
  }
}

async function reviveProxies() {
  try {
    const res = await adminFetch("/api/admin/proxies/revive", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showProxyStatus(data.detail || "Revive failed.", "error");
      return;
    }
    renderProxies(data.snapshot);
    showProxyStatus("All proxies reset to Untested and ready for active rotation.", "success");
    await loadDiagnostics();
  } catch (err) {
    showProxyStatus(err.message || "Revive error.", "error");
  }
}

async function removeProxy(proxyId) {
  try {
    const res = await adminFetch(`/api/admin/proxies/${encodeURIComponent(proxyId)}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showProxyStatus(data.detail || "Could not remove proxy.", "error");
      return;
    }
    renderProxies(data.snapshot);
    showProxyStatus("Proxy removed from custom pool.", "info");
    await loadDiagnostics();
  } catch (err) {
    showProxyStatus(err.message || "Delete error.", "error");
  }
}

async function clearCustomProxies() {
  if (!clearConfirmArmed) {
    clearConfirmArmed = true;
    if (els.proxyClearBtn) els.proxyClearBtn.textContent = "Confirm Clear?";
    showProxyStatus("Click 'Confirm Clear?' again within 5 seconds to remove all Admin CRM custom proxies.", "warn");
    if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
    clearConfirmTimer = setTimeout(() => {
      clearConfirmArmed = false;
      if (els.proxyClearBtn) els.proxyClearBtn.textContent = "Clear Custom";
    }, 5000);
    return;
  }
  clearConfirmArmed = false;
  if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
  if (els.proxyClearBtn) els.proxyClearBtn.textContent = "Clear Custom";

  try {
    const res = await adminFetch("/api/admin/proxies", { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showProxyStatus(data.detail || "Failed to clear proxies.", "error");
      return;
    }
    renderProxies(data.snapshot);
    showProxyStatus(`Cleared ${data.cleared ?? 0} custom proxies.`, "info");
    await loadDiagnostics();
  } catch (err) {
    showProxyStatus(err.message || "Clear failed.", "error");
  }
}

async function loadLeadAudit() {
  const res = await adminFetch("/api/admin/lead-audit?limit=30");
  if (!res.ok) return;
  const data = await res.json();
  const jobs = data.jobs || [];
  if (els.leadAuditSummary) {
    els.leadAuditSummary.textContent = `${data.jobs_with_leads || 0} jobs produced leads · ${data.mismatches || 0} mismatches`;
  }
  if (!els.leadAuditTable) return;
  els.leadAuditTable.innerHTML = jobs.map(j => `
    <tr>
      <td class="px-3 py-2 font-mono text-xs">${esc(j.job_id)}</td>
      <td class="px-3 py-2 text-xs">${esc(j.status)}</td>
      <td class="px-3 py-2 text-xs">${Number(j.reported_leads || 0)}</td>
      <td class="px-3 py-2 text-xs font-bold ${Number(j.stored_leads || 0) > 0 ? "text-emerald-700" : "text-rose-700"}">${Number(j.stored_leads || 0)}</td>
      <td class="px-3 py-2 text-xs">${j.lead_match ? '<span class="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 font-bold">Verified</span>' : '<span class="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 font-bold">Mismatch</span>'}</td>
    </tr>
  `).join("") || '<tr><td colspan="5" class="px-3 py-4 text-center text-slate-500">No jobs yet.</td></tr>';
}

function logTone(level) {
  const value = String(level || "INFO").toUpperCase();
  if (value === "ERROR") return "border-rose-200 bg-rose-50 text-rose-700";
  if (value === "WARN") return "border-amber-200 bg-amber-50 text-amber-700";
  if (value === "SUCCESS") return "border-emerald-200 bg-emerald-50 text-emerald-700";
  if (value === "PLAN" || value === "CONFIG") return "border-blue-200 bg-blue-50 text-blue-700";
  return "border-slate-200 bg-slate-50 text-slate-600";
}

async function loadSystemLogs() {
  let level = activeLogLevel;
  let source = "all";
  if (activeLogLevel === "SCRAPER") {
    level = "ALL";
    source = "scraper";
  }
  const params = new URLSearchParams({ level, source, limit: "200" });
  const search = (els.logSearch?.value || "").trim();
  if (search) params.set("search", search);

  const res = await adminFetch(`/api/admin/system-logs?${params.toString()}`);
  if (!res.ok) return;
  const data = await res.json();
  const logs = data.logs || [];
  const counts = data.level_counts || {};

  if (els.logTabs) {
    els.logTabs.querySelectorAll("[data-count]").forEach(span => {
      const key = span.dataset.count;
      span.textContent = key === "SCRAPER"
        ? logs.filter(l => String(l.source || "").toLowerCase() === "scraper").length
        : (counts[key] || 0);
    });
    els.logTabs.querySelectorAll("[data-log-level]").forEach(btn => {
      const active = btn.dataset.logLevel === activeLogLevel;
      btn.className = `log-tab px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${active ? "bg-blue-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`;
    });
  }

  if (els.systemLogs) {
    els.systemLogs.innerHTML = logs.map(l => {
      const meta = l.metadata && typeof l.metadata === "object" ? l.metadata : {};
      const trace = meta.traceback ? `<pre class="mt-1 whitespace-pre-wrap text-[10px] text-rose-500">${esc(String(meta.traceback).slice(0, 700))}</pre>` : "";
      return `<div class="rounded-lg border border-slate-100 px-2.5 py-2 bg-white">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-slate-400">${esc(l.timestamp)}</span>
          <span class="px-1.5 py-0.5 rounded border font-bold ${logTone(l.level)}">${esc(l.level)}</span>
          <span class="text-blue-600">[${esc(l.source || (l.kind === "job" ? "scraper" : "backend"))}]</span>
          ${l.job_id ? `<span class="text-slate-400">${esc(l.job_id)}</span>` : ""}
        </div>
        <div class="mt-1 text-slate-700 break-words">${esc(l.message)}</div>
        ${trace}
      </div>`;
    }).join("") || '<div class="text-slate-500">No logs for this filter.</div>';
  }
  if (els.logFooter) {
    els.logFooter.textContent = `Showing ${logs.length} of ${data.count || 0} matching logs · source: ${data.source || "unknown"}`;
  }
}

function setLogAutoRefresh(enabled) {
  if (logAutoRefreshTimer) {
    clearInterval(logAutoRefreshTimer);
    logAutoRefreshTimer = null;
  }
  if (enabled && adminToken) {
    logAutoRefreshTimer = setInterval(() => loadSystemLogs().catch(() => {}), 15000);
  }
}

async function loadAll() {
  try {
    await Promise.all([
      loadStorage(), loadOverview(), loadPending(), loadUsers(), loadJobs(),
      loadProxies(), loadDiagnostics(), loadLeadAudit(), loadSystemLogs()
    ]);
    setLogAutoRefresh(!!els.logAutoRefresh?.checked);
  } catch (err) {
    showLoginError(err.message);
  }
}

if (els.form) {
  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (els.loginBtn && els.loginBtn.disabled) return;
    showLoginError("");
    if (needsAdminSetup) {
      if (!els.pass.value || els.pass.value.length < 10) {
        showLoginError("Initial admin password must be at least 10 characters.");
        return;
      }
    } else if (!els.user.value.trim() || !els.pass.value) {
      showLoginError("Enter your admin email and password.");
      return;
    }
    setAdminLoading(true);
    try {
      await adminLogin();
    } catch (err) {
      showLoginError(err.message || "Login failed. Check your connection and try again.");
    } finally {
      setAdminLoading(false);
    }
  });
}

if (els.logoutBtn) els.logoutBtn.addEventListener("click", logoutAdmin);

if (els.proxyAddAppendBtn) els.proxyAddAppendBtn.addEventListener("click", () => addProxies("append"));
if (els.proxyAddReplaceBtn) els.proxyAddReplaceBtn.addEventListener("click", () => addProxies("replace"));
if (els.proxyCheckAllBtn) els.proxyCheckAllBtn.addEventListener("click", () => checkProxies(null));
if (els.proxyReviveBtn) els.proxyReviveBtn.addEventListener("click", () => reviveProxies());
if (els.proxyClearBtn) els.proxyClearBtn.addEventListener("click", () => clearCustomProxies());
if (els.proxyStatusFilter) els.proxyStatusFilter.addEventListener("change", () => loadProxies());
if (els.proxySearchInput) {
  let proxySearchTimer = null;
  els.proxySearchInput.addEventListener("input", () => {
    if (proxySearchTimer) clearTimeout(proxySearchTimer);
    proxySearchTimer = setTimeout(() => loadProxies(), 250);
  });
}

if (els.diagRefreshBtn) els.diagRefreshBtn.addEventListener("click", () => loadDiagnostics().catch(() => {}));
if (els.logRefreshBtn) els.logRefreshBtn.addEventListener("click", () => loadSystemLogs().catch(() => {}));
if (els.logTabs) {
  els.logTabs.querySelectorAll("[data-log-level]").forEach(btn => {
    btn.addEventListener("click", () => {
      activeLogLevel = btn.dataset.logLevel;
      loadSystemLogs().catch(() => {});
    });
  });
}
if (els.logSearch) {
  let searchTimer = null;
  els.logSearch.addEventListener("input", () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadSystemLogs().catch(() => {}), 250);
  });
}
if (els.logAutoRefresh) {
  els.logAutoRefresh.addEventListener("change", () => setLogAutoRefresh(els.logAutoRefresh.checked));
}

if (adminToken) {
  els.loginCard.classList.add("hidden");
  els.dashboard.classList.remove("hidden");
  els.status.textContent = "Logged in";
  if (els.logoutBtn) els.logoutBtn.classList.remove("hidden");
  loadAll();
} else {
  checkBootstrapStatus();
}

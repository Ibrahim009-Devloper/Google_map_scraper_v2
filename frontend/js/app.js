"use strict";

/* ==========================================================================
   LeadPulse Harvester — Dashboard + Authentication
   Guest: 200 free leads. Account: admin approval + admin-assigned daily limit.
   Sessions are kept in localStorage so a page reload never loses the login.
   ========================================================================== */

const els = {
  prompt: document.getElementById("promptInput"),
  target: document.getElementById("targetInput"),
  provider: document.getElementById("providerSelect"),
  scrape: document.getElementById("scrapeToggle"),
  mustEmail: document.getElementById("mustEmailToggle"),
  start: document.getElementById("startBtn"),
  stop: document.getElementById("stopBtn"),
  status: document.getElementById("statusText"),
  area: document.getElementById("currentArea"),
  planSummary: document.getElementById("activePlanSummary"),
  progress: document.getElementById("progressBar"),
  leadsCount: document.getElementById("leadsCount"),
  targetCount: document.getElementById("targetCount"),
  health: document.getElementById("healthBadge"),
  quota: document.getElementById("quotaBadge"),
  kpiLeads: document.getElementById("kpiLeads"),
  kpiEmails: document.getElementById("kpiEmails"),
  kpiWebsites: document.getElementById("kpiWebsites"),
  kpiStatus: document.getElementById("kpiStatus"),
  tbody: document.getElementById("leadsTableBody"),
  empty: document.getElementById("emptyState"),
  feedCount: document.getElementById("feedCount"),
  log: document.getElementById("logBox"),
  clearLog: document.getElementById("clearLogBtn"),
  pageInfo: document.getElementById("pageInfo"),
  prevPage: document.getElementById("prevPage"),
  nextPage: document.getElementById("nextPage")
};

const authEls = {
  signIn: document.getElementById("signInBtn"),
  signUp: document.getElementById("signUpBtn"),
  logout: document.getElementById("logoutBtn"),
  chip: document.getElementById("userChip"),
  avatar: document.getElementById("userAvatar"),
  name: document.getElementById("userName"),
  email: document.getElementById("userEmail"),
  banner: document.getElementById("authBanner"),
  modal: document.getElementById("loginModal"),
  form: document.getElementById("authForm"),
  close: document.getElementById("loginCloseBtn"),
  title: document.getElementById("loginTitle"),
  subtitle: document.getElementById("loginSubtitle"),
  msg: document.getElementById("loginMsg"),
  nameField: document.getElementById("loginNameField"),
  nameInput: document.getElementById("loginName"),
  emailInput: document.getElementById("loginEmail"),
  passwordInput: document.getElementById("loginPassword"),
  nameError: document.getElementById("loginNameError"),
  emailError: document.getElementById("loginEmailError"),
  passwordError: document.getElementById("loginPasswordError"),
  submit: document.getElementById("loginSubmit"),
  submitLabel: document.getElementById("loginSubmitLabel"),
  spinner: document.getElementById("loginSpinner"),
  toggleBtn: document.getElementById("loginToggleBtn"),
  toggleText: document.getElementById("loginToggleText"),
  togglePassword: document.getElementById("togglePasswordBtn"),
  eyeOpen: document.getElementById("eyeOpenIcon"),
  eyeClosed: document.getElementById("eyeClosedIcon")
};

const AUTH_TOKEN_KEY = "authToken";
const AUTH_EMAIL_KEY = "leadPulseEmail";
const CURRENT_JOB_KEY = "leadPulseCurrentJob";
const DEVICE_ID_KEY = "leadPulseDeviceId";
const API_BASE = String(window.LEADPULSE_API_BASE || "").trim().replace(/\/+$/, "");
const PAGE_SIZE = 7;

function apiUrl(path) {
  if (!path) return API_BASE || "/";
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

function getDeviceId() {
  let id = storageGet(DEVICE_ID_KEY);
  if (!id) {
    id = (window.crypto && typeof window.crypto.randomUUID === "function")
      ? window.crypto.randomUUID()
      : `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    storageSet(DEVICE_ID_KEY, id);
  }
  return id;
}

let currentJobId = sessionStorageGet(CURRENT_JOB_KEY);
let eventSource = null;
let allLeads = [];
let currentPage = 1;
let isScraping = false;

let authToken = storageGet(AUTH_TOKEN_KEY);
let currentUser = null;
let isApproved = false;
let loginMode = "login";
let authRefreshSeq = 0;
let authSubmitInFlight = false;

/* --------------------------------------------------------------------------
   Small helpers
   -------------------------------------------------------------------------- */

function storageGet(key) {
  try { return localStorage.getItem(key) || null; } catch { return null; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
function storageRemove(key) {
  try { localStorage.removeItem(key); } catch {}
}
function sessionStorageGet(key) {
  try { return sessionStorage.getItem(key) || null; } catch { return null; }
}
function sessionStorageSet(key, value) {
  try { sessionStorage.setItem(key, value); } catch {}
}
function sessionStorageRemove(key) {
  try { sessionStorage.removeItem(key); } catch {}
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, m => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[m]));
}

function cleanDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url || ""; }
}

function safeWebsiteUrl(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : "";
  } catch { return ""; }
}

function log(msg, level = "INFO") {
  if (!els.log) return;
  const line = document.createElement("div");
  line.textContent = `[${level}] ${msg}`;
  if (level === "ERROR") line.className = "text-red-400";
  else if (level === "SUCCESS") line.className = "text-emerald-400";
  els.log.appendChild(line);
  els.log.scrollTop = els.log.scrollHeight;
}

async function apiJson(path, { method = "GET", body = null, token = null } = {}) {
  const headers = { "X-Device-Fingerprint": getDeviceId() };
  if (body !== null) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(apiUrl(path), {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });
  } catch {
    throw new Error("Cannot reach the server. Check your connection and try again.");
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { ok: res.ok, status: res.status, data };
}

function detailMessage(data, fallback) {
  const detail = data && data.detail;
  if (!detail) return (data && data.message) || fallback;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail.map(item => item && item.msg ? item.msg : String(item)).join(" ") || fallback;
  }
  return detail.message || fallback;
}

function showToast(message, type = "info", timeout = 5000) {
  const container = document.getElementById("toastContainer");
  if (!container || !message) return;
  const palette = {
    success: { border: "border-emerald-200", text: "text-emerald-800", icon: "text-emerald-500", path: "M20 6 9 17l-5-5" },
    error: { border: "border-rose-200", text: "text-rose-800", icon: "text-rose-500", path: "M18 6 6 18M6 6l12 12" },
    warning: { border: "border-amber-200", text: "text-amber-900", icon: "text-amber-500", path: "M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" },
    info: { border: "border-blue-200", text: "text-blue-900", icon: "text-blue-500", path: "M12 16v-4m0-4h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z" }
  }[type] || null;
  const colors = palette || { border: "border-blue-200", text: "text-blue-900", icon: "text-blue-500", path: "M12 16v-4m0-4h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z" };

  const toast = document.createElement("div");
  toast.className = `toast-in pointer-events-auto flex items-start gap-2.5 max-w-sm rounded-2xl border ${colors.border} bg-white px-4 py-3 shadow-xl`;
  toast.setAttribute("role", "status");
  toast.innerHTML = `
    <svg class="shrink-0 mt-0.5 ${colors.icon}" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${colors.path}"/></svg>
    <span class="text-xs font-medium leading-relaxed ${colors.text}">${escapeHtml(message)}</span>
    <button type="button" aria-label="Dismiss notification" class="shrink-0 ml-1 text-slate-400 hover:text-slate-600 cursor-pointer">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
    </button>`;
  toast.querySelector("button").addEventListener("click", () => toast.remove());
  container.appendChild(toast);
  if (timeout > 0) setTimeout(() => toast.remove(), timeout);
}

/* --------------------------------------------------------------------------
   Quota + header rendering
   -------------------------------------------------------------------------- */

function updateStartButton() {
  if (!els.start) return;
  const waitingForApproval = Boolean(authToken) && !isApproved;
  els.start.disabled = isScraping || waitingForApproval;
  els.start.title = waitingForApproval
    ? "Waiting for admin approval"
    : (isScraping ? "A scraping job is running" : "");
}

function setScrapingState(running) {
  isScraping = running;
  updateStartButton();
  els.stop.disabled = !running;
  els.status.textContent = running ? "Running" : "Idle";
  els.kpiStatus.textContent = running ? "Running" : "Idle";
}

function renderQuota(used, limit, approved) {
  if (!els.quota) return;
  if (!approved) els.quota.textContent = "Pending approval";
  else if (limit >= 1000000) els.quota.textContent = "Unlimited";
  else els.quota.textContent = `${used}/${limit} leads`;
  els.quota.title = approved
    ? `Used ${used} of ${limit >= 1000000 ? "unlimited" : limit} leads today`
    : "Your account is waiting for admin approval";
}

function renderAuthUI() {
  const signedIn = Boolean(authToken);
  if (authEls.signIn) authEls.signIn.classList.toggle("hidden", signedIn);
  if (authEls.signUp) authEls.signUp.classList.toggle("hidden", signedIn);
  if (authEls.logout) authEls.logout.classList.toggle("hidden", !signedIn);
  if (authEls.chip) {
    authEls.chip.classList.toggle("hidden", !signedIn);
    authEls.chip.classList.toggle("flex", signedIn);
  }

  if (signedIn) {
    const email = (currentUser && currentUser.email) || storageGet(AUTH_EMAIL_KEY) || "";
    const name = (currentUser && currentUser.name) || (email ? email.split("@")[0] : "Account");
    if (authEls.name) authEls.name.textContent = name;
    if (authEls.email) authEls.email.textContent = email;
    if (authEls.avatar) authEls.avatar.textContent = (name.trim()[0] || "U").toUpperCase();
    if (authEls.chip) authEls.chip.title = email;
  }

  if (authEls.banner) {
    if (!signedIn) {
      authEls.banner.classList.add("hidden");
    } else if (isApproved) {
      authEls.banner.classList.remove("hidden");
      authEls.banner.className = "w-full px-4 sm:px-6 py-2 text-xs font-semibold bg-emerald-50 text-emerald-700 border-t border-emerald-100";
      authEls.banner.textContent = "Approved account — you can start scraping.";
    } else {
      authEls.banner.classList.remove("hidden");
      authEls.banner.className = "w-full px-4 sm:px-6 py-2 text-xs font-semibold bg-amber-50 text-amber-800 border-t border-amber-100";
      authEls.banner.textContent = "Waiting for admin approval. This page unlocks automatically once the admin approves your account.";
    }
  }
  updateStartButton();
}

async function fetchGuestQuota() {
  try {
    const { ok, data } = await apiJson("/api/quota");
    if (!ok || !data || authToken) return;
    const used = Number(data.used ?? data.total_leads_scraped ?? 0);
    const limit = Number(data.limit || 200);
    const remaining = Math.max(0, limit - used);
    els.quota.textContent = data.is_limit_reached ? "Free limit reached" : `${remaining} free leads left`;
    els.quota.title = `Guest access — no sign-in needed. ${remaining} of ${limit} free leads remaining.`;
  } catch {}
}

async function fetchQuota() {
  if (authToken) return refreshAuthStatus();
  return fetchGuestQuota();
}

/* --------------------------------------------------------------------------
   Session handling
   -------------------------------------------------------------------------- */

function saveSession(token, user) {
  authToken = token;
  authRefreshSeq++;
  const email = (user && user.email) || "";
  currentUser = {
    email,
    name: (user && (user.name || user.full_name)) || (email ? email.split("@")[0] : "Account"),
    approved: Boolean(user && user.approved)
  };
  isApproved = currentUser.approved;
  storageSet(AUTH_TOKEN_KEY, token);
  if (email) storageSet(AUTH_EMAIL_KEY, email);
}

function clearSession() {
  authToken = null;
  currentUser = null;
  isApproved = false;
  authRefreshSeq++;
  storageRemove(AUTH_TOKEN_KEY);
  // The email is intentionally kept so the sign-in form stays pre-filled.
}

async function refreshAuthStatus({ notifyExpiry = false } = {}) {
  if (!authToken) {
    renderAuthUI();
    await fetchGuestQuota();
    return;
  }
  const token = authToken;
  const seq = ++authRefreshSeq;
  try {
    const { status, data } = await apiJson("/api/approval-status", { token });
    if (seq !== authRefreshSeq || token !== authToken) return; // stale response

    if (status === 401 || !data || data.authenticated === false) {
      clearSession();
      renderAuthUI();
      await fetchGuestQuota();
      if (notifyExpiry) showToast("Your session expired. Please sign in again with the same email and password.", "warning", 7000);
      return;
    }

    const wasApproved = isApproved;
    currentUser = {
      email: data.email || "",
      name: data.name || (data.email ? data.email.split("@")[0] : "Account"),
      approved: Boolean(data.approved)
    };
    isApproved = currentUser.approved;
    if (currentUser.email) storageSet(AUTH_EMAIL_KEY, currentUser.email);
    renderAuthUI();
    renderQuota(Number(data.used || 0), Number(data.limit || 200), isApproved);

    if (!wasApproved && isApproved) {
      showToast("Your account is approved. You can start scraping now.", "success", 7000);
      log("Admin approval confirmed. Scraping unlocked.", "SUCCESS");
    }
  } catch {
    // Network/server problem: never destroy a valid session because of it.
  }
}

function logout() {
  clearSession();
  closeLoginModal();
  renderAuthUI();
  fetchGuestQuota();
  showToast("Signed out. Your account and approval are kept on the server.", "info");
}

/* --------------------------------------------------------------------------
   Auth modal
   -------------------------------------------------------------------------- */

function setAuthMessage(message, type = "info") {
  const box = authEls.msg;
  if (!box) return;
  if (!message) {
    box.classList.add("hidden");
    box.textContent = "";
    return;
  }
  const styles = {
    error: "bg-rose-50 text-rose-700 border border-rose-200",
    success: "bg-emerald-50 text-emerald-700 border border-emerald-200",
    info: "bg-blue-50 text-blue-800 border border-blue-200",
    warning: "bg-amber-50 text-amber-800 border border-amber-200"
  };
  box.className = `rounded-xl px-3.5 py-3 text-xs font-medium leading-relaxed ${styles[type] || styles.info}`;
  box.textContent = message;
}

function setFieldError(input, errorEl, message) {
  if (!input || !errorEl) return;
  if (message) {
    errorEl.textContent = message;
    errorEl.classList.remove("hidden");
    input.classList.add("field-error");
    input.setAttribute("aria-invalid", "true");
  } else {
    errorEl.textContent = "";
    errorEl.classList.add("hidden");
    input.classList.remove("field-error");
    input.removeAttribute("aria-invalid");
  }
}

function clearFieldErrors() {
  setFieldError(authEls.nameInput, authEls.nameError, "");
  setFieldError(authEls.emailInput, authEls.emailError, "");
  setFieldError(authEls.passwordInput, authEls.passwordError, "");
}

function setLoginMode(mode) {
  loginMode = mode === "register" ? "register" : "login";
  const isRegister = loginMode === "register";
  if (authEls.nameField) {
    authEls.nameField.classList.toggle("hidden", !isRegister);
  }
  if (authEls.title) authEls.title.textContent = isRegister ? "Create your account" : "Welcome back";
  if (authEls.subtitle) {
    authEls.subtitle.textContent = isRegister
      ? "Free account — admin approval unlocks scraping"
      : "Sign in to continue to your dashboard";
  }
  if (authEls.submitLabel) authEls.submitLabel.textContent = isRegister ? "Create Account" : "Sign In";
  if (authEls.toggleText) authEls.toggleText.textContent = isRegister ? "Already have an account?" : "No account?";
  if (authEls.toggleBtn) authEls.toggleBtn.textContent = isRegister ? "Sign in instead" : "Create one";
  if (authEls.passwordInput) {
    authEls.passwordInput.setAttribute("autocomplete", isRegister ? "new-password" : "current-password");
  }
  clearFieldErrors();
}

function openLoginModal({ mode = "login", reason = "" } = {}) {
  const modal = authEls.modal;
  if (!modal) return;
  setLoginMode(mode);
  const savedEmail = (currentUser && currentUser.email) || storageGet(AUTH_EMAIL_KEY) || "";
  if (authEls.emailInput && savedEmail && !authEls.emailInput.value) {
    authEls.emailInput.value = savedEmail;
  }
  setAuthMessage(reason, "info");
  modal.classList.remove("hidden");
  modal.setAttribute("aria-hidden", "false");
  document.body.classList.add("overflow-hidden");
  setTimeout(() => {
    const target = loginMode === "register" && authEls.nameInput
      ? authEls.nameInput
      : (authEls.emailInput && !authEls.emailInput.value ? authEls.emailInput : authEls.passwordInput);
    if (target) target.focus();
  }, 60);
}

function closeLoginModal() {
  const modal = authEls.modal;
  if (!modal) return;
  modal.classList.add("hidden");
  modal.setAttribute("aria-hidden", "true");
  document.body.classList.remove("overflow-hidden");
  setAuthMessage("");
  clearFieldErrors();
}

function setAuthLoading(loading) {
  authSubmitInFlight = loading;
  if (authEls.submit) {
    authEls.submit.disabled = loading;
    authEls.submit.setAttribute("aria-busy", loading ? "true" : "false");
  }
  if (authEls.spinner) authEls.spinner.classList.toggle("hidden", !loading);
  if (authEls.toggleBtn) authEls.toggleBtn.disabled = loading;
  if (authEls.submitLabel && loading) {
    authEls.submitLabel.textContent = loginMode === "register" ? "Creating account…" : "Signing in…";
  } else if (authEls.submitLabel) {
    authEls.submitLabel.textContent = loginMode === "register" ? "Create Account" : "Sign In";
  }
}

function validateAuthForm() {
  clearFieldErrors();
  const email = (authEls.emailInput.value || "").trim().toLowerCase();
  const password = authEls.passwordInput.value || "";
  const name = (authEls.nameInput.value || "").trim();
  let firstInvalid = null;

  if (loginMode === "register" && !name) {
    setFieldError(authEls.nameInput, authEls.nameError, "Please enter your full name.");
    firstInvalid = firstInvalid || authEls.nameInput;
  }
  if (!email) {
    setFieldError(authEls.emailInput, authEls.emailError, "Email is required.");
    firstInvalid = firstInvalid || authEls.emailInput;
  } else if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) {
    setFieldError(authEls.emailInput, authEls.emailError, "Enter a valid email address.");
    firstInvalid = firstInvalid || authEls.emailInput;
  }
  if (!password) {
    setFieldError(authEls.passwordInput, authEls.passwordError, "Password is required.");
    firstInvalid = firstInvalid || authEls.passwordInput;
  } else if (loginMode === "register" && password.length < 6) {
    setFieldError(authEls.passwordInput, authEls.passwordError, "Use at least 6 characters.");
    firstInvalid = firstInvalid || authEls.passwordInput;
  }

  if (firstInvalid) {
    firstInvalid.focus();
    return null;
  }
  return { email, password, name };
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  if (authSubmitInFlight) return;
  setAuthMessage("");
  const values = validateAuthForm();
  if (!values) return;
  const { email, password, name } = values;
  setAuthLoading(true);

  try {
    if (loginMode === "register") {
      const reg = await apiJson("/api/auth/register", {
        method: "POST",
        body: { name, email, password }
      });
      if (reg.status === 409) {
        setLoginMode("login");
        setAuthMessage("This email is already registered. Sign in with your password to continue.", "info");
        return;
      }
      if (!reg.ok) {
        setAuthMessage(detailMessage(reg.data, "Registration failed. Please try again."), "error");
        return;
      }
      setAuthMessage("Account created. Signing you in…", "success");
    }

    const login = await apiJson("/api/auth/login", {
      method: "POST",
      body: { email, password }
    });
    if (!login.ok) {
      if (login.status === 401) {
        setAuthMessage("Invalid email or password. Check your details and try again.", "error");
        authEls.passwordInput.value = "";
        authEls.passwordInput.focus();
      } else {
        setAuthMessage(detailMessage(login.data, "Login failed. Please try again."), "error");
      }
      return;
    }

    const token = login.data && login.data.access_token;
    if (!token) {
      setAuthMessage("The server did not return a session. Please try again.", "error");
      return;
    }

    saveSession(token, (login.data && login.data.user) || { email, name });
    storageSet(AUTH_EMAIL_KEY, email);
    closeLoginModal();
    renderAuthUI();

    // Fire-and-forget: registers the approval request for the admin console.
    apiJson("/api/request-approval", { method: "POST", token }).catch(() => {});
    await refreshAuthStatus();

    if (isApproved) {
      showToast(`Welcome, ${currentUser ? currentUser.name : email}. Your account is approved — start scraping.`, "success", 6000);
    } else {
      showToast("Signed in. Waiting for admin approval — this page unlocks automatically after approval.", "info", 7000);
    }
    log(`Signed in as ${email}. ${isApproved ? "Account approved." : "Waiting for admin approval."}`, "SUCCESS");
  } catch (err) {
    setAuthMessage(err.message || "Something went wrong. Please try again.", "error");
  } finally {
    setAuthLoading(false);
  }
}

/* --------------------------------------------------------------------------
   Scraping
   -------------------------------------------------------------------------- */

async function startScraping() {
  const prompt = els.prompt.value.trim();
  if (!prompt) {
    showToast("Please enter a search prompt first.", "warning");
    els.prompt.focus();
    return;
  }
  if (isScraping) return;
  if (authToken && !isApproved) {
    showToast("Your account is still waiting for admin approval.", "warning", 6000);
    return;
  }

  const target = parseInt(els.target.value || "50", 10);
  const body = {
    prompt,
    provider: els.provider.value || null,
    target_leads: target,
    scrape_website: els.scrape.checked,
    must_have_email: els.mustEmail.checked,
    audit_seo: false
  };

  log("Launching scraping job...");
  allLeads = [];
  currentPage = 1;
  currentJobId = null;
  sessionStorageRemove(CURRENT_JOB_KEY);
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (els.tbody) els.tbody.innerHTML = "";
  updateKpis();
  renderPage();
  els.leadsCount.textContent = "0";
  els.area.textContent = "Initializing AI planner...";
  els.progress.style.width = "0%";
  setScrapingState(true);
  els.status.textContent = "Starting";
  els.kpiStatus.textContent = "Starting";

  try {
    const { ok, status, data } = await apiJson("/api/scrape/start", {
      method: "POST",
      body,
      token: authToken
    });

    if (!ok) {
      const code = data && data.detail ? (data.detail.code || data.detail.status) : null;
      const message = detailMessage(data, "Failed to start scraping.");
      if (code === "LOGIN_REQUIRED" || code === "login_required") {
        openLoginModal({ mode: "login", reason: message });
        fetchGuestQuota();
      } else if (code === "PENDING_APPROVAL" || code === "pending_approval") {
        showToast(message, "warning", 6500);
        refreshAuthStatus();
      } else if (code === "LIMIT_REACHED" || code === "limit_reached") {
        showToast(message, "error", 7000);
        refreshAuthStatus();
      } else if (status === 401) {
        clearSession();
        renderAuthUI();
        openLoginModal({ mode: "login", reason: "Your session expired. Please sign in again." });
      } else {
        showToast(message, "error", 7000);
        log(message, "ERROR");
      }
      setScrapingState(false);
      return;
    }

    currentJobId = data.job_id;
    els.targetCount.textContent = data.target_leads || target;
    if (els.planSummary) {
      const f = data.filters || {};
      const parts = [];
      if (Array.isArray(data.keywords) && data.keywords.length) {
        parts.push(`Keyword: "${data.keywords.join(", ")}"`);
      }
      if (f.min_rating > 0 && f.max_rating != null) parts.push(`Rating ${f.min_rating}–${f.max_rating}★`);
      else if (f.max_rating != null) parts.push(`Rating ≤ ${f.max_rating}★`);
      else if (f.min_rating > 0) parts.push(`Rating ≥ ${f.min_rating}★`);
      if (f.min_reviews > 0 && f.max_reviews != null) parts.push(`Reviews ${f.min_reviews}–${f.max_reviews}`);
      else if (f.max_reviews != null) parts.push(`Reviews ≤ ${f.max_reviews}`);
      else if (f.min_reviews > 0) parts.push(`Reviews ≥ ${f.min_reviews}`);
      if (f.website_requirement === "no_website") parts.push("No Website");
      else if (f.website_requirement === "has_real_website") parts.push("Has Website");
      if (f.must_have_email) parts.push("Must Have Email");
      if (f.must_have_phone) parts.push("Must Have Phone");
      if (data.sub_locations_count) parts.push(`${data.sub_locations_count} zones`);
      els.planSummary.textContent = parts.join(" · ");
      els.planSummary.classList.toggle("hidden", !parts.length);
    }
    log(`Job ${currentJobId} launched. Sub-locations: ${data.sub_locations_count}`, "SUCCESS");
    connectStream(currentJobId);
  } catch (err) {
    showToast(err.message, "error");
    log(err.message, "ERROR");
    setScrapingState(false);
  }
}

function connectStream(jobId) {
  if (!jobId) return;
  currentJobId = jobId;
  sessionStorageSet(CURRENT_JOB_KEY, jobId);
  if (eventSource) eventSource.close();
  const stream = new EventSource(apiUrl(`/api/scrape/stream/${jobId}`));
  eventSource = stream;
  setScrapingState(true);
  els.status.textContent = "Connecting";
  els.kpiStatus.textContent = "Connecting";
  let reconnectLogged = false;

  stream.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    if (data.error) {
      log(data.error, "ERROR");
      showToast(data.error, "error");
      stream.close();
      if (eventSource === stream) eventSource = null;
      setScrapingState(false);
      return;
    }
    reconnectLogged = false;
    els.status.textContent = data.status || "Running";
    els.kpiStatus.textContent = data.status || "Running";
    els.area.textContent = data.current_area || "Processing...";
    els.leadsCount.textContent = Number(data.leads_count || 0);
    const target = data.target_leads || parseInt(els.target.value || "50", 10);
    els.targetCount.textContent = target;
    const leadCount = Number(data.leads_count || 0);
    const pct = target ? Math.min(100, (leadCount / target) * 100) : 0;
    els.progress.style.width = `${pct}%`;

    const newLeads = Array.isArray(data.new_leads) ? data.new_leads : [];
    newLeads.forEach(addLead);
    // The terminal event may also include the complete result for small jobs.
    if (Array.isArray(data.final_leads)) data.final_leads.forEach(addLead);

    // A terminal SSE batch can contain at most 50 leads. If it is full, keep
    // listening so a restored/reconnected feed does not stop after only 50.
    const moreTerminalBatches = data.done && newLeads.length >= 50;
    if (data.done && !moreTerminalBatches) {
      stream.close();
      if (eventSource === stream) eventSource = null;
      setScrapingState(false);
      els.status.textContent = data.status || "Completed";
      els.kpiStatus.textContent = data.status || "Completed";
      els.progress.style.width = `${pct}%`;
      const finalStatus = String(data.status || "completed");
      if (finalStatus === "failed") {
        log("Scraping job failed. Check the current status and try again.", "ERROR");
        showToast("Scraping job failed. Please try again.", "error", 7000);
      } else if (leadCount === 0) {
        log("Job finished, but no leads matched the search filters.", "INFO");
        showToast("No matching leads found. Try a broader search or turn off Must Have Email.", "warning", 7000);
      } else {
        log(`Job finished: ${leadCount} leads (${finalStatus}).`, "SUCCESS");
        showToast(`${leadCount} leads collected. CSV, JSON and XLSX downloads are ready.`, "success");
      }
      if (authToken) refreshAuthStatus();
      else fetchGuestQuota();
    }
  };
  stream.onerror = () => {
    if (eventSource !== stream || reconnectLogged) return;
    reconnectLogged = true;
    els.status.textContent = "Reconnecting";
    els.kpiStatus.textContent = "Reconnecting";
    log("Stream interrupted. Reconnecting automatically...", "INFO");
  };
}

async function stopScraping() {
  if (!currentJobId) return;
  try {
    await fetch(apiUrl(`/api/scrape/stop/${currentJobId}`), {
      method: "POST",
      headers: { "X-Device-Fingerprint": getDeviceId() }
    });
    log("Stop signal sent.", "SUCCESS");
  } catch (err) {
    log(err.message, "ERROR");
  }
}

async function download(format) {
  if (!currentJobId) {
    showToast("No job to download yet. Run a scrape first.", "warning");
    return;
  }
  try {
    const res = await fetch(apiUrl(`/api/scrape/download/${currentJobId}?format=${format}`), {
      headers: { "X-Device-Fingerprint": getDeviceId() }
    });
    if (!res.ok) {
      showToast("Download failed. Please try again.", "error");
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `leads_${currentJobId}.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    log(`Downloaded ${format.toUpperCase()} file.`, "SUCCESS");
  } catch (err) {
    log(err.message, "ERROR");
  }
}

/* --------------------------------------------------------------------------
   Leads table
   -------------------------------------------------------------------------- */

function updateKpis() {
  els.kpiLeads.textContent = allLeads.length;
  els.kpiEmails.textContent = allLeads.filter(l => l.emails && l.emails.length).length;
  els.kpiWebsites.textContent = allLeads.filter(l => l.website_status === "Has Own Website").length;
  els.feedCount.textContent = `${allLeads.length} leads`;
  els.empty.style.display = allLeads.length ? "none" : "block";
}

function addLead(lead) {
  if (allLeads.some(l => l.place_id === lead.place_id)) return;
  allLeads.push(lead);
  updateKpis();
  renderPage();
}

function renderPage() {
  if (!els.tbody) return;
  els.tbody.innerHTML = "";
  const start = (currentPage - 1) * PAGE_SIZE;
  const pageLeads = allLeads.slice(start, start + PAGE_SIZE);
  for (const lead of pageLeads) {
    const website = safeWebsiteUrl(lead.website_url);
    const addrText = lead.address || lead.neighborhood || "—";
    const ratingText = lead.rating != null
      ? `${lead.rating}★${lead.reviews_count ? ` (${lead.reviews_count})` : ""}`
      : "—";
    const tr = document.createElement("tr");
    tr.className = "lead-row transition";
    tr.innerHTML = `
      <td class="px-3 py-2 font-semibold text-slate-800 whitespace-nowrap max-w-[180px] truncate" title="${escapeHtml(lead.name || "")}">${escapeHtml(lead.name || "")}</td>
      <td class="px-3 py-2 text-slate-600 whitespace-nowrap max-w-[140px] truncate" title="${escapeHtml(lead.category || "")}">${escapeHtml(lead.category || "")}</td>
      <td class="px-3 py-2 text-slate-600 whitespace-nowrap">${escapeHtml(lead.phone || "")}</td>
      <td class="px-3 py-2 text-slate-600 whitespace-nowrap max-w-[200px] truncate" title="${escapeHtml(addrText)}">${escapeHtml(addrText)}</td>
      <td class="px-3 py-2 text-blue-700 whitespace-nowrap max-w-[160px] truncate">${website ? `<a href="${escapeHtml(website)}" target="_blank" rel="noopener noreferrer" class="hover:underline">${escapeHtml(cleanDomain(website))}</a>` : escapeHtml(lead.website_status || "")}</td>
      <td class="px-3 py-2 text-slate-600 whitespace-nowrap max-w-[200px] truncate" title="${escapeHtml((lead.emails || []).join(", "))}">${escapeHtml((lead.emails || []).join(", "))}</td>
      <td class="px-3 py-2 text-slate-700 font-medium whitespace-nowrap">${escapeHtml(ratingText)}</td>
    `;
    els.tbody.appendChild(tr);
  }
  els.empty.style.display = allLeads.length ? "none" : "block";
  const totalPages = Math.max(1, Math.ceil(allLeads.length / PAGE_SIZE));
  if (currentPage > totalPages) currentPage = totalPages;
  if (els.pageInfo) els.pageInfo.textContent = `Page ${currentPage} of ${totalPages} (${allLeads.length} leads)`;
  if (els.prevPage) els.prevPage.disabled = currentPage <= 1;
  if (els.nextPage) els.nextPage.disabled = currentPage >= totalPages;
}

async function checkHealth() {
  try {
    const res = await fetch(apiUrl("/health"));
    if (res.ok) {
      els.health.textContent = "Online";
      els.health.className = "hidden sm:inline-flex px-3 py-1.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200";
    } else {
      els.health.textContent = "Offline";
    }
  } catch {
    els.health.textContent = "Offline";
  }
}

/* --------------------------------------------------------------------------
   Event wiring + init
   -------------------------------------------------------------------------- */

els.start.addEventListener("click", startScraping);
els.stop.addEventListener("click", stopScraping);
if (els.clearLog) els.clearLog.addEventListener("click", () => { if (els.log) els.log.innerHTML = ""; });
document.querySelectorAll(".downloadBtn").forEach(btn => {
  btn.addEventListener("click", () => download(btn.dataset.format));
});
if (els.prevPage) els.prevPage.addEventListener("click", () => { if (currentPage > 1) { currentPage--; renderPage(); } });
if (els.nextPage) els.nextPage.addEventListener("click", () => {
  const totalPages = Math.max(1, Math.ceil(allLeads.length / PAGE_SIZE));
  if (currentPage < totalPages) { currentPage++; renderPage(); }
});

if (authEls.form) authEls.form.addEventListener("submit", handleAuthSubmit);
if (authEls.signIn) authEls.signIn.addEventListener("click", () => openLoginModal({ mode: "login" }));
if (authEls.signUp) authEls.signUp.addEventListener("click", () => openLoginModal({ mode: "register" }));
if (authEls.logout) authEls.logout.addEventListener("click", logout);
if (authEls.close) authEls.close.addEventListener("click", closeLoginModal);
if (authEls.toggleBtn) {
  authEls.toggleBtn.addEventListener("click", () => {
    if (authSubmitInFlight) return;
    setLoginMode(loginMode === "login" ? "register" : "login");
    setAuthMessage("");
  });
}
if (authEls.modal) {
  authEls.modal.addEventListener("click", (event) => {
    if (event.target === authEls.modal) closeLoginModal();
  });
}
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && authEls.modal && !authEls.modal.classList.contains("hidden")) {
    closeLoginModal();
  }
});
if (authEls.togglePassword) {
  authEls.togglePassword.addEventListener("click", () => {
    const showing = authEls.passwordInput.type === "text";
    authEls.passwordInput.type = showing ? "password" : "text";
    authEls.togglePassword.setAttribute("aria-label", showing ? "Show password" : "Hide password");
    if (authEls.eyeOpen) authEls.eyeOpen.classList.toggle("hidden", !showing);
    if (authEls.eyeClosed) authEls.eyeClosed.classList.toggle("hidden", showing);
  });
}
[authEls.emailInput, authEls.passwordInput, authEls.nameInput].forEach(input => {
  if (!input) return;
  input.addEventListener("input", () => {
    const errorEl = input === authEls.emailInput ? authEls.emailError
      : input === authEls.passwordInput ? authEls.passwordError
      : authEls.nameError;
    setFieldError(input, errorEl, "");
  });
});

const examplePrompts = [
  "Low rating b2b lead generation agency in London, UK",
  "Roofing contractors in Little Rock 50 leads",
  "Dentists in Austin TX under 3.8 stars with email",
  "Software companies in Dhaka without websites",
  "Top rated plumbers in Miami 100 leads"
];
let exampleIndex = 0;
setInterval(() => {
  if (els.prompt && !els.prompt.value) {
    exampleIndex = (exampleIndex + 1) % examplePrompts.length;
    els.prompt.setAttribute("placeholder", examplePrompts[exampleIndex]);
  }
}, 3000);

setInterval(() => {
  if (document.hidden) return;
  if (authToken) refreshAuthStatus({ notifyExpiry: true });
  else fetchGuestQuota();
}, 5000);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (authToken) refreshAuthStatus();
  else fetchGuestQuota();
});

window.closeLoginModal = closeLoginModal;
window.openLoginModal = openLoginModal;

renderAuthUI();
checkHealth();
fetchGuestQuota();
refreshAuthStatus();
if (currentJobId) {
  log(`Restoring job ${currentJobId} and its lead feed...`);
  connectStream(currentJobId);
} else {
  log("Dashboard ready. Enter a prompt and start scraping.");
}

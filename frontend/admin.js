// Painel administrativo: CRUD de jogos e pedidos
const API = window.location.protocol === 'file:' ? 'http://localhost:3000' : '';
const TOKEN_KEY = 'adm_token';
const BANNER_REFRESH_INTERVAL = 3000;
const BANNER_STATUSES = {
  pending: { label: 'Processando', style: 'pending' },
  completed: { label: 'Pronto', style: 'ok' },
  failed: { label: 'Falha no processamento', style: 'failed' }
};

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR') : '—');

let games = [];
let editingId = null;
let gamesRequest;
let bannerRefreshTimer;

function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3200);
}

/* ---------- API com token ---------- */
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  const token = sessionStorage.getItem(TOKEN_KEY);
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { ...options, headers });
  if (res.status === 401 && !options.signal?.aborted) {
    logout();
    throw new Error('Sessão expirada. Entre novamente.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Erro ${res.status}`);
  return body;
}

/* ---------- Login ---------- */
function showPanel(on) {
  $('login-view').classList.toggle('hidden', on);
  $('panel-view').classList.toggle('hidden', !on);
  $('logout').classList.toggle('hidden', !on);
}

async function login() {
  const err = $('login-error');
  err.classList.add('hidden');
  try {
    const res = await fetch(`${API}/auth/admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('admin-password').value })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || 'Falha no login.');
    sessionStorage.setItem(TOKEN_KEY, body.token);
    $('admin-password').value = '';
    showPanel(true);
    loadGames();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('hidden');
  }
}

function logout() {
  stopGamesRefresh();
  sessionStorage.removeItem(TOKEN_KEY);
  showPanel(false);
}

$('login-btn').addEventListener('click', login);
$('admin-password').addEventListener('keydown', (e) => e.key === 'Enter' && login());
$('logout').addEventListener('click', (e) => { e.preventDefault(); logout(); });

/* ---------- Abas ---------- */
document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    ['games', 'orders'].forEach((n) => $(`tab-${n}`).classList.toggle('hidden', n !== tab.dataset.tab));
    if (tab.dataset.tab === 'games') loadGames();
    if (tab.dataset.tab === 'orders') {
      stopGamesRefresh();
      loadOrders();
    }
  })
);

/* ---------- Jogos (CRUD) ---------- */
function bannerContent(game) {
  const source = game.thumbnailUrl || game.bannerUrl;
  const status = BANNER_STATUSES[game.processingStatus];
  if (!source && !['pending', 'failed'].includes(game.processingStatus)) return 'Sem banner';

  const url = source?.startsWith('/uploads/') ? API + source : source;
  return `
    ${url ? `<img class="admin-banner-preview" src="${esc(url)}" alt="Banner de ${esc(game.teamHome)} × ${esc(game.teamAway)}" loading="lazy" onerror="this.remove()" />` : ''}
    <span class="badge banner-status ${status?.style || ''}">${status?.label || 'Status indisponível'}</span>`;
}

function renderGameList(updatedGames) {
  games = updatedGames;
  games.sort((a, b) => new Date(a.date) - new Date(b.date));
  $('games-body').innerHTML = games.length
    ? games.map((g) => `<tr>
        <td><b>${esc(g.teamHome)} x ${esc(g.teamAway)}</b><br><small style="color:var(--muted)">${esc(g.id)}</small></td>
        <td>${esc(g.stadium)}</td>
        <td>${esc(fmt(g.date))}</td>
        <td>${esc(g.category)}</td>
        <td>${money(g.price)}</td>
        <td>${esc(g.available)}</td>
        <td data-banner-event="${esc(g.id)}" aria-live="polite">${bannerContent(g)}</td>
        <td class="actions-cell">
          <button class="btn btn-ghost btn-sm" data-edit="${esc(g.id)}">Editar</button>
          <button class="btn btn-danger btn-sm" data-del="${esc(g.id)}">Excluir</button>
        </td></tr>`).join('')
    : `<tr><td colspan="8" class="empty">Nenhum jogo cadastrado.</td></tr>`;
  document.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openForm(b.dataset.edit)));
  document.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => removeGame(b.dataset.del)));
}

function refreshGameBanners(updatedGames) {
  const updatedById = new Map(updatedGames.map((game) => [game.id, game]));
  if (games.length !== updatedGames.length || games.some((game) => !updatedById.has(game.id))) {
    renderGameList(updatedGames);
    return;
  }

  games = games.map((game) => {
    const { bannerUrl, thumbnailUrl, processingStatus } = updatedById.get(game.id);
    if (game.bannerUrl === bannerUrl && game.thumbnailUrl === thumbnailUrl && game.processingStatus === processingStatus) {
      return game;
    }

    const updated = { ...game, bannerUrl, thumbnailUrl, processingStatus };
    const cell = $('games-body').querySelector(`[data-banner-event="${CSS.escape(game.id)}"]`);
    cell.innerHTML = bannerContent(updated);
    return updated;
  });
}

function stopGamesRefresh() {
  clearTimeout(bannerRefreshTimer);
  gamesRequest?.abort();
}

async function loadGames({ bannersOnly = false } = {}) {
  stopGamesRefresh();
  if (!sessionStorage.getItem(TOKEN_KEY) || $('tab-games').classList.contains('hidden')) return;

  const request = new AbortController();
  gamesRequest = request;

  try {
    const updatedGames = await api('/events', { signal: request.signal });
    if (request.signal.aborted) return;
    if (bannersOnly) refreshGameBanners(updatedGames);
    else renderGameList(updatedGames);
  } catch (error) {
    if (!request.signal.aborted && !bannersOnly) toast(error.message);
  } finally {
    if (!request.signal.aborted && games.some((game) => game.processingStatus === 'pending')) {
      bannerRefreshTimer = setTimeout(() => loadGames({ bannersOnly: true }), BANNER_REFRESH_INTERVAL);
    }
  }
}

function toLocalInput(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openForm(id) {
  editingId = id || null;
  const g = games.find((x) => x.id === id);
  $('dialog-title').textContent = g ? 'Editar jogo' : 'Novo jogo';
  $('f-home').value = g?.teamHome || '';
  $('f-away').value = g?.teamAway || '';
  const sel = $('f-stadium');
  // mantém estádios fora do padrão (dados antigos) selecionáveis ao editar
  [...sel.querySelectorAll('[data-extra]')].forEach((o) => o.remove());
  if (g && ![...sel.options].some((o) => o.value === g.stadium)) {
    sel.insertAdjacentHTML('beforeend', `<option data-extra value="${esc(g.stadium)}">${esc(g.stadium)}</option>`);
  }
  sel.value = g?.stadium || 'Arena Castelão';
  $('f-date').value = g ? toLocalInput(g.date) : '';
  $('f-price').value = '';
  $('f-available').value = '';
  // Criação: preço base + capacidade (setores automáticos). Edição: preço e estoque de cada setor.
  $('create-stock').classList.toggle('hidden', !!g);
  $('create-stock-hint').classList.toggle('hidden', !!g);
  $('edit-sectors').classList.toggle('hidden', !g);
  $('f-price').required = !g;
  $('f-available').required = !g;
  $('f-sectors').innerHTML = '';
  if (g) {
    api(`/events/${encodeURIComponent(g.id)}`).then((full) => {
      $('f-sectors').innerHTML = (full.sectors || []).map((s) => `<tr data-sector-id="${esc(s.id)}">
        <td>${esc(s.name)}</td>
        <td><input type="number" min="0.01" step="0.01" value="${esc(s.price)}" data-field="price" /></td>
        <td><input type="number" min="0" step="1" value="${esc(s.available)}" data-field="available" /></td></tr>`).join('');
    }).catch((e) => toast(e.message));
  }
  $('f-category').value = g?.category || 'Arquibancada';
  $('f-description').value = g?.description || '';
  $('f-banner').value = '';
  $('form-error').classList.add('hidden');
  $('game-dialog').showModal();
}

$('new-game').addEventListener('click', () => openForm(null));
$('cancel-dialog').addEventListener('click', () => $('game-dialog').close());

$('game-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('save-game');
  const err = $('form-error');
  err.classList.add('hidden');
  btn.disabled = true;
  btn.textContent = 'Salvando...';
  try {
    const fd = new FormData();
    fd.append('teamHome', $('f-home').value.trim());
    fd.append('teamAway', $('f-away').value.trim());
    fd.append('stadium', $('f-stadium').value);
    fd.append('date', new Date($('f-date').value).toISOString());
    if (editingId) {
      const sectors = [...document.querySelectorAll('#f-sectors tr')].map((tr) => ({
        id: tr.dataset.sectorId,
        price: tr.querySelector('[data-field="price"]').value,
        available: tr.querySelector('[data-field="available"]').value
      }));
      if (sectors.length) fd.append('sectors', JSON.stringify(sectors));
    } else {
      fd.append('price', $('f-price').value);
      fd.append('available', $('f-available').value);
    }
    fd.append('category', $('f-category').value.trim() || 'Arquibancada');
    fd.append('description', $('f-description').value.trim());
    const file = $('f-banner').files[0];
    if (file) fd.append('banner', file);

    const body = await api(editingId ? `/events/${encodeURIComponent(editingId)}` : '/events', {
      method: editingId ? 'PUT' : 'POST',
      body: fd
    });
    $('game-dialog').close();
    toast(body.message || 'Salvo!');
    loadGames();
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Salvar';
  }
});

async function removeGame(id) {
  const g = games.find((x) => x.id === id);
  if (!confirm(`Excluir o jogo ${g ? `${g.teamHome} x ${g.teamAway}` : id}?`)) return;
  try {
    const body = await api(`/events/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast(body.message || 'Removido.');
    loadGames();
  } catch (e) { toast(e.message); }
}

/* ---------- Pedidos ---------- */
async function loadOrders() {
  try {
    const orders = await api('/orders');
    $('orders-body').innerHTML = orders.length
      ? orders.map((o) => `<tr>
          <td>${esc(o.id)}</td>
          <td>${esc(o.event_name ?? o.eventName)}</td>
          <td>${esc(o.customer_name ?? o.customerName)}</td>
          <td>${esc(o.customer_email ?? o.customerEmail)}</td>
          <td>${esc(o.quantity)}</td>
          <td>${money(o.total)}</td>
          <td>${esc(fmt(o.created_at ?? o.createdAt))}</td></tr>`).join('')
      : `<tr><td colspan="7" class="empty">Nenhum pedido ainda.</td></tr>`;
  } catch (e) { toast(e.message); }
}
$('refresh-orders').addEventListener('click', loadOrders);

/* ---------- Início ---------- */
if (sessionStorage.getItem(TOKEN_KEY)) {
  showPanel(true);
  loadGames();
}

'use strict';
// Note — giao diện một trang (không cần build). Mọi dữ liệu người dùng đưa vào DOM đều qua textContent.
const B = '/note';
const W = 1000;          // chiều rộng trang = 1000 đơn vị; toạ độ x, y đều tính theo đơn vị này
const HG = 707;          // chiều cao trang A4 ngang = 1000 * 210 / 297
const SNAP = 7;
const SELF_DAYS_UI = 7;  // khớp SELF_DESTRUCT_DAYS của máy chủ          // ngưỡng bắt dính (đơn vị)
const PAL = ['#d7263d', '#1f6fd1', '#1e9e5a', '#c98a00', '#8e3fc6', '#e8590c', '#0e8e9b', '#c2185b'];
const NS = 'http://www.w3.org/2000/svg';

const $ = (s, r = document) => r.querySelector(s);
const clone = (o) => (o == null ? null : JSON.parse(JSON.stringify(o)));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

let ME = null;      // người đang đăng nhập {id, name}
let S = null;       // trạng thái trình soạn note đang mở
let TEAM = null;    // trạng thái màn hình team {id, sort, q}

// ---------- tiện ích ----------
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'style') Object.assign(el.style, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

let toastT = null;
function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => (t.hidden = true), 2800);
}

async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', credentials: 'same-origin', keepalive: !!opts.keepalive };
  if (opts.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.body);
  }
  const r = await fetch(B + '/api' + path, init);
  let j = {};
  try { j = await r.json(); } catch (e) { /* không phải JSON */ }
  if (!r.ok) throw new Error(typeof j.detail === 'string' ? j.detail : 'Lỗi ' + r.status);
  return j;
}

function setView(...nodes) {
  $('#app').replaceChildren(...nodes.flat());
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function genId() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function renderTop() {
  $('#who').replaceChildren(
    ...(ME ? [ME.guest ? h('span', { class: 'nt-me' }, ME.name) : h('button', { class: 'linkbtn nt-me', title: 'Cài đặt tài khoản', onclick: openAccount }, ME.name), h('button', { class: 'linkbtn', onclick: logout }, ME.guest ? 'Thoát' : 'Đăng xuất')] : [])
  );
}

// cài đặt tài khoản của người dùng: đổi mật khẩu
function openAccount() {
  const oldIn = h('input', { class: 'ta-name', type: 'password', placeholder: 'Mật khẩu hiện tại', autocomplete: 'current-password' });
  const newIn = h('input', { class: 'ta-name', type: 'password', placeholder: 'Mật khẩu mới', autocomplete: 'new-password' });
  const newIn2 = h('input', { class: 'ta-name', type: 'password', placeholder: 'Nhập lại mật khẩu mới', autocomplete: 'new-password' });
  const btn = h('button', { class: 'btn primary', type: 'button' }, 'Đổi mật khẩu');
  btn.onclick = async () => {
    if (!oldIn.value || !newIn.value) return toast('Nhập mật khẩu hiện tại và mật khẩu mới', true);
    if (newIn.value !== newIn2.value) return toast('Mật khẩu mới nhập lại không khớp', true);
    btn.disabled = true;
    try {
      await api('/me/password', { method: 'POST', body: { old: oldIn.value, new: newIn.value } });
      closeModal();
      toast('Đã đổi mật khẩu');
    } catch (ex) { toast(ex.message, true); }
    finally { btn.disabled = false; }
  };
  openModal('Cài đặt tài khoản', h('div', { class: 'cmt-form' },
    h('h3', {}, 'Đổi mật khẩu'), oldIn, newIn, newIn2, h('div', { class: 'row end' }, btn)));
}

async function logout() {
  try { await api('/logout', { method: 'POST' }); } catch (e) { /* bỏ qua */ }
  ME = null;
  renderTop();
  go('#/');
}

// ---------- điều hướng ----------
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const parts = (path || '').split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  return { parts, params: new URLSearchParams(qs || '') };
}

function setNavTeam(name) {
  const el = $('#navteam');
  if (el) el.textContent = name ? '· ' + name : '';
}

async function render() {
  stopEditor();
  setNavTeam('');
  const { parts, params } = parseHash();
  const [a, b] = parts;
  try {
    if (a === 's' && b) return await openShared(b);
    if (a === 'admin') return await viewAdmin();
    if (!ME) {
      if (a !== 'search' && a !== undefined) sessionStorage.setItem('next', location.hash);
      return viewAuth();
    }
    if (ME.guest && !(a === 'note' && +b === ME.note_id)) return go(`#/note/${ME.note_id}`);  // khách chỉ vào note của mình
    if (a === 'join' && b) return await viewJoin(b);
    if (a === 'e' && b) return await viewEditJoin(b);
    if (a === 'team' && b) {
      TEAM = { id: +b, sort: TEAM && TEAM.id === +b ? TEAM.sort : 'created', q: '', by: TEAM && TEAM.id === +b ? TEAM.by : 0 };
      return await viewTeam();
    }
    if (a === 'note' && b) return await viewNote({ id: +b });
    if (a === 'search') return await viewSearch(params.get('q') || '');
    return await viewTeams();
  } catch (ex) {
    setView(h('section', { class: 'page-wrap' }, h('p', { class: 'err' }, ex.message)));
  }
}

async function submitSearch(v) {
  v = v.trim();
  if (!v) return;
  // Nhập mã quản trị vào ô tìm kiếm -> trang quản trị
  if (/^\d{4,}$/.test(v)) {
    try {
      await api('/admin/unlock', { method: 'POST', body: { code: v } });
      $('#q').value = '';
      return go('#/admin');
    } catch (e) { /* không phải mã: coi như tìm kiếm */ }
  }
  go('#/search?q=' + encodeURIComponent(v));
}

// ---------- đăng nhập ----------
function viewAuth() {
  let mode = 'login';
  const title = h('h1', {}, 'Đăng nhập');
  const name = h('input', { placeholder: 'Tên của bạn', autocomplete: 'username', maxlength: '40', required: true });
  const pw = h('input', { type: 'password', placeholder: 'Mật khẩu', autocomplete: 'current-password', required: true });
  const err = h('p', { class: 'err' });
  const btn = h('button', { class: 'btn primary wide', type: 'submit' }, 'Đăng nhập');
  const sw = h('button', { class: 'linkbtn', type: 'button' }, 'Chưa có tài khoản? Tạo tài khoản');
  const form = h('form', {
    class: 'card auth',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      try {
        ME = await api(mode === 'login' ? '/login' : '/register', { method: 'POST', body: { name: name.value, password: pw.value } });
        renderTop();
        const next = sessionStorage.getItem('next');
        sessionStorage.removeItem('next');
        go(next || '#/');
      } catch (ex) {
        err.textContent = ex.message;
      } finally {
        btn.disabled = false;
      }
    },
  }, title, h('label', {}, 'Tên', name), h('label', {}, 'Mật khẩu', pw), err, btn, sw);
  sw.onclick = () => {
    mode = mode === 'login' ? 'register' : 'login';
    title.textContent = mode === 'login' ? 'Đăng nhập' : 'Tạo tài khoản';
    btn.textContent = mode === 'login' ? 'Đăng nhập' : 'Tạo tài khoản';
    sw.textContent = mode === 'login' ? 'Chưa có tài khoản? Tạo tài khoản' : 'Đã có tài khoản? Đăng nhập';
    pw.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  };
  const wrap = h('section', { class: 'auth-wrap' }, form);
  sw.addEventListener('click', () => wrap.classList.toggle('reg', mode === 'register'));
  setView(wrap);
}


// ---------- danh sách team ----------
// ---------- biểu tượng team ----------
const ICON_GROUPS = [
  ['Công việc', [
    ['briefcase', 'Cặp hồ sơ', '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M3 13h18"/>'],
    ['folder', 'Thư mục', '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/>'],
    ['calendar', 'Lịch', '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>'],
    ['chart', 'Biểu đồ', '<path d="M3 20h18M6 16v-6M11 16V5M16 16v-4"/>'],
    ['clipboard', 'Bảng ghi', '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4h6v3H9zM9 12h6M9 16h4"/>'],
    ['target', 'Mục tiêu', '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1"/>'],
    ['inbox', 'Hộp thư', '<path d="M3 13l2.5-7.5A2 2 0 0 1 7.4 4h9.2a2 2 0 0 1 1.9 1.5L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 13h5l1 2h6l1-2h5"/>'],
    ['tag', 'Nhãn', '<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z"/><circle cx="7.5" cy="7.5" r="1.5"/>'],
    ['bookmark', 'Đánh dấu', '<path d="M6 3h12v18l-6-4-6 4z"/>'],
    ['check', 'Việc đã xong', '<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M8 12l3 3 5-6"/>'],
    ['list', 'Danh sách', '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>'],
    ['dollar', 'Tài chính', '<circle cx="12" cy="12" r="9"/><path d="M15 9.5c-.5-1-1.6-1.5-3-1.5-1.7 0-3 .9-3 2.2 0 3 6 1.6 6 4.6 0 1.3-1.3 2.2-3 2.2-1.4 0-2.6-.6-3.1-1.6M12 6v2M12 16v2"/>'],
  ]],
  ['Sáng tạo', [
    ['lightbulb', 'Ý tưởng', '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>'],
    ['pen', 'Bút', '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>'],
    ['palette', 'Bảng màu', '<path d="M12 3a9 9 0 0 0 0 18c1.5 0 2-1 2-2s-.8-2 .5-2H17a4 4 0 0 0 4-4c0-4.4-4-7-9-7z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7.5" r="1"/><circle cx="15" cy="8" r="1"/>'],
    ['camera', 'Máy ảnh', '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>'],
    ['music', 'Âm nhạc', '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>'],
    ['rocket', 'Tên lửa', '<path d="M5 19l3-1 8-8a5 5 0 0 0-3-3l-8 8-1 3z"/><path d="M15 5l4 4M9 15l-3 3"/>'],
    ['brush', 'Cọ vẽ', '<path d="M18 3l3 3-9 9-3-3z"/><path d="M8 13c-2.5 0-4 1.5-4 3.5 0 1.3-.5 2.5-2 3.5 2.5 1 6 .5 7-1.5"/>'],
    ['film', 'Phim', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>'],
    ['mic', 'Micro', '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'],
    ['headphones', 'Tai nghe', '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>'],
    ['sparkle', 'Lấp lánh', '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 17l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>'],
    ['gift', 'Quà', '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v8h14v-8M12 8v12M12 8c-2-3-6-3-6-1s4 1 6 1zM12 8c2-3 6-3 6-1s-4 1-6 1z"/>'],
  ]],
  ['Kỹ thuật', [
    ['code', 'Mã nguồn', '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16"/>'],
    ['cpu', 'Vi xử lý', '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>'],
    ['wrench', 'Cờ lê', '<path d="M14.7 6.3a4 4 0 0 0 3 6.7l-8.4 8.4-3-3 8.4-8.4a4 4 0 0 1 0-3.7z"/>'],
    ['server', 'Máy chủ', '<rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="14" width="16" height="6" rx="1.5"/><path d="M8 7h.01M8 17h.01"/>'],
    ['database', 'Cơ sở dữ liệu', '<ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>'],
    ['gear', 'Bánh răng', '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>'],
    ['terminal', 'Dòng lệnh', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>'],
    ['bug', 'Lỗi', '<rect x="8" y="7" width="8" height="12" rx="4"/><path d="M12 7V4M4 11h4M20 11h-4M4 17h4M20 17h-4M9 4l2 2M15 4l-2 2"/>'],
    ['layers', 'Lớp', '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>'],
    ['branch', 'Nhánh', '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-12 7"/>'],
    ['cloud', 'Đám mây', '<path d="M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 8a4 4 0 0 1 .5 8z"/>'],
    ['lock', 'Khoá', '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'],
  ]],
  ['Cộng đồng', [
    ['users', 'Mọi người', '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18.5 20a6.5 6.5 0 0 0-3-5.5"/>'],
    ['heart', 'Trái tim', '<path d="M12 20s-7.5-4.5-7.5-10a4.2 4.2 0 0 1 7.5-2.5A4.2 4.2 0 0 1 19.5 10c0 5.5-7.5 10-7.5 10z"/>'],
    ['home', 'Nhà', '<path d="M4 11l8-7 8 7v9H4z"/><path d="M10 20v-5h4v5"/>'],
    ['star', 'Ngôi sao', '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>'],
    ['flag', 'Cờ', '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>'],
    ['globe', 'Quả cầu', '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'],
    ['smile', 'Vui vẻ', '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8M9 9.5h.01M15 9.5h.01"/>'],
    ['message', 'Trò chuyện', '<path d="M4 5h16v11H9l-5 4z"/>'],
    ['hand', 'Bàn tay', '<path d="M8 13V5a1.5 1.5 0 0 1 3 0v5M11 10V4a1.5 1.5 0 0 1 3 0v6M14 10V6a1.5 1.5 0 0 1 3 0v8a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-3l-2-4a1.5 1.5 0 0 1 2.5-1.5L8 13"/>'],
    ['award', 'Huy chương', '<circle cx="12" cy="9" r="6"/><path d="M8.5 14L7 21l5-2.5L17 21l-1.5-7"/>'],
    ['user', 'Cá nhân', '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'],
    ['crown', 'Vương miện', '<path d="M3 8l4 4 5-7 5 7 4-4-2 11H5z"/>'],
  ]],
  ['Khác', [
    ['book', 'Sách', '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5zM4 19.5A1.5 1.5 0 0 0 5.5 21H20v-3"/>'],
    ['shield', 'Khiên', '<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/>'],
    ['leaf', 'Lá', '<path d="M5 19C5 10 10 5 20 4c0 9-5 15-15 15z"/><path d="M5 19l8-8"/>'],
    ['coffee', 'Cà phê', '<path d="M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 10h1.5a2.5 2.5 0 0 1 0 5H17M8 3v2M12 3v2"/>'],
    ['sun', 'Mặt trời', '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/>'],
    ['bolt', 'Tia sét', '<path d="M13 2.5L5 13.5h6L10 21.5l8-11h-6z"/>'],
    ['map', 'Bản đồ', '<path d="M9 4l-6 2v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/>'],
    ['compass', 'La bàn', '<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>'],
    ['truck', 'Vận chuyển', '<path d="M2 6h12v10H2zM14 10h4l3 3v3h-7z"/><circle cx="6" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>'],
    ['plane', 'Máy bay', '<path d="M3 13l18-8-6 16-3-6-6-2z"/>'],
    ['tree', 'Cây', '<path d="M12 3l6 8h-3l4 6H5l4-6H6z"/><path d="M12 17v4"/>'],
    ['fire', 'Lửa', '<path d="M12 21a6 6 0 0 0 6-6c0-4-3-6-4-9-2 2-2 4-3 5-1-1-1-3-1-4-2 2-4 5-4 8a6 6 0 0 0 6 6z"/>'],
  ]],
];
const ICON_PATH = {};
for (const [, items] of ICON_GROUPS) for (const [k, , p] of items) ICON_PATH[k] = p;

function iconSvg(key) {
  return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATH[key] || ICON_PATH.folder}</svg>`;
}

function teamIcon(key, cls = 'ti') {
  const s = h('span', { class: cls });
  s.innerHTML = iconSvg(key);
  return s;
}

function pickIcon(t, path = `/teams/${t.id}`) {
  const groups = ICON_GROUPS.map(([label, items]) => h('div', { class: 'ig' },
    h('h3', {}, label),
    h('div', { class: 'igrid' }, items.map(([k, name]) => h('button', {
      class: 'ib' + (t.icon === k ? ' on' : ''), type: 'button', title: name, 'aria-label': name,
      onclick: async () => {
        try {
          await api(path, { method: 'PATCH', body: { icon: k } });
          closeModal(); toast('Đã đổi biểu tượng'); render();
        } catch (ex) { toast(ex.message, true); }
      },
    }, teamIcon(k, 'ic'))))));
  openModal('Chọn biểu tượng team', h('div', { class: 'ig-wrap' }, groups));
}

async function renameTeam(t) {
  const name = prompt('Tên mới của team:', t.name);
  if (!name || !name.trim()) return;
  try { await api(`/teams/${t.id}`, { method: 'PATCH', body: { name: name.trim() } }); render(); }
  catch (ex) { toast(ex.message, true); }
}

async function deleteTeam(t) {
  if (!confirm(`Xoá team “${t.name}” và toàn bộ note trong team? Không khôi phục được.`)) return;
  try {
    await api(`/teams/${t.id}`, { method: 'DELETE' });
    if (location.hash && location.hash !== '#/') go('#/'); else render();
  } catch (ex) { toast(ex.message, true); }
}

function teamMenu(ev, t) {
  ev.preventDefault();
  ev.stopPropagation();
  if (!t.is_owner) { toast('Chỉ người tạo team mới đổi tên, đổi biểu tượng hoặc xoá team', true); return; }
  showMenu(ev.clientX, ev.clientY, [
    { label: 'Đổi tên team', fn: () => renameTeam(t) },
    { label: 'Đổi biểu tượng', fn: () => pickIcon(t) },
    '-',
    { label: 'Xoá team', fn: () => deleteTeam(t) },
  ]);
}

// ô chọn kiểu listbox tự vẽ trên điện thoại (cỡ chữ đồng bộ 14px), chọn xong phát change
let PK = null;
function closePk() {
  if (PK) { PK.node.remove(); PK = null; }
}
function bindPicker(sel) {
  const narrow = () => window.matchMedia('(max-width: 859px)').matches;
  sel.addEventListener('mousedown', (e) => { if (narrow()) e.preventDefault(); });
  sel.addEventListener('click', (e) => { if (narrow()) e.preventDefault(); });
  sel.addEventListener('pointerdown', (e) => {
    if (!narrow()) return;
    e.preventDefault();
    closePk();
    const r = sel.getBoundingClientRect();
    const node = h('div', { class: 'pk-pop', role: 'listbox' }, [...sel.options].map((o) => h('button', {
      class: 'pk-opt' + (o.value === sel.value ? ' on' : ''), type: 'button', role: 'option',
      onclick: () => {
        sel.value = o.value;
        closePk();
        sel.dispatchEvent(new Event('change'));
      },
    }, o.textContent)));
    document.body.append(node);
    const top = Math.min(r.bottom + 4, innerHeight - node.offsetHeight - 8);
    node.style.left = Math.max(8, Math.min(r.left, innerWidth - r.width - 8)) + 'px';
    node.style.width = r.width + 'px';
    node.style.top = Math.max(8, top) + 'px';
    PK = { node, sel };
  });
}
document.addEventListener('pointerdown', (e) => {
  if (PK && !PK.node.contains(e.target) && e.target !== PK.sel) closePk();
});

async function viewTeams() {
  const d = await api('/teams');
  const nameIn = h('input', { placeholder: 'Tên team mới', maxlength: '80' });
  const create = h('form', {
    class: 'row',
    onsubmit: async (e) => {
      e.preventDefault();
      if (!nameIn.value.trim()) return;
      try {
        const t = await api('/teams', { method: 'POST', body: { name: nameIn.value } });
        go('#/team/' + t.id);
      } catch (ex) { toast(ex.message, true); }
    },
  }, nameIn, h('button', { class: 'btn primary', type: 'submit' }, 'Tạo team'));
  const grid = d.teams.length
    ? h('div', { class: 'grid' }, d.teams.map((t) => h('a', { class: 'card team', href: '#/team/' + t.id, draggable: 'false', dataset: { id: t.id }, oncontextmenu: (e) => teamMenu(e, t) },
        h('div', { class: 'tt' }, teamIcon(t.icon), h('strong', {}, t.name)),
        h('span', { class: 'meta' }, `Chủ: ${t.owner} · ${t.members.length} thành viên · ${t.notes} note`))))
    : null;
  setView(h('section', { class: 'page-wrap' },
    h('h1', {}, 'Team của bạn'),
    create,
    grid || h('p', { class: 'muted' }, 'Chưa có team. Tạo team để bắt đầu note chung.'),
    grid ? h('p', { class: 'muted hint-sort' }, 'Kéo thẻ để sắp xếp lại (giữ một chút trên điện thoại).') : null));
  if (grid) enableCardSort(grid);
}

// kéo thả thẻ team để đổi thứ tự; chuột kéo ngay, cảm ứng giữ 400ms rồi mới kéo
function enableCardSort(grid) {
  let st = null, swallow = false;
  const cards = () => [...grid.querySelectorAll('.card.team')];
  const cancel = () => { if (st && st.timer) clearTimeout(st.timer); st = null; };
  const activate = () => {
    if (!st || st.active) return;
    st.active = true;
    st.card.classList.add('dragging');
    try { st.card.setPointerCapture(st.pid); } catch (_) { /* không bắt được con trỏ thì vẫn kéo được */ }
  };
  grid.addEventListener('pointerdown', (e) => {
    const card = e.target.closest('.card.team');
    if (!card || e.button !== 0) return;
    st = { card, pid: e.pointerId, x: e.clientX, y: e.clientY, active: false, touch: e.pointerType === 'touch', timer: null };
    if (st.touch) st.timer = setTimeout(activate, 400);
  });
  grid.addEventListener('pointermove', (e) => {
    if (!st || e.pointerId !== st.pid) return;
    const dist = Math.hypot(e.clientX - st.x, e.clientY - st.y);
    if (!st.active) {
      if (st.touch) { if (dist > 8) cancel(); return; }  // cảm ứng di chuyển trước khi giữ: để trang cuộn
      if (dist < 6) return;
      activate();
    }
    e.preventDefault();
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const other = under && under.closest('.card.team');
    if (other && other !== st.card && grid.contains(other)) {
      const cs = cards();
      if (cs.indexOf(st.card) < cs.indexOf(other)) grid.insertBefore(st.card, other.nextSibling);
      else grid.insertBefore(st.card, other);
    }
  });
  grid.addEventListener('touchmove', (e) => { if (st && st.active) e.preventDefault(); }, { passive: false });
  const end = async () => {
    if (!st) return;
    const was = st;
    cancel();
    if (!was.active) return;
    was.card.classList.remove('dragging');
    swallow = true;  // bỏ qua lần bấm (click) ngay sau khi thả, để không mở team
    setTimeout(() => { swallow = false; }, 300);
    try { await api('/teams/order', { method: 'PUT', body: { ids: cards().map((c) => +c.dataset.id) } }); }
    catch (ex) { toast(ex.message, true); }
  };
  grid.addEventListener('click', (e) => { if (swallow) { e.preventDefault(); e.stopPropagation(); swallow = false; } }, true);
  grid.addEventListener('pointerup', end);
  grid.addEventListener('pointercancel', end);
}

// ---------- một team ----------
function segBtn(v, label) {
  return h('button', { class: TEAM.sort === v ? 'on' : '', onclick: () => { TEAM.sort = v; render(); } }, label);
}

async function viewTeam() {
  const { id, sort, q } = TEAM;
  const d = await api(`/teams/${id}/notes?sort=${sort}&q=${encodeURIComponent(q)}&by=${TEAM.by}`);
  const t = d.team;

  const nameIn = h('input', { class: 'title-in', value: t.name, maxlength: '80', disabled: !t.is_owner });
  nameIn.addEventListener('change', async () => {
    try { await api(`/teams/${id}`, { method: 'PATCH', body: { name: nameIn.value } }); toast('Đã lưu tên team'); }
    catch (ex) { toast(ex.message, true); }
  });
  const delTeam = t.is_owner ? h('button', {
    class: 'btn danger',
    onclick: async () => {
      if (!confirm('Xoá team và toàn bộ note trong team? Không khôi phục được.')) return;
      try { await api(`/teams/${id}`, { method: 'DELETE' }); go('#/'); }
      catch (ex) { toast(ex.message, true); }
    },
  }, 'Xoá team') : null;

  const inviteBtn = t.is_owner ? h('button', { class: 'btn', onclick: () => inviteTeam(id) }, 'Chia sẻ team') : null;
  const iconBtn = t.is_owner ? h('button', { class: 'btn', onclick: () => pickIcon(t) }, 'Biểu tượng') : null;
  const reqs = t.is_owner ? (await api(`/teams/${id}/requests`)).requests : [];
  const reqBox = reqs.length ? h('div', { class: 'card' }, h('h3', {}, `Yêu cầu tham gia (${reqs.length})`),
    reqs.map((r) => h('div', { class: 'req' },
      h('span', {}, r.name, h('em', {}, ' · ' + r.created_text)),
      h('span', {},
        h('button', { class: 'btn primary small', onclick: () => decideReq(id, r.id, 'approve') }, 'Duyệt'),
        h('button', { class: 'btn small', onclick: () => decideReq(id, r.id, 'reject') }, 'Từ chối'))))) : null;

  const chips = t.members.map((m) => {
    const can = m.id !== t.owner_id && (t.is_owner || m.id === ME.id);
    return h('span', { class: 'chip' }, m.name,
      m.id === t.owner_id ? h('em', {}, ' · chủ team') : null,
      can ? h('button', {
        class: 'x', title: m.id === ME.id ? 'Rời team' : 'Xoá khỏi team',
        onclick: async () => {
          try {
            await api(`/teams/${id}/members/${m.id}`, { method: 'DELETE' });
            if (m.id === ME.id) go('#/'); else render();
          } catch (ex) { toast(ex.message, true); }
        },
      }, '×') : null);
  });

  // ô thêm thành viên: bấm vào ô sẽ hiện danh sách người chưa vào team, chọn nhiều người rồi bấm Thêm
  const addIn = h('input', { placeholder: 'Tên người dùng để thêm', maxlength: '40', autocomplete: 'off' });
  const picked = new Set();
  let candNames = [];
  const addBtn = h('button', { class: 'btn', type: 'submit' }, 'Thêm');
  const updateAddBtn = () => { addBtn.textContent = picked.size ? `Thêm (${picked.size})` : 'Thêm'; };
  const candPop = h('div', { class: 'cand-pop', hidden: true,
    onmousedown: (e) => e.preventDefault() });  // giữ con trỏ ở ô nhập khi bấm vào danh sách
  const drawCands = () => {
    const q = addIn.value.trim().toLowerCase();
    const list = candNames.filter((nm) => !q || nm.toLowerCase().includes(q));
    candPop.replaceChildren(...(list.length ? list.map((nm) => h('label', { class: 'cand' + (picked.has(nm) ? ' on' : '') },
      h('input', { type: 'checkbox', checked: picked.has(nm), onchange: (e) => {
        if (e.target.checked) picked.add(nm); else picked.delete(nm);
        updateAddBtn(); drawCands();
      } }), nm)) : [h('p', { class: 'muted cand-empty' }, candNames.length ? 'Không có người khớp' : 'Không còn ai để thêm')]));
    candPop.hidden = false;
  };
  addIn.addEventListener('focus', async () => {
    try { candNames = (await api(`/teams/${id}/candidates`)).names; } catch (ex) { candNames = []; }
    drawCands();
  });
  addIn.addEventListener('input', drawCands);
  addIn.addEventListener('blur', () => { candPop.hidden = true; });
  const addForm = t.is_owner ? h('form', {
    class: 'row',
    onsubmit: async (e) => {
      e.preventDefault();
      const names = [...picked];
      if (addIn.value.trim() && !picked.has(addIn.value.trim())) names.push(addIn.value.trim());
      if (!names.length) return;
      let fail = null;
      for (const nm of names) {
        try { await api(`/teams/${id}/members`, { method: 'POST', body: { name: nm } }); }
        catch (ex) { fail = fail || `${nm}: ${ex.message}`; }
      }
      if (fail) toast(fail, true); else toast(`Đã thêm ${names.length} thành viên`);
      render();
    },
  }, h('div', { class: 'addwrap' }, addIn, candPop), addBtn) : null;

  const nt = h('input', { placeholder: 'Tên note mới', maxlength: '200' });
  const createForm = h('form', {
    class: 'card row wrap',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const n = await api(`/teams/${id}/notes`, { method: 'POST', body: { title: nt.value.trim() || 'Note mới' } });
        go('#/note/' + n.id);
      } catch (ex) { toast(ex.message, true); }
    },
  }, nt, h('button', { class: 'btn primary', type: 'submit' }, 'Tạo note'));

  const people = [{ id: t.owner_id, name: t.owner }, ...t.members.filter((m) => m.id !== t.owner_id)];
  const byIn = h('select', { class: 'sel-by', 'aria-label': 'Lọc theo người tạo' },
    h('option', { value: '0' }, 'Mọi người tạo'),
    people.map((p) => h('option', { value: String(p.id) }, p.name)));
  byIn.value = String(TEAM.by);
  byIn.addEventListener('change', () => { TEAM.by = +byIn.value; render(); });
  bindPicker(byIn);

  const search = h('input', { class: 'search-in', placeholder: 'Tìm note trong team', value: q });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = search.value.trim();
    if (/^\d{4,}$/.test(v)) return submitSearch(v);
    TEAM.q = v;
    render();
  });

  const list = d.notes.length
    ? h('div', { class: 'list' }, d.notes.map((n) => h('a', { class: 'row-note', href: '#/note/' + n.id, oncontextmenu: (e) => noteMenu(e, n) },
        h('div', { class: 'nt' },
          n.icon ? teamIcon(n.icon, 'ti sm') : null,
          h('strong', {}, n.title),
          n.self_destruct ? h('span', { class: 'tag warn' }, `tự huỷ · còn ${daysText(n.days_left)}`) : null,
          n.public ? h('span', { class: 'tag' }, 'công khai') : null),
        h('span', { class: 'meta' }, `${n.creator} · tạo ${n.created_text} · sửa ${n.updated_text}`),
        n.thumb ? h('img', { class: 'nthumb', src: n.thumb, alt: '', loading: 'lazy' }) : null,  // nằm bên trái nút ⋯
        h('button', { class: 'more', title: 'Tác vụ', onclick: (e) => noteMenu(e, n) }, '⋯'))))
    : h('p', { class: 'muted' }, q ? 'Không có note khớp tìm kiếm.' : 'Chưa có note nào.');

  setView(h('section', { class: 'page-wrap' },
    h('a', { class: 'back', href: '#/' }, '← Tất cả team'),
    h('div', { class: 'team-head' }, teamIcon(t.icon, 'ti lg'), nameIn, iconBtn, inviteBtn, delTeam),
    reqBox,
    h('div', { class: 'card' },
      h('h3', { class: 'mem-toggle', title: 'Bấm để xem/ẩn tên thành viên', onclick: (e) => {
        const box = e.currentTarget.nextElementSibling;
        box.hidden = !box.hidden;
        e.currentTarget.classList.toggle('open', !box.hidden);
      } }, `Thành viên (${t.members.length})`),
      h('div', { class: 'chips', hidden: true }, chips),  // ẩn mặc định, bấm tiêu đề để hiện
      addForm),
    createForm,
    h('div', { class: 'toolbar' }, h('div', { class: 'tb-l' }, h('div', { class: 'seg' }, segBtn('created', 'Ngày tạo'), segBtn('name', 'Tên note')), byIn), search),
    list));
}

// ---------- tìm kiếm ----------
async function viewSearch(q) {
  const d = await api(`/search?q=${encodeURIComponent(q)}`);
  setView(h('section', { class: 'page-wrap' },
    h('h1', {}, `Tìm: “${q}”`),
    d.notes.length
      ? h('div', { class: 'list' }, d.notes.map((n) => h('a', { class: 'row-note', href: '#/note/' + n.id, oncontextmenu: (e) => noteMenu(e, n) },
          h('div', { class: 'nt' }, h('strong', {}, n.title), h('span', { class: 'tag' }, n.team_name)),
          h('span', { class: 'meta' }, `${n.creator} · tạo ${n.created_text}`))))
      : h('p', { class: 'muted' }, 'Không tìm thấy note nào trong các team của bạn.')));
}

// ---------- quản trị ----------
async function viewAdmin() {
  let d;
  try { d = await api('/admin/teams'); }
  catch (ex) {
    return setView(h('section', { class: 'page-wrap' }, h('h1', {}, 'Quản trị'),
      h('p', { class: 'muted' }, 'Chưa mở trang quản trị. Nhập mã quản trị vào ô tìm kiếm trên cùng.')));
  }
  ADMIN_TEAMS = d.teams;
  const row = (t) => h('div', { class: 'tr', oncontextmenu: (e) => adminTeamMenu(e, t), title: 'Chuột phải để đổi tên, gộp, thêm ID chat Lark' },
    h('span', {}, t.name, t.lark_chat ? h('small', { class: 'muted' }, ' · Lark ' + t.lark_chat) : null),
    h('span', {}, t.owner), h('span', {}, t.members), h('span', {}, t.notes), h('span', {}, t.created_text),
    h('span', {}, h('button', { class: 'linkbtn danger', onclick: () => adminDelete(t) }, 'Xoá')));
  setView(h('section', { class: 'page-wrap' },
    h('h1', {}, 'Quản trị · Team'),
    h('p', { class: 'muted' }, `${d.teams.length} team`),
    h('div', { class: 'tbl' },
      h('div', { class: 'tr th' }, h('span', {}, 'Team'), h('span', {}, 'Chủ'), h('span', {}, 'Thành viên'), h('span', {}, 'Note'), h('span', {}, 'Tạo'), h('span', {}, '')),
      d.teams.map(row))));
  adminExtras();
}

let ADMIN_TEAMS = [];

// menu chuột phải trên team ở trang quản trị
function adminTeamMenu(ev, t) {
  ev.preventDefault();
  ev.stopPropagation();
  showMenu(ev.clientX, ev.clientY, [
    { label: 'Đổi tên team', fn: () => adminRename(t) },
    { label: 'Gộp team này vào team khác…', fn: () => adminMerge(t) },
    { label: 'Thêm ID chat Lark', fn: () => adminLark(t) },
    '-',
    { label: 'Xoá team', fn: () => adminDelete(t) },
  ]);
}

async function adminRename(t) {
  const name = prompt('Tên mới của team:', t.name);
  if (!name || !name.trim()) return;
  try { await api(`/admin/teams/${t.id}`, { method: 'PATCH', body: { name: name.trim() } }); toast('Đã đổi tên team'); viewAdmin(); }
  catch (ex) { toast(ex.message, true); }
}

async function adminLark(t) {
  const v = prompt('ID chat Lark của team (dạng oc_…). Để trống để bỏ:', t.lark_chat || '');
  if (v === null) return;
  try { await api(`/admin/teams/${t.id}`, { method: 'PATCH', body: { lark_chat: v.trim() } }); toast(v.trim() ? 'Đã thêm ID chat Lark' : 'Đã bỏ ID chat Lark'); viewAdmin(); }
  catch (ex) { toast(ex.message, true); }
}

function adminMerge(t) {
  const others = ADMIN_TEAMS.filter((x) => x.id !== t.id);
  if (!others.length) { toast('Không có team khác để gộp vào', true); return; }
  const sel = h('select', {}, others.map((x) => h('option', { value: String(x.id) }, `${x.name} (chủ: ${x.owner})`)));
  bindPicker(sel);
  const btn = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    const to = others.find((x) => String(x.id) === sel.value);
    if (!to) return;
    if (!confirm(`Gộp team “${t.name}” vào “${to.name}”?\nNote và thành viên của “${t.name}” chuyển sang “${to.name}”, team “${t.name}” bị xoá.`)) return;
    try {
      await api(`/admin/teams/${t.id}/merge`, { method: 'POST', body: { into: to.id } });
      closeModal(); toast('Đã gộp team'); viewAdmin();
    } catch (ex) { toast(ex.message, true); }
  } }, 'Gộp');
  openModal('Gộp team', h('div', { class: 'gs' },
    h('p', { class: 'muted' }, `Chọn team đích cho “${t.name}”. Team “${t.name}” sẽ bị xoá sau khi gộp.`),
    sel, h('div', { class: 'row' }, btn)));
}

async function adminDelete(t) {
  if (!confirm(`Xoá team “${t.name}” và toàn bộ ${t.notes} note trong team? Không khôi phục được.`)) return;
  try { await api(`/admin/teams/${t.id}`, { method: 'DELETE' }); toast('Đã xoá team'); viewAdmin(); }
  catch (ex) { toast(ex.message, true); }
}

// ---------- trình soạn note ----------
// mở link chia sẻ: link của khách -> dùng note như thành viên; link công khai -> chỉ xem
async function openShared(token) {
  let j = null;
  try { j = await api(`/share/${token}/join`, { method: 'POST' }); } catch (e) { j = null; }
  if (!j) return await viewNote({ token });
  if (!ME) { ME = j.me; renderTop(); }
  return go(`#/note/${j.note_id}`);
}

async function viewNote({ id, token }) {
  const d = token ? await api(`/share/${token}`) : await api(`/notes/${id}`);
  if (d.me && d.me.guest) { ME = d.me; renderTop(); }  // khách: không phải thành viên của team này
  if (!token) setNavTeam(d.team_name || '');  // hiện tên team bên phải logo Note
  const ro = !!d.note.read_only;
  S = {
    id: d.note.id, token: token || null, note: d.note, ro,
    objs: new Map(), authors: d.authors || {}, rev: d.rev,
    tool: 'select', sel: null, fs: 14, fill: '#ffffff',
    undo: [], redo: [], pending: new Map(), flushT: null, pollT: null,
    editing: null, editOrig: null, drag: null, curPage: null,
  };
  for (const o of d.objects) if (!o.deleted) S.objs.set(o.id, o);
  S.guestName = d.guest_name || null;
  S.teamName = d.team_name || ''; S.teamLark = d.team_lark_chat || null;
  if (!ro) { ensureAuthor(); S.fill = tint(colorOf(ME.id), 0.65); if (!d.note.thumb) scheduleThumb(); }

  const title = h('input', { class: 'note-title', value: S.note.title, maxlength: '200', disabled: ro });
  title.addEventListener('change', () => patchNote({ title: title.value }));
  const bar = h('header', { class: 'ed-bar' },
    ME && ME.guest ? null : h('a', { class: 'back', href: ro ? '#/' : '#/team/' + S.note.team_id }, ro ? 'Trang chủ' : '← Team'),
    S.note.icon ? teamIcon(S.note.icon, 'ti sm') : null,
    title,
    h('div', { class: 'thumb', id: 'thumb', title: 'Trang cuối — bấm để tới', onclick: () => {
      const pgs = $('#pages') ? $('#pages').querySelectorAll('.pg') : [];
      if (pgs.length) pgs[pgs.length - 1].scrollIntoView({ behavior: 'smooth', block: 'center' });
    } }, miniLast()),
    h('span', { class: 'meta-line', id: 'metaline' }, metaText()),
    h('div', { id: 'legend', class: 'legend' }),
    h('button', { class: 'btn ghost cmt-btn', onclick: openComments }, 'Bình luận'),
    ro ? null : h('button', { class: 'btn ghost log-btn', onclick: openLog }, 'Nhật ký'),
    (ro || ME.guest) ? null : h('button', { class: 'btn ghost', onclick: () => sendToLark(S.note.id) }, 'Gửi vào nhóm'),
    (ro || ME.guest) ? null : h('button', { class: 'btn ghost', onclick: openSettings }, 'Cài đặt'));

  const alignBtn = (m, label, ttl) => h('button', { class: 'tool al', dataset: { align: m }, title: ttl, onclick: () => align(m) }, label);
  const ICON = {
    select: '<path d="M5 3l12 8-5 1.5 3 6-2.5 1.2-3-6L5 15z"/>',
    txt: '<path d="M4 5h12M10 5v11M7 16h6"/>',
    line: '<path d="M4 16L16 4"/>',
    arr: '<path d="M4 16L15 5M9 5h6v6"/>',
    rect: '<rect x="4" y="5" width="12" height="10" rx="1"/>',
    frect: '<rect x="4" y="5" width="12" height="10" rx="1" fill="currentColor"/>',
    circ: '<ellipse cx="10" cy="10" rx="6.5" ry="5.5"/>',
    fcirc: '<ellipse cx="10" cy="10" rx="6.5" ry="5.5" fill="currentColor"/>',
    sec: '<rect x="4" y="5" width="12" height="10" stroke-dasharray="2.5 2"/>',
    hl: '<rect x="4" y="11" width="12" height="4" fill="currentColor" stroke="none" opacity=".4"/><path d="M5 9l6-5 3 3-6 5z"/>',
    mos: '<path d="M4 4h4v4H4zM12 4h4v4h-4zM8 8h4v4H8zM4 12h4v4H4zM12 12h4v4h-4z"/>',
  };
  const LBL = { select: 'Chọn', txt: 'Chữ (kéo để đặt, bấm đúp để sửa)', line: 'Đường thẳng', arr: 'Mũi tên', rect: 'Hình chữ nhật', frect: 'Hình chữ nhật đặc (đổi màu bên trong)', circ: 'Hình tròn (giữ Shift để vẽ tròn đều)', fcirc: 'Hình tròn đặc (giữ Shift để vẽ tròn đều)', sec: 'Khung vùng (nét đứt)', hl: 'Highlight', mos: 'Mosaic (làm mờ vùng)' };
  const rail = ro ? null : h('nav', { class: 'rail', id: 'rail' }, Object.keys(ICON).map((t) => {
    const b = h('button', { class: 'rail-btn', dataset: { tool: t }, title: LBL[t], onclick: () => setTool(t) });
    b.innerHTML = `<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICON[t]}</svg>`;
    return b;
  }));
  const tools = ro ? null : h('div', { class: 'tools', id: 'tools' },
    h('label', { class: 'tool', title: 'Thêm ảnh từ máy (hoặc Ctrl+V)' }, 'Thêm ảnh',
      h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true,
        onchange: (e) => { for (const f of e.target.files) placeImageFile(f, pageForAdd()); e.target.value = ''; } })),
    h('span', { class: 'sep' }),
    alignBtn('l', '⇤', 'Căn trái trang'), alignBtn('c', '⇔', 'Căn giữa ngang'), alignBtn('r', '⇥', 'Căn phải trang'),
    alignBtn('t', '⤒', 'Căn trên trang'), alignBtn('m', '⇕', 'Căn giữa dọc'), alignBtn('b', '⤓', 'Căn dưới trang'),
    h('span', { class: 'sep' }),
    h('button', { class: 'tool', title: 'Nhỏ chữ', onclick: () => changeFs(-2) }, 'A−'),
    h('input', { class: 'fsin', id: 'fsv', type: 'number', min: '8', max: '96', step: '1', value: String(S.fs), title: 'Cỡ chữ (nhập số rồi Enter)',
      onchange: (e) => setFs(e.target.value), onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); } }),
    h('button', { class: 'tool', title: 'To chữ', onclick: () => changeFs(2) }, 'A+'),
    h('input', { class: 'fillc', id: 'fillc', type: 'color', title: 'Màu bên trong hình chữ nhật/tròn đặc', value: S.fill,
      oninput: (e) => { if (!selTxt()) setFill(e.target.value, true); },   // đổi ngay khi kéo trong bảng màu
      onchange: (e) => { if (!applyTextColor(e.target.value)) setFill(e.target.value); } }),  // đóng bảng màu: ghi một bước hoàn tác
    h('div', { class: 'swatches', title: 'Màu cơ bản' }, FILL_PALETTE.map((hex) => h('button', {
      class: 'sw', type: 'button', title: hex, style: { background: hex },
      onmousedown: (e) => e.preventDefault(),  // giữ vùng chữ đang chọn khi bấm màu
      onclick: () => { if (applyTextColor(hex)) return; setFill(hex); const fc = $('#fillc'); if (fc) fc.value = hex; } }))),
    h('span', { class: 'sep' }),
    h('button', { class: 'tool', title: 'Hoàn tác (Ctrl+Z)', onclick: undo }, '↶'),
    h('button', { class: 'tool', title: 'Làm lại (Ctrl+Y)', onclick: redo }, '↷'),
    h('button', { class: 'tool', title: 'Xoá đối tượng đang chọn (Delete)', onclick: deleteSelected }, 'Xoá'),
    h('span', { class: 'sep' }),
    h('button', { class: 'tool', onclick: addPage }, '+ Trang'),
    ME && ME.guest ? null : h('button', { class: 'tool', title: 'Gửi ảnh tất cả trang và link note vào nhóm Lark', onclick: () => sendToLark(S.note.id) }, 'Gửi nhóm'));

  const drawer = h('aside', { class: 'drawer', id: 'drawer', hidden: true },
    h('div', { class: 'dr-head' }, h('strong', { id: 'drtitle' }), h('button', { class: 'linkbtn', onclick: closeDrawer }, 'Đóng')),
    h('div', { class: 'dr-body', id: 'drbody' }));

  const logp = ro ? null : h('aside', { class: 'logp', id: 'logp' },
    h('div', { class: 'logp-h' }, h('strong', {}, 'Nhật ký'), h('span', { class: 'muted' }, 'mới nhất trên cùng')),
    h('div', { class: 'logp-b', id: 'logb' }));
  const cmtp = h('aside', { class: 'cmtp', id: 'cmtp' },
    h('div', { class: 'logp-h' }, h('strong', {}, 'Bình luận')),
    h('div', { class: 'logp-b', id: 'cmtb' }),
    h('div', { class: 'cmtp-f' }, commentComposer(refreshSideComments)));
  const plist = h('nav', { class: 'plist', id: 'plist', hidden: true });
  setView(h('div', { class: 'editor' }, bar, tools, h('div', { class: 'work' }, plist, rail, h('main', { class: 'pages', id: 'pages' }), logp, cmtp), drawer));
  $('#pages').addEventListener('scroll', markPlist, { passive: true });
  renderAllPages();
  renderLegend();
  requestAnimationFrame(setPw);
  updateToolUI();
  refreshLog();
  refreshSideComments();
  S.cmtT = setInterval(refreshSideComments, 10000);
  S.pollT = setInterval(poll, 2500);
}

function daysText(d) {
  if (d == null) return '';
  return d < 1 ? 'dưới 1 ngày' : Math.ceil(d) + ' ngày';
}

function metaText() {
  const n = S.note;
  let t = `Tạo ${n.created_text} · sửa ${n.updated_text}`;
  if (n.self_destruct) t += ` · tự huỷ · còn ${daysText(n.days_left)}`;
  return t;
}

function stopEditor() {
  if (!S) return;
  if (S.thumbT) clearTimeout(S.thumbT);
  if (S.thumbDirty) uploadThumb(S);  // rời note khi còn thay đổi chưa cập nhật ảnh thu nhỏ
  if (S.pollT) clearInterval(S.pollT);
  if (S.cmtT) clearInterval(S.cmtT);
  if (S.flushT) clearTimeout(S.flushT);
  flush(true);
  S = null;
}

// danh sách trang bên trái thanh công cụ: bấm để tới trang, trang đang xem được tô đậm
const PLIST_W = 130;
// menu chuột phải của một trang (dùng chung cho trang và bảng trang bên trái)
function pageMenu(e, i, p) {
  if (!S || S.ro) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, [
    { label: 'Chèn trang lên trên', fn: () => insertPage(i, null) },
    { label: 'Chèn trang xuống dưới', fn: () => insertPage(i + 1, null) },
    { label: 'Nhân bản trang', fn: () => insertPage(i + 1, p.id) },
    ...(S.note.pages.length > 1 ? ['-', { label: 'Xoá trang', fn: () => delPage(p.id) }] : []),
  ]);
}

// cuộn để mép trên của trang nằm ngang hàng với thanh công cụ (mép trên của bảng trang bên trái)
function scrollToPage(pid) {
  const pg = pgInOf(pid);
  if (!pg) return;
  const list = $('#plist');
  const off = list ? list.getBoundingClientRect().top : 110;
  window.scrollTo({ top: pg.closest('.pg').getBoundingClientRect().top + scrollY - off, behavior: 'smooth' });
}

function renderPlist() {
  const el = $('#plist');
  if (!el || !S) return;
  el.replaceChildren(...S.note.pages.map((p, i) => h('button', { class: 'pl-item', dataset: { pid: p.id }, oncontextmenu: (e) => pageMenu(e, i, p),
    onclick: () => scrollToPage(p.id) }, `Trang ${i + 1}`)));
  markPlist();
}

function markPlist() {
  const pages = $('#pages'), list = $('#plist');
  if (!S || !pages || !list) return;
  // trang có phần hiện trong màn hình (dưới thanh tiêu đề) nhiều nhất là trang đang xem
  let cur = 0, best = -1;
  [...pages.querySelectorAll('.pg')].forEach((pg, i) => {
    const r = pg.getBoundingClientRect();
    const seen = Math.min(r.bottom, innerHeight) - Math.max(r.top, 98);
    if (seen > best) { best = seen; cur = i; }
  });
  [...list.children].forEach((b, i) => b.classList.toggle('on', i === cur));
  // đổi trang hiện hành thì khung bình luận hiện bình luận của trang đó
  const pg = pagesInOrder()[cur];
  if (pg && pg.id !== S.cmtPage) { S.cmtPage = pg.id; showPageComments(); }
}

function setPw() {
  if (!S || !$('#pages')) return;
  // đáy thanh công cụ (toạ độ màn hình) + mép trên 12px + chân trang "Trang n" (34px)
  const tools = $('#tools');
  const bottom = tools ? tools.getBoundingClientRect().bottom : 110;
  const room = innerHeight - bottom - 12 - 34;
  const wide = innerWidth >= 1100;
  const rail = $('#rail');
  const plist = $('#plist');
  const showList = !!plist && innerWidth >= 860;          // danh sách trang (ẩn trên màn hình hẹp)
  if (plist) plist.hidden = !showList;
  const lw = showList ? PLIST_W + GAP : 0;                // danh sách trang + khoảng 3px
  const rw = rail ? rail.offsetWidth + GAP : 0;          // thanh công cụ trái + khoảng 3px
  const panels = wide ? (S.ro ? PANEL_W + GAP : 2 * (PANEL_W + GAP)) : 0;  // nhật ký (chỉ thành viên) + bình luận, đều cách 3px
  const avail = innerWidth - 24 - lw - rw - panels;
  const pw = Math.max(260, Math.min(avail, room / 0.707));
  const left = Math.max(8, (innerWidth - (lw + rw + pw + panels)) / 2);  // cụm căn giữa màn hình
  const pages = $('#pages');
  pages.style.setProperty('--pw', pw + 'px');
  pages.style.paddingLeft = (left + lw + rw) + 'px';
  pages.style.marginRight = panels + 'px';
  placeSide(left, lw, rw, pw);
}

function renderLegend() {
  const lg = $('#legend');
  if (!lg || !S) return;
  const entries = Object.entries(S.authors).sort((a, b) => a[1].color - b[1].color);
  lg.replaceChildren(...entries.map(([uid, a]) => h('span', { class: 'lg' },
    h('i', { style: { background: PAL[a.color % PAL.length] } }),
    a.name + (ME && +uid === ME.id ? ' (bạn)' : ''))));
}

function colorOf(uid) {
  const a = S.authors[String(uid)];
  return PAL[(a ? a.color : 0) % PAL.length];
}

function ensureAuthor() {
  if (!S.authors[String(ME.id)]) {
    S.authors[String(ME.id)] = { name: ME.name, color: Object.keys(S.authors).length };
    renderLegend();
  }
}

function pageEl(p, i) {
  const inner = h('div', { class: 'pg-in', dataset: { page: p.id } });
  if (!S.ro) {
    inner.addEventListener('pointerdown', onPgDown);
    inner.addEventListener('dblclick', (e) => {
      const el = e.target.closest('.ob.txt');
      if (el && !S.ro) startEdit(el.dataset.id, false);
    });
    inner.addEventListener('dragover', (e) => e.preventDefault());
    inner.addEventListener('drop', (e) => {
      e.preventDefault();
      S.curPage = p.id;
      for (const f of e.dataTransfer.files) placeImageFile(f, p.id);
    });
  }
  const foot = h('div', { class: 'pg-foot' }, h('span', {}, `Trang ${i + 1}`),
    !S.ro && S.note.pages.length > 1 ? h('button', { class: 'linkbtn danger', onclick: () => delPage(p.id) }, 'Xoá trang') : null);
  const sendPg = (!S.ro && !ME.guest) ? h('button', { class: 'pg-send', type: 'button', title: 'Gửi ảnh trang này vào nhóm Lark (không kèm link)', onclick: () => sendToLark(S.note.id, p.id) }, 'Gửi nhóm') : null;
  const sec = h('section', { class: 'pg' }, inner, foot, sendPg);
  if (!S.ro) sec.addEventListener('contextmenu', (e) => pageMenu(e, i, p));
  fillPage(inner);
  return sec;
}

function renderAllPages() {
  if (!S) return;
  S.note.pages.sort((a, b) => a.pos - b.pos);
  $('#pages').replaceChildren(...S.note.pages.map((p, i) => pageEl(p, i)));
  renderPlist();
  const th = $('#thumb');
  if (th) th.replaceChildren(miniLast());
  setPw();
}

function pgInOf(pid) {
  return document.querySelector(`#pages .pg-in[data-page="${pid}"]`);
}

function elOf(id) {
  return document.querySelector(`#pages .ob[data-id="${id}"]`);
}

// ảnh nhỏ trang cuối luôn bám theo nội dung trang
function syncThumb() {
  const th = $('#thumb');
  if (th && S && S.note.pages.length) th.replaceChildren(miniLast());
}

function fillPage(pgIn) {
  const pid = pgIn.dataset.page;
  const list = [...S.objs.values()].filter((o) => o.page === pid).sort((a, b) => (a.data.z || 0) - (b.data.z || 0));
  pgIn.replaceChildren(...list.map(makeEl));
}

function pageForAdd() {
  if (S.curPage && pgInOf(S.curPage)) return S.curPage;
  return S.note.pages[0].id;
}

function geom(el, x, y, w, hh) {
  el.style.left = `calc(${x} * 0.1cqw)`;
  el.style.top = `calc(${y} * 0.1cqw)`;
  if (w !== undefined) el.style.width = `calc(${w} * 0.1cqw)`;
  if (hh !== undefined) el.style.height = `calc(${hh} * 0.1cqw)`;
}

// vẽ chữ; cols = [[đầu, cuối, màu]] tô màu từng đoạn
function renderTxt(el, t, cols, bold) {
  el.textContent = '';
  const n = t.length;
  const col = new Array(n).fill(null), bd = new Array(n).fill(false);
  for (const [a, b, c] of (Array.isArray(cols) ? cols : [])) for (let i = Math.max(0, a); i < Math.min(b, n); i++) col[i] = c;
  for (const [a, b] of (Array.isArray(bold) ? bold : [])) for (let i = Math.max(0, a); i < Math.min(b, n); i++) bd[i] = true;
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && col[j] === col[i] && bd[j] === bd[i]) j++;
    const piece = t.slice(i, j);
    if (col[i] || bd[i]) el.append(h('span', { style: { color: col[i] || '', fontWeight: bd[i] ? '800' : '' } }, piece));
    else el.append(piece);
    i = j;
  }
}

// đọc lại chữ và màu từng đoạn từ ô đang soạn (span có style color do execCommand tạo ra)
function readRuns(el) {
  let text = '';
  const cols = [], bold = [];
  const isBold = (node) => {
    for (let n = node.parentNode; n && n !== el; n = n.parentNode) {
      if (n.nodeType !== 1) continue;
      if (n.tagName === 'B' || n.tagName === 'STRONG') return true;
      const fw = n.style && n.style.fontWeight;
      if (fw && (fw === 'bold' || fw === 'bolder' || parseInt(fw, 10) >= 700)) return true;
    }
    return false;
  };
  const toHex = (c) => {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c);
    if (m) return '#' + [m[1], m[2], m[3]].map((v) => (+v).toString(16).padStart(2, '0')).join('');
    return /^#[0-9a-f]{6}$/i.test(c) ? c : null;
  };
  const colorAt = (node) => {
    for (let n = node.parentNode; n && n !== el; n = n.parentNode) {
      if (n.nodeType === 1 && n.style && n.style.color) return toHex(n.style.color);
    }
    return null;
  };
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) {
        const col = colorAt(c);
        const start = text.length;
        text += c.nodeValue;
        if (col) cols.push([start, text.length, col]);
        if (isBold(c)) bold.push([start, text.length]);
      } else if (c.nodeType === 1) {
        if (c.tagName === 'BR') text += '\n';
        else {
          const block = c.tagName === 'DIV' || c.tagName === 'P';
          if (block && text && !text.endsWith('\n')) text += '\n';
          walk(c);
        }
      }
    }
  };
  walk(el);
  return { text, cols, bold };
}

function makeEl(o) {
  const d = o.data, col = colorOf(o.author);
  const el = h('div', { class: 'ob k-' + o.kind, dataset: { id: o.id, z: d.z || 0 } });
  const who = S.authors[String(o.author)];
  if (who) el.title = who.name;
  if (o.kind === 'arr' || o.kind === 'line') {
    const pad = 16;
    const minx = Math.min(d.x1, d.x2), miny = Math.min(d.y1, d.y2);
    const bw = Math.abs(d.x2 - d.x1) + 2 * pad, bh = Math.abs(d.y2 - d.y1) + 2 * pad;
    const ax = d.x1 - minx + pad, ay = d.y1 - miny + pad, bx = d.x2 - minx + pad, by = d.y2 - miny + pad;
    const L = 18, hw = 8;
    const ang = Math.atan2(by - ay, bx - ax);
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const baseX = bx - L * ux, baseY = by - L * uy;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${bw} ${bh}`);
    svg.setAttribute('class', 'arrow');
    const hit = document.createElementNS(NS, 'line');
    hit.setAttribute('x1', ax); hit.setAttribute('y1', ay); hit.setAttribute('x2', baseX); hit.setAttribute('y2', baseY);
    hit.setAttribute('stroke', 'transparent'); hit.setAttribute('stroke-width', '26'); hit.setAttribute('stroke-linecap', 'round');
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', ax); line.setAttribute('y1', ay); line.setAttribute('x2', baseX); line.setAttribute('y2', baseY);
    line.setAttribute('stroke', col); line.setAttribute('stroke-width', '3.5'); line.setAttribute('stroke-linecap', 'round');
    const head = document.createElementNS(NS, 'polygon');
    head.setAttribute('points', `${bx},${by} ${baseX - hw * uy},${baseY + hw * ux} ${baseX + hw * uy},${baseY - hw * ux}`);
    head.setAttribute('fill', col);
    svg.append(hit, line, ...(o.kind === 'arr' ? [head] : []));
    geom(el, minx - pad, miny - pad, bw, bh);
    el.append(svg);
  } else if (o.kind === 'txt') {
    el.classList.add('txt');
    el.style.color = col;
    el.style.fontSize = `calc(${d.fs || 18} * 0.1cqw)`;
    geom(el, d.x, d.y, d.w || 320, undefined);
    renderTxt(el, d.text || '', d.cols, d.bold);
  } else if (o.kind === 'hl') {
    el.classList.add('hl');
    el.style.background = `color-mix(in srgb, ${col} 28%, transparent)`;
    el.style.borderColor = col;
    geom(el, d.x, d.y, d.w, d.h);
  } else if (o.kind === 'rect' || o.kind === 'circ' || o.kind === 'sec' || o.kind === 'frect' || o.kind === 'fcirc') {
    el.classList.add('shape', o.kind === 'frect' ? 'rect' : o.kind === 'fcirc' ? 'circ' : o.kind);
    el.style.borderColor = col;
    if (o.kind === 'frect' || o.kind === 'fcirc') el.style.background = d.fill || '#ffffff';
    geom(el, d.x, d.y, d.w, d.h);
  } else {
    // ảnh và vùng mosaic
    el.classList.add('pic');
    el.append(h('img', { src: `${B}/api/img/${d.img}`, alt: '', draggable: 'false' }));
    geom(el, d.x, d.y, d.w, d.h);
  }
  if (S.sel === o.id && !S.ro) {
    el.classList.add('sel');
    if (o.kind !== 'arr' && o.kind !== 'line') el.append(h('div', { class: 'rh' }));
  }
  return el;
}

// vẽ lại một đối tượng (giữ đúng thứ tự z trong trang)
function paintObj(id) {
  if (!S || id === S.editing) return;
  const o = S.objs.get(id);
  const old = elOf(id);
  if (!o) { if (old) old.remove(); return; }
  const pgIn = pgInOf(o.page);
  if (!pgIn) { if (old) old.remove(); return; }
  const n = makeEl(o);
  if (old && old.parentElement === pgIn) { old.replaceWith(n); return; }
  if (old) old.remove();
  const after = [...pgIn.querySelectorAll(':scope > .ob')].find((c) => (+c.dataset.z) > (o.data.z || 0));
  pgIn.insertBefore(n, after || null);
}

function removeEl(id) {
  const el = elOf(id);
  if (el) el.remove();
}

function setTool(t) {
  S.tool = t;
  updateToolUI();
}

function select(id) {
  if (!S || S.sel === id) return;
  const prev = S.sel;
  S.sel = id;
  if (prev) paintObj(prev);
  if (id) paintObj(id);
  updateToolUI();
}

function updateToolUI() {
  if (!S || S.ro) return;
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === S.tool));
  const o = S.sel ? S.objs.get(S.sel) : null;
  const fsEl = $('#fsv');
  if (fsEl && document.activeElement !== fsEl) fsEl.value = String(curFs());
  const fc = $('#fillc');
  if (fc) fc.value = o && (o.kind === 'frect' || o.kind === 'fcirc') ? o.data.fill : S.fill;
  const canAlign = !!o && o.kind !== 'arr';
  document.querySelectorAll('[data-align]').forEach((b) => { b.disabled = !canAlign; });
}

// ---------- lịch sử thao tác (hoàn tác) và đồng bộ ----------
function commit(changes) {
  applyChanges(changes, 'after');
  scheduleThumb();
  S.undo.push(changes);
  if (S.undo.length > 100) S.undo.shift();
  S.redo = [];
  updateToolUI();
}

function applyChanges(changes, side) {
  for (const c of changes) {
    const t = c[side];
    if (t) {
      const cp = clone(t);
      S.objs.set(c.id, cp);
      queueOp(c.id, cp);
      paintObj(c.id);
    } else {
      S.objs.delete(c.id);
      queueOp(c.id, null);
      removeEl(c.id);
    }
  }
  syncThumb();
}

function undo() {
  if (!S || S.ro || S.editing) return;
  const ch = S.undo.pop();
  if (!ch) return toast('Không còn gì để hoàn tác');
  applyChanges(ch, 'before');
  S.redo.push(ch);
  updateToolUI();
}

function redo() {
  if (!S || S.ro || S.editing) return;
  const ch = S.redo.pop();
  if (!ch) return;
  applyChanges(ch, 'after');
  S.undo.push(ch);
  updateToolUI();
}

function queueOp(id, obj) {
  S.pending.set(id, obj);
  if (!S.flushT) S.flushT = setTimeout(() => flush(false), 300);
}

async function flush(keepalive) {
  if (!S) return;
  if (S.flushT) { clearTimeout(S.flushT); S.flushT = null; }
  if (!S.pending.size || S.token) return;
  const ops = [...S.pending].map(([id, o]) => (o ? { op: 'put', obj: o } : { op: 'del', id }));
  S.pending.clear();
  try {
    await api(`/notes/${S.id}/ops`, { method: 'POST', body: { ops }, keepalive });
  } catch (ex) {
    toast('Không lưu được thay đổi: ' + ex.message, true);
  }
}

async function poll() {
  if (!S || document.hidden) return;
  const me = S;
  try {
    const url = S.token ? `/share/${S.token}` : `/notes/${S.id}?since=${S.rev}`;
    const d = await api(url);
    if (S !== me) return;
    const pend = new Set(S.pending.keys());
    for (const o of d.objects) {
      if (o.id === S.editing || (S.drag && S.drag.id === o.id) || pend.has(o.id)) continue;
      if (o.deleted) {
        if (S.objs.has(o.id)) { S.objs.delete(o.id); removeEl(o.id); }
      } else {
        S.objs.set(o.id, o);
        paintObj(o.id);
      }
    }
    if (d.objects.length) syncThumb();
    const changed = !S.token && d.rev !== S.rev;
    if (!S.token) S.rev = d.rev;
    S.authors = { ...S.authors, ...d.authors };
    renderLegend();
    const oldPages = S.note.pages.map((p) => p.id).join(',');
    S.note = { ...S.note, ...d.note };
    const newPages = S.note.pages.map((p) => p.id).join(',');
    if (oldPages !== newPages && !S.editing && !S.drag) renderAllPages();
    const mt = $('#metaline');
    if (mt) mt.textContent = metaText();
    if (changed) refreshLog();
  } catch (e) { /* mất mạng: thử lại lần sau */ }
}

// ---------- chọn, kéo, đổi cỡ ----------
function unitsAt(ev, pgIn) {
  const r = pgIn.getBoundingClientRect();
  return { x: (ev.clientX - r.left) / r.width * W, y: (ev.clientY - r.top) / r.width * W };
}

function onPgDown(ev) {
  if (!S || S.ro || ev.button !== 0) return;
  const pgIn = ev.currentTarget;
  const pid = pgIn.dataset.page;
  S.curPage = pid;
  const obEl = ev.target.closest('.ob');
  if (ev.target.classList.contains('rh') && S.sel) {
    ev.preventDefault();
    return startDrag('resize', ev, pgIn);
  }
  if (S.tool === 'select') {
    if (obEl) {
      const id = obEl.dataset.id;
      if (S.editing === id) return;
      ev.preventDefault();
      select(id);
      return startDrag('move', ev, pgIn);
    }
    return select(null);
  }
  // đang ở công cụ vẽ: luôn vẽ/tạo mới (kể cả trên ảnh); chỉ bấm đúp chữ cũ mới sửa
  if (obEl && S.tool === 'txt' && obEl.classList.contains('txt')) {
    ev.preventDefault();
    return startEdit(obEl.dataset.id, false);
  }
  select(null);
  ev.preventDefault();
  if (S.tool === 'txt') { S.tool = 'select'; updateToolUI(); return createText(pid, unitsAt(ev, pgIn)); }
  startDraw(ev, pgIn);
}

function startDrag(mode, ev, pgIn) {
  const o = S.objs.get(S.sel);
  if (!o) return;
  S.drag = { mode, id: o.id, start: unitsAt(ev, pgIn), orig: clone(o), pgIn, moved: false, guides: [] };
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragUp, { once: true });
}

function othersOn(o) {
  const xs = [], ys = [];
  for (const p of S.objs.values()) {
    if (p.page !== o.page || p.id === o.id) continue;
    const w = p.data.w || (p.kind === 'txt' ? 320 : 0), hh = p.data.h || 0;
    if (p.kind === 'arr') continue;
    xs.push(p.data.x, p.data.x + w / 2, p.data.x + w);
    ys.push(p.data.y, p.data.y + hh / 2, p.data.y + hh);
  }
  return { xs, ys };
}

function snapAxis(pos, size, targets) {
  let best = null;
  for (const t of targets) {
    for (const c of [pos, pos + size / 2, pos + size]) {
      const dd = t - c;
      if (Math.abs(dd) <= SNAP && (!best || Math.abs(dd) < Math.abs(best.dd))) best = { dd, t };
    }
  }
  return best ? { pos: pos + best.dd, guide: best.t } : { pos, guide: null };
}

function addGuide(d, dir, t) {
  const g = h('div', { class: 'guide ' + dir });
  if (dir === 'v') g.style.left = `calc(${t} * 0.1cqw)`;
  else g.style.top = `calc(${t} * 0.1cqw)`;
  d.pgIn.append(g);
  d.guides.push(g);
}

function clearGuides(d) {
  d.guides.forEach((g) => g.remove());
  d.guides = [];
}

function onDragMove(ev) {
  const d = S && S.drag;
  if (!d) return;
  const p = unitsAt(ev, d.pgIn);
  const dx = p.x - d.start.x, dy = p.y - d.start.y;
  if (!d.moved && Math.hypot(dx, dy) < 3) return;
  d.moved = true;
  clearGuides(d);
  const o = S.objs.get(d.id);
  if (!o) return;
  const od = d.orig.data;
  if (d.mode === 'move') {
    if (o.kind === 'arr') {
      o.data.x1 = od.x1 + dx; o.data.x2 = od.x2 + dx;
      o.data.y1 = od.y1 + dy; o.data.y2 = od.y2 + dy;
    } else {
      const bw = o.kind === 'txt' ? (od.w || 320) : (od.w || 0), bh = o.kind === 'txt' ? 0 : (od.h || 0);
      const t = othersOn(o);
      const sx = snapAxis(od.x + dx, bw, [0, W / 2, W, ...t.xs]);
      if (sx.guide !== null) addGuide(d, 'v', sx.guide);
      let ny = od.y + dy;
      if (o.kind !== 'txt') {
        const sy = snapAxis(ny, bh, [0, HG / 2, HG, ...t.ys]);
        if (sy.guide !== null) addGuide(d, 'hz', sy.guide);
        ny = sy.pos;
      }
      o.data.x = clamp(sx.pos, 0, W - bw);
      o.data.y = o.kind === 'txt' ? Math.max(0, ny) : clamp(ny, 0, HG - bh);
    }
  } else {
    if (o.kind === 'txt') o.data.w = Math.max(80, od.w + dx);
    else if (o.kind === 'img') {
      const nw = Math.max(30, od.w + dx);
      o.data.w = nw;
      o.data.h = nw * (od.h / od.w);
    } else {
      o.data.w = Math.max(12, od.w + dx);
      o.data.h = Math.max(12, od.h + dy);
    }
  }
  paintObj(d.id);
}

function onDragUp(ev) {
  const d = S && S.drag;
  if (d && ev) onDragMove(ev); // điểm nhả chuột cũng được tính (phòng khi không có sự kiện di chuyển)
  window.removeEventListener('pointermove', onDragMove);
  if (!S) return;
  S.drag = null;
  if (!d) return;
  clearGuides(d);
  if (!d.moved) return;
  const o = S.objs.get(d.id);
  if (!o) return;
  const after = clone(o);
  if (JSON.stringify(after.data) === JSON.stringify(d.orig.data)) return;
  commit([{ id: d.id, before: d.orig, after }]);
}

function startDraw(ev, pgIn) {
  const p0 = unitsAt(ev, pgIn);
  ensureAuthor();
  const ghost = h('div', { class: 'ob ghost' });
  pgIn.append(ghost);
  S.drag = { mode: 'draw', tool: S.tool, pid: pgIn.dataset.page, p0, p: p0, pgIn, ghost, moved: false, guides: [], id: genId(), z: Date.now() };
  window.addEventListener('pointermove', onDrawMove);
  window.addEventListener('pointerup', onDrawUp, { once: true });
}

function rectOf(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

// khung của hình đang vẽ; hình tròn + Shift thì thành hình tròn đều (cạnh = cạnh lớn hơn)
function drawRect(d) {
  const r = rectOf(d.p0, d.p);
  if ((d.tool === 'circ' || d.tool === 'fcirc') && d.shift) {
    const sz = Math.max(r.w, r.h);
    const sx = d.p.x >= d.p0.x ? 1 : -1, sy = d.p.y >= d.p0.y ? 1 : -1;
    return { x: sx > 0 ? d.p0.x : d.p0.x - sz, y: sy > 0 ? d.p0.y : d.p0.y - sz, w: sz, h: sz };
  }
  return r;
}

function onDrawMove(ev) {
  const d = S && S.drag;
  if (!d || d.mode !== 'draw') return;
  d.p = unitsAt(ev, d.pgIn);
  d.moved = true;
  d.shift = !!ev.shiftKey;
  const r = drawRect(d);
  if (d.tool === 'mos') return geom(d.ghost, r.x, r.y, r.w, r.h);  // mosaic: khung nét đứt, ảnh tạo khi thả chuột
  // các hình khác: hiện đúng hình dạng đang vẽ, cập nhật theo từng chuyển động chuột
  const line = d.tool === 'line' || d.tool === 'arr';
  const data = line ? { x1: d.p0.x, y1: d.p0.y, x2: d.p.x, y2: d.p.y } : { ...r, fill: S.fill };
  const n = makeEl({ id: d.id, kind: d.tool, page: d.pid, author: ME.id, data: { ...data, z: d.z } });
  n.style.pointerEvents = 'none';
  d.ghost.replaceWith(n);
  d.ghost = n;
}

function onDrawUp(ev) {
  const d = S && S.drag;
  if (d && ev) onDrawMove(ev);
  window.removeEventListener('pointermove', onDrawMove);
  if (!S) return;
  S.drag = null;
  if (!d) return;
  d.ghost.remove();
  if (!d.moved) return;
  const r = drawRect(d);
  if (d.tool === 'line') {
    if (Math.hypot(r.w, r.h) < 15) return;
    commitNew(newObj('line', d.pid, { x1: d.p0.x, y1: d.p0.y, x2: d.p.x, y2: d.p.y }));
  } else if (d.tool === 'rect' || d.tool === 'circ' || d.tool === 'sec') {
    if (r.w < 8 || r.h < 8) return;
    commitNew(newObj(d.tool, d.pid, r));
  } else if (d.tool === 'frect' || d.tool === 'fcirc') {
    if (r.w < 8 || r.h < 8) return;
    commitNew(newObj(d.tool, d.pid, { ...r, fill: S.fill }));
  } else if (d.tool === 'arr') {
    if (Math.hypot(r.w, r.h) < 15) return;
    commitNew(newObj('arr', d.pid, { x1: d.p0.x, y1: d.p0.y, x2: d.p.x, y2: d.p.y }));
  } else if (d.tool === 'hl') {
    if (r.w < 8 || r.h < 8) return;
    commitNew(newObj('hl', d.pid, r));
  } else if (d.tool === 'mos') {
    if (r.w < 8 || r.h < 8) return;
    makeMosaic(d.pid, r);
  }
}

function newObj(kind, pid, data) {
  ensureAuthor();
  return { id: genId(), kind, page: pid, author: ME.id, data: { ...data, z: Date.now() } };
}

function commitNew(o) {
  commit([{ id: o.id, before: null, after: clone(o) }]);
  select(o.id);
}

// ---------- chữ ----------
function createText(pid, p) {
  const o = newObj('txt', pid, { x: clamp(p.x, 0, W - 320), y: Math.max(0, p.y), w: 320, fs: S.fs, text: '' });
  S.objs.set(o.id, o);
  S.sel = o.id;
  paintObj(o.id);
  startEdit(o.id, true);
}

function startEdit(id, isNew) {
  const o = S.objs.get(id);
  const el = elOf(id);
  if (!o || !el || S.ro) return;
  S.editing = id;
  S.editOrig = isNew ? null : clone(o);
  el.querySelectorAll('.rh').forEach((x) => x.remove());  // tay cầm không được chứa con trỏ gõ chữ
  el.contentEditable = 'true';
  el.classList.add('editing');
  el.focus();
  const r = document.createRange();
  r.selectNodeContents(el);
  r.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
  el.addEventListener('blur', onEditBlur, { once: true });
  el.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') el.blur();
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'b') { e.preventDefault(); applyBold(); }
      else if (k === 's') { e.preventDefault(); el.blur(); sendToLark(S.note.id, pageForAdd()); }
    }
  });
}

function onEditBlur(e) {
  const el = e.currentTarget;
  // chuyển sang ô cỡ chữ: vẫn giữ chế độ chọn chữ cho đến khi nhập xong cỡ chữ
  if (e.relatedTarget && e.relatedTarget.id === 'fsv') {
    el.classList.add('hold');
    el.addEventListener('blur', onEditBlur, { once: true });
    return;
  }
  finishEdit(el);
}

function finishEdit(el) {
  const id = el.dataset.id;
  if (!S || S.editing !== id) return;
  el.classList.remove('hold');
  const read = readRuns(el);
  const lead = read.text.length - read.text.trimStart().length;
  const text = read.text.trim();
  const cols = read.cols.map(([a, b, c]) => [Math.max(0, a - lead), Math.min(text.length, b - lead), c]).filter(([a, b]) => b > a);
  const bold = read.bold.map(([a, b]) => [Math.max(0, a - lead), Math.min(text.length, b - lead)]).filter(([a, b]) => b > a);
  el.contentEditable = 'false';
  el.classList.remove('editing');
  S.editing = null;
  const orig = S.editOrig;
  S.editOrig = null;
  const o = S.objs.get(id);
  if (!o) return;
  if (!text) {
    if (orig) commit([{ id, before: orig, after: null }]);
    else { S.objs.delete(id); el.remove(); }
    return;
  }
  if (orig && orig.data.text === text && orig.data.fs === o.data.fs && JSON.stringify(orig.data.cols || []) === JSON.stringify(cols) && JSON.stringify(orig.data.bold || []) === JSON.stringify(bold)) return paintObj(id);
  const after = clone(o);
  after.data.text = text;
  if (cols.length) after.data.cols = cols; else delete after.data.cols;
  if (bold.length) after.data.bold = bold; else delete after.data.bold;
  commit([{ id, before: orig, after }]);
  paintObj(id);
}

function curFs() {
  const o = S.sel ? S.objs.get(S.sel) : null;
  return o && o.kind === 'txt' ? (o.data.fs || 14) : S.fs;
}

function setFs(v) {
  if (!S || S.ro) return;
  const fs = clamp(Math.round(+v) || 14, 8, 96);
  const o = S.sel ? S.objs.get(S.sel) : null;
  if (o && o.kind === 'txt' && S.editing === o.id) {
    // đang chọn chữ: đổi cỡ rồi lưu cùng lúc với nội dung
    o.data.fs = fs;
    const el = elOf(o.id);
    if (el) el.style.fontSize = `calc(${fs} * 0.1cqw)`;
    if (el) finishEdit(el);
  } else if (o && o.kind === 'txt') {
    const before = clone(o);
    const after = clone(o);
    after.data.fs = fs;
    commit([{ id: o.id, before, after }]);
    paintObj(o.id);
  } else {
    S.fs = fs;
  }
  updateToolUI();
}

function changeFs(delta) {
  setFs(curFs() + delta);
}

// màu bên trong hình đặc: đổi trên hình đang chọn, hoặc đặt mặc định cho hình sắp vẽ
// ảnh thu nhỏ = trang cuối tại lần sửa cuối; cập nhật sau 4 giây không sửa nữa
function scheduleThumb() {
  if (!S || S.ro) return;
  S.thumbDirty = true;
  clearTimeout(S.thumbT);
  S.thumbT = setTimeout(() => uploadThumb(S), 4000);
}

async function uploadThumb(st) {
  if (!st || !st.thumbDirty || !st.note.pages.length) return;
  st.thumbDirty = false;
  try {
    const last = st.note.pages[st.note.pages.length - 1];
    const nd = { note: st.note, objects: [...st.objs.values()], authors: st.authors };
    const img = await loadImg(await renderPageDataUrl(nd, last.id));
    if (!img) return;
    const W = 320, H = Math.round(W * 707 / 1000);
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    g.drawImage(img, 0, 0, W, H);
    await api(`/notes/${st.id}/thumb`, { method: 'PUT', body: { image: cv.toDataURL('image/jpeg', 0.82) } });
  } catch (ex) { /* lần sau sẽ thử lại */ }
}

// đổi màu chữ: đang soạn thì tô đoạn đang chọn (giữ nguyên vùng chọn); chưa soạn thì tô cả khối chữ
function selTxt() {
  const o = S && S.sel ? S.objs.get(S.sel) : null;
  return o && o.kind === 'txt' ? o : null;
}

function applyTextColor(hex) {
  const o = S && !S.ro ? selTxt() : null;
  if (!o) return false;
  if (S.editing === o.id) {
    const el = elOf(o.id);
    const sel = window.getSelection();
    if (!el || !sel.rangeCount || sel.isCollapsed || !el.contains(sel.anchorNode)) {
      toast('Chọn chữ cần đổi màu trước', true);
      return true;
    }
    document.execCommand('styleWithCSS', false, true);
    document.execCommand('foreColor', false, hex);
    return true;
  }
  const before = clone(o);
  const after = clone(o);
  after.data.cols = [[0, (o.data.text || '').length, hex]];
  commit([{ id: o.id, before, after }]);
  paintObj(o.id);
  return true;
}

// in đậm (Ctrl+B): đang soạn thì in đậm đoạn chọn; không thì in đậm cả chữ của đối tượng đang chọn
function applyBold() {
  const o = S && !S.ro ? selTxt() : null;
  if (!o) return false;
  if (S.editing === o.id) {
    const el = elOf(o.id);
    const sel = window.getSelection();
    if (!el || !sel.rangeCount || sel.isCollapsed || !el.contains(sel.anchorNode)) {
      toast('Chọn chữ cần in đậm trước', true);
      return true;
    }
    document.execCommand('styleWithCSS', false, false);
    document.execCommand('bold');
    return true;
  }
  const len = (o.data.text || '').length;
  const full = len > 0 && (o.data.bold || []).some(([a, b]) => a <= 0 && b >= len);
  const before = clone(o);
  const after = clone(o);
  if (full) delete after.data.bold; else after.data.bold = [[0, len]];
  commit([{ id: o.id, before, after }]);
  paintObj(o.id);
  return true;
}

// bảng màu cơ bản cho hình đặc
const FILL_PALETTE = ['#ffffff', '#000000', '#868e96', '#e03131', '#f76707', '#fab005',
  '#40c057', '#2f9e44', '#15aabf', '#1971c2', '#7048e8', '#c2255c'];

// live: đang kéo trong bảng màu -> đổi ngay trên màn hình, chưa ghi hoàn tác; không live: ghi một bước hoàn tác
function setFill(hex, live) {
  if (!S || S.ro) return;
  const o = S.sel ? S.objs.get(S.sel) : null;
  if (o && (o.kind === 'frect' || o.kind === 'fcirc')) {
    if (live) {
      if (!S.fillSnap || S.fillSnap.id !== o.id) S.fillSnap = clone(o);
      o.data.fill = hex;
      paintObj(o.id);
      syncThumb();
    } else {
      const before = S.fillSnap && S.fillSnap.id === o.id ? S.fillSnap : clone(o);
      S.fillSnap = null;
      const after = clone(o);
      after.data.fill = hex;
      commit([{ id: o.id, before, after }]);
      paintObj(o.id);
    }
  } else {
    S.fill = hex;
  }
  updateToolUI();
}

function tint(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * k).toString(16).padStart(2, '0');
  return '#' + mix((n >> 16) & 255) + mix((n >> 8) & 255) + mix(n & 255);
}

// ---------- căn chỉnh, xoá ----------
function align(mode) {
  const o = S.sel ? S.objs.get(S.sel) : null;
  if (!o || o.kind === 'arr') return;
  const before = clone(o);
  const after = clone(o);
  const w = o.kind === 'txt' ? (o.data.w || 320) : o.data.w, hh = o.data.h || 0;
  if (mode === 'l') after.data.x = 0;
  if (mode === 'c') after.data.x = (W - w) / 2;
  if (mode === 'r') after.data.x = W - w;
  if (mode === 't') after.data.y = 0;
  if (mode === 'm') after.data.y = (HG - hh) / 2;
  if (mode === 'b') after.data.y = HG - hh;
  commit([{ id: o.id, before, after }]);
}

function deleteSelected() {
  if (!S || S.ro || !S.sel) return;
  const o = S.objs.get(S.sel);
  if (!o) return;
  S.sel = null;
  commit([{ id: o.id, before: clone(o), after: null }]);
}

// ---------- ảnh ----------
function readImage(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      const s = Math.min(1, 2200 / Math.max(im.naturalWidth, im.naturalHeight));
      const w = Math.round(im.naturalWidth * s), hh = Math.round(im.naturalHeight * s);
      const c = document.createElement('canvas');
      c.width = w; c.height = hh;
      c.getContext('2d').drawImage(im, 0, 0, w, hh);
      const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      res({ data: c.toDataURL(type, 0.92), w: im.naturalWidth, h: im.naturalHeight });
      URL.revokeObjectURL(url);
    };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Không đọc được ảnh')); };
    im.src = url;
  });
}

async function uploadDataUrl(dataUrl) {
  const r = await api(`/notes/${S.id}/images`, { method: 'POST', body: { data: dataUrl } });
  return r.id;
}

async function placeImageFile(file, pid) {
  if (!S || S.ro || !file || !file.type.startsWith('image/')) return;
  try {
    toast('Đang tải ảnh…');
    const info = await readImage(file);
    const imgId = await uploadDataUrl(info.data);
    let ww = 560, hh = ww * info.h / info.w;
    if (hh > 640) { hh = 640; ww = hh * info.w / info.h; }
    const x = (W - ww) / 2, y = (HG - hh) / 2;
    commitNew(newObj('img', pid, { img: imgId, x, y, w: ww, h: hh }));
    setTool('select');  // ảnh vừa dán được chọn sẵn để thao tác ngay
  } catch (ex) {
    toast(ex.message, true);
  }
}

// Mosaic: lấy phần ảnh nằm dưới vùng đã chọn, làm nhoè thành ô vuông rồi lưu như một ảnh mới
async function makeMosaic(pid, r) {
  try {
    const hostObj = [...S.objs.values()]
      .filter((o) => o.page === pid && o.kind === 'img' && r.x < o.data.x + o.data.w && r.x + r.w > o.data.x
        && r.y < o.data.y + o.data.h && r.y + r.h > o.data.y)
      .sort((a, b) => (b.data.z || 0) - (a.data.z || 0))[0];
    const outW = 360, outH = Math.max(8, Math.round(outW * r.h / r.w));
    const cell = Math.max(4, Math.round(outW / 14));
    const sw = Math.max(1, Math.ceil(outW / cell)), sh = Math.max(1, Math.ceil(outH / cell));
    const small = document.createElement('canvas');
    small.width = sw; small.height = sh;
    const sg = small.getContext('2d');
    sg.fillStyle = '#9aa0a6';
    sg.fillRect(0, 0, sw, sh);
    if (hostObj) {
      const imEl = document.querySelector(`.ob[data-id="${hostObj.id}"] img`);
      const hd = hostObj.data;
      const ix0 = Math.max(r.x, hd.x), iy0 = Math.max(r.y, hd.y);
      const ix1 = Math.min(r.x + r.w, hd.x + hd.w), iy1 = Math.min(r.y + r.h, hd.y + hd.h);
      if (imEl && imEl.complete && ix1 > ix0 && iy1 > iy0) {
        const nw = imEl.naturalWidth, nh = imEl.naturalHeight;
        sg.drawImage(imEl,
          (ix0 - hd.x) / hd.w * nw, (iy0 - hd.y) / hd.h * nh, (ix1 - ix0) / hd.w * nw, (iy1 - iy0) / hd.h * nh,
          (ix0 - r.x) / r.w * sw, (iy0 - r.y) / r.h * sh, (ix1 - ix0) / r.w * sw, (iy1 - iy0) / r.h * sh);
      }
    }
    const big = document.createElement('canvas');
    big.width = outW; big.height = outH;
    const g = big.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.drawImage(small, 0, 0, outW, outH);
    const imgId = await uploadDataUrl(big.toDataURL('image/png'));
    commitNew(newObj('mos', pid, { img: imgId, x: r.x, y: r.y, w: r.w, h: r.h }));
  } catch (ex) {
    toast(ex.message, true);
  }
}

// ---------- trang ----------
async function addPage() { return insertPage(null, null); }

// thêm trang tại vị trí at (null = cuối); dupFrom = id trang cần nhân bản. Trang mới thành trang hiện hành.
async function insertPage(at, dupFrom) {
  if (!S || S.ro) return;
  const pid = genId();
  try {
    await flush();  // lưu nét đang chờ trước khi tải lại note
    const body = { id: pid, at };
    if (dupFrom) body.dup_of = dupFrom;
    await api(`/notes/${S.id}/pages`, { method: 'POST', body });
    const d = await api(`/notes/${S.id}`);
    S.note = d.note; S.rev = d.rev;
    if (d.authors) S.authors = d.authors;
    S.objs = new Map();
    for (const o of d.objects) if (!o.deleted) S.objs.set(o.id, o);
    S.undo = []; S.redo = [];
    S.curPage = pid;
    renderAllPages();
    scrollToPage(pid);
  } catch (ex) { toast(ex.message, true); }
}

async function delPage(pid) {
  if (!confirm('Xoá trang này và toàn bộ nội dung trên trang?')) return;
  try {
    const sorted = [...S.note.pages].sort((a, b) => a.pos - b.pos);
    const idx = sorted.findIndex((p) => p.id === pid);
    await api(`/notes/${S.id}/pages/${pid}`, { method: 'DELETE' });
    S.note.pages = S.note.pages.filter((p) => p.id !== pid).map((p, i) => ({ id: p.id, pos: i }));
    for (const [id, o] of [...S.objs]) if (o.page === pid) { S.objs.delete(id); }
    S.undo = []; S.redo = [];
    // trang hiện hành chuyển sang trang liền trên (trang đầu thì lấy trang liền sau)
    const next = sorted[idx - 1] || sorted[idx + 1];
    S.curPage = next ? next.id : null;
    renderAllPages();
    if (next) scrollToPage(next.id);
  } catch (ex) { toast(ex.message, true); }
}

// ---------- ghi chú: tên, tự huỷ, công khai, nhật ký ----------
async function patchNote(body) {
  try {
    const n = await api(`/notes/${S.id}`, { method: 'PATCH', body });
    S.note = { ...S.note, ...n };
    const t = $('.note-title');
    if (t && document.activeElement !== t) t.value = S.note.title;
    const mt = $('#metaline');
    if (mt) mt.textContent = metaText();
    return n;
  } catch (ex) {
    toast(ex.message, true);
    throw ex;
  }
}

function openDrawer(title, body) {
  $('#drtitle').textContent = title;
  $('#drbody').replaceChildren(...[body]);
  $('#drawer').hidden = false;
}

function closeDrawer() {
  const d = $('#drawer');
  if (d) d.hidden = true;
}

function switchRow(label, checked, onChange) {
  const cb = h('input', { type: 'checkbox', class: 'sw' });
  cb.checked = !!checked;
  cb.addEventListener('change', () => onChange(cb.checked));
  return h('label', { class: 'switch-row' }, cb, h('span', {}, label));
}

function openSettings() {
  const n = S.note;
  const link = n.public && n.share_token ? `${location.origin}${B}/#/s/${n.share_token}` : null;
  const body = h('div', { class: 'settings' },
    switchRow(`Tự huỷ sau ${7} ngày (tính từ lần sửa cuối) — xoá vĩnh viễn, không khôi phục được`, n.self_destruct,
      async (v) => { await patchNote({ self_destruct: v }); openSettings(); }),
    switchRow('Công khai: ai có liên kết đều xem được (chỉ xem)', n.public,
      async (v) => { await patchNote({ public: v }); openSettings(); }),
    link ? h('div', { class: 'linkbox' },
      h('input', { value: link, readonly: true, onclick: (e) => e.target.select() }),
      h('button', { class: 'btn', onclick: () => navigator.clipboard && navigator.clipboard.writeText(link).then(() => toast('Đã chép liên kết')) }, 'Chép')) : null,
    h('hr'),
    h('button', { class: 'btn', onclick: () => openGuestShare({ id: S.id, title: S.note.title }) }, 'Chia sẻ cho khách…'),
    h('hr'),
    h('button', { class: 'btn danger', onclick: deleteNote }, 'Xoá note (vĩnh viễn)'));
  openDrawer('Cài đặt note', body);
}

async function deleteNote() {
  if (!confirm('Xoá note này vĩnh viễn? Không khôi phục được.')) return;
  try {
    await api(`/notes/${S.id}`, { method: 'DELETE' });
    go('#/team/' + S.note.team_id);
  } catch (ex) { toast(ex.message, true); }
}

async function openLog() {
  try {
    const d = await api(`/notes/${S.id}/log?limit=300`);
    const body = h('div', { class: 'logs' }, logNodes(d.log));
    openDrawer('Nhật ký chỉnh sửa (mới nhất trước)', body);
  } catch (ex) { toast(ex.message, true); }
}

// ---------- phím tắt ----------
const TOOL_KEYS = { t: 'txt', a: 'arr', r: 'rect', c: 'circ' };
function onKey(e) {
  if (!S || S.ro) return;
  const t = e.target.tagName || '';
  if (t === 'INPUT' || t === 'TEXTAREA') return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === 's') { e.preventDefault(); sendToLark(S.note.id, pageForAdd()); return; }
  if (S.editing) return;
  if (mod && !e.shiftKey && k === 'z') { e.preventDefault(); undo(); }
  else if (mod && !e.shiftKey && (k === 'e' || k === 'l' || k === 'r')) { e.preventDefault(); align({ e: 'c', l: 'l', r: 'r' }[k]); }
  else if (mod && !e.shiftKey && k === 'b') { e.preventDefault(); applyBold(); }
  else if (!mod && !e.altKey && TOOL_KEYS[k]) { e.preventDefault(); setTool(TOOL_KEYS[k]); }
  else if (mod && (k === 'y' || (e.shiftKey && k === 'z'))) { e.preventDefault(); redo(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel) { e.preventDefault(); deleteSelected(); }
  else if (e.key === 'Escape') select(null);
}

function onPaste(e) {
  if (!S || S.ro) return;
  const t = e.target;
  if (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return;
  const items = [...(e.clipboardData ? e.clipboardData.items : [])];
  const it = items.find((i) => i.type.startsWith('image/'));
  if (!it) return;
  e.preventDefault();
  placeImageFile(it.getAsFile(), pageForAdd());
}

// ---------- khởi động ----------
async function init() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: '/note/' }).catch(() => {});
  try { const m = await api('/me'); ME = m.user || m.guest || null; } catch (e) { ME = null; }
  renderTop();
  render();
}

window.addEventListener('hashchange', render);
window.addEventListener('resize', setPw);
window.addEventListener('scroll', markPlist, { passive: true });
window.addEventListener('pagehide', () => flush(true));
document.addEventListener('keydown', onKey);
document.addEventListener('paste', onPaste);
$('#q').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  submitSearch(e.target.value);
});
init();

// ---------- tiện ích chung ----------
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(() => toast('Đã chép liên kết'), () => prompt('Sao chép liên kết:', text));
  }
  prompt('Sao chép liên kết:', text);
}

function loadImg(src) {
  return new Promise((res) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => res(null);
    im.src = src;
  });
}

function openModal(title, body) {
  closeModal();
  const bg = h('div', { class: 'modal-bg', id: 'modal', onclick: (e) => { if (e.target === bg) closeModal(); } },
    h('div', { class: 'modal' }, h('div', { class: 'dr-head' }, h('strong', {}, title), h('button', { class: 'linkbtn', onclick: closeModal }, 'Đóng')),
      h('div', { class: 'dr-body' }, body)));
  document.body.append(bg);
}

function closeModal() {
  const m = $('#modal');
  if (m) m.remove();
}

// ---------- miniature trang cuối (cạnh tên note) ----------
function miniLast() {
  const ps = S.note.pages;
  const last = ps[ps.length - 1];
  const box = h('div', { class: 'pg-in mini', dataset: { page: last.id } });
  fillPage(box);
  return box;
}

// ---------- nhật ký bên phải trang giấy ----------
function logNodes(list) {
  return list.length
    ? list.map((l) => h('div', { class: 'log' }, h('time', {}, l.time), h('span', {}, l.text)))
    : [h('p', { class: 'muted' }, 'Chưa có thay đổi nào.')];
}

async function refreshLog() {
  if (!S || S.ro) return;
  try {
    const d = await api(`/notes/${S.id}/log?limit=300`);
    const b = $('#logb');
    if (b) b.replaceChildren(...logNodes(d.log));
  } catch (e) { /* bỏ qua, thử lại lần sau */ }
}

// bình luận: thành viên dùng API của note, người xem link công khai/link khách dùng API của link
function commentUrl() {
  return S.token ? `/share/${S.token}/comments` : `/notes/${S.id}/comments`;
}

// các trang của note theo thứ tự; số trang = vị trí + 1
function pagesInOrder() {
  return S && S.note ? [...S.note.pages].sort((a, b) => a.pos - b.pos) : [];
}

// trang hiện hành của khung bình luận (mặc định là trang đầu)
function currentCmtPage() {
  const pages = pagesInOrder();
  if (S.cmtPage && pages.some((p) => p.id === S.cmtPage)) return S.cmtPage;
  return pages[0] ? pages[0].id : null;
}

// bình luận gắn chết với trang; bình luận cũ không gắn trang coi như thuộc trang đầu
function pageComments(list) {
  const first = pagesInOrder()[0];
  const cur = currentCmtPage();
  return list.filter((c) => (c.page_id || (first ? first.id : null)) === cur);
}

function commentNodes(list) {
  const mine = pageComments(list);
  if (!mine.length) return [h('p', { class: 'muted' }, 'Chưa có bình luận ở trang này.')];
  return mine.map((c) => h('div', { class: 'cmt' },
    h('div', { class: 'cmt-h' }, h('span', {}, h('strong', {}, c.user), c.guest ? h('span', { class: 'tag guest' }, 'Khách') : null), h('time', {}, c.time)),
    h('div', { class: 'cmt-t' }, c.text)));
}

// ô nhập bình luận: Enter gửi, Shift+Enter xuống dòng; khách chưa có tên thì phải nhập tên
function commentComposer(onSent) {
  const needName = !!S.token && !S.guestName;
  const nameIn = needName ? h('input', { class: 'ta-name', placeholder: 'Tên của bạn', maxlength: '40',
    value: localStorage.getItem('noteVisitorName') || '' }) : null;
  const ta = h('textarea', { class: 'ta', rows: '3', placeholder: 'Viết bình luận… (Enter gửi, Shift+Enter xuống dòng)' });
  const submit = async () => {
    if (!ta.value.trim() || !S) return;
    const body = { text: ta.value.trim(), page_id: currentCmtPage() };
    if (needName) {
      body.name = nameIn.value.trim();
      if (!body.name) { toast('Nhập tên của bạn để bình luận', true); nameIn.focus(); return; }
      localStorage.setItem('noteVisitorName', body.name);
    }
    try {
      await api(commentUrl(), { method: 'POST', body });
      ta.value = '';
      if (onSent) onSent();
    } catch (ex) { toast(ex.message, true); }
  };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } });
  const send = h('button', { class: 'btn primary', type: 'button', onclick: submit }, 'Gửi');
  return h('div', { class: 'cmt-form' }, nameIn, ta, send);
}

async function refreshSideComments() {
  if (!S) return;
  try {
    const d = await api(commentUrl());
    S.cmtAll = d.comments;
    const b = $('#cmtb');
    if (!b) return;
    const atBottom = b.scrollTop + b.clientHeight >= b.scrollHeight - 20;
    b.replaceChildren(...commentNodes(d.comments));
    if (atBottom) b.scrollTop = b.scrollHeight;
  } catch (e) { /* thử lại lần sau */ }
}

// đổi trang hiện hành: khung bình luận hiện bình luận của trang đó
function showPageComments() {
  const b = $('#cmtb');
  if (!b || !S) return;
  b.replaceChildren(...commentNodes(S.cmtAll || []));
  b.scrollTop = 0;
}

// Ba khung cạnh nhau: thanh công cụ trái | trang giấy | nhật ký | bình luận.
// Trang, nhật ký và bình luận có cùng mép trên; nhật ký và bình luận cao bằng trang; cách nhau 3px.
const PANEL_W = 260, GAP = 3;
function placeSide(left, lw, rw, pw) {
  const rail = $('#rail');
  const plist = $('#plist');
  const tools = $('#tools');
  const top = tools ? tools.getBoundingClientRect().bottom + 12 : 110;
  const ph = Math.round(pw * 707 / 1000);
  if (plist && !plist.hidden) { plist.style.left = left + 'px'; plist.style.top = top + 'px'; plist.style.height = ph + 'px'; }
  if (rail) { rail.style.left = (left + lw) + 'px'; rail.style.top = top + 'px'; }
  const lg = $('#logp'), cm = $('#cmtp');
  let x = left + lw + rw + pw + GAP;
  if (lg) { lg.style.left = x + 'px'; lg.style.top = top + 'px'; lg.style.height = ph + 'px'; lg.style.width = PANEL_W + 'px'; x += PANEL_W + GAP; }
  if (cm) { cm.style.left = x + 'px'; cm.style.top = top + 'px'; cm.style.height = ph + 'px'; cm.style.width = PANEL_W + 'px'; }
}

// ---------- menu chuột phải / nút ⋯ trên danh sách note ----------
let CTX = null;
function closeCtx() {
  if (CTX) { CTX.remove(); CTX = null; }
}

function showMenu(x, y, items) {
  closeCtx();
  const box = h('div', { class: 'ctx', role: 'menu' }, items.map((it) => (it === '-'
    ? h('hr', { class: 'ctx-sep' })
    : h('button', { class: 'ctx-item', onclick: () => { closeCtx(); it.fn(); } }, it.label))));
  document.body.append(box);
  const r = box.getBoundingClientRect();
  box.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
  box.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
  CTX = box;
}

document.addEventListener('pointerdown', (e) => { if (CTX && !CTX.contains(e.target)) closeCtx(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeCtx(); closeModal(); } });
window.addEventListener('scroll', closeCtx, true);

function noteMenu(ev, n) {
  ev.preventDefault();
  ev.stopPropagation();
  let x = ev.clientX, y = ev.clientY;
  if (!ev.clientX && ev.currentTarget) {
    const r = ev.currentTarget.getBoundingClientRect();
    x = r.left; y = r.bottom;
  }
  showMenu(x, y, [
    { label: 'Đổi tên', fn: () => renameNote(n) },
    { label: 'Chia sẻ để xem (chỉ xem, không cần đăng nhập)', fn: () => shareView(n) },
    { label: 'Chia sẻ để chỉnh sửa (người nhận cần đăng nhập)', fn: () => shareEdit(n) },
    { label: 'Chia sẻ cho khách (có tên; khách sửa và bình luận như thành viên)', fn: () => openGuestShare(n) },
    { label: 'Đổi biểu tượng', fn: () => pickIcon(n, `/notes/${n.id}`) },
    { label: 'Gửi link và ảnh lên nhóm Lark', fn: () => sendToLark(n.id) },
    { label: n.self_destruct ? 'Tắt tự huỷ' : `Tự huỷ sau ${SELF_DAYS_UI} ngày`, fn: () => toggleSelfDestruct(n) },
    '-',
    { label: 'Xoá note', fn: () => deleteNoteFrom(n) },
  ]);
}

async function renameNote(n) {
  const t = prompt('Tên mới của note:', n.title);
  if (!t || !t.trim()) return;
  try { await api(`/notes/${n.id}`, { method: 'PATCH', body: { title: t.trim() } }); render(); }
  catch (ex) { toast(ex.message, true); }
}

async function shareView(n) {
  try {
    const r = await api(`/notes/${n.id}`, { method: 'PATCH', body: { public: true } });
    copyText(`${location.origin}${B}/#/s/${r.share_token}`);
  } catch (ex) { toast(ex.message, true); }
}

async function shareEdit(n) {
  try {
    const r = await api(`/notes/${n.id}/share-edit`, { method: 'POST' });
    copyText(`${location.origin}${B}/#/e/${r.token}`);
  } catch (ex) { toast(ex.message, true); }
}

async function toggleSelfDestruct(n) {
  try {
    await api(`/notes/${n.id}`, { method: 'PATCH', body: { self_destruct: !n.self_destruct } });
    toast(n.self_destruct ? 'Đã tắt tự huỷ' : `Đã bật tự huỷ sau ${SELF_DAYS_UI} ngày`);
    render();
  } catch (ex) { toast(ex.message, true); }
}

async function deleteNoteFrom(n) {
  if (!confirm(`Xoá note “${n.title}” vĩnh viễn?`)) return;
  try { await api(`/notes/${n.id}`, { method: 'DELETE' }); render(); }
  catch (ex) { toast(ex.message, true); }
}

// ---------- chia sẻ team, duyệt yêu cầu ----------
async function inviteTeam(id) {
  try {
    const r = await api(`/teams/${id}/invite`, { method: 'POST' });
    copyText(`${location.origin}${B}/#/join/${r.token}`);
  } catch (ex) { toast(ex.message, true); }
}

async function decideReq(teamId, rid, action) {
  try { await api(`/teams/${teamId}/requests/${rid}/${action}`, { method: 'POST' }); render(); }
  catch (ex) { toast(ex.message, true); }
}

async function viewJoin(token) {
  const info = await api(`/join/${encodeURIComponent(token)}`);
  const msg = h('p', { class: 'muted' });
  const btn = h('button', { class: 'btn primary wide' }, 'Gửi yêu cầu tham gia');
  btn.onclick = async () => {
    try {
      const r = await api(`/join/${encodeURIComponent(token)}`, { method: 'POST' });
      if (r.status === 'member') return go('#/team/' + r.team_id);
      msg.textContent = 'Đã gửi yêu cầu. Chờ người tạo team duyệt.';
      btn.disabled = true;
    } catch (ex) { toast(ex.message, true); }
  };
  setView(h('section', { class: 'auth-wrap' }, h('div', { class: 'card auth' },
    h('h1', {}, 'Tham gia team'),
    h('p', {}, `Team “${info.team}” do ${info.owner} tạo.`),
    msg, btn)));
}

async function viewEditJoin(token) {
  try {
    const r = await api(`/edit/${encodeURIComponent(token)}/join`, { method: 'POST' });
    go('#/note/' + r.note_id);
  } catch (ex) {
    setView(h('section', { class: 'page-wrap' }, h('p', { class: 'err' }, ex.message)));
  }
}

// ---------- bình luận ----------
async function openComments() {
  if (!S) return;
  try {
    const d = await api(commentUrl());
    const list = h('div', { class: 'cmts' }, commentNodes(d.comments));
    openDrawer(`Bình luận (${pageComments(d.comments).length})`, h('div', {}, list, commentComposer(openComments)));
  } catch (ex) { toast(ex.message, true); }
}

// chia sẻ cho khách: tạo link gắn tên khách, xem và thu hồi các link đã tạo
async function openGuestShare(n) {
  const draw = async () => {
    const links = (await api(`/notes/${n.id}/guest-links`)).links;
    const nameIn = h('input', { class: 'ta-name', placeholder: 'Tên khách (hiện trên bình luận của khách)', maxlength: '40' });
    const create = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
      if (!nameIn.value.trim()) { toast('Nhập tên khách', true); return; }
      try {
        const r = await api(`/notes/${n.id}/guest-links`, { method: 'POST', body: { name: nameIn.value.trim() } });
        copyText(`${location.origin}${B}/#/s/${r.token}`);
        draw();
      } catch (ex) { toast(ex.message, true); }
    } }, 'Tạo link và chép');
    const rows = links.length ? links.map((l) => h('div', { class: 'glink' },
      h('span', {}, l.name, h('em', {}, ' · ' + l.created_text)),
      h('span', {},
        h('button', { class: 'btn small', onclick: () => copyText(`${location.origin}${B}/#/s/${l.token}`) }, 'Chép'),
        h('button', { class: 'btn small danger', onclick: async () => {
          try { await api(`/notes/${n.id}/guest-links/${l.token}`, { method: 'DELETE' }); draw(); }
          catch (ex) { toast(ex.message, true); }
        } }, 'Thu hồi')))) : [h('p', { class: 'muted' }, 'Chưa có link cho khách.')];
    openModal('Chia sẻ cho khách', h('div', { class: 'gs' },
      h('p', { class: 'muted' }, 'Khách mở link không cần đăng nhập và dùng note như thành viên: sửa, thêm/xoá trang, bình luận, xem nhật ký. Không đổi tiêu đề, cài đặt, gửi Lark hay xoá note. Bình luận hiện tên khách kèm nhãn Khách.'),
      h('div', { class: 'row' }, nameIn, create),
      h('h3', {}, 'Link đã tạo'), ...rows));
  };
  try { await draw(); } catch (ex) { toast(ex.message, true); }
}

// ---------- gửi note lên Lark ----------
function arrowHead(g, x2, y2, ang, L, hw) {
  const ux = Math.cos(ang), uy = Math.sin(ang);
  const bx = x2 - L * ux, by = y2 - L * uy;
  g.beginPath();
  g.moveTo(x2, y2);
  g.lineTo(bx - hw * uy, by + hw * ux);
  g.lineTo(bx + hw * uy, by - hw * ux);
  g.closePath();
  g.fill();
}

async function renderPageDataUrl(nd, pid) {
  const PXW = 1600, k = PXW / W, PXH = Math.round(HG * k);
  const cv = document.createElement('canvas');
  cv.width = PXW; cv.height = PXH;
  const g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, PXW, PXH);
  const colorOf2 = (uid) => { const a = nd.authors[String(uid)]; return PAL[(a ? a.color : 0) % PAL.length]; };
  const list = nd.objects.filter((o) => !o.deleted && o.page === pid).sort((a, b) => (a.data.z || 0) - (b.data.z || 0));
  for (const o of list) {
    const d = o.data, col = colorOf2(o.author);
    g.strokeStyle = col; g.fillStyle = col;
    if (o.kind === 'img' || o.kind === 'mos') {
      const im = await loadImg(`${B}/api/img/${d.img}`);
      if (im) g.drawImage(im, d.x * k, d.y * k, d.w * k, d.h * k);
    } else if (o.kind === 'hl') {
      g.globalAlpha = 0.28; g.fillRect(d.x * k, d.y * k, d.w * k, d.h * k); g.globalAlpha = 1;
      g.lineWidth = 2; g.strokeRect(d.x * k, d.y * k, d.w * k, d.h * k);
    } else if (o.kind === 'frect') {
      g.fillStyle = d.fill || '#ffffff'; g.fillRect(d.x * k, d.y * k, d.w * k, d.h * k);
      g.lineWidth = 3; g.strokeStyle = col; g.strokeRect(d.x * k, d.y * k, d.w * k, d.h * k);
    } else if (o.kind === 'fcirc') {
      g.beginPath();
      g.ellipse((d.x + d.w / 2) * k, (d.y + d.h / 2) * k, (d.w / 2) * k, (d.h / 2) * k, 0, 0, Math.PI * 2);
      g.fillStyle = d.fill || '#ffffff'; g.fill();
      g.lineWidth = 3; g.strokeStyle = col; g.stroke();
    } else if (o.kind === 'rect') {
      g.lineWidth = 3; g.strokeRect(d.x * k, d.y * k, d.w * k, d.h * k);
    } else if (o.kind === 'sec') {
      g.lineWidth = 2; g.setLineDash([14, 10]); g.strokeRect(d.x * k, d.y * k, d.w * k, d.h * k); g.setLineDash([]);
    } else if (o.kind === 'circ') {
      g.lineWidth = 3; g.beginPath();
      g.ellipse((d.x + d.w / 2) * k, (d.y + d.h / 2) * k, (d.w / 2) * k, (d.h / 2) * k, 0, 0, Math.PI * 2);
      g.stroke();
    } else if (o.kind === 'line' || o.kind === 'arr') {
      const x1 = d.x1 * k, y1 = d.y1 * k, x2 = d.x2 * k, y2 = d.y2 * k;
      const ang = Math.atan2(y2 - y1, x2 - x1);
      g.lineWidth = 3.5 * k; g.lineCap = 'round';
      g.beginPath(); g.moveTo(x1, y1);
      if (o.kind === 'arr') {
        const L = 18 * k, hw = 8 * k;
        g.lineTo(x2 - L * Math.cos(ang), y2 - L * Math.sin(ang));
        g.stroke();
        arrowHead(g, x2, y2, ang, L, hw);
      } else {
        g.lineTo(x2, y2); g.stroke();
      }
    } else if (o.kind === 'txt') {
      const fs = d.fs * k;
      g.font = `600 ${fs}px Inter, system-ui, sans-serif`;
      g.textBaseline = 'top';
      const maxW = (d.w || 320) * k;
      let y = d.y * k;
      // màu từng đoạn (d.cols): theo vị trí ký tự trong chuỗi gốc
      const runs = Array.isArray(d.cols) ? d.cols : [];
      const colAt = (i) => { const r = runs.find(([a, b]) => i >= a && i < b); return r ? r[2] : col; };
      const boldRuns = Array.isArray(d.bold) ? d.bold : [];
      const boldAt = (i) => boldRuns.some(([a, b]) => i >= a && i < b);
      let paraBase = 0;
      for (const para of String(d.text || '').split('\n')) {
        const lines = [];
        let line = '', lineBeg = 0, cur = 0;
        for (const wd of para.split(' ')) {
          const t = line ? line + ' ' + wd : wd;
          if (g.measureText(t).width > maxW && line) { lines.push({ s: lineBeg, t: line }); line = wd; lineBeg = cur; }
          else { if (!line) lineBeg = cur; line = t; }
          cur += wd.length + 1;
        }
        lines.push({ s: lineBeg, t: line });
        for (const ln of lines) {
          g.lineWidth = Math.max(3, fs * 0.14); g.strokeStyle = '#fff';
          g.font = `600 ${fs}px Inter, system-ui, sans-serif`; g.strokeText(ln.t, d.x * k, y);
          let x = d.x * k, i = 0;
          while (i < ln.t.length) {
            const p0 = paraBase + ln.s + i, c = colAt(p0), bd = boldAt(p0);
            let j = i + 1;
            while (j < ln.t.length && colAt(paraBase + ln.s + j) === c && boldAt(paraBase + ln.s + j) === bd) j++;
            const piece = ln.t.slice(i, j);
            g.font = `${bd ? 800 : 600} ${fs}px Inter, system-ui, sans-serif`;
            g.fillStyle = c; g.fillText(piece, x, y);
            x += g.measureText(piece).width;
            i = j;
          }
          y += fs * 1.25;
        }
        paraBase += para.length + 1;
      }
    }
  }
  return cv.toDataURL('image/png');
}

let larkBusy = false;
// Gửi thẳng vào nhóm Lark của team note (không hỏi lại). onlyPid: chỉ gửi ảnh một trang, không link.
async function sendToLark(noteId, onlyPid) {
  if (larkBusy) return;
  let nd;
  const editing = S && S.id === noteId && !S.token;
  try {
    // đang mở note: dùng trạng thái hiện tại trên màn hình (kể cả nét vừa vẽ chưa lưu xong)
    nd = editing
      ? { note: S.note, objects: [...S.objs.values()], authors: S.authors, team_name: S.teamName, team_lark_chat: S.teamLark }
      : await api(`/notes/${noteId}`);
  } catch (ex) { return toast(ex.message, true); }
  const chat = nd.team_lark_chat;
  if (!chat) return toast('Team này chưa gắn ID nhóm Lark. Quản trị viên thêm ở trang quản trị.', true);
  const pids = onlyPid ? [onlyPid] : nd.note.pages.map((p) => p.id);
  const text = onlyPid ? '' : `Note: ${nd.note.title}\n${location.origin}${B}/#/note/${noteId}`;
  larkBusy = true;
  toast(`Đang gửi ${pids.length} trang lên Lark…`);
  try {
    const imgs = [];
    for (const pid of pids) imgs.push(await renderPageDataUrl(nd, pid));
    await api(`/notes/${noteId}/lark`, { method: 'POST', body: { chat_id: chat, text, images: imgs } });
    toast('Đã gửi lên Lark');
  } catch (ex) {
    toast(ex.message, true);
  } finally { larkBusy = false; }
}

// ---------- trang quản trị: người dùng, nhóm Lark ----------
async function adminExtras() {
  const host = $('#app').firstChild;
  if (!host) return;
  let u, g;
  try { [u, g] = await Promise.all([api('/admin/users'), api('/lark-groups')]); }
  catch (ex) { return; }
  const nameIn = h('input', { placeholder: 'Tên người dùng', maxlength: '40' });
  const pwIn = h('input', { type: 'password', placeholder: 'Mật khẩu' });
  const addUser = h('form', { class: 'row wrap', onsubmit: async (e) => {
    e.preventDefault();
    try { await api('/admin/users', { method: 'POST', body: { name: nameIn.value, password: pwIn.value } }); toast('Đã tạo người dùng'); viewAdmin(); }
    catch (ex) { toast(ex.message, true); }
  } }, nameIn, pwIn, h('button', { class: 'btn primary', type: 'submit' }, 'Tạo người dùng'));
  const userRows = u.users.map((x) => h('div', { class: 'tr' },
    h('span', {}, x.name),
    h('span', {}, `${x.owned} team làm chủ · ${x.joined} team tham gia`),
    h('span', {}, x.created_text),
    h('span', {},
      h('button', { class: 'linkbtn', onclick: async () => {
        const p = prompt(`Mật khẩu mới cho ${x.name}:`);
        if (!p) return;
        try { await api(`/admin/users/${x.id}/password`, { method: 'POST', body: { password: p } }); toast('Đã đổi mật khẩu'); }
        catch (ex) { toast(ex.message, true); }
      } }, 'Đổi mật khẩu'),
      h('button', { class: 'linkbtn danger', onclick: async () => {
        if (!confirm(`Xoá người dùng ${x.name}?`)) return;
        try { await api(`/admin/users/${x.id}`, { method: 'DELETE' }); viewAdmin(); }
        catch (ex) { toast(ex.message, true); }
      } }, 'Xoá'))));
  const gid = h('input', { placeholder: 'Mã nhóm (oc_…)' });
  const gname = h('input', { placeholder: 'Tên hiển thị' });
  const addG = h('form', { class: 'row wrap', onsubmit: async (e) => {
    e.preventDefault();
    try { await api('/admin/lark-groups', { method: 'POST', body: { chat_id: gid.value, name: gname.value } }); toast('Đã thêm nhóm'); viewAdmin(); }
    catch (ex) { toast(ex.message, true); }
  } }, gid, gname, h('button', { class: 'btn primary', type: 'submit' }, 'Thêm nhóm'));
  const gRows = g.groups.map((x) => h('div', { class: 'tr' },
    h('span', {}, x.name), h('span', { class: 'muted' }, x.chat_id),
    h('span', {}, h('button', { class: 'linkbtn danger', onclick: async () => {
      if (!confirm(`Bỏ nhóm “${x.name}”?`)) return;
      try { await api(`/admin/lark-groups/${x.chat_id}`, { method: 'DELETE' }); viewAdmin(); }
      catch (ex) { toast(ex.message, true); }
    } }, 'Bỏ'))));
  host.append(
    h('h1', { style: { marginTop: '30px' } }, 'Người dùng'),
    addUser,
    h('div', { class: 'tbl u' }, userRows),
    h('h1', { style: { marginTop: '30px' } }, 'Nhóm Lark (bot268)'),
    h('p', { class: 'muted' }, 'Thêm mã nhóm Lark (dạng oc_…) để gửi note vào nhóm. Bot phải đang ở trong nhóm đó.'),
    addG,
    h('div', { class: 'tbl g' }, gRows));
}

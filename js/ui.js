// 通用 UI 工具
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
export function lineIcon(name) {
  return `<svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#agy-${name}"/></svg>`;
}

let toastTimer;
export function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
// 仅包住同步的本机写入。失败时保留表单，不关闭、不继续执行成功动作。
export function trySave(write) {
  try { return write() !== false; }
  catch (error) { toast(error?.roleDenied ? error.message : '本机保存失败，请检查存储空间后重试'); return false; }
}
let sheetCleanup;
function cleanSheet() {
  const cleanup = sheetCleanup;
  sheetCleanup = null;
  if (cleanup) cleanup();
}
export function openSheet(html, onMount, onClose, { dismissible = true, labelledBy } = {}) {
  cleanSheet();
  sheetCleanup = onClose;
  const sheet = $('#sheet'), bd = $('#sheetBackdrop');
  sheet.innerHTML = `${dismissible ? '<div class="grab"></div>' : ''}${html}`;
  if (labelledBy) sheet.setAttribute('aria-labelledby', labelledBy);
  else sheet.removeAttribute('aria-labelledby');
  sheet.hidden = false; bd.hidden = false;
  document.body.style.overflow = 'hidden';
  sheet.scrollTop = 0;
  bd.onclick = dismissible ? closeSheet : null;
  // v1.12.4：在顶部下拉关闭
  let y0 = null;
  sheet.ontouchstart = dismissible ? (e) => { y0 = sheet.scrollTop <= 0 ? e.touches[0].clientY : null; } : null;
  sheet.ontouchend = dismissible ? (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 > 90) closeSheet(); y0 = null; } : null;
  if (onMount) onMount(sheet);
  return sheet;
}
export function closeSheet() {
  $('#sheet').hidden = true; $('#sheetBackdrop').hidden = true;
  $('#sheet').innerHTML = '';
  $('#sheet').removeAttribute('aria-labelledby');
  document.body.style.overflow = '';
  cleanSheet();
}
export function confirmSheet(message, okText = '确定', danger = false) {
  return new Promise((resolve) => {
    let decided = false;
    const finish = (value) => { if (!decided) { decided = true; resolve(value); } };
    openSheet(`<h3>${esc(message)}</h3><div class="btn-row"><button class="btn ghost" data-a="no">取消</button><button class="btn ${danger ? 'danger' : ''}" data-a="yes">${esc(okText)}</button></div>`, (s) => {
      s.querySelector('[data-a=no]').onclick = () => { finish(false); closeSheet(); };
      s.querySelector('[data-a=yes]').onclick = () => { finish(true); closeSheet(); };
    }, () => finish(false));
  });
}

export function smoothPath(points) {
  return points.map(({ x, y }, i) => {
    if (i === 0) return `M${x},${y}`;
    const previous = points[i - 1];
    const mid = (previous.x + x) / 2;
    return `C${mid},${previous.y} ${mid},${y} ${x},${y}`;
  }).join(' ');
}

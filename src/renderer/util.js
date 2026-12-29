export const $ = (id) => document.getElementById(id);

/** 간단한 DOM 생성 함수 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export class NativeError extends Error {
  constructor(r) {
    super(r.message);
    this.detail = r.detail;
    this.cancelled = r.cancelled;
  }
}

export async function call(channel, ...args) {
  const r = await window.native.invoke(channel, ...args);
  if (!r.ok) throw new NativeError(r);
  return r.value;
}

export function toast(message, kind = '') {
  const el = h('div', { className: `toast ${kind}` }, message);
  $('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
  return el;
}

export function guard(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (!e.cancelled) {
        console.error(e);
        toast(e.message, 'error');
      }
      return undefined;
    }
  };
}

export function timecode(sec, digits = 2) {
  const unit = 10 ** digits;
  const total = Math.floor(Math.max(0, sec) * unit + 1e-4);
  const p = (n, l = 2) => String(n).padStart(l, '0');
  const s = Math.floor(total / unit);
  const base = `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  return digits ? `${base}.${p(total % unit, digits)}` : base;
}

export function shortTime(sec) {
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  return m >= 60
    ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    : `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function fileSize(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  return `${Math.max(0.1, bytes / 1e6).toFixed(1)} MB`;
}

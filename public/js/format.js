export function fmtUsd(x, price = false) {
  if (!isFinite(x)) return '—';
  const a = Math.abs(x);
  const s = x < 0 ? '−' : '';
  if (price && a < 1) return s + '$' + fmtSmall(a);
  if (a >= 1e9) return s + '$' + trim(a / 1e9) + 'B';
  if (a >= 1e6) return s + '$' + trim(a / 1e6) + 'M';
  if (a >= 1e3) return s + '$' + trim(a / 1e3) + 'k';
  if (a >= 1) return s + '$' + a.toFixed(a >= 100 ? 0 : 2);
  return s + '$' + a.toFixed(2);
}

// 0.00000123 -> 0.0₅123
export function fmtSmall(a) {
  if (a === 0) return '0';
  if (a >= 0.01) return a.toPrecision(3);
  const zeros = Math.floor(-Math.log10(a));
  const digits = Math.round(a * 10 ** (zeros + 2)).toString().slice(0, 3);
  const sub = String(zeros - 1).split('').map((d) => '₀₁₂₃₄₅₆₇₈₉'[+d]).join('');
  return `0.0${sub}${digits}`;
}

function trim(v) {
  return v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
}

export function fmtPct(x, signed = false) {
  if (!isFinite(x)) return '—';
  const v = x * 100;
  const a = Math.abs(v);
  const body = a >= 10 ? a.toFixed(0) : a.toFixed(1);
  if (!signed) return body + '%';
  return (v < 0 ? '−' : '+') + body + '%';
}

export function fmtMult(x) {
  if (!isFinite(x)) return '—';
  if (x >= 100) return Math.round(x) + '×';
  if (x >= 10) return x.toFixed(0) + '×';
  return x.toFixed(1) + '×';
}

export function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm' + (s % 60 && m < 10 ? ' ' + (s % 60) + 's' : '');
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h' + (m % 60 ? ' ' + String(m % 60).padStart(2, '0') + 'm' : '');
  const d = Math.floor(h / 24);
  return d + 'd' + (h % 24 ? ' ' + (h % 24) + 'h' : '');
}

export function fmtClip(sec) {
  const s = Math.max(0, Math.floor(sec));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

export function shortAddr(a, n = 4) {
  if (!a) return '';
  return a.length > n * 2 + 1 ? a.slice(0, n) + '…' + a.slice(-n) : a;
}

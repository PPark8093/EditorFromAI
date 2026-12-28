// 자막 스타일, SRT 변환, 자막 그리기. 미리보기와 내보내기가 같은 그리기 함수를 쓴다.

export const DEFAULT_SUBTITLE_STYLE = Object.freeze({
  font: 'Pretendard',
  size: 60, // 화면 짧은 변이 1080일 때의 픽셀 크기
  color: '#ffffff',
  bold: true,
  italic: false,
  align: 'center',
  outline: 10, // 글자 크기 대비 %
  outlineColor: '#000000',
  background: false,
  backgroundColor: '#000000',
  backgroundOpacity: 60,
  shadow: false,
  x: 50, // 화면 대비 %
  y: 90,
});

const toMs = (h, m, s, ms) =>
  Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;

export function parseSrt(text) {
  const time = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/;
  const range = new RegExp(`${time.source}\\s*-->\\s*${time.source}`);
  const cues = [];
  let current = null;
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  lines.forEach((line, i) => {
    const m = line.match(range);
    if (m) {
      current = { start: toMs(m[1], m[2], m[3], m[4]), end: toMs(m[5], m[6], m[7], m[8]), lines: [] };
      cues.push(current);
      return;
    }
    if (!current) return;
    // 다음 자막의 번호 줄은 본문이 아니다.
    if (/^\s*\d+\s*$/.test(line) && range.test(lines[i + 1] ?? '')) return;
    current.lines.push(line);
  });
  return cues
    .map((c) => ({
      start: c.start,
      end: c.end,
      text: c.lines.join('\n').replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim(),
    }))
    .filter((c) => c.text && c.end > c.start);
}

export function formatSrt(subtitles) {
  const stamp = (sec) => {
    const ms = Math.round(sec * 1000);
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  return [...subtitles]
    .sort((a, b) => a.start - b.start)
    .map((s, i) => `${i + 1}\r\n${stamp(s.start)} --> ${stamp(s.end)}\r\n${s.text.replace(/\n/g, '\r\n')}\r\n`)
    .join('\r\n');
}

/**
 * 자막이 바뀌는 지점마다 구간을 나눈다. 같은 자막 조합이 유지되는 동안은 그림 한 장이면 된다.
 * @returns {{startF:number,endF:number,ids:string[]}[]}
 */
export function subtitleStates(subtitles, fps, totalF) {
  const spans = subtitles
    .map((s) => ({ id: s.id, a: Math.round(s.start * fps), b: Math.min(totalF, Math.round(s.end * fps)) }))
    .filter((s) => s.b > s.a && s.a < totalF);
  const edges = [...new Set([0, totalF, ...spans.flatMap((s) => [s.a, s.b])])].sort((x, y) => x - y);
  const states = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const ids = spans.filter((s) => s.a <= edges[i] && s.b > edges[i]).map((s) => s.id);
    const last = states[states.length - 1];
    if (last && last.ids.join() === ids.join()) last.endF = edges[i + 1];
    else states.push({ startF: edges[i], endF: edges[i + 1], ids });
  }
  return states;
}

function wrapLine(ctx, line, maxWidth) {
  if (ctx.measureText(line).width <= maxWidth) return [line];
  const out = [];
  let current = '';
  const push = () => {
    out.push(current.trimEnd());
    current = '';
  };
  for (const word of line.split(/(?<=\s)/)) {
    if (current && ctx.measureText((current + word).trimEnd()).width > maxWidth) push();
    if (ctx.measureText(word.trimEnd()).width <= maxWidth) {
      current += word;
      continue;
    }
    for (const ch of word) {
      if (current && ctx.measureText(current + ch).width > maxWidth) push();
      current += ch;
    }
  }
  if (current) push();
  return out;
}

export function subtitleFont(style, px) {
  const family = `"${style.font.replace(/["\\]/g, '')}", Pretendard, "Malgun Gothic", sans-serif`;
  return `${style.italic ? 'italic ' : ''}${style.bold ? 700 : 400} ${px}px ${family}`;
}

/** 자막 한 개의 줄바꿈과 위치를 계산한다. 좌표는 캔버스 픽셀이다. */
export function measureSubtitle(ctx, sub, W, H) {
  const { style } = sub;
  const px = (style.size * Math.min(W, H)) / 1080;
  ctx.font = subtitleFont(style, px);
  const lines = sub.text.split('\n').flatMap((l) => wrapLine(ctx, l, W * 0.92));
  const widths = lines.map((l) => ctx.measureText(l).width);
  const width = Math.max(1, ...widths);
  const lineHeight = px * 1.3;
  const height = lineHeight * lines.length;
  const cx = (style.x / 100) * W;
  // y가 0%면 화면 맨 위, 100%면 맨 아래에 붙는다. 줄이 늘어도 화면 밖으로 나가지 않는다.
  const top = (style.y / 100) * (H - height);
  const left = cx - width / 2;
  const pad = Math.max(px * 0.25, (px * style.outline) / 100 + px * 0.15);
  return {
    px,
    lines,
    left,
    top,
    width,
    height,
    lineHeight,
    box: { x: left - pad, y: top - pad, w: width + pad * 2, h: height + pad * 2 },
  };
}

export function drawSubtitle(ctx, sub, W, H) {
  const m = measureSubtitle(ctx, sub, W, H);
  const { style } = sub;
  ctx.save();
  ctx.font = subtitleFont(style, m.px);
  ctx.textBaseline = 'middle';
  ctx.textAlign = style.align;
  ctx.lineJoin = 'round';
  if (style.background && sub.text.trim()) {
    const p = m.px * 0.22;
    ctx.globalAlpha = style.backgroundOpacity / 100;
    ctx.fillStyle = style.backgroundColor;
    ctx.beginPath();
    ctx.roundRect(m.left - p, m.top - p * 0.3, m.width + p * 2, m.height + p * 0.6, m.px * 0.12);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  const x =
    style.align === 'left' ? m.left : style.align === 'right' ? m.left + m.width : m.left + m.width / 2;
  const each = (fn) => m.lines.forEach((l, i) => fn(l, x, m.top + m.lineHeight * (i + 0.5)));
  const setShadow = () => {
    ctx.shadowColor = 'rgba(0,0,0,0.75)';
    ctx.shadowBlur = m.px * 0.08;
    ctx.shadowOffsetX = ctx.shadowOffsetY = m.px * 0.05;
  };
  if (style.shadow) setShadow();
  if (style.outline > 0) {
    ctx.strokeStyle = style.outlineColor;
    ctx.lineWidth = (m.px * style.outline * 2) / 100;
    each((l, lx, ly) => ctx.strokeText(l, lx, ly));
    ctx.shadowColor = 'transparent';
  }
  ctx.fillStyle = style.color;
  each((l, lx, ly) => ctx.fillText(l, lx, ly));
  ctx.restore();
  return m;
}

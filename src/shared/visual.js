// 화면 배치와 색 보정 계산. 미리보기(캔버스)와 내보내기(FFmpeg)가 같은 값을 쓴다.

import { DEFAULT_EFFECTS, clamp } from './timeline.js';

/** 흐림 강도(0~100)를 화면 높이에 비례하는 가우시안 시그마로 바꾼다. */
export const blurSigma = (blur, H) => (blur / 100) * H * 0.04;

/** 흐린 배경에 쓰는 값들 */
export const BACKDROP = { divisor: 8, sigma: 0.03, dim: 0.65 };

export function colorIsIdentity(fx) {
  return (
    !fx.grayscale &&
    fx.brightness === DEFAULT_EFFECTS.brightness &&
    fx.contrast === DEFAULT_EFFECTS.contrast &&
    fx.saturation === DEFAULT_EFFECTS.saturation
  );
}

/** 캔버스 2D의 filter 문자열 */
export function cssFilter(fx, H, withBlur = true) {
  const parts = [];
  if (fx.brightness !== 100) parts.push(`brightness(${fx.brightness}%)`);
  if (fx.contrast !== 100) parts.push(`contrast(${fx.contrast}%)`);
  if (fx.grayscale) parts.push('grayscale(100%)');
  else if (fx.saturation !== 100) parts.push(`saturate(${fx.saturation}%)`);
  if (withBlur && fx.blur > 0) parts.push(`blur(${blurSigma(fx.blur, H).toFixed(2)}px)`);
  return parts.length ? parts.join(' ') : 'none';
}

/**
 * 같은 보정을 BT.709 YUV(tv 범위)에서 하는 FFmpeg 필터.
 * 밝기, 대비, 채도는 모두 선형 변환이라 YUV에서 계산해도 결과가 같다.
 */
export function lutFilter(fx) {
  const b = fx.brightness / 100;
  const c = fx.contrast / 100;
  const s = fx.grayscale ? 0 : fx.saturation / 100;
  const yGain = b * c;
  const yOff = 16 - 16 * yGain + 109.5 * (1 - c) + 0.5;
  const cGain = b * c * s;
  const cOff = 128 * (1 - cGain) + 0.5;
  const n = (v) => v.toFixed(5);
  const uv = `val*${n(cGain)}+${n(cOff)}`;
  return `lutyuv=y='val*${n(yGain)}+${n(yOff)}':u='${uv}':v='${uv}'`;
}

/**
 * 영상을 화면에 놓는 위치. sw, sh는 회전까지 적용한 원본의 표시 크기.
 * dst는 화면 안에 보이는 영역, src는 그에 해당하는 원본 영역이다.
 */
export function placement(frame, sw, sh, W, H) {
  const base = frame.fit === 'cover' ? Math.max(W / sw, H / sh) : Math.min(W / sw, H / sh);
  const scale = (base * frame.zoom) / 100;
  const w = sw * scale;
  const h = sh * scale;
  const x = (W - w) / 2 + (frame.x / 100) * W;
  const y = (H - h) / 2 + (frame.y / 100) * H;
  const even = (v) => Math.round(v / 2) * 2;
  const x0 = even(clamp(x, 0, W));
  const y0 = even(clamp(y, 0, H));
  const x1 = even(clamp(x + w, 0, W));
  const y1 = even(clamp(y + h, 0, H));
  const visible = x1 - x0 >= 2 && y1 - y0 >= 2;
  const src = {
    x: clamp((x0 - x) / scale, 0, sw),
    y: clamp((y0 - y) / scale, 0, sh),
  };
  src.w = Math.min(sw - src.x, (x1 - x0) / scale);
  src.h = Math.min(sh - src.y, (y1 - y0) / scale);
  return {
    full: { x, y, w, h },
    dst: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
    src,
    visible,
    covers: visible && x0 === 0 && y0 === 0 && x1 === W && y1 === H,
  };
}

const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** 전환 진행률 t(0~1)에서 앞뒤 장면의 비중. FFmpeg xfade와 같은 식이다. */
export function dipWeights(t) {
  const p = 1 - t;
  return { from: p * smoothstep(0.8, 1, p), to: (1 - p) * (1 - smoothstep(0.2, 1, p)) };
}

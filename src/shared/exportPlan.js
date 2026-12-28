// 프로젝트를 "순서대로 그려서 이어 붙일 구간"으로 나누고 구간별 FFmpeg 인자를 만든다.
//
// 구간마다 FFmpeg를 따로 띄워 정해진 수의 원본 프레임(rawvideo)을 뽑고, 그 출력을
// 인코더 하나에 차례로 흘려보낸다. 컷이 수백 개여도 동시에 열리는 파일은 몇 개뿐이고,
// 프레임 수를 구간마다 고정하므로 화면과 소리가 어긋나지 않는다.

import { fpsExact, fpsRational, layout, mediaById, totalFrames } from './timeline.js';
import { BACKDROP, blurSigma, colorIsIdentity, lutFilter, placement } from './visual.js';

/** @returns {{startF:number,endF:number,items:object[],transition?:string}[]} */
export function planSegments(project) {
  const total = totalFrames(project);
  const items = layout(project);
  if (!items.length) return total > 0 ? [{ startF: 0, endF: total, items: [] }] : [];
  const segments = [];
  for (const it of items) {
    if (it.overlapF > 0) {
      segments.push({
        startF: it.startF,
        endF: it.startF + it.overlapF,
        items: [items[it.index - 1], it],
        transition: it.clip.transition.type,
      });
    }
    const a = it.startF + it.overlapF;
    const b = it.endF - it.nextOverlapF;
    if (b > a) segments.push({ startF: a, endF: b, items: [it] });
  }
  return segments;
}

const num = (v) => Number(v.toFixed(6)).toString();

/** 회전 메타데이터까지 반영한 표시 크기 */
export function displaySize(media, rotation = 0) {
  const { width, height } = media;
  return rotation % 180 ? { sw: height, sh: width } : { sw: width, sh: height };
}

function colorInput(media) {
  if (media.kind === 'image') return 'in_range=pc';
  const known = { bt709: 'bt709', smpte170m: 'bt601', bt470bg: 'bt601', bt2020nc: 'bt2020', bt2020c: 'bt2020' };
  const matrix = known[media.colorSpace] ?? (media.codedHeight >= 720 || media.codedWidth >= 1280 ? 'bt709' : 'bt601');
  return `in_color_matrix=${matrix}:in_range=${media.fullRange ? 'pc' : 'tv'}`;
}

const HDR = /^(smpte2084|arib-std-b67)$/;

function toSdr(media, w, h) {
  if (HDR.test(media.colorTransfer ?? '')) {
    const pin = `pin=bt2020:tin=${media.colorTransfer}:min=2020_ncl:rin=${media.fullRange ? 'pc' : 'tv'}`;
    return [
      `scale=${w}:${h}:flags=bicubic`,
      `zscale=${pin}:p=bt709:t=linear:npl=203`,
      'format=gbrpf32le',
      'tonemap=mobius:desat=0',
      'zscale=p=bt709:t=bt709:m=bt709:r=tv',
      'format=yuv420p',
    ];
  }
  return [
    `scale=${w}:${h}:flags=bicubic:${colorInput(media)}:out_color_matrix=bt709:out_range=tv`,
    'format=yuv420p',
  ];
}

/** 클립 하나를 W×H 화면에 그리는 필터. in/out은 필터 그래프의 라벨이다. */
export function clipFilters({ clip, media, input, output, W, H, fps, segment, item }) {
  const { num: fn, den: fd } = fpsRational(fps);
  const frames = segment.endF - segment.startF;
  const { sw, sh } = displaySize(media, clip.frame.rotation);
  const p = placement(clip.frame, sw, sh, W, H);
  const fx = clip.effects;
  const head = [];
  if (media.kind === 'video') {
    head.push(`setpts=PTS/${num(clip.speed)}`, `fps=${fn}/${fd}:start_time=0`);
  }
  if (clip.frame.rotation === 90) head.push('transpose=clock');
  else if (clip.frame.rotation === 180) head.push('hflip', 'vflip');
  else if (clip.frame.rotation === 270) head.push('transpose=cclock');

  // 표시 크기와 저장된 픽셀 크기가 다를 수 있어(비정사각 픽셀) 비율로 자른다.
  const crop = (r) =>
    `crop=w=iw*${num(r.w / sw)}:h=ih*${num(r.h / sh)}:x=iw*${num(r.x / sw)}:y=ih*${num(r.y / sh)}:exact=0`;
  const color = colorIsIdentity(fx) ? [] : [lutFilter(fx)];
  const blur = fx.blur > 0 ? [`gblur=sigma=${num(blurSigma(fx.blur, H))}`] : [];

  const parts = [];
  const tail = [];
  const fadeIn = item.overlapF ? 0 : Math.min(frames, Math.round(clip.fadeIn * fpsExact(fps)));
  const fadeOut = item.nextOverlapF ? 0 : Math.min(frames, Math.round(clip.fadeOut * fpsExact(fps)));
  if (!segment.transition) {
    if (fadeIn > 0) tail.push(`fade=t=in:s=0:n=${fadeIn}`);
    if (fadeOut > 0) tail.push(`fade=t=out:s=${frames - fadeOut}:n=${fadeOut}`);
  }
  tail.push('setsar=1', 'format=yuv420p', `settb=${fd}/${fn}`, 'tpad=stop=-1:stop_mode=clone');

  if (!p.visible) {
    parts.push(
      `[${input}]${[...head, `scale=${W}:${H}`, 'drawbox=c=black:t=fill', ...tail].join(',')}[${output}]`,
    );
    return parts;
  }
  const { dst } = p;
  const fg = [crop(p.src), ...toSdr(media, dst.w, dst.h), ...color, ...blur];

  if (clip.frame.fit === 'blur' && !p.covers) {
    const bw = Math.ceil(W / BACKDROP.divisor / 2) * 2;
    const bh = Math.ceil(H / BACKDROP.divisor / 2) * 2;
    const cover = placement({ fit: 'cover', zoom: 100, x: 0, y: 0 }, sw, sh, W, H);
    const bg = [
      crop(cover.src),
      ...toSdr(media, bw, bh),
      ...color,
      `gblur=sigma=${num(bh * BACKDROP.sigma)}`,
      `scale=${W}:${H}:flags=bilinear`,
      `lutyuv=y='16+(val-16)*${BACKDROP.dim}':u='128+(val-128)*${BACKDROP.dim}':v='128+(val-128)*${BACKDROP.dim}'`,
    ];
    parts.push(`[${input}]${[...head, `split[${output}a][${output}b]`].join(',')}`);
    parts.push(`[${output}a]${bg.join(',')},setsar=1[${output}bg]`);
    parts.push(`[${output}b]${fg.join(',')},setsar=1[${output}fg]`);
    parts.push(`[${output}bg][${output}fg]${[`overlay=${dst.x}:${dst.y}:format=yuv420`, ...tail].join(',')}[${output}]`);
  } else {
    if (!p.covers) fg.push(`pad=${W}:${H}:${dst.x}:${dst.y}:black`);
    parts.push(`[${input}]${[...head, ...fg, ...tail].join(',')}[${output}]`);
  }
  return parts;
}

function clipInput({ clip, media, item, segment, fps, path, hwaccel }) {
  const exact = fpsExact(fps);
  const frames = segment.endF - segment.startF;
  if (media.kind === 'image') {
    const { num: n, den: d } = fpsRational(fps);
    return ['-loop', '1', '-framerate', `${n}/${d}`, '-i', path];
  }
  const args = hwaccel ? ['-hwaccel', 'auto'] : [];
  const offset = ((segment.startF - item.startF) / exact) * clip.speed;
  // 끝에 정확히 걸치면 프레임이 하나도 안 나올 수 있어 살짝 앞에서 읽는다.
  const from = Math.max(0, Math.min(clip.in + offset, media.duration - 0.05));
  if (from > 0) args.push('-ss', num(from));
  args.push('-t', num((frames / exact) * clip.speed + 0.5), '-i', path);
  return args;
}

/**
 * 구간 하나를 rawvideo로 뽑는 FFmpeg 인자
 * @param {(media:object)=>string} pathOf 이미지는 정규화한 임시 파일을 돌려준다
 * @param {{list:string,x:number,y:number}|null} overlay 자막 그림 목록(ffconcat)과 위치
 */
export function segmentArgs({ project, segment, pathOf, overlay, hwaccel = false }) {
  const { width: W, height: H, fps } = project;
  const { num: fn, den: fd } = fpsRational(fps);
  const frames = segment.endF - segment.startF;
  const args = ['-hide_banner', '-nostdin', '-v', 'error'];
  const graph = [];

  if (!segment.items.length) {
    args.push('-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=${fn}/${fd}`);
    graph.push('[0:v]format=yuv420p[v]');
  }
  segment.items.forEach((item, i) => {
    const media = mediaById(project, item.clip.mediaId);
    args.push(...clipInput({ clip: item.clip, media, item, segment, fps, path: pathOf(media), hwaccel }));
    graph.push(
      ...clipFilters({
        clip: item.clip,
        media,
        input: `${i}:v:0`,
        output: segment.items.length > 1 ? `c${i}` : 'v',
        W,
        H,
        fps,
        segment,
        item,
      }),
    );
  });
  if (segment.items.length > 1) {
    graph.push(
      `[c0][c1]xfade=transition=${segment.transition}:duration=${num(frames / fpsExact(fps))}:offset=0[v]`,
    );
  }
  let out = 'v';
  if (overlay) {
    const index = Math.max(1, segment.items.length);
    args.push('-f', 'concat', '-safe', '0', '-i', overlay.list);
    graph.push(
      `[${index}:v]scale=in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuva420p[s]`,
      `[v][s]overlay=${overlay.x}:${overlay.y}:format=yuv420:eof_action=repeat[o]`,
    );
    out = 'o';
  }
  args.push(
    '-filter_complex', graph.join(';'),
    '-map', `[${out}]`,
    '-frames:v', String(frames),
    '-pix_fmt', 'yuv420p',
    '-f', 'rawvideo', 'pipe:1',
  );
  return args;
}

/** 구간에 걸치는 자막 그림들을 ffconcat 목록으로 만든다. 자막이 없으면 null. */
export function overlayList(states, segment, fps) {
  const { num: n, den: d } = fpsRational(fps);
  const inside = states.filter((s) => s.endF > segment.startF && s.startF < segment.endF);
  if (!inside.some((s) => s.file)) return null;
  const lines = ['ffconcat version 1.0'];
  for (const s of inside) {
    const frames = Math.min(s.endF, segment.endF) - Math.max(s.startF, segment.startF);
    lines.push(`file '${s.file ?? 'blank.png'}'`, `option framerate ${n}/${d}`, `duration ${num((frames * d) / n)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 클립 소리를 48kHz 스테레오 PCM으로 뽑는 FFmpeg 인자 */
export function audioExtractArgs({ path, from, seconds, speed = 1, mono = false, output }) {
  const tempo = [];
  let rest = speed;
  while (rest < 0.5) {
    tempo.push('atempo=0.5');
    rest /= 0.5;
  }
  if (rest !== 1) tempo.push(`atempo=${num(rest)}`);
  // FFmpeg는 모노를 스테레오로 바꿀 때 3dB를 줄인다. 미리보기와 같은 크기로 그대로 복사한다.
  const stereo = mono ? ['pan=stereo|c0=c0|c1=c0'] : [];
  return [
    '-hide_banner', '-nostdin', '-v', 'error', '-y',
    ...(from > 0 ? ['-ss', num(from)] : []),
    '-t', num(seconds),
    '-i', path,
    '-map', '0:a:0', '-vn',
    '-af', ['aresample=48000:async=1:first_pts=0', ...stereo, 'aformat=sample_fmts=fltp:channel_layouts=stereo', ...tempo].join(','),
    '-ar', '48000', '-ac', '2', '-f', 's16le', output,
  ];
}

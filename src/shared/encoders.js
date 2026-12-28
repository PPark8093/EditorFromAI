// 인코더 목록과 화질 설정을 FFmpeg 옵션으로 바꾸는 곳.

export const CODECS = [
  { id: 'h264', label: 'H.264', hint: '어디서나 재생돼요. 유튜브와 카카오톡에 무난해요.' },
  { id: 'hevc', label: 'H.265 (HEVC)', hint: '같은 화질에 용량이 더 작아요. 오래된 기기에서는 재생이 안 될 수 있어요.' },
  { id: 'av1', label: 'AV1', hint: '용량이 가장 작아요. 최신 기기에서 재생돼요.' },
];

export const BACKENDS = [
  { id: 'nvenc', label: 'NVIDIA GPU (NVENC)', gpu: true },
  { id: 'qsv', label: '인텔 GPU (Quick Sync)', gpu: true },
  { id: 'amf', label: 'AMD GPU (AMF)', gpu: true },
  { id: 'cpu', label: 'CPU', gpu: false },
];

export const QUALITIES = [
  { id: 'best', label: '최고' },
  { id: 'high', label: '높음 (권장)' },
  { id: 'normal', label: '보통' },
  { id: 'small', label: '작은 용량' },
];

export const SPEEDS = [
  { id: 'fast', label: '빠르게' },
  { id: 'balanced', label: '균형 (권장)' },
  { id: 'quality', label: '화질 우선' },
];

const NAMES = {
  cpu: { h264: 'libx264', hevc: 'libx265', av1: 'libsvtav1' },
};

export const encoderName = (codec, backend) => NAMES[backend]?.[codec] ?? `${codec}_${backend}`;

// 품질 값은 인코더마다 척도가 달라서 따로 둔다. 낮을수록 고화질이다.
const QUALITY_VALUES = {
  cpu: {
    h264: { best: 16, high: 19, normal: 23, small: 28 },
    hevc: { best: 18, high: 21, normal: 25, small: 30 },
    av1: { best: 20, high: 26, normal: 33, small: 42 },
  },
  nvenc: {
    h264: { best: 17, high: 21, normal: 26, small: 31 },
    hevc: { best: 19, high: 23, normal: 28, small: 33 },
    av1: { best: 23, high: 28, normal: 34, small: 41 },
  },
  qsv: {
    h264: { best: 17, high: 21, normal: 26, small: 31 },
    hevc: { best: 18, high: 22, normal: 27, small: 32 },
    av1: { best: 19, high: 24, normal: 30, small: 37 },
  },
  amf: {
    h264: { best: 17, high: 21, normal: 26, small: 31 },
    hevc: { best: 18, high: 23, normal: 28, small: 33 },
    av1: { best: 60, high: 85, normal: 120, small: 160 },
  },
};

const PRESETS = {
  cpu: {
    h264: { fast: 'veryfast', balanced: 'medium', quality: 'slow' },
    hevc: { fast: 'veryfast', balanced: 'fast', quality: 'medium' },
    av1: { fast: '10', balanced: '8', quality: '6' },
  },
  nvenc: { fast: 'p3', balanced: 'p5', quality: 'p7' },
  qsv: { fast: 'veryfast', balanced: 'medium', quality: 'veryslow' },
  amf: { fast: 'speed', balanced: 'balanced', quality: 'quality' },
};

/**
 * @param {{codec:string,backend:string,rateMode:'quality'|'bitrate',quality:string,
 *   bitrate:number,speed:string,qsvCqp?:boolean}} s  bitrate는 Mbps
 */
export function videoEncoderArgs(s, fps) {
  const { codec, backend } = s;
  const args = ['-c:v', encoderName(codec, backend)];
  const byBitrate = s.rateMode === 'bitrate';
  const kbps = Math.round(s.bitrate * 1000);
  const rate = ['-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.5)}k`, '-bufsize', `${kbps * 2}k`];
  const q = String(QUALITY_VALUES[backend][codec][s.quality]);
  const preset = backend === 'cpu' ? PRESETS.cpu[codec][s.speed] : PRESETS[backend][s.speed];

  if (backend === 'cpu') {
    args.push('-preset', preset);
    if (!byBitrate) args.push('-crf', q);
    // SVT-AV1은 VBR에서 maxrate를 받지 않는다.
    else args.push(...(codec === 'av1' ? rate.slice(0, 2) : rate));
    if (codec === 'hevc') args.push('-x265-params', 'log-level=error');
  } else if (backend === 'nvenc') {
    args.push('-preset', preset, '-tune', 'hq', '-rc', 'vbr', '-spatial-aq', '1');
    args.push(...(byBitrate ? rate : ['-cq', q, '-b:v', '0']));
  } else if (backend === 'qsv') {
    args.push('-preset', preset);
    // 기본은 화질 고정(ICQ)이고, 드라이버가 지원하지 않으면 양자화 고정(CQP)을 쓴다. AV1은 CQP 척도가 0~255다.
    if (byBitrate) args.push(...rate);
    else if (s.qsvCqp) args.push('-q:v', codec === 'av1' ? String(Number(q) * 4) : q);
    else args.push('-global_quality', q);
  } else if (backend === 'amf') {
    args.push('-quality', preset);
    args.push(...(byBitrate ? ['-rc', 'vbr_peak', ...rate] : ['-rc', 'cqp', '-qp_i', q, '-qp_p', q]));
  }
  if (codec === 'hevc') args.push('-tag:v', 'hvc1');
  args.push('-g', String(Math.round(fps * 2)));
  return args;
}

/** QSV와 AMF는 nv12 입력이 기본이다. */
export const encoderPixelFormat = (backend) =>
  backend === 'qsv' || backend === 'amf' ? 'nv12' : 'yuv420p';

/** 비트레이트 모드에서 쓰는 권장 값(Mbps) */
export function suggestedBitrate(width, height, fps, codec) {
  const base = { h264: 0.1, hevc: 0.065, av1: 0.05 }[codec];
  const mbps = (width * height * Math.min(fps, 60) * base * (fps > 40 ? 0.8 : 1)) / 1e6;
  return Math.max(1, Math.round(mbps));
}

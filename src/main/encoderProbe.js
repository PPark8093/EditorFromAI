// 이 PC에서 실제로 동작하는 인코더를 찾는다. 짧은 영상을 직접 인코딩해 보고 판단한다.

import { BACKENDS, CODECS, encoderPixelFormat, videoEncoderArgs } from '../shared/encoders.js';
import { ffmpegPath, run } from './ffmpeg.js';

// 인텔 GPU가 여러 그래픽카드 중 몇 번째인지 PC마다 달라서 차례로 시도한다.
const QSV_DEVICES = [
  [],
  ...[0, 1, 2].map((i) => ['-init_hw_device', `qsv=qs:hw,child_device=${i},child_device_type=d3d11va`]),
];

// 내보낼 때와 같은 옵션으로 시험해야 드라이버가 거부하는 옵션까지 걸러낼 수 있다.
async function tryEncoder(codec, backend, deviceArgs, qsvCqp) {
  const settings = { codec, backend, rateMode: 'quality', quality: 'high', speed: 'balanced', bitrate: 8, qsvCqp };
  await run(
    ffmpegPath,
    [
      '-hide_banner', '-nostdin', '-v', 'error', ...deviceArgs,
      '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30', '-frames:v', '8',
      '-vf', `format=${encoderPixelFormat(backend)}`,
      ...videoEncoderArgs(settings, 30), '-f', 'null', '-',
    ],
    { timeout: 20000 },
  );
}

function explain(log = '') {
  if (/driver does not support the required nvenc api|minimum required nvidia driver/i.test(log)) {
    return '그래픽 드라이버가 오래됐어요. NVIDIA 드라이버를 업데이트해 주세요.';
  }
  if (/cannot load nvcuda|cannot load .*nvencodeapi|no capable devices|cuda_error_no_device/i.test(log)) {
    return 'NVIDIA 그래픽카드가 연결되어 있지 않거나 이 코덱을 지원하지 않아요.';
  }
  if (/error creating a mfx session|error initializing an internal mfx|no device available/i.test(log)) {
    return '인텔 그래픽카드를 찾지 못했어요.';
  }
  if (/amfrt|amf/i.test(log)) return 'AMD 그래픽카드를 찾지 못했어요.';
  return '이 PC에서는 쓸 수 없어요.';
}

async function probeBackend(backend) {
  const found = [];
  const devices = backend === 'qsv' && process.platform === 'win32' ? QSV_DEVICES : [[]];
  const modes = backend === 'qsv' ? [false, true] : [false];
  let attempts = devices.flatMap((deviceArgs) => modes.map((qsvCqp) => ({ deviceArgs, qsvCqp })));
  for (const { id: codec } of CODECS) {
    let result = null;
    for (const { deviceArgs, qsvCqp } of attempts) {
      try {
        await tryEncoder(codec, backend, deviceArgs, qsvCqp);
        result = { codec, backend, ok: true, deviceArgs, qsvCqp };
        // 한 번 찾은 장치를 다음 코덱에도 쓴다.
        attempts = modes.map((m) => ({ deviceArgs, qsvCqp: m }));
        break;
      } catch (e) {
        result ??= { codec, backend, ok: false, reason: explain(e.log), log: e.log };
      }
    }
    found.push(result);
    // H.264를 못 하는 GPU는 없으므로, 실패하면 장치가 없는 것으로 보고 나머지는 건너뛴다.
    if (codec === 'h264' && !result.ok && backend !== 'cpu') {
      return CODECS.map((c) => ({ ...result, codec: c.id }));
    }
  }
  return found;
}

let cache = null;

export function probeEncoders({ refresh = false } = {}) {
  if (refresh) cache = null;
  cache ??= Promise.all(BACKENDS.map((b) => probeBackend(b.id))).then((r) => r.flat());
  return cache;
}

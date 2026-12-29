# 함께 쓰는 오픈소스

| 이름 | 용도 | 라이선스 | 출처 |
| --- | --- | --- | --- |
| Electron, Chromium | 화면과 미리보기 | MIT, BSD 등 | https://github.com/electron/electron |
| FFmpeg 8.1 (BtbN gpl-shared 빌드) | 영상 읽기와 인코딩 | GPL v3 이상 | https://github.com/BtbN/FFmpeg-Builds, https://github.com/FFmpeg/FFmpeg/commit/945159fc5b |
| whisper.cpp 1.9.2 | 음성 인식 | MIT | https://github.com/ggml-org/whisper.cpp |
| Silero VAD 6.2 | 말이 있는 구간 찾기 | MIT | https://github.com/snakers4/silero-vad |
| Whisper large-v3-turbo 모델 (처음 쓸 때 내려받음) | 음성 인식 | MIT | https://huggingface.co/ggerganov/whisper.cpp |
| MCP TypeScript SDK 2.6 | AI 앱 연결 | Apache 2.0 | https://github.com/modelcontextprotocol/typescript-sdk |
| Pretendard 1.3.9 | 화면과 자막 글꼴 | SIL OFL 1.1 | https://github.com/orioncactus/pretendard |

FFmpeg는 별도 실행 파일로 함께 들어 있고, x264와 x265를 포함해 GPL이 적용돼요.
설치 파일을 다른 사람에게 배포하려면 GPL에 따라 FFmpeg의 소스 코드도 받을 수 있게 해야 해요.
라이선스 전문은 설치 폴더의 `resources/ffmpeg/LICENSE.txt`에 있어요.

import { readFile } from 'node:fs/promises';
import { SUPPORTED_LANGUAGES, type LanguageCode } from '@bolkhata/shared';

export interface SttInput {
  readonly language: LanguageCode;
  readonly audioBuffer?: Buffer;
  readonly audioPath?: string;
  readonly mimeType?: string;
  readonly mockTranscript?: string;
  readonly mockConfidence?: number;
}

export interface SttResult {
  readonly transcript: string;
  readonly confidence: number;
  readonly language: LanguageCode;
  readonly engine: string;
}

export interface SttAdapter {
  readonly name: string;
  transcribe(input: SttInput): Promise<SttResult>;
}

const DEFAULT_MOCK_TRANSCRIPTS: Record<LanguageCode, string> = {
  urd: 'احمد کے لیے پانچ ہزار روپے کا بل بنا دو',
  pan: 'احمد نے تن ہزار روپے دے دتے نیں',
  pbt: 'د احمد لپاره پنځه زره روپۍ بل جوړ کړه',
  snd: 'احمد کي پنج سؤ رپيا رعايت ڏيو',
  skr: 'احمد کنوں تری ہزار روپے مل گئے ہن',
  bal: 'احمد ءِ واستا پنچ ہزار کلدار بل جوڑ کن',
};

function findLanguageConfig(code: LanguageCode) {
  const cfg = SUPPORTED_LANGUAGES.find((l) => l.code === code);
  if (!cfg) {
    throw new Error(`Unsupported language code: ${code}`);
  }
  return cfg;
}

async function resolveAudioBuffer(input: SttInput): Promise<Buffer> {
  if (input.audioBuffer) {
    return input.audioBuffer;
  }
  if (input.audioPath) {
    return readFile(input.audioPath);
  }
  throw new Error('STT input requires either audioBuffer or audioPath');
}

export class MockSttAdapter implements SttAdapter {
  readonly name = 'mock-stt';

  async transcribe(input: SttInput): Promise<SttResult> {
    findLanguageConfig(input.language);
    const transcript =
      input.mockTranscript?.trim() || DEFAULT_MOCK_TRANSCRIPTS[input.language];
    const confidence = input.mockConfidence ?? 0.94;

    return {
      transcript,
      confidence,
      language: input.language,
      engine: this.name,
    };
  }
}

export interface GroqWhisperOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
}

export class GroqWhisperSttAdapter implements SttAdapter {
  readonly name = 'groq-whisper-large-v3-turbo';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GroqWhisperOptions) {
    if (!options.apiKey) {
      throw new Error('GroqWhisperSttAdapter requires an apiKey');
    }
    this.apiKey = options.apiKey;
    this.model = options.model ?? 'whisper-large-v3-turbo';
    this.endpoint =
      options.endpoint ?? 'https://api.groq.com/openai/v1/audio/transcriptions';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async transcribe(input: SttInput): Promise<SttResult> {
    const langCfg = findLanguageConfig(input.language);
    const buffer = await resolveAudioBuffer(input);
    const mimeType = input.mimeType ?? 'audio/webm';
    const ext = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('wav') ? 'wav' : 'webm';

    const formData = new FormData();
    formData.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), `voice.${ext}`);
    formData.append('model', this.model);
    formData.append('response_format', 'verbose_json');
    if (langCfg.whisperCode) {
      formData.append('language', langCfg.whisperCode);
    }

    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Groq Whisper STT failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    const data = (await response.json()) as {
      text?: string;
      segments?: Array<{ avg_logprob?: number }>;
    };

    const transcript = (data.text ?? '').trim();
    const avgLogprob =
      data.segments && data.segments.length > 0
        ? data.segments.reduce((sum, s) => sum + (s.avg_logprob ?? -0.2), 0) /
          data.segments.length
        : -0.15;
    const confidence = Math.max(0.1, Math.min(0.99, Math.exp(avgLogprob)));

    return {
      transcript,
      confidence: Number(confidence.toFixed(3)),
      language: input.language,
      engine: this.name,
    };
  }
}

export interface LocalMmsOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export class LocalMmsSttAdapter implements SttAdapter {
  readonly name = 'local-facebook-mms-1b-all';
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LocalMmsOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.LOCAL_AI_URL ?? 'http://localhost:8001').replace(
      /\/+$/,
      '',
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async transcribe(input: SttInput): Promise<SttResult> {
    const langCfg = findLanguageConfig(input.language);
    const buffer = await resolveAudioBuffer(input);
    const mimeType = input.mimeType ?? 'audio/wav';

    const formData = new FormData();
    formData.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), 'audio.wav');
    formData.append('language', langCfg.mmsCode);

    const response = await this.fetchImpl(`${this.baseUrl}/stt`, {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Local MMS STT failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    const data = (await response.json()) as {
      transcript?: string;
      confidence?: number;
      engine?: string;
    };

    return {
      transcript: (data.transcript ?? '').trim(),
      confidence: typeof data.confidence === 'number' ? data.confidence : 0.85,
      language: input.language,
      engine: data.engine ?? this.name,
    };
  }
}

export class RoutingSttAdapter implements SttAdapter {
  readonly name = 'routing-stt';

  constructor(
    private readonly whisperAdapter: SttAdapter,
    private readonly mmsAdapter: SttAdapter,
  ) {}

  async transcribe(input: SttInput): Promise<SttResult> {
    const langCfg = findLanguageConfig(input.language);
    if (langCfg.sttEngine === 'mms') {
      return this.mmsAdapter.transcribe(input);
    }
    return this.whisperAdapter.transcribe(input);
  }
}

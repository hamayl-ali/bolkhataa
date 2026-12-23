import { SUPPORTED_LANGUAGES, type LanguageCode } from '@bolkhata/shared';

export interface TranslateInput {
  readonly text: string;
  readonly sourceLanguage: LanguageCode;
}

export interface TranslateResult {
  readonly englishText: string;
  readonly engine: string;
}

export interface TranslateAdapter {
  readonly name: string;
  translateToEnglish(input: TranslateInput): Promise<TranslateResult>;
}

const MOCK_PHRASE_MAP: ReadonlyArray<[RegExp, string]> = [
  [
    /احمد کے لیے پانچ ہزار روپے کا بل بنا دو/,
    'Create an invoice for Ahmed for 5000 rupees',
  ],
  [
    /احمد نے تن ہزار روپے دے دتے نیں/,
    'Ahmed paid 3000 rupees',
  ],
  [
    /د احمد لپاره پنځه زره روپۍ بل جوړ کړه/,
    'Create an invoice for Ahmed for 5000 rupees',
  ],
  [
    /احمد کي پنج سؤ رپيا رعايت ڏيو/,
    'Give Ahmed 500 rupees discount on his last bill',
  ],
  [
    /احمد کنوں تری ہزار روپے مل گئے ہن/,
    'Received 3000 rupees payment from Ahmed',
  ],
  [
    /احمد ءِ واستا پنچ ہزار کلدار بل جوڑ کن/,
    'Create an invoice for Ahmed for 5000 rupees',
  ],
  [
    /آج کتنی سیل ہوئی/,
    'How much did I sell today?',
  ],
  [
    /کس کے پیسے باقی ہیں/,
    'Show pending dues',
  ],
];

export class MockTranslateAdapter implements TranslateAdapter {
  readonly name = 'mock-translate';

  async translateToEnglish(input: TranslateInput): Promise<TranslateResult> {
    const trimmed = input.text.trim();
    for (const [pattern, english] of MOCK_PHRASE_MAP) {
      if (pattern.test(trimmed)) {
        return { englishText: english, engine: this.name };
      }
    }

    return {
      englishText: trimmed,
      engine: this.name,
    };
  }
}

export interface LocalNllbOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export class LocalNllbTranslateAdapter implements TranslateAdapter {
  readonly name = 'local-nllb-200-distilled-600M';
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LocalNllbOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.LOCAL_AI_URL ?? 'http://localhost:8001').replace(
      /\/+$/,
      '',
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async translateToEnglish(input: TranslateInput): Promise<TranslateResult> {
    const langCfg = SUPPORTED_LANGUAGES.find((l) => l.code === input.sourceLanguage);
    const nllbSource = langCfg?.nllbCode ?? 'urd_Arab';

    const response = await this.fetchImpl(`${this.baseUrl}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: input.text,
        source_lang: nllbSource,
        target_lang: 'eng_Latn',
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Local NLLB translate failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    const data = (await response.json()) as { englishText?: string; translated_text?: string };
    const englishText = (data.englishText ?? data.translated_text ?? '').trim();

    return {
      englishText,
      engine: this.name,
    };
  }
}

export interface GroqTranslateOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
}

export class GroqLlmTranslateAdapter implements TranslateAdapter {
  readonly name = 'groq-llm-translate';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GroqTranslateOptions) {
    if (!options.apiKey) {
      throw new Error('GroqLlmTranslateAdapter requires an apiKey');
    }
    this.apiKey = options.apiKey;
    this.model = options.model ?? 'qwen/qwen3-32b';
    this.endpoint =
      options.endpoint ?? 'https://api.groq.com/openai/v1/chat/completions';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async translateToEnglish(input: TranslateInput): Promise<TranslateResult> {
    const langCfg = SUPPORTED_LANGUAGES.find((l) => l.code === input.sourceLanguage);
    const langLabel = langCfg ? `${langCfg.nameEn} (${langCfg.nativeName})` : input.sourceLanguage;

    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'You translate spoken Pakistani small-business voice commands into clear, concise English. Preserve all customer names, item names, quantities, phone numbers, self-corrections, and currency amounts accurately. Output ONLY the English translation with no commentary.',
          },
          {
            role: 'user',
            content: `Source language: ${langLabel}\nText: ${input.text}`,
          },
        ],
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Groq LLM translate failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const englishText = (data.choices?.[0]?.message?.content ?? '').trim();

    return {
      englishText,
      engine: `${this.name}:${this.model}`,
    };
  }
}

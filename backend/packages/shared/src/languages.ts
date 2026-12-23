export type LanguageCode = 'urd' | 'pan' | 'pbt' | 'snd' | 'skr' | 'bal';

export interface LanguageConfig {
  readonly code: LanguageCode;
  readonly nameEn: string;
  readonly nativeName: string;
  readonly dir: 'rtl' | 'ltr';
  readonly sttEngine: 'whisper' | 'mms';
  readonly whisperCode?: string;
  readonly mmsCode: string;
  readonly nllbCode?: string;
}

export const SUPPORTED_LANGUAGES: readonly LanguageConfig[] = [
  {
    code: 'urd',
    nameEn: 'Urdu',
    nativeName: 'اردو',
    dir: 'rtl',
    sttEngine: 'whisper',
    whisperCode: 'ur',
    mmsCode: 'urd',
    nllbCode: 'urd_Arab',
  },
  {
    code: 'pan',
    nameEn: 'Punjabi',
    nativeName: 'پنجابی',
    dir: 'rtl',
    sttEngine: 'whisper',
    whisperCode: 'pa',
    mmsCode: 'pan',
  },
  {
    code: 'pbt',
    nameEn: 'Pashto',
    nativeName: 'پښتو',
    dir: 'rtl',
    sttEngine: 'whisper',
    whisperCode: 'ps',
    mmsCode: 'pbt',
    nllbCode: 'pbt_Arab',
  },
  {
    code: 'snd',
    nameEn: 'Sindhi',
    nativeName: 'سنڌي',
    dir: 'rtl',
    sttEngine: 'whisper',
    whisperCode: 'sd',
    mmsCode: 'snd',
    nllbCode: 'snd_Arab',
  },
  {
    code: 'skr',
    nameEn: 'Saraiki',
    nativeName: 'سرائیکی',
    dir: 'rtl',
    sttEngine: 'mms',
    mmsCode: 'skr',
  },
  {
    code: 'bal',
    nameEn: 'Balochi',
    nativeName: 'بلوچی',
    dir: 'rtl',
    sttEngine: 'mms',
    mmsCode: 'bal',
  },
] as const;

export const LANGUAGE_CODES = SUPPORTED_LANGUAGES.map((l) => l.code) as [
  LanguageCode,
  ...LanguageCode[],
];

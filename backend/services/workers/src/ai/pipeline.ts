import {
  InterpretedCommandSchema,
  type InterpretedCommand,
  type LanguageCode,
} from '@bolkhata/shared';
import type { SttAdapter, SttInput } from './stt.adapter.js';
import type { TranslateAdapter } from './translate.adapter.js';
import type { NluAdapter } from './nlu.adapter.js';

export interface PipelineDependencies {
  readonly stt: SttAdapter;
  readonly translate: TranslateAdapter;
  readonly nlu: NluAdapter;
}

export interface PipelineValidationError {
  readonly code: 'UNSUPPORTED_ACTION' | 'SCHEMA_VALIDATION_FAILED';
  readonly issues: readonly string[];
}

export interface PipelineExecutionResult {
  readonly transcript: string;
  readonly englishText: string;
  readonly language: LanguageCode;
  readonly sttConfidence: number;
  readonly engines: {
    readonly stt: string;
    readonly translate: string;
    readonly nlu: string;
  };
  readonly interpreted: InterpretedCommand;
  readonly validationError?: PipelineValidationError;
  readonly stageTimingsMs: {
    readonly stt: number;
    readonly translate: number;
    readonly nlu: number;
    readonly validate: number;
    readonly total: number;
  };
}

const KNOWN_ACTION_TYPES = new Set([
  'CREATE_INVOICE',
  'RECORD_PAYMENT',
  'APPLY_DISCOUNT',
  'UPSERT_STOCK',
  'ADD_CUSTOMER',
  'SEND_REMINDER',
  'QUERY_SALES_SUMMARY',
  'QUERY_PENDING_DUES',
  'QUERY_BEST_CUSTOMER',
  'QUERY_STOCK_STATUS',
]);

function containsUnknownActionType(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== 'object') return false;
  const actions = (candidate as { actions?: unknown }).actions;
  if (!Array.isArray(actions)) return false;
  return actions.some(
    (action) =>
      action &&
      typeof action === 'object' &&
      typeof (action as { type?: unknown }).type === 'string' &&
      !KNOWN_ACTION_TYPES.has((action as { type: string }).type),
  );
}

export class VoiceAiPipeline {
  constructor(private readonly deps: PipelineDependencies) {}

  async execute(input: SttInput): Promise<PipelineExecutionResult> {
    const totalStart = performance.now();

    // Stage A: Speech-to-Text
    const sttStart = performance.now();
    const sttResult = await this.deps.stt.transcribe(input);
    const sttMs = Math.round(performance.now() - sttStart);

    // Stage B: Translation to English
    const translateStart = performance.now();
    const translateResult = await this.deps.translate.translateToEnglish({
      text: sttResult.transcript,
      sourceLanguage: sttResult.language,
    });
    const translateMs = Math.round(performance.now() - translateStart);

    // Stage C: Structured Intent & Entity Understanding (raw candidate)
    const nluStart = performance.now();
    let rawCandidate: unknown;
    let nluParseFailed = false;
    try {
      rawCandidate = await this.deps.nlu.parseIntent({
        englishText: translateResult.englishText,
        originalTranscript: sttResult.transcript,
        language: sttResult.language,
        sttConfidence: sttResult.confidence,
      });
    } catch (err) {
      nluParseFailed = true;
      rawCandidate = {
        __parseError: err instanceof Error ? err.message : String(err),
      };
    }
    const nluMs = Math.round(performance.now() - nluStart);

    // Stage D: Strict Schema Validation (Deterministic Gate)
    const validateStart = performance.now();
    const parsed = InterpretedCommandSchema.safeParse(rawCandidate);
    const validateMs = Math.round(performance.now() - validateStart);
    const totalMs = Math.round(performance.now() - totalStart);

    if (parsed.success) {
      return {
        transcript: sttResult.transcript,
        englishText: translateResult.englishText,
        language: sttResult.language,
        sttConfidence: sttResult.confidence,
        engines: {
          stt: sttResult.engine,
          translate: translateResult.engine,
          nlu: this.deps.nlu.name,
        },
        interpreted: parsed.data,
        stageTimingsMs: {
          stt: sttMs,
          translate: translateMs,
          nlu: nluMs,
          validate: validateMs,
          total: totalMs,
        },
      };
    }

    const issues = nluParseFailed
      ? [String((rawCandidate as { __parseError?: string }).__parseError ?? 'Invalid NLU output')]
      : parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);

    const hasUnknownAction = containsUnknownActionType(rawCandidate);

    const safeFallback: InterpretedCommand = hasUnknownAction
      ? InterpretedCommandSchema.parse({
          status: 'unsupported',
          confidence: 0,
          actions: [],
          unsupportedReason: 'I cannot do this yet',
        })
      : InterpretedCommandSchema.parse({
          status: 'needs_clarification',
          confidence: 0,
          actions: [],
          clarificationQuestion:
            'I could not understand all details clearly. Please repeat your command.',
        });

    return {
      transcript: sttResult.transcript,
      englishText: translateResult.englishText,
      language: sttResult.language,
      sttConfidence: sttResult.confidence,
      engines: {
        stt: sttResult.engine,
        translate: translateResult.engine,
        nlu: this.deps.nlu.name,
      },
      interpreted: safeFallback,
      validationError: {
        code: hasUnknownAction ? 'UNSUPPORTED_ACTION' : 'SCHEMA_VALIDATION_FAILED',
        issues,
      },
      stageTimingsMs: {
        stt: sttMs,
        translate: translateMs,
        nlu: nluMs,
        validate: validateMs,
        total: totalMs,
      },
    };
  }
}

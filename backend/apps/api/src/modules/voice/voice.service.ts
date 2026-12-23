import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import {
  InterpretedCommandSchema,
  KAFKA_TOPICS,
  type InterpretedCommand,
  type KafkaEventEnvelope,
  type LanguageCode,
} from '@bolkhata/shared';
import type { AuthenticatedUser } from '../../core/middleware/auth.js';
import type { RealtimeEmitter } from '../../realtime/socket.js';
import {
  ActionExecutorService,
  hasMutatingActions,
  type ActionExecutionContext,
} from '../actions/action-executor.service.js';
import { AuditService } from '../audit/audit.service.js';
import { deleteAudioFile } from './audio.storage.js';
import {
  CONFIRMATION_WINDOW_MS,
  PendingActionModel,
  type DisambiguationCandidate,
  type PendingActionDocument,
  type PendingActionStatus,
} from './pending-action.model.js';

export interface VoiceCommandReceivedPayload {
  readonly commandId: string;
  readonly language: LanguageCode;
  readonly audioPath?: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface CommandConfirmedPayload {
  readonly commandId: string;
  readonly selectedCustomerId?: string;
  readonly interpretedCommand: InterpretedCommand;
}

export interface VoiceEventPublisher {
  isAvailable(): boolean;
  publishVoiceCommandReceived(
    event: KafkaEventEnvelope<VoiceCommandReceivedPayload>,
  ): Promise<void>;
  publishCommandConfirmed(
    event: KafkaEventEnvelope<CommandConfirmedPayload>,
  ): Promise<void>;
}

export interface MockInterpretationResult {
  readonly englishText: string;
  readonly interpretedCommand: InterpretedCommand;
}

export type VoiceInterpreterFn = (
  transcript: string,
  language: LanguageCode,
) => Promise<MockInterpretationResult> | MockInterpretationResult;

export interface PendingActionRecord {
  readonly id: string;
  readonly commandId: string;
  readonly tenantId: string;
  readonly requestId: string;
  readonly language: LanguageCode;
  readonly transcript: string;
  readonly englishText: string;
  readonly didYouMean?: string;
  readonly confidence: number;
  readonly status: PendingActionStatus;
  readonly interpretedCommand?: InterpretedCommand;
  readonly disambiguationCandidates?: DisambiguationCandidate[];
  readonly executionResult?: unknown;
  readonly errorMessage?: string;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class VoiceServiceError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceServiceError';
  }
}

export interface VoiceServiceOptions {
  readonly aiMode?: 'mock' | 'groq' | 'local';
  readonly inlineFallback?: boolean;
  readonly executionMode?: 'direct' | 'kafka';
  readonly confirmationWindowMs?: number;
  readonly actionExecutor?: ActionExecutorService;
  readonly auditService?: AuditService;
  readonly realtime?: RealtimeEmitter;
  readonly publisher?: VoiceEventPublisher;
  readonly interpreter?: VoiceInterpreterFn;
}

function toPendingActionRecord(doc: PendingActionDocument): PendingActionRecord {
  return {
    id: String(doc._id),
    commandId: doc.commandId,
    tenantId: doc.tenantId,
    requestId: doc.requestId,
    language: doc.language,
    transcript: doc.transcript,
    englishText: doc.englishText,
    didYouMean: doc.didYouMean,
    confidence: doc.confidence,
    status: doc.status,
    interpretedCommand: doc.interpretedCommand,
    disambiguationCandidates: doc.disambiguationCandidates,
    executionResult: doc.executionResult,
    errorMessage: doc.errorMessage,
    expiresAt: doc.expiresAt.toISOString(),
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

/**
 * Deterministic mock interpreter for Urdu, Roman Urdu, and English commands.
 * Allows end-to-end demo & testing of confirm -> execute without GPU or internet.
 */
export function defaultMockInterpreter(
  transcript: string,
  _language: LanguageCode,
): MockInterpretationResult {
  const trimmed = transcript.trim();
  const lower = trimmed.toLowerCase();

  // Read-only sales summary query
  if (lower.includes('sales summary') || lower.includes('sale') || lower.includes('سیل')) {
    const period = lower.includes('month') || lower.includes('ماہ')
      ? 'month'
      : lower.includes('week') || lower.includes('ہفت')
        ? 'week'
        : 'today';
    return {
      englishText: `Show ${period} sales summary`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.94,
        actions: [{ type: 'QUERY_SALES_SUMMARY', period }],
      }),
    };
  }

  // Read-only best customer query
  if (lower.includes('best customer') || lower.includes('top customer') || lower.includes('بہترین گاہک')) {
    const period = lower.includes('week') || lower.includes('ہفت')
      ? 'week'
      : lower.includes('all')
        ? 'all'
        : 'month';
    return {
      englishText: `Show best customer for ${period}`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.92,
        actions: [{ type: 'QUERY_BEST_CUSTOMER', period }],
      }),
    };
  }

  // Read-only pending dues query
  if (
    lower.includes('pending dues') ||
    lower.includes('who owes') ||
    lower.includes('udhaar') ||
    lower.includes('ادھار') ||
    lower.includes('بقایا')
  ) {
    return {
      englishText: 'Show pending customer dues',
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.92,
        actions: [{ type: 'QUERY_PENDING_DUES' }],
      }),
    };
  }

  // Read-only stock status query
  if (lower.includes('stock status') || lower.includes('low stock') || lower.includes('check stock')) {
    return {
      englishText: 'Show current stock status',
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.91,
        actions: [{ type: 'QUERY_STOCK_STATUS' }],
      }),
    };
  }

  // Add new customer (phone number present)
  const phoneMatch = trimmed.match(/(\+?92[-\s]?3\d{2}[-\s]?\d{7}|03\d{2}[-\s]?\d{7})/);
  if (
    phoneMatch &&
    (lower.includes('customer') || lower.includes('گاہک') || lower.includes('add '))
  ) {
    const custNameMatch =
      trimmed.match(/(?:customer|گاہک)[,\s]+([A-Za-z\u0600-\u06FF]+(?:\s+[A-Za-z\u0600-\u06FF]+)?)/i) ??
      trimmed.match(/add\s+([A-Za-z\u0600-\u06FF]+)/i);
    const newCustName = custNameMatch?.[1]?.trim() || 'New Customer';
    return {
      englishText: `Add customer ${newCustName} (${phoneMatch[1]})`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.94,
        actions: [{ type: 'ADD_CUSTOMER', name: newCustName, phone: phoneMatch[1] }],
      }),
    };
  }

  // Stock update / upsert (e.g. "Put 15 kilos of ghee in stock", "Add 50 packets of tea at Rs. 400", "سٹاک میں 15 کلوں گھی ڈال دوں")
  const hasStockCue =
    lower.includes('stock') ||
    lower.includes('inventory') ||
    lower.includes('سٹاک') ||
    lower.includes('اسٹاک') ||
    lower.includes('گودام') ||
    /(?:add|put|restock|update|ڈال|شامل)\b/i.test(trimmed);

  const unitMatch = trimmed.match(
    /\b(kg|kgs|kilo|kilos|kilogram|kilograms|bag|bags|packet|packets|box|boxes|liter|liters|litre|litres|piece|pieces|pcs|dozen|کلو|کلوں|بوری|بوریاں|پیکٹ)\b/i,
  );

  if (hasStockCue && (unitMatch || lower.includes('stock') || lower.includes('سٹاک') || lower.includes('اسٹاک'))) {
    const nums = Array.from(trimmed.matchAll(/(\d+(?:\.\d+)?)/g)).map((m) => Number(m[1]));
    const qty = nums[0];
    const priceMatch = trimmed.match(/(?:at|rs\.?|pkr|@|روپے)\s*(\d+(?:\.\d+)?)/i);
    const unitPrice = priceMatch ? Number(priceMatch[1]) : nums[1];

    if (!qty || qty <= 0) {
      return {
        englishText: trimmed,
        interpretedCommand: InterpretedCommandSchema.parse({
          status: 'needs_clarification',
          confidence: 0.55,
          actions: [],
          clarificationQuestion: 'Please specify the stock quantity and item name.',
        }),
      };
    }

    const rawUnit = unitMatch?.[1]?.toLowerCase() ?? 'pcs';
    const unit =
      rawUnit.startsWith('kilo') || rawUnit.startsWith('kg') || rawUnit.includes('کلو')
        ? 'kg'
        : rawUnit.startsWith('bag') || rawUnit.includes('بوری')
          ? 'bags'
          : rawUnit.startsWith('packet') || rawUnit.includes('پیکٹ')
            ? 'packets'
            : rawUnit.startsWith('box')
              ? 'boxes'
              : rawUnit.startsWith('lit')
                ? 'liters'
                : 'pcs';

    const itemMatchEn =
      trimmed.match(
        /\b(?:kilos?|kgs?|kilograms?|bags?|packets?|boxes?|liters?|litres?|pieces?|pcs)\s+(?:of\s+)?([A-Za-z][A-Za-z\s]{1,30}?)(?:\s+(?:in|to|into|at|for|stock|inventory)\b|$)/i,
      ) ??
      trimmed.match(
        /\b(?:add|put|restock)\s+\d+(?:\.\d+)?\s+([A-Za-z][A-Za-z\s]{1,30}?)(?:\s+(?:in|to|into|at|for|stock)\b|$)/i,
      );
    const itemMatchUr = trimmed.match(/(?:کلو|کلوں|بوری|پیکٹ)\s+([\u0600-\u06FF]+)/);
    const itemName = (itemMatchEn?.[1] ?? itemMatchUr?.[1] ?? 'Stock Item').trim();
    const isRemove = /\b(remove|subtract|deduct|sold|minus|نکال|کم)\b/i.test(trimmed);
    const quantityDelta = isRemove ? -qty : qty;

    return {
      englishText: `${isRemove ? 'Remove' : 'Add'} ${qty} ${unit} of ${itemName} ${isRemove ? 'from' : 'to'} stock${unitPrice ? ` at PKR ${unitPrice}` : ''}`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.94,
        actions: [
          {
            type: 'UPSERT_STOCK',
            itemName,
            quantityDelta,
            ...(unitPrice && unitPrice > 0 ? { unitPrice } : {}),
            unit,
          },
        ],
      }),
    };
  }

  // Extract first positive number for monetary / stock commands
  const amountMatch = trimmed.match(/(\d+(?:\.\d+)?)/);
  const amount = amountMatch ? Number(amountMatch[1]) : undefined;

  // Extract customer name (capitalized word or word before "ne"/"ke"/"ka" or after "for"/"from")
  const nameMatch =
    trimmed.match(/(?:for|from|to)\s+([A-Za-z\u0600-\u06FF]+(?:\s+[A-Za-z\u0600-\u06FF]+)?)/i) ??
    trimmed.match(/^([A-Za-z\u0600-\u06FF]+)\s+(?:ne|ke|ka|ko|نے|کے|کا|کو)\b/i);
  const customerName = nameMatch?.[1]?.trim();

  // Payment recording
  if (
    lower.includes('payment') ||
    lower.includes('paid') ||
    lower.includes('diye') ||
    lower.includes('جمع') ||
    lower.includes('وصول')
  ) {
    if (!amount || !customerName) {
      return {
        englishText: trimmed,
        interpretedCommand: InterpretedCommandSchema.parse({
          status: 'needs_clarification',
          confidence: 0.55,
          actions: [],
          clarificationQuestion: 'Please specify the customer name and payment amount.',
        }),
      };
    }

    return {
      englishText: `Record payment of PKR ${amount} from ${customerName}`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.95,
        actions: [
          {
            type: 'RECORD_PAYMENT',
            customerName,
            amount,
          },
        ],
      }),
    };
  }

  // Discount application
  if (lower.includes('discount') || lower.includes('رعایت')) {
    if (!amount || !customerName) {
      return {
        englishText: trimmed,
        interpretedCommand: InterpretedCommandSchema.parse({
          status: 'needs_clarification',
          confidence: 0.55,
          actions: [],
          clarificationQuestion: 'Please specify the customer name and discount amount.',
        }),
      };
    }

    return {
      englishText: `Apply PKR ${amount} discount for ${customerName}`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.93,
        actions: [
          {
            type: 'APPLY_DISCOUNT',
            customerName,
            amount,
          },
        ],
      }),
    };
  }

  // Invoice / bill creation
  if (
    lower.includes('invoice') ||
    lower.includes('bill') ||
    lower.includes('بل') ||
    lower.includes('رسید')
  ) {
    if (!amount || !customerName) {
      return {
        englishText: trimmed,
        interpretedCommand: InterpretedCommandSchema.parse({
          status: 'needs_clarification',
          confidence: 0.52,
          actions: [],
          clarificationQuestion: 'Please specify both customer name and bill amount.',
        }),
      };
    }

    return {
      englishText: `Create invoice of PKR ${amount} for ${customerName}`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.96,
        actions: [
          {
            type: 'CREATE_INVOICE',
            customerName,
            items: [{ name: 'General Items', quantity: 1, unitPrice: amount }],
            totalAmount: amount,
          },
        ],
      }),
    };
  }

  // Reminder
  if (lower.includes('reminder') || lower.includes('یاددہانی')) {
    if (!customerName) {
      return {
        englishText: trimmed,
        interpretedCommand: InterpretedCommandSchema.parse({
          status: 'needs_clarification',
          confidence: 0.5,
          actions: [],
          clarificationQuestion: 'Which customer should receive the payment reminder?',
        }),
      };
    }

    return {
      englishText: `Send payment reminder to ${customerName}`,
      interpretedCommand: InterpretedCommandSchema.parse({
        status: 'ready',
        confidence: 0.9,
        actions: [{ type: 'SEND_REMINDER', customerName }],
      }),
    };
  }

  return {
    englishText: trimmed,
    interpretedCommand: InterpretedCommandSchema.parse({
      status: 'unsupported',
      confidence: 0.2,
      actions: [],
      unsupportedReason: 'Command does not match a supported BolKhata bookkeeping action.',
    }),
  };
}

export class VoiceService {
  private readonly aiMode: 'mock' | 'groq' | 'local';
  private readonly inlineFallback: boolean;
  private readonly executionMode: 'direct' | 'kafka';
  private readonly confirmationWindowMs: number;
  private readonly actionExecutor: ActionExecutorService;
  private readonly auditService: AuditService;
  private readonly realtime?: RealtimeEmitter;
  private readonly publisher?: VoiceEventPublisher;
  private readonly interpreter: VoiceInterpreterFn;

  constructor(options: VoiceServiceOptions = {}) {
    this.aiMode = options.aiMode ?? ((process.env.AI_MODE as 'mock' | 'groq' | 'local') || 'mock');
    this.inlineFallback = options.inlineFallback ?? false;
    this.executionMode = options.executionMode ?? 'direct';
    this.confirmationWindowMs = options.confirmationWindowMs ?? CONFIRMATION_WINDOW_MS;
    this.actionExecutor = options.actionExecutor ?? new ActionExecutorService();
    this.auditService = options.auditService ?? new AuditService();
    this.realtime = options.realtime;
    this.publisher = options.publisher;
    this.interpreter = options.interpreter ?? defaultMockInterpreter;
  }

  async handleAudioUpload(params: {
    readonly file: Express.Multer.File;
    readonly language: LanguageCode;
    readonly transcriptHint?: string;
    readonly requestId: string;
    readonly user: AuthenticatedUser;
  }): Promise<PendingActionRecord> {
    const { file, language, transcriptHint, requestId, user } = params;
    const useLocalDirect = this.aiMode === 'local' && !this.publisher;
    const useGroqDirect = this.aiMode === 'groq' && !this.publisher;
    const useInlineMock = this.aiMode === 'mock' || this.inlineFallback;

    if (useGroqDirect) {
      const apiKey = process.env.GROQ_API_KEY?.trim();
      if (!apiKey) {
        await deleteAudioFile(file.path);
        throw new VoiceServiceError(
          503,
          'GROQ_KEY_MISSING',
          'GROQ_API_KEY is not configured on the API server.',
        );
      }

      const whisperLangMap: Partial<Record<LanguageCode, string>> = {
        urd: 'ur',
        pan: 'pa',
        pbt: 'ps',
        snd: 'sd',
        skr: 'ur',
        bal: 'ur',
      };

      try {
        const audioBytes = file.buffer ?? (file.path ? await fs.readFile(file.path) : undefined);
        if (!audioBytes || audioBytes.length === 0) {
          throw new VoiceServiceError(400, 'EMPTY_AUDIO', 'Uploaded audio file is empty');
        }

        const sttModel = process.env.GROQ_STT_MODEL?.trim() || 'whisper-large-v3-turbo';
        const form = new FormData();
        form.append(
          'file',
          new Blob([new Uint8Array(audioBytes)], { type: file.mimetype || 'audio/webm' }),
          file.originalname || 'command.webm',
        );
        form.append('model', sttModel);
        const whisperLang = whisperLangMap[language];
        if (whisperLang) {
          form.append('language', whisperLang);
        }

        const sttRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
        });
        if (!sttRes.ok) {
          const detail = await sttRes.text();
          throw new VoiceServiceError(
            502,
            'STT_FAILED',
            `Groq Whisper transcription failed (${sttRes.status}): ${detail.slice(0, 180)}`,
          );
        }

        const sttData = (await sttRes.json()) as { text?: string };
        const transcript = (sttData.text ?? '').trim();
        if (!transcript) {
          throw new VoiceServiceError(
            422,
            'UNCLEAR_AUDIO',
            'Could not hear any speech clearly. Please tap the orb and speak again.',
          );
        }

        let englishText = transcript;
        const rawResult = await this.interpreter(transcript, language);
        let interpreted = InterpretedCommandSchema.parse(rawResult.interpretedCommand);
        let didYouMean: string | undefined;

        if (interpreted.status !== 'ready' || interpreted.confidence < 0.75) {
          const rescued = await this.rescueWithGroqLlm({
            transcript,
            englishText,
            language,
          });
          if (rescued) {
            interpreted = rescued.interpretedCommand;
            didYouMean = rescued.didYouMean;
            if (rescued.englishText) {
              englishText = rescued.englishText;
            }
          }
        }

        const commandId = randomUUID();
        const ctx: ActionExecutionContext = {
          tenantId: user.tenantId,
          userId: user.userId,
          requestId,
          commandId,
        };
        const disambiguationCandidates =
          interpreted.status === 'ready'
            ? await this.actionExecutor.findDisambiguationCandidates(interpreted.actions, ctx)
            : undefined;

        const initialStatus: PendingActionStatus =
          interpreted.status === 'ready'
            ? 'ready_to_confirm'
            : interpreted.status === 'needs_clarification'
              ? 'needs_clarification'
              : 'unsupported';

        const pending = await PendingActionModel.create({
          commandId,
          requestId,
          language,
          transcript,
          englishText,
          didYouMean,
          confidence: interpreted.confidence,
          status: initialStatus,
          interpretedCommand: interpreted,
          disambiguationCandidates,
          expiresAt: new Date(Date.now() + this.confirmationWindowMs),
        });

        // Read-only queries (sales report, pending dues, stock check, best customer) execute immediately
        if (
          interpreted.status === 'ready' &&
          !hasMutatingActions(interpreted.actions) &&
          (!disambiguationCandidates || disambiguationCandidates.length <= 1)
        ) {
          const executionResult = await this.actionExecutor.executeActions(
            interpreted.actions,
            ctx,
            { confirmed: false },
          );
          pending.status = 'executed';
          pending.executionResult = executionResult;
          await pending.save();

          this.realtime?.emitCommandStatus(user.tenantId, {
            commandId,
            status: 'done',
            requestId,
            data: executionResult,
          });
          return toPendingActionRecord(pending);
        }

        this.realtime?.emitCommandStatus(user.tenantId, {
          commandId,
          status: initialStatus === 'ready_to_confirm' ? 'ready_to_confirm' : 'done',
          requestId,
          data: toPendingActionRecord(pending),
        });

        return toPendingActionRecord(pending);
      } finally {
        await deleteAudioFile(file.path);
      }
    }

    if (useLocalDirect) {
      const localAiUrl = (process.env.LOCAL_AI_URL ?? 'http://localhost:8001').replace(/\/+$/, '');
      const nllbMap: Partial<Record<LanguageCode, string>> = {
        urd: 'urd_Arab',
        pbt: 'pbt_Arab',
        snd: 'snd_Arab',
      };

      try {
        const audioBytes = file.buffer ?? (file.path ? await fs.readFile(file.path) : undefined);
        if (!audioBytes || audioBytes.length === 0) {
          throw new VoiceServiceError(400, 'EMPTY_AUDIO', 'Uploaded audio file is empty');
        }

        const form = new FormData();
        form.append(
          'file',
          new Blob([new Uint8Array(audioBytes)], { type: file.mimetype || 'audio/webm' }),
          file.originalname || 'command.webm',
        );
        form.append('language', language);

        const sttRes = await fetch(`${localAiUrl}/stt`, { method: 'POST', body: form });
        if (!sttRes.ok) {
          const detail = await sttRes.text();
          throw new VoiceServiceError(
            502,
            'STT_FAILED',
            `Local AI transcription failed (${sttRes.status}): ${detail.slice(0, 180)}`,
          );
        }

        const sttData = (await sttRes.json()) as { transcript?: string; confidence?: number };
        const transcript = (sttData.transcript ?? '').trim();
        if (!transcript) {
          throw new VoiceServiceError(
            422,
            'UNCLEAR_AUDIO',
            'Could not hear any speech clearly. Please tap the orb and speak again.',
          );
        }

        let englishText = transcript;
        const nllbCode = nllbMap[language];
        if (nllbCode) {
          try {
            const trRes = await fetch(`${localAiUrl}/translate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: transcript,
                source_lang: nllbCode,
                target_lang: 'eng_Latn',
              }),
            });
            if (trRes.ok) {
              const trData = (await trRes.json()) as { englishText?: string };
              if (trData.englishText?.trim()) {
                englishText = trData.englishText.trim();
              }
            }
          } catch {
            // Fall back to interpreting native transcript directly
          }
        }

        const rawResult = await this.interpreter(englishText, language);
        let interpreted = InterpretedCommandSchema.parse(rawResult.interpretedCommand);
        let didYouMean: string | undefined;

        // Tier-2 Groq multilingual LLM rescue: ONLY triggers when Tier-1 failed or had low confidence
        if (interpreted.status !== 'ready' || interpreted.confidence < 0.75) {
          const rescued = await this.rescueWithGroqLlm({
            transcript,
            englishText,
            language,
          });
          if (rescued) {
            interpreted = rescued.interpretedCommand;
            didYouMean = rescued.didYouMean;
            if (rescued.englishText) {
              englishText = rescued.englishText;
            }
          }
        }

        const commandId = randomUUID();
        const ctx: ActionExecutionContext = {
          tenantId: user.tenantId,
          userId: user.userId,
          requestId,
          commandId,
        };
        const disambiguationCandidates =
          interpreted.status === 'ready'
            ? await this.actionExecutor.findDisambiguationCandidates(interpreted.actions, ctx)
            : undefined;

        const initialStatus: PendingActionStatus =
          interpreted.status === 'ready'
            ? 'ready_to_confirm'
            : interpreted.status === 'needs_clarification'
              ? 'needs_clarification'
              : 'unsupported';

        const pending = await PendingActionModel.create({
          commandId,
          requestId,
          language,
          transcript,
          englishText,
          didYouMean,
          confidence: sttData.confidence ?? interpreted.confidence,
          status: initialStatus,
          interpretedCommand: interpreted,
          disambiguationCandidates,
          expiresAt: new Date(Date.now() + this.confirmationWindowMs),
        });

        this.realtime?.emitCommandStatus(user.tenantId, {
          commandId,
          status: initialStatus === 'ready_to_confirm' ? 'ready_to_confirm' : 'done',
          requestId,
          data: toPendingActionRecord(pending),
        });

        return toPendingActionRecord(pending);
      } finally {
        await deleteAudioFile(file.path);
      }
    }

    if (!useInlineMock) {
      if (!this.publisher || !this.publisher.isAvailable()) {
        await deleteAudioFile(file.path);
        throw new VoiceServiceError(
          503,
          'PIPELINE_UNAVAILABLE',
          'Voice processing pipeline is temporarily unavailable. Please try again later.',
        );
      }

      const commandId = randomUUID();
      const pending = await PendingActionModel.create({
        commandId,
        requestId,
        language,
        transcript: '',
        englishText: '',
        confidence: 0,
        status: 'listening',
        expiresAt: new Date(Date.now() + this.confirmationWindowMs),
      });

      this.realtime?.emitCommandStatus(user.tenantId, {
        commandId,
        status: 'listening',
        requestId,
        message: 'Audio received, queued for transcription',
      });

      try {
        await this.publisher.publishVoiceCommandReceived({
          eventId: randomUUID(),
          eventType: KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
          tenantId: user.tenantId,
          requestId,
          occurredAt: new Date().toISOString(),
          payload: {
            commandId,
            language,
            audioPath: file.path,
            mimeType: file.mimetype,
            sizeBytes: file.size,
          },
        });
      } catch {
        await deleteAudioFile(file.path);
        pending.status = 'failed';
        pending.errorMessage = 'Failed to publish voice command to pipeline';
        await pending.save();
        this.realtime?.emitCommandStatus(user.tenantId, {
          commandId,
          status: 'failed',
          requestId,
          message: 'Voice processing pipeline is temporarily unavailable',
        });
        throw new VoiceServiceError(
          503,
          'PIPELINE_UNAVAILABLE',
          'Voice processing pipeline is temporarily unavailable. Please try again later.',
        );
      }

      await this.auditService.record({
        eventType: 'voice.audio.received',
        requestId,
        actorRole: user.role,
        summary: `Voice audio uploaded (${language})`,
        metadata: { commandId, language, mimeType: file.mimetype, sizeBytes: file.size },
      });

      return toPendingActionRecord(pending);
    }

    // Mock / inline fallback path: interpret and delete raw audio immediately after Stage A
    try {
      const transcript =
        transcriptHint && transcriptHint.trim().length > 0
          ? transcriptHint.trim()
          : 'Create invoice for Ali 500';
      return await this.submitMockCommand({
        transcript,
        language,
        requestId,
        user,
      });
    } finally {
      await deleteAudioFile(file.path);
    }
  }

  async submitMockCommand(params: {
    readonly transcript: string;
    readonly language: LanguageCode;
    readonly requestId: string;
    readonly user: AuthenticatedUser;
  }): Promise<PendingActionRecord> {
    const { transcript, language, requestId, user } = params;
    const commandId = randomUUID();

    this.realtime?.emitCommandStatus(user.tenantId, {
      commandId,
      status: 'understanding',
      requestId,
      message: 'Interpreting voice command',
    });

    const rawResult = await this.interpreter(transcript, language);
    let interpreted = InterpretedCommandSchema.parse(rawResult.interpretedCommand);
    let englishText = rawResult.englishText;
    let didYouMean: string | undefined;

    if (
      process.env.NODE_ENV !== 'test' &&
      (interpreted.status !== 'ready' || interpreted.confidence < 0.75)
    ) {
      const rescued = await this.rescueWithGroqLlm({
        transcript,
        englishText,
        language,
      });
      if (rescued) {
        interpreted = rescued.interpretedCommand;
        didYouMean = rescued.didYouMean;
        if (rescued.englishText) {
          englishText = rescued.englishText;
        }
      }
    }

    const ctx: ActionExecutionContext = {
      tenantId: user.tenantId,
      userId: user.userId,
      requestId,
      commandId,
    };

    const disambiguationCandidates =
      interpreted.status === 'ready'
        ? await this.actionExecutor.findDisambiguationCandidates(interpreted.actions, ctx)
        : undefined;

    let initialStatus: PendingActionStatus;
    if (interpreted.status === 'ready') {
      initialStatus = 'ready_to_confirm';
    } else if (interpreted.status === 'needs_clarification') {
      initialStatus = 'needs_clarification';
    } else {
      initialStatus = 'unsupported';
    }

    const pending = await PendingActionModel.create({
      commandId,
      requestId,
      language,
      transcript,
      englishText,
      didYouMean,
      confidence: interpreted.confidence,
      status: initialStatus,
      interpretedCommand: interpreted,
      disambiguationCandidates,
      expiresAt: new Date(Date.now() + this.confirmationWindowMs),
    });

    await this.auditService.record({
      eventType: 'voice.command.interpreted',
      requestId,
      actorRole: user.role,
      summary: `Interpreted voice command (${initialStatus})`,
      metadata: {
        commandId,
        language,
        status: initialStatus,
        confidence: interpreted.confidence,
        actionTypes: interpreted.actions.map((a) => a.type),
      },
    });

    // Read-only queries may execute immediately without confirmation if no disambiguation is needed
    if (
      interpreted.status === 'ready' &&
      !hasMutatingActions(interpreted.actions) &&
      (!disambiguationCandidates || disambiguationCandidates.length <= 1)
    ) {
      const executionResult = await this.actionExecutor.executeActions(
        interpreted.actions,
        ctx,
        { confirmed: false },
      );

      pending.status = 'executed';
      pending.executionResult = executionResult;
      await pending.save();

      await this.auditService.record({
        eventType: 'voice.command.executed',
        requestId,
        actorRole: user.role,
        summary: `Executed read-only query command (${commandId})`,
        metadata: {
          commandId,
          actionTypes: interpreted.actions.map((a) => a.type),
          executedCount: executionResult.executedCount,
        },
      });

      this.realtime?.emitCommandStatus(user.tenantId, {
        commandId,
        status: 'done',
        requestId,
        data: executionResult,
      });

      return toPendingActionRecord(pending);
    }

    if (initialStatus === 'ready_to_confirm') {
      this.realtime?.emitCommandStatus(user.tenantId, {
        commandId,
        status: 'ready_to_confirm',
        requestId,
        data: {
          englishText: pending.englishText,
          interpretedCommand: interpreted,
          disambiguationCandidates,
          expiresAt: pending.expiresAt.toISOString(),
        },
      });
    }

    return toPendingActionRecord(pending);
  }

  async listCommands(options: {
    readonly limit?: number;
    readonly status?: PendingActionStatus;
  } = {}): Promise<PendingActionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const filter: Record<string, unknown> = {};
    if (options.status) {
      filter.status = options.status;
    }

    const docs = await PendingActionModel.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .exec();

    return docs.map(toPendingActionRecord);
  }

  async getCommand(commandId: string): Promise<PendingActionRecord> {
    const doc = await PendingActionModel.findOne({ commandId }).exec();
    if (!doc) {
      throw new VoiceServiceError(404, 'COMMAND_NOT_FOUND', 'Voice command not found');
    }
    return toPendingActionRecord(doc);
  }

  async confirmCommand(params: {
    readonly commandId: string;
    readonly selectedCustomerId?: string;
    readonly requestId: string;
    readonly user: AuthenticatedUser;
  }): Promise<PendingActionRecord> {
    const { commandId, selectedCustomerId, requestId, user } = params;
    const pending = await PendingActionModel.findOne({ commandId }).exec();

    if (!pending) {
      throw new VoiceServiceError(404, 'COMMAND_NOT_FOUND', 'Voice command not found');
    }

    if (pending.status === 'cancelled') {
      throw new VoiceServiceError(
        409,
        'COMMAND_CANCELLED',
        'Cancelled commands cannot be confirmed or executed',
      );
    }

    if (pending.status === 'executed' || pending.status === 'confirmed') {
      throw new VoiceServiceError(
        409,
        'COMMAND_ALREADY_PROCESSED',
        'Command has already been confirmed or executed',
      );
    }

    if (pending.status === 'expired' || pending.expiresAt.getTime() < Date.now()) {
      if (pending.status !== 'expired') {
        pending.status = 'expired';
        await pending.save();

        await this.auditService.record({
          eventType: 'voice.command.expired',
          requestId,
          actorRole: user.role,
          summary: `Pending voice command expired (${commandId})`,
          metadata: { commandId, expiresAt: pending.expiresAt.toISOString() },
        });

        this.realtime?.emitCommandStatus(user.tenantId, {
          commandId,
          status: 'expired',
          requestId,
          message: 'Confirmation window expired',
        });
      }

      throw new VoiceServiceError(
        410,
        'COMMAND_EXPIRED',
        'Pending command confirmation window has expired',
      );
    }

    if (pending.status !== 'ready_to_confirm' || !pending.interpretedCommand) {
      throw new VoiceServiceError(
        409,
        'COMMAND_NOT_CONFIRMABLE',
        `Command in status "${pending.status}" cannot be confirmed`,
      );
    }

    if (
      pending.disambiguationCandidates &&
      pending.disambiguationCandidates.length > 1 &&
      !selectedCustomerId
    ) {
      throw new VoiceServiceError(
        400,
        'DISAMBIGUATION_REQUIRED',
        'Multiple matching customers found. Please select a customerId before confirming.',
      );
    }

    const interpreted = InterpretedCommandSchema.parse(pending.interpretedCommand);

    pending.status = 'confirmed';
    await pending.save();

    if (this.executionMode === 'kafka') {
      if (!this.publisher || !this.publisher.isAvailable()) {
        pending.status = 'ready_to_confirm';
        await pending.save();
        throw new VoiceServiceError(
          503,
          'PIPELINE_UNAVAILABLE',
          'Execution pipeline is temporarily unavailable',
        );
      }

      await this.publisher.publishCommandConfirmed({
        eventId: randomUUID(),
        eventType: KAFKA_TOPICS.COMMAND_CONFIRMED,
        tenantId: user.tenantId,
        requestId,
        occurredAt: new Date().toISOString(),
        payload: {
          commandId,
          selectedCustomerId,
          interpretedCommand: interpreted,
        },
      });

      await this.auditService.record({
        eventType: 'voice.command.confirmed',
        requestId,
        actorRole: user.role,
        summary: `Owner confirmed voice command (${commandId})`,
        metadata: {
          commandId,
          selectedCustomerId,
          actionTypes: interpreted.actions.map((a) => a.type),
        },
      });

      return toPendingActionRecord(pending);
    }

    const ctx: ActionExecutionContext = {
      tenantId: user.tenantId,
      userId: user.userId,
      requestId,
      commandId,
      selectedCustomerId,
    };

    try {
      const executionResult = await this.actionExecutor.executeActions(
        interpreted.actions,
        ctx,
        { confirmed: true },
      );

      pending.status = 'executed';
      pending.executionResult = executionResult;
      await pending.save();

      await this.auditService.record({
        eventType: 'voice.command.executed',
        requestId,
        actorRole: user.role,
        summary: `Owner confirmed and executed voice command (${commandId})`,
        metadata: {
          commandId,
          selectedCustomerId,
          actionTypes: interpreted.actions.map((a) => a.type),
          executedCount: executionResult.executedCount,
        },
      });

      this.realtime?.emitCommandStatus(user.tenantId, {
        commandId,
        status: 'done',
        requestId,
        data: executionResult,
      });

      return toPendingActionRecord(pending);
    } catch (err) {
      pending.status = 'failed';
      pending.errorMessage = err instanceof Error ? err.message : 'Action execution failed';
      await pending.save();

      await this.auditService.record({
        eventType: 'voice.command.failed',
        requestId,
        actorRole: user.role,
        summary: `Voice command execution failed (${commandId})`,
        metadata: {
          commandId,
          error: pending.errorMessage,
        },
      });

      this.realtime?.emitCommandStatus(user.tenantId, {
        commandId,
        status: 'failed',
        requestId,
        message: pending.errorMessage,
      });

      throw err;
    }
  }

  async cancelCommand(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly user: AuthenticatedUser;
  }): Promise<PendingActionRecord> {
    const { commandId, requestId, user } = params;
    const pending = await PendingActionModel.findOne({ commandId }).exec();

    if (!pending) {
      throw new VoiceServiceError(404, 'COMMAND_NOT_FOUND', 'Voice command not found');
    }

    if (pending.status === 'executed') {
      throw new VoiceServiceError(
        409,
        'COMMAND_ALREADY_EXECUTED',
        'Executed commands cannot be cancelled',
      );
    }

    if (pending.status !== 'cancelled') {
      pending.status = 'cancelled';
      await pending.save();

      await this.auditService.record({
        eventType: 'voice.command.cancelled',
        requestId,
        actorRole: user.role,
        summary: `Owner cancelled voice command (${commandId})`,
        metadata: { commandId },
      });
    }

    return toPendingActionRecord(pending);
  }

  /**
   * Tier-2 Multilingual LLM Rescue via Groq Free Tier (qwen/qwen3.8-27b / gpt-oss-20b).
   * ONLY invoked when Tier-1 returns needs_clarification, unsupported, or confidence < 0.75.
   * Repairs phonetic ASR typos in Urdu/Punjabi/Pashto/Sindhi/Saraiki/Balochi, returns a
   * human-readable "didYouMean" suggestion, and validates the action strictly with Zod.
   */
  private async rescueWithGroqLlm(input: {
    readonly transcript: string;
    readonly englishText: string;
    readonly language: LanguageCode;
  }): Promise<{
    readonly didYouMean: string;
    readonly englishText?: string;
    readonly interpretedCommand: InterpretedCommand;
  } | null> {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) return null;

    const model = process.env.GROQ_LLM_MODEL?.trim() || 'qwen/qwen3.8-27b';
    const systemPrompt = `You are BolKhata's multilingual Pakistani shopkeeper assistant.
You receive a noisy speech-to-text transcript (often with phonetic typos like "سٹوگ" for "سٹاک"/stock, "اڈے" for "انڈے"/eggs, "دو درجن" for 24 or 2 dozen, etc.) in Urdu, Punjabi, Pashto, Sindhi, Saraiki, or Balochi, plus a rough English translation.

Your job:
1. Infer what the shopkeeper actually meant in clean native script + short English inside "didYouMean".
2. Convert it into STRICT JSON matching ONE OR MORE of these 10 actions ONLY:
- CREATE_INVOICE: { type:"CREATE_INVOICE", customerName, items:[{ name, quantity, unitPrice }], totalAmount, notes? }
- RECORD_PAYMENT: { type:"RECORD_PAYMENT", customerName, amount, invoiceNumber? }
- APPLY_DISCOUNT: { type:"APPLY_DISCOUNT", customerName, amount, invoiceNumber? }
- UPSERT_STOCK: { type:"UPSERT_STOCK", itemName, quantityDelta, unitPrice?, unit? }
  * For updating ONLY the price or unit of an existing item (e.g. "set flour price to 1000 per kg" / "آٹے کی قیمت 1000 فی کلو کر دو"), set quantityDelta: 0 and unitPrice: 1000 (do NOT ask for quantity!).
  * Use positive quantityDelta to add stock, negative quantityDelta to remove stock, and 0 for price-only updates.
- ADD_CUSTOMER: { type:"ADD_CUSTOMER", name, phone }
- SEND_REMINDER: { type:"SEND_REMINDER", customerName, message? }
- QUERY_SALES_SUMMARY: { type:"QUERY_SALES_SUMMARY", period:"today"|"week"|"month" } (for sales reports, revenue, earnings)
- QUERY_PENDING_DUES: { type:"QUERY_PENDING_DUES", customerName? } (for searching unpaid balances, udhaar, dues of all or one customer)
- QUERY_BEST_CUSTOMER: { type:"QUERY_BEST_CUSTOMER", period:"today"|"week"|"month"|"all" } (for top customer reports)
- QUERY_STOCK_STATUS: { type:"QUERY_STOCK_STATUS", itemName? } (for searching stock/inventory of all or one item)

Return ONLY valid JSON with this exact shape:
{
  "didYouMean": "<clean corrected sentence in owner's language> (<short English>)",
  "englishText": "<clean English meaning>",
  "interpretedCommand": {
    "status": "ready" | "needs_clarification" | "unsupported",
    "confidence": 0.0-1.0,
    "actions": [ ... ],
    "clarificationQuestion": "only if needs_clarification",
    "unsupportedReason": "only if unsupported"
  }
}
Never invent unknown action types. Prefer returning status="ready" whenever the intent and key parameters are clear.`;

    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            {
              role: 'user',
              content: JSON.stringify({
                language: input.language,
                rawTranscript: input.transcript,
                roughEnglish: input.englishText,
              }),
            },
          ],
        }),
      });

      if (!res.ok) return null;
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content;
      if (!content) return null;

      const parsed = JSON.parse(content) as {
        didYouMean?: string;
        englishText?: string;
        interpretedCommand?: unknown;
      };

      const validated = InterpretedCommandSchema.safeParse(parsed.interpretedCommand);
      if (!validated.success) return null;

      return {
        didYouMean: parsed.didYouMean?.trim() || parsed.englishText?.trim() || input.transcript,
        englishText: parsed.englishText?.trim(),
        interpretedCommand: validated.data,
      };
    } catch {
      return null;
    }
  }
}

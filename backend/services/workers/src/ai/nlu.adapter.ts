import type { LanguageCode } from '@bolkhata/shared';

export interface NluInput {
  readonly englishText: string;
  readonly originalTranscript: string;
  readonly language: LanguageCode;
  readonly sttConfidence: number;
}

export interface NluAdapter {
  readonly name: string;
  parseIntent(input: NluInput): Promise<unknown>;
}

export const NLU_SYSTEM_PROMPT = `You are the structured intent & entity parser for BolKhata, a Pakistani small-business voice assistant.
Return ONLY valid JSON matching this exact schema (no markdown, no explanation):
{
  "status": "ready" | "needs_clarification" | "unsupported",
  "confidence": number (0 to 1),
  "actions": Action[],
  "clarificationQuestion"?: string (required when status is "needs_clarification"),
  "unsupportedReason"?: string (required when status is "unsupported")
}

Allowed Action objects (EXACT 10-action catalogue — NEVER invent other action types):
1. { "type": "CREATE_INVOICE", "customerName": string, "items": [{ "name": string, "quantity": number, "unitPrice": number }], "totalAmount": number, "notes"?: string }
2. { "type": "RECORD_PAYMENT", "customerName": string, "amount": number, "invoiceNumber"?: string }
3. { "type": "APPLY_DISCOUNT", "customerName": string, "amount": number, "invoiceNumber"?: string }
4. { "type": "UPSERT_STOCK", "itemName": string, "quantityDelta": number, "unitPrice"?: number, "unit"?: string }
5. { "type": "ADD_CUSTOMER", "name": string, "phone": string }
6. { "type": "SEND_REMINDER", "customerName": string, "message"?: string }
7. { "type": "QUERY_SALES_SUMMARY", "period": "today" | "week" | "month" }
8. { "type": "QUERY_PENDING_DUES", "customerName"?: string }
9. { "type": "QUERY_BEST_CUSTOMER", "period": "today" | "week" | "month" | "all" }
10. { "type": "QUERY_STOCK_STATUS", "itemName"?: string }

Rules:
- Multi-action sentences: emit multiple entries in "actions" in order.
- Self-corrections (e.g. "5,000, no make it 6,000"): use ONLY the final corrected value.
- Missing critical details (e.g. missing amount or phone): set status="needs_clarification", actions=[], and a short clarificationQuestion.
- Out-of-scope requests: set status="unsupported", actions=[], unsupportedReason="I cannot do this yet".`;

function applySelfCorrections(text: string): string {
  // Replace "<old number>, no/actually/sorry make it <new number>" with "<new number>"
  return text
    .replace(
      /(?:rs\.?\s*)?\d[\d,]*(?:\.\d+)?\s*(?:rupees|pkr)?\s*[,;.-]?\s*\b(?:no|nope|wait|sorry|actually|i mean)\b[^0-9]{0,25}?(?:rs\.?\s*)?(\d[\d,]*(?:\.\d+)?)/gi,
      '$1',
    )
    .replace(
      /\bnot\s+(?:rs\.?\s*)?\d[\d,]*(?:\.\d+)?\s*[,;.-]?\s*(?:but\s+|make it\s+)?(?:rs\.?\s*)?(\d[\d,]*(?:\.\d+)?)/gi,
      '$1',
    );
}

function parseNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/,/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function extractMoney(text: string): number | undefined {
  const rsMatch = text.match(/\b(?:rs\.?|pkr)\s*(\d[\d,]*(?:\.\d+)?)/i);
  if (rsMatch) return parseNumber(rsMatch[1]);

  const rupeeMatch = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:rupees|rs\.?|pkr)\b/i);
  if (rupeeMatch) return parseNumber(rupeeMatch[1]);

  const forMatch = text.match(/\b(?:for|of|paid|received|off|discount)\s+(\d[\d,]*(?:\.\d+)?)\b/i);
  if (forMatch) return parseNumber(forMatch[1]);

  return undefined;
}

function cleanPersonName(raw: string): string {
  return raw
    .replace(/^(?:mr\.?|mrs\.?|ms\.?|bhai|sahib|janab)\s+/i, '')
    .replace(/\b(?:for|of|his|her|their|the|a|an|rs\.?|pkr|rupees|with|on|about|paid|owes)\b.*$/i, '')
    .replace(/[^a-zA-Z\u0600-\u06FF\s'-]/g, '')
    .trim();
}

function splitMultiActionClauses(text: string): string[] {
  const parts = text
    .split(/(?:,\s*and\s+(?:also\s+)?|\s+and\s+then\s+|\s+also\s+|\s*;\s*)/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts : [text.trim()];
}

type ClauseParseResult =
  | { kind: 'action'; action: Record<string, unknown> }
  | { kind: 'clarification'; question: string }
  | { kind: 'unsupported' };

function parseSingleClause(clause: string): ClauseParseResult {
  const lower = clause.toLowerCase();

  // 1. APPLY_DISCOUNT
  if (/\b(?:discount|off|waive|concession|rebate)\b/i.test(lower)) {
    const amount = extractMoney(clause);
    const nameMatch =
      clause.match(/\b(?:give|for|to)\s+((?:mr\.?\s+)?[a-zA-Z]+(?:\s+[a-zA-Z]+)?)/i) ??
      clause.match(/\b(?:on)\s+([a-zA-Z]+)'s/i);
    const customerName = nameMatch ? cleanPersonName(nameMatch[1]) : '';
    const invMatch = clause.match(/\b(?:invoice|bill)\s*#?\s*([A-Z0-9-]{3,})\b/i);

    if (!amount) {
      return {
        kind: 'clarification',
        question: 'How much discount amount should be applied?',
      };
    }
    if (!customerName) {
      return {
        kind: 'clarification',
        question: 'Which customer should receive this discount?',
      };
    }
    return {
      kind: 'action',
      action: {
        type: 'APPLY_DISCOUNT',
        customerName,
        amount,
        ...(invMatch ? { invoiceNumber: invMatch[1] } : {}),
      },
    };
  }

  // 2. QUERY_BEST_CUSTOMER
  if (/\b(?:best|top|biggest)\s+customer\b/i.test(lower)) {
    const period = /\btoday\b/i.test(lower)
      ? 'today'
      : /\bweek\b/i.test(lower)
        ? 'week'
        : /\ball\s*time|ever\b/i.test(lower)
          ? 'all'
          : 'month';
    return {
      kind: 'action',
      action: {
        type: 'QUERY_BEST_CUSTOMER',
        period,
      },
    };
  }

  // 3. QUERY_SALES_SUMMARY
  if (
    /\b(?:how much did i sell|total sales|sales summary|today'?s sales|this week'?s sales|this month'?s sales|revenue)\b/i.test(
      lower,
    )
  ) {
    const period = /\bmonth\b/i.test(lower)
      ? 'month'
      : /\bweek\b/i.test(lower)
        ? 'week'
        : 'today';
    return {
      kind: 'action',
      action: {
        type: 'QUERY_SALES_SUMMARY',
        period,
      },
    };
  }

  // 4. QUERY_PENDING_DUES
  if (
    /\b(?:owes?|pending dues?|unpaid|outstanding|balance due|who owes)\b/i.test(lower)
  ) {
    const custMatch = clause.match(/\b(?:does|for|of)\s+((?:mr\.?\s+)?[a-zA-Z]+(?:\s+[a-zA-Z]+)?)\s+owe/i);
    const customerName = custMatch ? cleanPersonName(custMatch[1]) : undefined;
    return {
      kind: 'action',
      action: {
        type: 'QUERY_PENDING_DUES',
        ...(customerName ? { customerName } : {}),
      },
    };
  }

  // 5. QUERY_STOCK_STATUS
  if (
    /\b(?:stock status|check stock|how much .+ left|left in stock|inventory status|low stock)\b/i.test(
      lower,
    )
  ) {
    const itemMatch =
      clause.match(/\bhow (?:much|many)\s+([a-zA-Z\s]{2,30}?)\s+(?:is|are|left|in stock)\b/i) ??
      clause.match(/\bstock\s+(?:of|for)\s+([a-zA-Z\s]{2,30})\b/i);
    const itemName = itemMatch ? itemMatch[1].trim() : undefined;
    return {
      kind: 'action',
      action: {
        type: 'QUERY_STOCK_STATUS',
        ...(itemName ? { itemName } : {}),
      },
    };
  }

  // 6. SEND_REMINDER
  if (/\b(?:remind|reminder)\b/i.test(lower)) {
    const nameMatch =
      clause.match(/\b(?:remind|to)\s+((?:mr\.?\s+)?[a-zA-Z]+(?:\s+[a-zA-Z]+)?)/i);
    const customerName = nameMatch ? cleanPersonName(nameMatch[1]) : '';
    if (!customerName) {
      return {
        kind: 'clarification',
        question: 'Which customer should receive the payment reminder?',
      };
    }
    return {
      kind: 'action',
      action: {
        type: 'SEND_REMINDER',
        customerName,
      },
    };
  }

  // 7. ADD_CUSTOMER
  if (/\b(?:add|create|new|register)\s+(?:a\s+)?(?:new\s+)?customer\b/i.test(lower)) {
    const phoneMatch = clause.match(/(\+?[0-9][0-9\-\s]{9,15})/);
    const nameMatch = clause.match(
      /\bcustomer\s+(?:named\s+)?((?:mr\.?\s+)?[a-zA-Z]+(?:\s+[a-zA-Z]+)?)/i,
    );
    const name = nameMatch ? cleanPersonName(nameMatch[1]) : '';
    const phone = phoneMatch ? phoneMatch[1].trim() : '';

    if (!name || !phone) {
      return {
        kind: 'clarification',
        question: 'Please provide both the customer name and phone number.',
      };
    }
    return {
      kind: 'action',
      action: {
        type: 'ADD_CUSTOMER',
        name,
        phone,
      },
    };
  }

  // 8. UPSERT_STOCK
  if (/\b(?:stock|inventory|bags? of|cartons? of|kg of|liters? of|boxes? of)\b/i.test(lower) && !/\b(?:bill|invoice)\b/i.test(lower)) {
    const qtyUnitItem = clause.match(
      /\b(?:add|received|restock|update|put|remove|deduct)\s+(\d+(?:\.\d+)?)\s*(?:(bags?|cartons?|boxes?|kg|kilograms?|liters?|pieces?|packs?)\s+of\s+)?([a-zA-Z][a-zA-Z\s]{1,30}?)(?:\s+(?:to|in|into)\s+stock|\s+at\b|$)/i,
    );
    if (!qtyUnitItem) {
      return {
        kind: 'clarification',
        question: 'Please specify the stock item name and quantity to update.',
      };
    }
    const isNegative = /\b(?:remove|deduct|subtract)\b/i.test(lower);
    const rawQty = Number(qtyUnitItem[1]);
    const quantityDelta = isNegative ? -rawQty : rawQty;
    const unit = qtyUnitItem[2]?.trim();
    const itemName = qtyUnitItem[3].trim();
    const unitPriceMatch = clause.match(/\bat\s+(?:rs\.?|pkr)?\s*(\d[\d,]*(?:\.\d+)?)/i);
    const unitPrice = parseNumber(unitPriceMatch?.[1]);

    return {
      kind: 'action',
      action: {
        type: 'UPSERT_STOCK',
        itemName,
        quantityDelta,
        ...(unit ? { unit } : {}),
        ...(unitPrice ? { unitPrice } : {}),
      },
    };
  }

  // 9. RECORD_PAYMENT
  if (/\b(?:paid|payment|received|collected|settled)\b/i.test(lower)) {
    const amount = extractMoney(clause);
    const nameMatch =
      clause.match(/^((?:mr\.?\s+)?[a-zA-Z]+(?:\s+[a-zA-Z]+)?)\s+paid\b/i) ??
      clause.match(/\b(?:from|for|by)\s+((?:mr\.?\s+)?[a-zA-Z]+(?:\s+[a-zA-Z]+)?)/i);
    const customerName = nameMatch ? cleanPersonName(nameMatch[1]) : '';
    const invMatch = clause.match(/\b(?:invoice|bill)\s*#?\s*([A-Z0-9-]{3,})\b/i);

    if (!amount) {
      return {
        kind: 'clarification',
        question: 'How much payment amount was received?',
      };
    }
    if (!customerName) {
      return {
        kind: 'clarification',
        question: 'Which customer made this payment?',
      };
    }
    return {
      kind: 'action',
      action: {
        type: 'RECORD_PAYMENT',
        customerName,
        amount,
        ...(invMatch ? { invoiceNumber: invMatch[1] } : {}),
      },
    };
  }

  // 10. CREATE_INVOICE
  if (/\b(?:invoice|bill|charge)\b/i.test(lower)) {
    const nameMatch = clause.match(
      /\b(?:for|to)\s+((?:mr\.?\s+)?[a-zA-Z]+(?:\s+[a-zA-Z]+)?)/i,
    );
    const customerName = nameMatch ? cleanPersonName(nameMatch[1]) : '';

    // Check line-item pattern: "2 bags of flour at Rs. 1,500 each"
    const itemMatch = clause.match(
      /\b(\d+(?:\.\d+)?)\s+(?:(?:bags?|cartons?|boxes?|kg|pieces?|packs?)\s+of\s+)?([a-zA-Z][a-zA-Z\s]{1,30}?)\s+(?:at|@)\s+(?:rs\.?|pkr)?\s*(\d[\d,]*(?:\.\d+)?)/i,
    );

    if (itemMatch) {
      const quantity = Number(itemMatch[1]);
      const itemName = itemMatch[2].trim();
      const unitPrice = parseNumber(itemMatch[3]);
      if (!customerName) {
        return {
          kind: 'clarification',
          question: 'Which customer is this invoice for?',
        };
      }
      if (!unitPrice) {
        return {
          kind: 'clarification',
          question: 'What is the unit price for the invoice item?',
        };
      }
      return {
        kind: 'action',
        action: {
          type: 'CREATE_INVOICE',
          customerName,
          items: [{ name: itemName, quantity, unitPrice }],
          totalAmount: quantity * unitPrice,
        },
      };
    }

    const totalAmount = extractMoney(clause);
    if (!customerName) {
      return {
        kind: 'clarification',
        question: 'Which customer is this invoice for?',
      };
    }
    if (!totalAmount) {
      return {
        kind: 'clarification',
        question: 'What is the total amount or item details for this invoice?',
      };
    }
    return {
      kind: 'action',
      action: {
        type: 'CREATE_INVOICE',
        customerName,
        items: [{ name: 'General Items', quantity: 1, unitPrice: totalAmount }],
        totalAmount,
      },
    };
  }

  return { kind: 'unsupported' };
}

export class MockNluAdapter implements NluAdapter {
  readonly name = 'mock-deterministic-nlu';
  private readonly minConfidence: number;

  constructor(minConfidence = 0.45) {
    this.minConfidence = minConfidence;
  }

  async parseIntent(input: NluInput): Promise<unknown> {
    if (input.sttConfidence < this.minConfidence) {
      return {
        status: 'needs_clarification',
        confidence: input.sttConfidence,
        actions: [],
        clarificationQuestion:
          'Audio was unclear. Please repeat your command clearly.',
      };
    }

    const normalized = applySelfCorrections(input.englishText.trim());
    if (!normalized) {
      return {
        status: 'needs_clarification',
        confidence: 0,
        actions: [],
        clarificationQuestion: 'No speech detected. Please speak your command again.',
      };
    }

    const clauses = splitMultiActionClauses(normalized);
    const actions: Record<string, unknown>[] = [];
    const clarifications: string[] = [];

    for (const clause of clauses) {
      const parsed = parseSingleClause(clause);
      if (parsed.kind === 'action') {
        actions.push(parsed.action);
      } else if (parsed.kind === 'clarification') {
        clarifications.push(parsed.question);
      }
    }

    if (clarifications.length > 0 && actions.length === 0) {
      return {
        status: 'needs_clarification',
        confidence: Math.min(0.75, input.sttConfidence),
        actions: [],
        clarificationQuestion: clarifications[0],
      };
    }

    if (actions.length > 0) {
      return {
        status: 'ready',
        confidence: Math.min(0.96, input.sttConfidence),
        actions,
      };
    }

    return {
      status: 'unsupported',
      confidence: 0.9,
      actions: [],
      unsupportedReason: 'I cannot do this yet',
    };
  }
}

export interface GroqLlmNluOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
}

export class GroqLlmNluAdapter implements NluAdapter {
  readonly name = 'groq-llm-nlu';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GroqLlmNluOptions) {
    if (!options.apiKey) {
      throw new Error('GroqLlmNluAdapter requires an apiKey');
    }
    this.apiKey = options.apiKey;
    this.model = options.model ?? 'qwen/qwen3-32b';
    this.endpoint =
      options.endpoint ?? 'https://api.groq.com/openai/v1/chat/completions';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async parseIntent(input: NluInput): Promise<unknown> {
    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: NLU_SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({
              englishText: input.englishText,
              originalTranscript: input.originalTranscript,
              language: input.language,
              sttConfidence: input.sttConfidence,
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Groq NLU failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawText = (data.choices?.[0]?.message?.content ?? '').trim();
    return JSON.parse(rawText);
  }
}

export interface OllamaLlmNluOptions {
  readonly baseUrl?: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
}

export class OllamaLlmNluAdapter implements NluAdapter {
  readonly name = 'ollama-llm-nlu';
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaLlmNluOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.OLLAMA_URL ?? 'http://localhost:11434').replace(
      /\/+$/,
      '',
    );
    this.model = options.model ?? process.env.OLLAMA_MODEL ?? 'qwen2.5:7b';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async parseIntent(input: NluInput): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        format: 'json',
        stream: false,
        options: { temperature: 0 },
        messages: [
          { role: 'system', content: NLU_SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({
              englishText: input.englishText,
              originalTranscript: input.originalTranscript,
              language: input.language,
              sttConfidence: input.sttConfidence,
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Ollama NLU failed (${response.status}): ${detail.slice(0, 200)}`);
    }

    const data = (await response.json()) as {
      message?: { content?: string };
    };
    const rawText = (data.message?.content ?? '').trim();
    return JSON.parse(rawText);
  }
}

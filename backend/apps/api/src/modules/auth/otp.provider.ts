import { logger, maskPhoneNumbers } from '../../config/logger.js';

export interface OtpDeliveryPayload {
  readonly phone: string;
  readonly code: string;
  readonly expiresAt: Date;
  readonly requestId?: string;
}

export interface OtpProvider {
  sendOtp(payload: OtpDeliveryPayload): Promise<void>;
}

/**
 * Simulated OTP provider for development & testing.
 * Logs masked phone metadata to structured pino logs (never logs raw OTP to pino)
 * and prints the OTP to stdout in non-production environments for local login testing.
 */
export class ConsoleOtpProvider implements OtpProvider {
  async sendOtp(payload: OtpDeliveryPayload): Promise<void> {
    const maskedPhone = maskPhoneNumbers(payload.phone);

    logger.info(
      {
        provider: 'console',
        phone: maskedPhone,
        expiresAt: payload.expiresAt.toISOString(),
        requestId: payload.requestId,
      },
      'OTP dispatched',
    );

    if (process.env.NODE_ENV !== 'production') {
      // eslint-disable-next-line no-console
      console.info(
        `[BolKhata DEV OTP] phone=${maskedPhone} code=${payload.code} expiresAt=${payload.expiresAt.toISOString()}`,
      );
    }
  }
}

export interface WhatsAppOtpProviderOptions {
  readonly accessToken: string;
  readonly phoneNumberId: string;
  readonly apiVersion?: string;
  readonly templateName?: string;
  readonly templateLang?: string;
  readonly fallback?: OtpProvider;
}

/**
 * Real OTP delivery via Meta WhatsApp Cloud API (free in test mode for up to 5 verified numbers).
 * Sends a text message (requires 24h session window: user messages the test number once) or an
 * approved Meta authentication template when WHATSAPP_TEMPLATE_NAME is configured.
 * Falls back gracefully to ConsoleOtpProvider if Meta returns an error so demos never break.
 */
export class WhatsAppOtpProvider implements OtpProvider {
  private readonly apiVersion: string;
  private readonly fallback: OtpProvider;

  constructor(private readonly options: WhatsAppOtpProviderOptions) {
    this.apiVersion = options.apiVersion ?? 'v21.0';
    this.fallback = options.fallback ?? new ConsoleOtpProvider();
  }

  async sendOtp(payload: OtpDeliveryPayload): Promise<void> {
    const maskedPhone = maskPhoneNumbers(payload.phone);
    const digits = payload.phone.replace(/\D/g, '');
    const to =
      digits.startsWith('03') && digits.length === 11 ? `92${digits.slice(1)}` : digits;
    const url = `https://graph.facebook.com/${this.apiVersion}/${this.options.phoneNumberId}/messages`;

    const body = this.options.templateName
      ? {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: this.options.templateName,
            language: { code: this.options.templateLang || 'en_US' },
            components: [
              {
                type: 'body',
                parameters: [{ type: 'text', text: payload.code }],
              },
              {
                type: 'button',
                sub_type: 'url',
                index: '0',
                parameters: [{ type: 'text', text: payload.code }],
              },
            ],
          },
        }
      : {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'text',
          text: {
            preview_url: false,
            body: `BolKhata OTP: ${payload.code}\nValid for 5 minutes. Do not share this code with anyone.`,
          },
        };

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const detail = await res.text();
        logger.warn(
          {
            provider: 'whatsapp',
            status: res.status,
            phone: maskedPhone,
            requestId: payload.requestId,
            detail: detail.slice(0, 200),
          },
          'WhatsApp Cloud API OTP failed; falling back to console provider',
        );
        await this.fallback.sendOtp(payload);
        return;
      }

      logger.info(
        {
          provider: 'whatsapp',
          phone: maskedPhone,
          expiresAt: payload.expiresAt.toISOString(),
          requestId: payload.requestId,
        },
        'OTP dispatched via WhatsApp Cloud API',
      );
    } catch (err) {
      logger.warn(
        {
          provider: 'whatsapp',
          phone: maskedPhone,
          requestId: payload.requestId,
          error: err instanceof Error ? err.message : String(err),
        },
        'WhatsApp Cloud API request error; falling back to console provider',
      );
      await this.fallback.sendOtp(payload);
    }
  }
}

export function createDefaultOtpProvider(): OtpProvider {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (process.env.NODE_ENV !== 'test' && accessToken && phoneNumberId) {
    return new WhatsAppOtpProvider({
      accessToken,
      phoneNumberId,
      templateName: process.env.WHATSAPP_TEMPLATE_NAME?.trim() || undefined,
      templateLang: process.env.WHATSAPP_TEMPLATE_LANG?.trim() || 'en_US',
    });
  }
  return new ConsoleOtpProvider();
}

import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { LANGUAGE_CODES } from '@bolkhata/shared';
import { logger } from '../../config/logger.js';
import { ActionExecutionError } from '../actions/action-executor.service.js';
import { PENDING_ACTION_STATUSES } from './pending-action.model.js';
import { VoiceService, VoiceServiceError } from './voice.service.js';

const UploadBodySchema = z.object({
  language: z.enum(LANGUAGE_CODES).default('urd'),
  transcript: z.string().trim().max(1000).optional(),
});

const MockVoiceSchema = z.object({
  transcript: z.string().trim().min(1).max(1000),
  language: z.enum(LANGUAGE_CODES).default('urd'),
});

const ListCommandsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  status: z.enum(PENDING_ACTION_STATUSES).optional(),
});

const ConfirmCommandBodySchema = z.object({
  selectedCustomerId: z.string().trim().min(1).max(128).optional(),
});

const CommandIdParamSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

function handleVoiceError(err: unknown, req: Request, res: Response): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      requestId: req.requestId,
    });
    return;
  }

  if (err instanceof VoiceServiceError || err instanceof ActionExecutionError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      requestId: req.requestId,
    });
    return;
  }

  logger.error({ err, requestId: req.requestId }, 'Unhandled voice controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class VoiceController {
  constructor(private readonly voiceService: VoiceService = new VoiceService()) {}

  uploadAudio = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      if (!req.file) {
        res.status(400).json({
          error: 'Audio file is required under field "audio"',
          code: 'AUDIO_REQUIRED',
          requestId: req.requestId,
        });
        return;
      }

      const body = UploadBodySchema.parse(req.body ?? {});
      const command = await this.voiceService.handleAudioUpload({
        file: req.file,
        language: body.language,
        transcriptHint: body.transcript,
        requestId: req.requestId,
        user: req.user,
      });

      const statusCode = command.status === 'listening' ? 202 : 201;
      res.status(statusCode).json({
        command,
        requestId: req.requestId,
      });
    } catch (err) {
      handleVoiceError(err, req, res);
    }
  };

  submitMock = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const body = MockVoiceSchema.parse(req.body);
      const command = await this.voiceService.submitMockCommand({
        transcript: body.transcript,
        language: body.language,
        requestId: req.requestId,
        user: req.user,
      });

      res.status(201).json({
        command,
        requestId: req.requestId,
      });
    } catch (err) {
      handleVoiceError(err, req, res);
    }
  };

  listCommands = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = ListCommandsQuerySchema.parse(req.query);
      const commands = await this.voiceService.listCommands(query);
      res.status(200).json({
        commands,
        count: commands.length,
        requestId: req.requestId,
      });
    } catch (err) {
      handleVoiceError(err, req, res);
    }
  };

  confirmCommand = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const params = CommandIdParamSchema.parse(req.params);
      const body = ConfirmCommandBodySchema.parse(req.body ?? {});
      const command = await this.voiceService.confirmCommand({
        commandId: params.id,
        selectedCustomerId: body.selectedCustomerId,
        requestId: req.requestId,
        user: req.user,
      });

      res.status(200).json({
        command,
        requestId: req.requestId,
      });
    } catch (err) {
      handleVoiceError(err, req, res);
    }
  };

  cancelCommand = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const params = CommandIdParamSchema.parse(req.params);
      const command = await this.voiceService.cancelCommand({
        commandId: params.id,
        requestId: req.requestId,
        user: req.user,
      });

      res.status(200).json({
        command,
        requestId: req.requestId,
      });
    } catch (err) {
      handleVoiceError(err, req, res);
    }
  };
}

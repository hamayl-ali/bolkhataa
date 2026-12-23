import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { logger } from '../../config/logger.js';

export const ALLOWED_AUDIO_MIMES = new Set<string>([
  'audio/webm',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
]);

const MIME_TO_EXT: Record<string, string> = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
};

export const DEFAULT_MAX_AUDIO_SIZE_MB = 5;
export const DEFAULT_AUDIO_UPLOAD_DIR = path.join(os.tmpdir(), 'bolkhata-audio');

export class AudioUploadError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AudioUploadError';
  }
}

export function normalizeMimeType(mimeType: string): string {
  return mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function isAllowedAudioMime(mimeType: string): boolean {
  return ALLOWED_AUDIO_MIMES.has(normalizeMimeType(mimeType));
}

export function getMaxAudioSizeBytes(overrideMb?: number): number {
  const raw = overrideMb ?? Number(process.env.MAX_AUDIO_SIZE_MB ?? DEFAULT_MAX_AUDIO_SIZE_MB);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_AUDIO_SIZE_MB;
  return Math.floor(mb * 1024 * 1024);
}

export interface AudioUploadOptions {
  readonly storage?: 'disk' | 'memory';
  readonly uploadDir?: string;
  readonly maxSizeMb?: number;
  readonly fieldName?: string;
}

export function createAudioUploadMiddleware(options: AudioUploadOptions = {}) {
  const storageMode = options.storage ?? 'disk';
  const uploadDir = options.uploadDir ?? DEFAULT_AUDIO_UPLOAD_DIR;
  const maxBytes = getMaxAudioSizeBytes(options.maxSizeMb);
  const fieldName = options.fieldName ?? 'audio';

  let storage: multer.StorageEngine;
  if (storageMode === 'memory') {
    storage = multer.memoryStorage();
  } else {
    mkdirSync(uploadDir, { recursive: true });
    storage = multer.diskStorage({
      destination: (_req, _file, cb) => {
        cb(null, uploadDir);
      },
      filename: (_req, file, cb) => {
        const normalized = normalizeMimeType(file.mimetype);
        const ext = MIME_TO_EXT[normalized] ?? '.bin';
        cb(null, `${randomUUID()}${ext}`);
      },
    });
  }

  const uploader = multer({
    storage,
    limits: {
      fileSize: maxBytes,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      if (!isAllowedAudioMime(file.mimetype)) {
        cb(
          new AudioUploadError(
            415,
            'UNSUPPORTED_AUDIO_TYPE',
            `Unsupported audio MIME type: ${file.mimetype}. Allowed types: ${Array.from(ALLOWED_AUDIO_MIMES).join(', ')}`,
          ),
        );
        return;
      }
      cb(null, true);
    },
  }).single(fieldName);

  return (req: Request, res: Response, next: NextFunction): void => {
    const runInRequestContext = AsyncLocalStorage.snapshot();
    uploader(req, res, (err: unknown) => {
      runInRequestContext(() => {
        if (!err) {
          next();
          return;
        }

        if (err instanceof AudioUploadError) {
          res.status(err.statusCode).json({
            error: err.message,
            code: err.code,
            requestId: req.requestId,
          });
          return;
        }

        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            res.status(413).json({
              error: `Audio file exceeds maximum size limit of ${Math.round(maxBytes / (1024 * 1024))}MB`,
              code: 'AUDIO_TOO_LARGE',
              requestId: req.requestId,
            });
            return;
          }
          res.status(400).json({
            error: err.message,
            code: 'AUDIO_UPLOAD_ERROR',
            requestId: req.requestId,
          });
          return;
        }

        logger.error({ err, requestId: req.requestId }, 'Unexpected audio upload error');
        res.status(500).json({
          error: 'Audio upload failed',
          code: 'INTERNAL_ERROR',
          requestId: req.requestId,
        });
      });
    });
  };
}

/**
 * Audio retention policy: delete raw audio file immediately after Stage A
 * transcription or on pipeline failure.
 */
export async function deleteAudioFile(filePath: string | undefined | null): Promise<boolean> {
  if (!filePath) {
    return false;
  }

  try {
    await fs.unlink(filePath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return false;
    }
    logger.warn({ err, filePath }, 'Failed to delete temporary audio file');
    return false;
  }
}

/**
 * Removes orphaned audio files older than `maxAgeMinutes` from the upload directory.
 */
export async function sweepOrphanedAudio(
  dir: string = DEFAULT_AUDIO_UPLOAD_DIR,
  maxAgeMinutes = 15,
): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return 0;
    }
    throw err;
  }

  const cutoffMs = Date.now() - Math.max(maxAgeMinutes, 0) * 60 * 1000;
  let removed = 0;

  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    try {
      const stats = await fs.stat(fullPath);
      if (stats.isFile() && stats.mtimeMs <= cutoffMs) {
        await fs.unlink(fullPath);
        removed += 1;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        logger.warn({ err, fullPath }, 'Failed to sweep orphaned audio file');
      }
    }
  }

  return removed;
}

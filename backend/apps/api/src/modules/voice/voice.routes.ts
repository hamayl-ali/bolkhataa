import { Router } from 'express';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import {
  createAudioUploadMiddleware,
  type AudioUploadOptions,
} from './audio.storage.js';
import { VoiceController } from './voice.controller.js';
import { VoiceService } from './voice.service.js';

export interface VoiceRouterOptions {
  readonly voiceService?: VoiceService;
  readonly uploadOptions?: AudioUploadOptions;
}

export function createVoiceRouter(options: VoiceRouterOptions = {}): Router {
  const router = Router();
  const controller = new VoiceController(options.voiceService ?? new VoiceService());
  const uploadAudio = createAudioUploadMiddleware(options.uploadOptions);

  router.use(requireAuth, requireRole('owner'));

  router.post('/upload', uploadAudio, controller.uploadAudio);
  router.post('/mock', controller.submitMock);
  router.get('/commands', controller.listCommands);
  router.post('/commands/:id/confirm', controller.confirmCommand);
  router.post('/commands/:id/cancel', controller.cancelCommand);

  return router;
}

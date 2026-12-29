import type { Env } from '../env';
import type { VoicemailAudio } from '../extensions';
import { logger } from './logger';

/**
 * The link that plays a voicemail (ApiExtension.voicemailAudioUrl), or null: the core keeps no
 * voicemail audio, so it is null without an extension, and null when the extension fails (the
 * voicemail still lists, without its player).
 */
export async function voicemailAudioUrl(
  env: Pick<Env, 'EXTENSIONS'>,
  voicemail: VoicemailAudio,
): Promise<string | null> {
  if (voicemail.recordingKey === null) return null;
  for (const extension of env.EXTENSIONS ?? []) {
    if (!extension.voicemailAudioUrl) continue;
    try {
      const url = await extension.voicemailAudioUrl(env as Env, voicemail);
      if (url !== null) return url;
    } catch (error) {
      logger.warn('voicemail.audio_url_failed', { extension: extension.name, error });
    }
  }
  return null;
}

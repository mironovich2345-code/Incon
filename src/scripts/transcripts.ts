/**
 * Интерфейс получения транскрипции ролика (RS-04). Подтверждённого API у Trendsee нет, поэтому реального
 * провайдера здесь нет: по умолчанию возвращается null, и сценарий строится по метаданным или описанию публикации.
 * Скачивание и перераспространение чужих видео не предусмотрено.
 */
export interface TranscriptProvider {
  readonly available: boolean;
  getTranscript(videoUrl: string): Promise<string | null>;
}
export class NoTranscripts implements TranscriptProvider {
  readonly available = false;
  async getTranscript(): Promise<string | null> { return null; }
}

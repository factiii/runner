import { z } from 'zod';

// A YouTube transcript fetched on the person's own runner
// (.specs/scrapers.md → "YouTube on the runner").

/** Server → runner, `runner:youtube-transcript`: fetch and keep one video's
 *  transcript for the runner's owner. */
export const youtubeTranscriptFrameSchema = z.object({
  /** The runner owner's user id: refused on anyone else's runner. */
  userId: z.number().int().positive(),
  videoId: z.string().regex(/^[\w-]{11}$/)
});
export type YoutubeTranscriptFrame = z.infer<
  typeof youtubeTranscriptFrameSchema
>;

/** The runner's refusal when it has no yt-dlp: the server then fetches it. */
export const RUNNER_NO_YT_DLP =
  'This runner cannot fetch a YouTube transcript: yt-dlp is not installed on it.';

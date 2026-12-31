import { getGitHubStars } from '@/lib/server/github-stars';

// Answered per request from the in-memory cache, never prerendered at build time.
/** The repository's star count for the home badge: `{ stars: number | null }`, never an error. */
export async function GET() {
  let stars: number | null = null;
  try {
    stars = await getGitHubStars();
  } catch {
    stars = null;
  }
  return Response.json({ stars });
}

import { serverNow } from './serverClock';

/** The day in the phone's own time zone, e.g. "Dec 25, 2026". */
export const formatDate = (dateString: string): string => {
  const date = new Date(dateString);
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
};

/**
 * Date and time in the phone's own time zone, e.g. "Dec 25, 2026, 5:37 PM".
 * Used where the exact moment matters, such as a gig's timeline.
 */
export const formatTimestamp = (dateString: string): string => {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
};

/**
 * Get relative time (e.g., "2 hours ago", "just now")
 * Falls back to formatted date if more than 7 days old
 */
export const formatRelativeTime = (dateString: string): string => {
  const date = new Date(dateString);
  // The phone's own clock may be a day off
  const diffMs = serverNow() - date.getTime();
  const diffMinutes = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMinutes < 1) return 'Just now';
  if (diffMinutes < 60) return `${diffMinutes} min ago`;
  if (diffHours < 24) return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
  if (diffDays < 7) return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;

  return formatDate(dateString);
};

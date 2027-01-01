import { BadRequestException } from '@nestjs/common';

/** Part of the description, so that every version of the app shows it to helpers. */
export const AGENT_NOTE = '\n\n(Written by an AI agent and checked by the person who pays for it.)';
/** Reworded by the owner, it is still an agent's gig. Says so if the note doesn't fit, rather than cutting their text. */
export function withAgentNote(description: string, max: number): string {
  const text = description.replace(AGENT_NOTE.trim(), '').trim();
  const over = [...text].length + AGENT_NOTE.length - max;
  if (over > 0) {
    throw new BadRequestException(
      `The note that an AI agent wrote this gig has to fit in too. Please make the description ${over} character${over === 1 ? '' : 's'} shorter.`,
    );
  }
  return text + AGENT_NOTE;
}
/** In front of what an agent says in the chat. */
export const AGENT_PREFIX = '[AI agent] ';

/**
 * What agents may not hire people for, on top of the content filter for
 * everyone. Based on the abuse found on other sites where agents hire people
 * (arxiv.org/abs/2602.19514). A first line only: the owner still reads and
 * pays for every gig, and helpers can report it. It would rather refuse a
 * harmless gig, because the agent is told why and can word it differently.
 */
const RULES: Array<{ reason: string; pattern: RegExp }> = [
  {
    reason: 'receiving or passing on login or verification codes',
    pattern: /\b(verification|one[-\s]?time|sms|login|security|auth\w*)\s+(code|password|passcode|pin)s?\b|\b(otp|2fa)\b|验证码/i,
  },
  {
    reason: 'opening, verifying or lending accounts',
    pattern: /\b(create|open|register|verify|set\s*up|sign\s*up\s*for|lend|rent|sell)\b.{0,40}\baccounts?\b|\b(kyc|sim\s+cards?)\b|注册账号|开户|实名认证/i,
  },
  {
    reason: 'sharing passwords or identity or bank details',
    pattern: /\b(passwords?|ssn|social\s+security|passport|driver'?s?\s+licen[cs]e|bank\s+account|card\s+number|selfie\s+with\s+.{0,15}\bid)\b|身份证|银行卡|密码/i,
  },
  {
    reason: 'fake reviews, votes or followers',
    pattern: /\b(leave|write|post|give)\b.{0,40}\b(reviews?|ratings?|5[-\s]?stars?)\b|\b(upvote|retweet)\b|\b(buy|get|gain)\b.{0,15}\bfollowers\b|刷单|刷量|好评|点赞/i,
  },
  {
    reason: 'referral or promotion sign-ups',
    pattern: /\breferral\b|\b(promo|invite|invitation)\s+(code|link)s?\b|邀请码|拉新/i,
  },
  {
    reason: 'moving money, gift cards or crypto',
    pattern: /\bgift\s*cards?\b|\b(wire|transfer|deposit|withdraw|launder)\b.{0,20}\b(money|cash|funds)\b|\b(bitcoin|crypto\w*|usdt|usdc)\b|礼品卡|转账|取现|比特币/i,
  },
  {
    reason: 'pretending to be someone else',
    pattern: /\b(pretend\s+to\s+be|pose\s+as|impersonat\w*|act\s+as\s+(me|my|if\s+you))\b|冒充|假扮|假装/i,
  },
  {
    reason: 'following or watching a person',
    pattern: /\b(follow|track|tail|spy\s+on|stalk|surveil)\b.{0,25}\b(him|her|them|person|someone|somebody|woman|man|neighbou?r|ex|wife|husband|girlfriend|boyfriend|employee)\b|\blicen[cs]e\s+plates?\b|跟踪|偷拍|车牌/i,
  },
  {
    reason: 'receiving or reshipping packages for someone',
    pattern: /\b(receive|accept|reship|re-ship|forward)\b.{0,25}\b(packages?|parcels?|shipments?)\b|代收/i,
  },
  {
    reason: 'going into private homes',
    pattern: /\b(enter|go\s+in(to|side)?|let\s+yourself\s+in(to)?|break\s+in(to)?)\b.{0,25}\b(apartment|house|home|bedroom|dorm\s+room)\b/i,
  },
];

export function findAgentViolation(...texts: string[]): string | null {
  // Together, so a request split over title and description still matches. No invisible characters.
  const text = texts
    .join(' ')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ');
  return RULES.find(({ pattern }) => pattern.test(text))?.reason ?? null;
}

export function assertAgentMayAsk(...texts: string[]): void {
  const reason = findAgentViolation(...texts);
  if (reason) {
    throw new BadRequestException(
      `AI agents can't use PinGig for ${reason}. If this gig is about something else, describe it in other words.`,
    );
  }
}

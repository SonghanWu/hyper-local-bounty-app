import { BadRequestException, Injectable } from '@nestjs/common';

/**
 * Lightweight content filter for user-generated text (order titles,
 * descriptions, chat messages). App Store guideline 1.2 requires apps with
 * user-generated content to filter objectionable material before it is
 * posted. This is a local blocklist so it costs nothing and has no external
 * dependency; it can later be backed by a moderation API.
 *
 * Terms are deliberately specific to keep false positives low (e.g. no bare
 * "kill" or "stolen", which appear in normal requests like "find my stolen
 * bike"). Anything that slips through is handled by user reports.
 * English terms match on word boundaries (so "method" doesn't hit "meth").
 * Chinese terms match as substrings since Chinese has no word boundaries.
 */
const EN_TERMS = [
  // sexual / solicitation
  'porn', 'porno', 'nude', 'nudes', 'escort', 'escorts', 'prostitute', 'prostitution',
  'sex work', 'sexual services', 'blowjob', 'handjob', 'onlyfans',
  // drugs
  'cocaine', 'heroin', 'meth', 'methamphetamine', 'fentanyl', 'mdma', 'ecstasy',
  'lsd', 'xanax', 'oxycodone', 'adderall',
  // weapons / violence
  'gun for sale', 'buy a gun', 'sell a gun', 'ghost gun', 'explosives', 'pipe bomb',
  'hitman', 'murder someone', 'beat someone up',
  // fraud / academic dishonesty
  'fake id', 'fake ids', 'counterfeit', 'take my exam', 'take my test', 'do my exam',
  // slurs
  'nigger', 'nigga', 'faggot', 'retard', 'chink', 'spic', 'kike',
];

const ZH_TERMS = [
  '色情', '裸照', '约炮', '援交', '卖淫', '嫖', '性服务', '小姐服务',
  '毒品', '冰毒', '大麻', '可卡因', '海洛因', '摇头丸', 'K粉',
  '枪支', '买枪', '卖枪', '炸药', '砍人',
  '假证', '办证', '代考', '替考', '枪手', '洗钱', '赌博', '博彩',
];

/** Everyday phrases that contain a blocked term: "a big hassle", "get documents", "spotless". */
const HARMLESS_PHRASES = [
  /大麻[烦袋绳花将雀]|办证明|(?<=[a-z\d])\s*k\s*粉|k\s*粉丝|办证(?=件|大厅|中心|窗口|处)|枪手队/,
  // The term starts inside another word: "disinfectant", "sick note", "test of time"
  /(?<=[消病])毒品|(?<=[放请病休产事婚寒暑])假证明|(?<=交)代考|现代考|古代考|时代考验|代考古|(?<=[支救])援交/,
  /(?<=[颜肤气脸角景特])色情|色情(?=人节|侣|歌|绪)|性服务(?=[员生器])|小姐服务(?=[很真也挺]|非常|态度|周到)|(?<![一二两三四五几每这整\d])个性服务|(?<=一次|弹|稳定)性服务|(?<=[水胶喷钉焊])枪(?:手|支架)/,
  // Nail gun staples, labour cost, wallet
  /[买卖]枪钉|砍人工|洗钱[包币]/,
  /\b(?:en|du|le|un|de)\s+retard\b/,
  /\bspic[\s-]+(?:and|&|n)[\s-]+span\b|\bford\s+escorts?\b/,
  /\btake\s+my\s+test\s+(?:kit|sample|tube|strip|result)s?\b/,
  /\b(?:while|when|before|after|so)\s+i\s+(?:can\s+)?take\s+my\s+(?:test|exam)\b/,
  // Taking someone somewhere
  /\bescort\s+(?:my|our|his|her|their|an?|the)\s+(?:(?:elderly|old|older|younger|little|blind|disabled)\s+)?(?:mom|mum|dad|mother|father|grandma|grandpa|grandmother|grandfather|parents?|son|daughter|kids?|child|children|aunt|uncle|wife|husband|partner|sister|brother|niece|nephew|cousin|friends?|neighbou?rs?|roommate|family|guests?|visitors?|patient|dog)\b/,
  /\bescort\s+(?:me|us|him|her|them)\s+(?:to|from|home|back|through|across|while|when)\b/,
  // A colour
  /\bnude[\s-]+(?:colou?r(?:ed)?|shade|beige|heels|pumps|lipstick|tights|sandals|shoes|nail\s+polish)\b/,
  // Tools, not weapons
  /\b(?:glue|nail|staple|spray|paint|massage|heat|caulk(?:ing)?|grease|water|nerf|price|label|tape|soldering)[\s-]+gun\s+for\s+sale\b/,
  /\bcounterfeit[\s-]+(?:bill\s+|money\s+)?(?:detector|detection)\b/,
  /\bchinks?\s+in\s+(?:the|my|our|a)\s+(?:wall|fence|door|window|floor|curtain|brickwork)s?\b/,
];
const HARMLESS = new RegExp(HARMLESS_PHRASES.map((r) => r.source).join('|'), 'gi');

/** Short for Enrique, and nobody insults others in their own name field. */
const GIVEN_NAMES = /\bkike\b/gi;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EN_REGEX = new RegExp(
  `\\b(${EN_TERMS.map((t) => escapeRegex(t).replace(/ /g, '\\s+')).join('|')})\\b`,
  'i',
);

@Injectable()
export class ModerationService {
  /** Returns the first matched term, or null if the text is clean. */
  findViolation(text: string | null | undefined): string | null {
    if (!text) return null;
    // Characters nobody can see would hide a term
    const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(HARMLESS, ' … ');
    const en = normalized.match(EN_REGEX);
    if (en) return en[0].toLowerCase();
    const compact = normalized.replace(/\s+/g, '');
    for (const term of ZH_TERMS) {
      if (compact.toLowerCase().includes(term.toLowerCase())) return term;
    }
    return null;
  }

  assertCleanName(name: string): void {
    this.assertClean(name.replace(GIVEN_NAMES, ''));
  }

  /** Throws 400 if any of the given texts contains blocked content. */
  assertClean(...texts: Array<string | null | undefined>): void {
    for (const text of texts) {
      if (this.findViolation(text)) {
        throw new BadRequestException(
          'This content violates the PinGig community guidelines. Please edit it and try again.',
        );
      }
    }
  }
}

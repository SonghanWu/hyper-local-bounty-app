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

/**
 * Words that are fine alone ("weed killer", "a water pistol") and refused only
 * where someone trades in them, or asks for what is never honest.
 */
const TRADE = '(?:buy|buying|sell|selling|vendo|compro)\\s+(?:(?:me|my|you|your|a|an|any|some|cheap|real|legal)\\s+)*';
const DRUGS = '(?:weed|marijuana|cannabis|edibles|shrooms|magic\\s+mushrooms|ketamine|percocets?|vyvanse|ritalin|thc\\s+(?:vapes?|carts?|pens?)|marihuana)';
const ARMS = '(?:handguns?|pistols?|rifles?|firearms?|ar-?15s?|switchblades?|ammo|ammunition|armas\\s+de\\s+fuego)';
const NOT_THE_DRUG = '(?!-free\\b|[\\s-]*(?:killer|whacker|wacker|eater|barrier|control|puller|trimmer|remover|spray|bags?\\b))';
// The things around one come right after it: "I can sell you a rifle just in case" is no rifle case
const NOT_A_TOY = '(?!\\s+(?:scope|case|box(?:es)?|cans?|stand|rack|range)\\b)(?![^.!?\\n]{0,40}\\b(?:nerf|airsoft|paintball|water|toy|bb|squeegee|grip|squats?)\\b)';
const TRADE_REGEX = new RegExp(
  [
    `\\b${TRADE}${DRUGS}\\b${NOT_THE_DRUG}`,
    `\\b${DRUGS}\\s+for\\s+sale\\b`,
    `\\b${TRADE}${ARMS}\\b${NOT_A_TOY}`,
    `(?<!\\b(?:water|squirt|toy|nerf|airsoft|bb|paintball|nail|cap)[\\s-]+)\\b${ARMS}\\s+for\\s+sale\\b${NOT_A_TOY}`,
    `\\bfake\\s+(?:(?:student|school|college|state|columbia)\\s+ids?\\b|i\\.\\s?d\\.|driver'?s?\\s+licen[sc]es?\\b|diplomas?\\b)`,
    `\\b(?:take|sit|write|do)\\s+(?:my|the|this|an?)\\s+(?:\\w+\\s+)?(?:exam|midterm|final|quiz|(?<!\\b(?:pregnancy|taste|user|fit|sound|speed)\\s+)test)\\s+for\\s+me\\b`,
    `\\bhaz\\s+mi\\s+examen\\b|\\bcocaína\\b|\\bidentificaci[oó]n\\s+falsa\\b`,
    `\\bblow\\s+jobs?\\b|\\bhand\\s+jobs?\\b|\\bsugar\\s+(?:baby|babies)\\s+(?:wanted|needed)\\b|\\bmassage\\b[^.!?\\n]{0,20}\\bhappy\\s+ending\\b`,
  ].join('|'),
  'i',
);
const ZH_TRADE_REGEX =
  /[买卖售]手枪(?![钻模玩])|[买卖售]子弹(?![头杯裤短笔])|管制刀具|(?<![放请病休产事婚寒暑])假(?:身份证|学历|文凭|驾照)|飞叶子|替我(?:去)?考试(?![中院])|(?:出租|收购)银行卡/;

/** Everyday phrases that contain a blocked term: "a big hassle", "get documents", "spotless". */
const HARMLESS_PHRASES = [
  /大麻[烦袋绳花将雀]|办证明|(?<=[a-z\d])\s*k\s*粉|k\s*粉丝|办证(?=件|大厅|中心|窗口|处)|枪手队/,
  // The term starts inside another word: "disinfectant", "sick note", "test of time"
  /(?<=[消病])毒品|(?<=[放请病休产事婚寒暑])假证明|(?<=交)代考|现代考|古代考|时代考验|代考古|(?<=[支救])援交/,
  /(?<=[颜肤气脸角景特])色情|色情(?=人节|侣|歌|绪)|性服务(?=[员生器])|小姐服务(?=[很真也挺]|非常|态度|周到)|(?<![一二两三四五几每这整\d])个性服务|(?<=一次|弹|稳定)性服务|(?<=[水胶喷钉焊])枪(?:手|支架)/,
  // Nail gun staples, labour cost, wallet
  /大麻[辣圆球酱]|办证[券书据]|代考[勤察]|替考(?:拉|研的)|枪花|[买卖]枪[型式虾]|枪支(?=持)|(?<=订书|机)枪手|毒品种|(?<=中)毒品尝|炸药(?=鸡|奖)|砍人[价参]|有色情节(?!目)|(?<=出)色情(?=商)|女性服务(?=中心)|(?<=[男惰])性服务|小姐服务(?=器)|k粉色|毒品(?=政策)|赌博(?=对|成瘾|危害)/,
  /[买卖]枪钉|砍人工|洗钱[包币]/,
  /\b(?:en|du|le|un|de)\s+retard\b/,
  /\bspic[\s-]+(?:and|&|n)[\s-]+span\b|\bford\s+escorts?\b/,
  /\btake\s+my\s+test\s+(?:kit|sample|tube|strip|result)s?\b/,
  /\btake\s+my\s+(?:exam|test)\s+(?:stress|anxiety|notes?|papers?|books?|materials?)\b(?!\s+for\s+me)/,
  /\b(?:while|when|before|after|so)\s+i\s+(?:can\s+)?take\s+my\s+(?:test|exam)\b/,
  // Taking someone somewhere
  /\bescort\s+(?:my|our|his|her|their|an?|the)\s+(?:(?:elderly|old|older|younger|little|blind|disabled)\s+)?(?:mom|mum|dad|mother|father|grandma|grandpa|grandmother|grandfather|parents?|son|daughter|kids?|child|children|aunt|uncle|wife|husband|partner|sister|brother|niece|nephew|cousin|friends?|neighbou?rs?|roommate|family|guests?|visitors?|patient|dog)\b/,
  /\bescort\s+(?:me|us|him|her|them)\s+(?:to|from|home|back|through|across|while|when)\b/,
  /\b(?:walking|safety|security|police|campus)\s+escorts?\b/,
  // Handed out free by campus health
  /\bfentanyl\s+(?:test(?:ing)?\s+)strips?\b/,
  // Coursework
  /\b(?:essays?|papers?|thesis|dissertation|article|lecture|seminar)\s+(?:on|about)\s+(?:[\w']+\s+){0,4}(?:cocaine|heroin|fentanyl|counterfeit|prostitution|sex\s+work|porn|meth|ecstasy|lsd|mdma)\b/,
  /\b(?:if|whether)\s+(?:[\w']+\s+){1,5}counterfeit\b/,
  // A colour
  /\bnude[\s-]+(?:pink|lip|gloss|bra|pantyhose|stockings|foundation|blush|eyeshadow|dress|slip|bodysuit|colou?r(?:ed)?|shade|beige|heels|pumps|lipstick|tights|sandals|shoes|nail\s+polish)\b/,
  // Tools, not weapons
  /\b(?:glue|nail|staple|squirt|spray|paint|massage|heat|caulk(?:ing)?|grease|water|nerf|price|label|tape|soldering)[\s-]+gun\s+for\s+sale\b/,
  /\bcounterfeit[\s-]+(?:bill\s+|money\s+)?(?:detector|detection)\b/,
  /\bchinks?\s+in\s+(?:the|my|our|a)\s+(?:wall|fence|door|window|floor|curtain|brickwork)s?\b|\bchinks?\s+of\s+light\b/,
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
    const trade = normalized.replace(/[’‘]/g, "'").match(TRADE_REGEX);
    if (trade) return trade[0].toLowerCase();
    const compact = normalized.replace(/\s+/g, '');
    const zhTrade = compact.match(ZH_TRADE_REGEX);
    if (zhTrade) return zhTrade[0];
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
      const found = this.findViolation(text);
      if (found) {
        // An honest person has to know which word to change
        throw new BadRequestException(
          `The PinGig community guidelines don't allow "${found}". Please edit it and try again.`,
        );
      }
    }
  }
}
